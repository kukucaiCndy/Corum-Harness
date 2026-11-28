import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

import { describe, expect, it } from 'vitest'

import {
  DEFAULT_UNPACK_LIMITS,
  LIFECYCLE_SCRIPT_KEYS,
  UNPACK_HTTP_STATUS,
  UnpackError,
  findLifecycleScripts,
  unpackPluginTarball,
} from '../../src/gate/unpack.js'
import type { UnpackedFile, UnpackResult } from '../../src/gate/unpack.js'

/**
 * SEC‑4 用例：**用代码构造真实 tarball**（手写 ustar 构造器 + `node:zlib`）直接打模块。
 *
 * 判据来源：`docs/user-management/steps/step-04-market-core.md` SEC‑4 的验收①..⑥。
 * 全部实跑、不依赖磁盘 fixture、不依赖 DB —— 这是「解包是纯模块」的正面证据。
 *
 * 构造器的口径与解析器同一套 ustar 字段（512 块 / 八进制 size / `ustar\0` magic /
 * 6 位八进制校验和 + NUL + 空格），以及 GNU `'L'` 长名、POSIX PAX `'x'` 两种扩展头 ——
 * 于是「长名能被解析」与「长名不能被伪造」两侧都验到。
 */

// ─────────────────────────── tarball 构造器 ───────────────────────────

interface TarFixture {
  /** 写进头部 name 字段（超过 100 字节的部分会被截断，长名请用 `pax`/`longName`）。 */
  name: string
  /** ustar `prefix` 字段（与 name 拼成 `prefix/name`）。 */
  prefix?: string
  data?: Buffer | string
  typeflag?: string
  linkname?: string
  mode?: number
  /** 覆盖头部的 size 字段（造「声明 > 实际」的截断包用）。 */
  declaredSize?: number
  /** 不写数据块（造截断包用）。 */
  omitData?: boolean
}

function writeOctal(block: Buffer, offset: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, '0')
  block.write(text.slice(-(length - 1)), offset, 'latin1')
  block[offset + length - 1] = 0
}

function checksumOf(block: Buffer): number {
  let sum = 0
  for (let index = 0; index < 512; index += 1) {
    sum += index >= 148 && index < 156 ? 0x20 : (block[index] ?? 0)
  }
  return sum
}

function buildHeader(fixture: TarFixture, size: number): Buffer {
  const block = Buffer.alloc(512)
  Buffer.from(fixture.name, 'utf8').subarray(0, 100).copy(block, 0)
  writeOctal(block, 100, 8, fixture.mode ?? 0o644)
  writeOctal(block, 108, 8, 0)
  writeOctal(block, 116, 8, 0)
  writeOctal(block, 124, 12, size)
  writeOctal(block, 136, 12, 0)
  block.write(fixture.typeflag ?? '0', 156, 1, 'latin1')
  if (fixture.linkname !== undefined) {
    Buffer.from(fixture.linkname, 'utf8').subarray(0, 100).copy(block, 157)
  }
  block.write('ustar\0', 257, 6, 'latin1')
  block.write('00', 263, 2, 'latin1')
  if (fixture.prefix !== undefined) {
    Buffer.from(fixture.prefix, 'utf8').subarray(0, 155).copy(block, 345)
  }
  block.fill(0x20, 148, 156)
  const sum = checksumOf(block)
  block.write(sum.toString(8).padStart(6, '0'), 148, 'latin1')
  block[154] = 0
  block[155] = 0x20
  return block
}

/** 构造裸 tar（结尾两个零块）。 */
function buildTar(fixtures: readonly TarFixture[]): Buffer {
  const chunks: Buffer[] = []
  for (const fixture of fixtures) {
    const data =
      fixture.data === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(fixture.data)
          ? fixture.data
          : Buffer.from(fixture.data, 'utf8')
    const declared = fixture.declaredSize ?? data.length
    chunks.push(buildHeader(fixture, declared))
    if (fixture.omitData === true) continue
    if (data.length > 0) {
      chunks.push(data)
      const padding = (512 - (data.length % 512)) % 512
      if (padding > 0) chunks.push(Buffer.alloc(padding))
    }
  }
  chunks.push(Buffer.alloc(1024))
  return Buffer.concat(chunks)
}

function buildTgz(fixtures: readonly TarFixture[]): Buffer {
  return gzipSync(buildTar(fixtures))
}

/** PAX 扩展头的一条记录：`"<总长> key=value\n"`（总长含自己的位数）。 */
function paxRecord(key: string, value: string): string {
  const tail = ` ${key}=${value}\n`
  let length = Buffer.byteLength(tail, 'utf8') + 1
  while (Buffer.byteLength(String(length), 'utf8') + Buffer.byteLength(tail, 'utf8') !== length) {
    length = Buffer.byteLength(String(length), 'utf8') + Buffer.byteLength(tail, 'utf8')
  }
  return `${length}${tail}`
}

// ─────────────────────────── 断言助手 ───────────────────────────

function expectUnpackError(
  run: () => unknown,
  code: string,
  pathIncludes?: string,
): UnpackError {
  try {
    run()
  } catch (error) {
    expect(error, `期望抛 UnpackError，实际抛 ${String(error)}`).toBeInstanceOf(UnpackError)
    const unpackError = error as UnpackError
    expect(unpackError.code).toBe(code)
    expect(unpackError.name).toBe('UnpackError')
    expect(UNPACK_HTTP_STATUS[unpackError.code]).toBeTypeOf('number')
    if (pathIncludes !== undefined) {
      expect(unpackError.entryPath ?? '').toContain(pathIncludes)
    }
    return unpackError
  }
  throw new Error(`期望抛 UnpackError(${code})，但调用成功返回`)
}

function pathsOf(files: readonly UnpackedFile[]): string[] {
  return files.map((file) => file.path)
}

const MANIFEST = {
  name: '@corum-examples/hello-plugin',
  version: '0.6.0',
  description: '安全解包用例的最小包',
  type: 'module',
  exports: { '.': './lib/index.js' },
  corum: { plugin: { api: 1, kind: 'bundle', icon: 'assets/logo.png' } },
}

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('fake-png-body', 'latin1'),
])

const WEBP_BYTES = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('WEBPVP8 ', 'latin1')])

/** 一个「正常形态」的包（不含恶意条目）。 */
function helloFixtures(): TarFixture[] {
  return [
    {
      name: 'package/package.json',
      data: JSON.stringify(MANIFEST),
    },
    { name: 'package/README.md', data: '# hello\n\n最小的第三方插件。\n' },
    { name: 'package/lib/index.js', data: 'export const hello = () => 1\n' },
    { name: 'package/lib/client/index.js', data: 'export const client = () => 2\n' },
    { name: 'package/lib/types/index.d.ts', data: 'export declare const hello: () => number\n' },
    { name: 'package/assets/logo.png', data: PNG_BYTES },
    { name: 'package/cordis.patch.yml', data: '- insert: []\n' },
    { name: 'package/tsconfig.json', data: '{}\n' },
    { name: 'package/src/index.ts', data: 'export const leak = 1\n' },
    { name: 'package/lib', typeflag: '5' },
    { name: 'package/', typeflag: '5' },
  ]
}

// ─────────────────────────── 正常形态 ───────────────────────────

describe('SEC-4 解包：正常形态', () => {
  it('hello 形态包：manifest / readme / icon / files 四件齐', () => {
    const result = unpackPluginTarball(buildTgz(helloFixtures()))

    expect(result.manifest['name']).toBe('@corum-examples/hello-plugin')
    expect(result.manifest['version']).toBe('0.6.0')
    expect(result.manifest['exports']).toEqual({ '.': './lib/index.js' })

    expect(result.readme).toBeInstanceOf(Buffer)
    expect(result.readme?.toString('utf8')).toContain('# hello')

    expect(result.icon).not.toBeNull()
    expect(result.icon?.ext).toBe('png')
    expect(result.icon?.data.equals(PNG_BYTES)).toBe(true)
  })

  it('files 只含白名单：package.json / README.md / lib/** / 声明的 icon', () => {
    const result = unpackPluginTarball(buildTgz(helloFixtures()))

    expect(pathsOf(result.files)).toEqual([
      'README.md',
      'assets/logo.png',
      'lib/client/index.js',
      'lib/index.js',
      'lib/types/index.d.ts',
      'package.json',
    ])
  })

  it('非白名单文件不进结果（src/** / cordis.patch.yml / tsconfig.json 都被跳过）', () => {
    const result = unpackPluginTarball(buildTgz(helloFixtures()))
    const paths = pathsOf(result.files)

    expect(paths).not.toContain('src/index.ts')
    expect(paths).not.toContain('cordis.patch.yml')
    expect(paths).not.toContain('tsconfig.json')
  })

  it('manifest 声明的 dsh.bundle.patch 进白名单（否则服务端门禁看不见 patch）', () => {
    // Step 11 缺陷 B：`kind=bundle` 必须有 `dsh.bundle.patch`，而 patch 是包根源级文件、
    // 既不在 lib/** 也不是 README —— 白名单不放行它，MK‑3 的临时目录里就永远没有 patch，
    // 「声明了就必须真有」这条判据在服务端只能误杀合法包。这里钉住「声明的 patch 一定被提取」。
    const manifest = { ...MANIFEST, dsh: { bundle: { patch: ['cordis.patch.yml', './extra/patch.yml'] } } }
    const result = unpackPluginTarball(
      buildTgz([
        { name: 'package/package.json', data: JSON.stringify(manifest) },
        { name: 'package/lib/index.js', data: 'export {}\n' },
        { name: 'package/cordis.patch.yml', data: '- insert: []\n' },
        { name: 'package/extra/patch.yml', data: '- insert: []\n' },
        { name: 'package/other/not-declared.yml', data: '- insert: []\n' },
      ]),
    )
    const paths = pathsOf(result.files)
    expect(paths).toContain('cordis.patch.yml')
    expect(paths).toContain('extra/patch.yml')
    // 只放行**声明过**的那几个，白名单不被放宽成「非 lib 的 .yml 全收」
    expect(paths.filter((path) => path.endsWith('.yml')).sort()).toEqual([
      'cordis.patch.yml',
      'extra/patch.yml',
    ])
  })

  it('dsh.bundle.patch 的非法形态不参与提取（判据归门禁，解包层只解包）', () => {
    for (const patch of [42, '', [], ['/etc/passwd'], ['../escape.yml'], ['a\\b.yml']]) {
      const manifest = { ...MANIFEST, dsh: { bundle: { patch } } }
      const result = unpackPluginTarball(
        buildTgz([
          { name: 'package/package.json', data: JSON.stringify(manifest) },
          { name: 'package/lib/index.js', data: 'export {}\n' },
          { name: 'package/escape.yml', data: '- insert: []\n' },
        ]),
      )
      expect(pathsOf(result.files), `patch=${JSON.stringify(patch)}`).toEqual(['lib/index.js', 'package.json'])
    }
  })

  it('包根之外的条目被忽略（不是 `package/` 前缀）', () => {
    const result = unpackPluginTarball(
      buildTgz([
        ...helloFixtures(),
        { name: 'other-root/evil.js', data: 'console.log(1)\n' },
        { name: 'stray.js', data: 'console.log(2)\n' },
      ]),
    )
    expect(pathsOf(result.files).some((path) => path.startsWith('other-root/'))).toBe(false)
    expect(pathsOf(result.files)).not.toContain('stray.js')
  })

  it('归档器附带的元数据文件（`._*` AppleDouble / `.DS_Store`）不进提取结果', () => {
    // 实测来源：macOS 的 `bsdtar` 会给每个文件补一份 `._<name>`，用系统 tar 手工打的包
    // 因此带一串 `lib/._index.js`；它们是二进制噪声，不该以 `lib/**` 的身份被提取。
    const result = unpackPluginTarball(
      buildTgz([
        ...helloFixtures(),
        { name: 'package/lib/._index.js', data: Buffer.from([0, 5, 22, 7]) },
        { name: 'package/.DS_Store', data: Buffer.from([0, 0, 0, 1]) },
      ]),
    )
    const paths = pathsOf(result.files)
    expect(paths).not.toContain('lib/._index.js')
    expect(paths).not.toContain('.DS_Store')
    // 正常内容一个不少（过滤元数据不等于收窄白名单）
    expect(paths).toContain('lib/index.js')
  })

  it('README 不区分大小写（readme.md / ReadMe.MD 都取到）', () => {
    const lower = unpackPluginTarball(
      buildTgz([
        { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
        { name: 'package/readme.md', data: '# lower\n' },
      ]),
    )
    expect(lower.readme?.toString('utf8')).toBe('# lower\n')

    const mixed = unpackPluginTarball(
      buildTgz([
        { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
        { name: 'package/ReadMe.MD', data: '# mixed\n' },
      ]),
    )
    expect(mixed.readme?.toString('utf8')).toBe('# mixed\n')
  })

  it('无 README ⇒ readme=null，且不报错', () => {
    const result = unpackPluginTarball(
      buildTgz([
        { name: 'package/package.json', data: JSON.stringify({ ...MANIFEST, corum: undefined }) },
        { name: 'package/lib/index.js', data: 'export {}\n' },
      ]),
    )
    expect(result.readme).toBeNull()
    expect(result.icon).toBeNull()
    expect(pathsOf(result.files)).toEqual(['lib/index.js', 'package.json'])
  })

  it('裸 tar（未 gzip）同样可解 —— 判据不因外壳变化而放宽', () => {
    const result = unpackPluginTarball(buildTar(helloFixtures()))
    expect(result.manifest['name']).toBe('@corum-examples/hello-plugin')
    expect(pathsOf(result.files)).toContain('lib/index.js')
  })

  it('manifest 带 BOM 也能解析（npm 生态里的真实存在形态）', () => {
    const result = unpackPluginTarball(
      buildTgz([
        { name: 'package/package.json', data: `\ufeff${JSON.stringify(MANIFEST)}` },
        { name: 'package/lib/index.js', data: 'export {}\n' },
      ]),
    )
    expect(result.manifest['version']).toBe('0.6.0')
  })
})

// ─────────────────────────── path traversal ───────────────────────────

describe('SEC-4 解包：path traversal（全部拒收且不写盘）', () => {
  it('`../../etc/passwd` 条目 ⇒ path_traversal', () => {
    const fixtures: TarFixture[] = [
      { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
      { name: 'package/../../etc/passwd', data: 'root:x:0:0\n' },
    ]
    expectUnpackError(() => unpackPluginTarball(buildTgz(fixtures)), 'path_traversal', 'passwd')
  })

  it('逃逸目标文件确实不存在（未写盘越界）', () => {
    const marker = `corum-sec4-escape-${randomUUID()}`
    const escapedPath = join(tmpdir(), marker)
    expect(existsSync(escapedPath)).toBe(false)

    // 相对逃逸（从解包根往上两级）与绝对路径两种形态各来一条
    const fixtures: TarFixture[] = [
      { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
      { name: `../../${marker}`, data: 'pwned' },
    ]
    expectUnpackError(() => unpackPluginTarball(buildTgz(fixtures)), 'path_traversal')

    expect(existsSync(escapedPath)).toBe(false)
    // 更强的判据：整个过程没有创建任何本模块命名的文件/目录
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith('corum-sec4-'))).toEqual([])
  })

  it('绝对路径条目 ⇒ path_traversal', () => {
    expectUnpackError(
      () =>
        unpackPluginTarball(
          buildTgz([
            { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
            { name: '/etc/passwd', data: 'root:x:0:0\n' },
          ]),
        ),
      'path_traversal',
    )
  })

  it('反斜杠变体（`..\\..\\evil.js`）⇒ path_traversal', () => {
    expectUnpackError(
      () =>
        unpackPluginTarball(
          buildTgz([
            { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
            { name: 'package\\..\\..\\evil.js', data: 'pwned' },
          ]),
        ),
      'path_traversal',
    )
  })

  it('盘符形态（`C:\\windows\\evil.js`）⇒ path_traversal', () => {
    expectUnpackError(
      () =>
        unpackPluginTarball(
          buildTgz([
            { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
            { name: 'C:\\windows\\evil.js', data: 'pwned' },
          ]),
        ),
      'path_traversal',
    )
  })

  it('unicode 分隔符变体（全角 `/`、除号 `∕`）⇒ path_traversal', () => {
    expectUnpackError(
      () =>
        unpackPluginTarball(
          buildTgz([
            { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
            { name: 'package/..／..／evil.js', data: 'pwned' },
          ]),
        ),
      'path_traversal',
    )
    expectUnpackError(
      () =>
        unpackPluginTarball(
          buildTgz([
            { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
            { name: 'package∕..∕..∕evil.js', data: 'pwned' },
          ]),
        ),
      'path_traversal',
    )
  })

  it('非 NFC 规范化的名字（分解形态 é）⇒ path_traversal', () => {
    // U+0065 U+0301（分解）→ NFC 为 U+00E9：HFS+/APFS 会归一，使「校验的名字」≠「落盘的名字」
    const decomposed = 'cafe\u0301.js'
    expect(decomposed.normalize('NFC')).not.toBe(decomposed)
    expectUnpackError(
      () =>
        unpackPluginTarball(
          buildTgz([
            { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
            { name: `package/lib/${decomposed}`, data: 'export {}\n' },
          ]),
        ),
      'path_traversal',
    )
  })

  it('控制字符 / 双向控制字符的名字 ⇒ path_traversal', () => {
    expectUnpackError(
      () =>
        unpackPluginTarball(
          buildTgz([
            { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
            { name: 'package/lib/a\u0007.js', data: 'export {}\n' },
          ]),
        ),
      'path_traversal',
    )
    expectUnpackError(
      () =>
        unpackPluginTarball(
          buildTgz([
            { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
            { name: 'package/lib/a\u202egnp.exe', data: 'export {}\n' },
          ]),
        ),
      'path_traversal',
    )
  })

  it('name 字段里的 NUL 按 tar 语义截断（NUL 之后**没有**第二个名字）', () => {
    // 头部的 name 本来就是 NUL 结尾的定长字段；「校验看到的名字」与「后续使用的名字」
    // 必须是同一个字符串（前者截断、后者不截断就是 poison-null-byte 形态）。这里断言：
    // 实际提取到的路径 = NUL 之前的部分，且 NUL 之后的字节不会出现在结果里。
    const result = unpackPluginTarball(
      buildTgz([
        { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
        { name: 'package/lib/a\u0000.js', data: 'export {}\n' },
      ]),
    )
    expect(pathsOf(result.files)).toEqual(['lib/a', 'package.json'])
    expect(pathsOf(result.files)).not.toContain('lib/a.js')
  })

  it('条目名不是合法 UTF-8 ⇒ bad_tarball', () => {
    const tar = Buffer.from(
      buildTar([
        { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
        { name: 'package/lib/ok.js', data: 'export {}\n' },
      ]),
    )
    // name 字段从块首开始：把它改成孤立的 0xFF（非法 UTF-8 的经典形态），并重算校验和，
    // 确保拦住它的是「编码不合法」而不是「校验和不对」。
    const blockStart = tar.indexOf(Buffer.from('package/lib/ok.js', 'utf8'))
    expect(blockStart).toBeGreaterThan(0)
    tar[blockStart] = 0xff
    tar.fill(0x20, blockStart + 148, blockStart + 156)
    let sum = 0
    for (let index = 0; index < 512; index += 1) sum += tar[blockStart + index] ?? 0
    tar.write(sum.toString(8).padStart(6, '0'), blockStart + 148, 'latin1')
    tar[blockStart + 154] = 0
    tar[blockStart + 155] = 0x20
    expectUnpackError(() => unpackPluginTarball(tar), 'bad_tarball')
  })
})

// ─────────────────────────── 链接与设备 ───────────────────────────

describe('SEC-4 解包：链接 / 设备条目一律拒收', () => {
  it('符号链接指向包外（`/etc/passwd`）⇒ symlink_escape', () => {
    expectUnpackError(
      () =>
        unpackPluginTarball(
          buildTgz([
            { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
            { name: 'package/evil-link', typeflag: '2', linkname: '/etc/passwd' },
          ]),
        ),
      'symlink_escape',
      'evil-link',
    )
  })

  it('相对形态的符号链接（`../../etc/passwd`）同样拒 —— 不看指向', () => {
    expectUnpackError(
      () =>
        unpackPluginTarball(
          buildTgz([
            { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
            { name: 'package/lib/link', typeflag: '2', linkname: '../../etc/passwd' },
          ]),
        ),
      'symlink_escape',
    )
  })

  it('符号链接指向包内的合法目标也拒（任何 link 类型一律拒）', () => {
    expectUnpackError(
      () =>
        unpackPluginTarball(
          buildTgz([
            { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
            { name: 'package/lib/link', typeflag: '2', linkname: './index.js' },
          ]),
        ),
      'symlink_escape',
    )
  })

  it('硬链接 ⇒ symlink_escape', () => {
    expectUnpackError(
      () =>
        unpackPluginTarball(
          buildTgz([
            { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
            { name: 'package/lib/hard', typeflag: '1', linkname: 'package/lib/index.js' },
          ]),
        ),
      'symlink_escape',
    )
  })

  it('字符设备 / 管道 ⇒ unsupported_entry_type', () => {
    for (const typeflag of ['3', '4', '6']) {
      expectUnpackError(
        () =>
          unpackPluginTarball(
            buildTgz([
              { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
              { name: 'package/dev', typeflag },
            ]),
          ),
        'unsupported_entry_type',
      )
    }
  })
})

// ─────────────────────────── 长名 ───────────────────────────

describe('SEC-4 解包：长名扩展（PAX / GNU / ustar prefix）', () => {
  const longPath = `package/lib/${'segment-'.repeat(14)}deep.js`

  it('PAX `path` 扩展头 ⇒ 用扩展名提取（长名可用）', () => {
    expect(Buffer.byteLength(longPath, 'utf8')).toBeGreaterThan(100)
    const result = unpackPluginTarball(
      buildTgz([
        { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
        { name: '././@PaxHeader', typeflag: 'x', data: paxRecord('path', longPath) },
        { name: 'package/lib/placeholder.js', data: 'export const deep = 1\n' },
      ]),
    )
    expect(pathsOf(result.files)).toContain(longPath.slice('package/'.length))
  })

  it('GNU `L` 长名扩展头 ⇒ 用扩展名提取', () => {
    const result = unpackPluginTarball(
      buildTgz([
        { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
        { name: '././@LongLink', typeflag: 'L', data: `${longPath}\u0000` },
        { name: 'package/lib/placeholder.js', data: 'export const deep = 1\n' },
      ]),
    )
    expect(pathsOf(result.files)).toContain(longPath.slice('package/'.length))
  })

  it('ustar `prefix` + `name` 拼出完整路径', () => {
    const result = unpackPluginTarball(
      buildTgz([
        { name: 'package.json', prefix: 'package', data: JSON.stringify(MANIFEST) },
        { name: 'index.js', prefix: 'package/lib', data: 'export {}\n' },
      ]),
    )
    expect(result.manifest['name']).toBe('@corum-examples/hello-plugin')
    expect(pathsOf(result.files)).toEqual(['lib/index.js', 'package.json'])
  })

  it('PAX 里带逃逸路径 ⇒ path_traversal（扩展头不能绕过校验）', () => {
    expectUnpackError(
      () =>
        unpackPluginTarball(
          buildTgz([
            { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
            { name: '././@PaxHeader', typeflag: 'x', data: paxRecord('path', '../../etc/passwd') },
            { name: 'package/lib/placeholder.js', data: 'x' },
          ]),
        ),
      'path_traversal',
    )
  })

  it('PAX 记录长度不合法 ⇒ bad_tarball', () => {
    expectUnpackError(
      () =>
        unpackPluginTarball(
          buildTgz([
            { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
            { name: '././@PaxHeader', typeflag: 'x', data: '999 path=package/lib/x.js\n' },
            { name: 'package/lib/placeholder.js', data: 'x' },
          ]),
        ),
      'bad_tarball',
    )
  })
})

// ─────────────────────────── 体积 / 条目数 ───────────────────────────

describe('SEC-4 解包：体积与条目数上限', () => {
  it('压缩后体积超限 ⇒ too_large（413）', () => {
    const tgz = buildTgz(helloFixtures())
    const error = expectUnpackError(
      () => unpackPluginTarball(tgz, { limits: { maxCompressedBytes: 32 } }),
      'too_large',
    )
    expect(UNPACK_HTTP_STATUS[error.code]).toBe(413)
  })

  it('解压后超限（zip bomb：小输入、大输出）⇒ too_large，且不会先把内存吃掉', () => {
    const bomb = Buffer.alloc(2 * 1024 * 1024, 'a')
    const tgz = buildTgz([
      { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
      { name: 'package/lib/bomb.js', data: bomb },
    ])
    // 典型 bomb 形状：压缩后只有几 KiB，解压后 2MiB
    expect(tgz.length).toBeLessThan(64 * 1024)

    const error = expectUnpackError(
      () => unpackPluginTarball(tgz, { limits: { maxDecompressedBytes: 256 * 1024 } }),
      'too_large',
    )
    expect(UNPACK_HTTP_STATUS[error.code]).toBe(413)
  })

  it('白名单提取总字节超限 ⇒ too_large', () => {
    expectUnpackError(
      () =>
        unpackPluginTarball(
          buildTgz([
            { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
            { name: 'package/lib/big.js', data: Buffer.alloc(4096, 'b') },
          ]),
          { limits: { maxUnpackedBytes: 1024 } },
        ),
      'too_large',
    )
  })

  it('条目数超限 ⇒ too_many_entries', () => {
    expectUnpackError(
      () =>
        unpackPluginTarball(
          buildTgz([
            { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
            { name: 'package/lib/a.js', data: 'a' },
            { name: 'package/lib/b.js', data: 'b' },
          ]),
          { limits: { maxEntries: 1 } },
        ),
      'too_many_entries',
    )
  })

  it('package.json 超大 ⇒ too_large（没有 manifest 什么都做不了）', () => {
    expectUnpackError(
      () =>
        unpackPluginTarball(
          buildTgz([
            {
              name: 'package/package.json',
              data: JSON.stringify({ ...MANIFEST, description: 'x'.repeat(4096) }),
            },
          ]),
          { limits: { maxManifestBytes: 1024 } },
        ),
      'too_large',
    )
  })

  it('默认上限是 20MiB（压缩侧与解压侧各一份预算）', () => {
    expect(DEFAULT_UNPACK_LIMITS.maxCompressedBytes).toBe(20 * 1024 * 1024)
    expect(DEFAULT_UNPACK_LIMITS.maxDecompressedBytes).toBe(20 * 1024 * 1024)
    expect(DEFAULT_UNPACK_LIMITS.maxUnpackedBytes).toBe(20 * 1024 * 1024)
  })

  it('上限本身写错（0 / 负数 / 非整数）⇒ RangeError（编程错误当场炸）', () => {
    expect(() =>
      unpackPluginTarball(buildTgz(helloFixtures()), { limits: { maxEntries: 0 } }),
    ).toThrowError(RangeError)
    expect(() =>
      unpackPluginTarball(buildTgz(helloFixtures()), { limits: { maxCompressedBytes: 1.5 } }),
    ).toThrowError(RangeError)
  })
})

// ─────────────────────────── 坏包 ───────────────────────────

describe('SEC-4 解包：坏 tarball', () => {
  it('非法 gzip（魔数对、内容烂）⇒ bad_tarball', () => {
    const broken = Buffer.concat([Buffer.from([0x1f, 0x8b]), Buffer.from('not-a-gzip-stream')])
    expectUnpackError(() => unpackPluginTarball(broken), 'bad_tarball')
  })

  it('随机字节 ⇒ bad_tarball', () => {
    expectUnpackError(() => unpackPluginTarball(Buffer.from('hello world')), 'bad_tarball')
  })

  it('空输入 ⇒ bad_tarball', () => {
    expectUnpackError(() => unpackPluginTarball(Buffer.alloc(0)), 'bad_tarball')
  })

  it('头部校验和被改写 ⇒ bad_tarball', () => {
    const tar = Buffer.from(buildTar(helloFixtures()))
    tar[0] = 'X'.charCodeAt(0) // 改 name 字段，不重算校验和
    expectUnpackError(() => unpackPluginTarball(tar), 'bad_tarball')
  })

  it('声明 size 大于实际字节（截断包）⇒ bad_tarball', () => {
    expectUnpackError(
      () =>
        unpackPluginTarball(
          buildTar([
            { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
            { name: 'package/lib/x.js', data: 'abc', declaredSize: 4096, omitData: true },
          ]),
        ),
      'bad_tarball',
    )
  })

  it('同一路径出现两次 ⇒ bad_tarball（谁覆盖谁有歧义）', () => {
    expectUnpackError(
      () =>
        unpackPluginTarball(
          buildTgz([
            { name: 'package/package.json', data: JSON.stringify(MANIFEST) },
            { name: 'package/lib/x.js', data: 'a' },
            { name: 'package/lib/x.js', data: 'b' },
          ]),
        ),
      'bad_tarball',
    )
  })

  it('结尾零块之后还有非零残片 ⇒ bad_tarball', () => {
    const tar = buildTar(helloFixtures())
    expectUnpackError(
      () => unpackPluginTarball(Buffer.concat([tar, Buffer.from('garbage')])),
      'bad_tarball',
    )
  })

  it('归档里一个文件条目都没有（只有尾部零块）⇒ bad_tarball', () => {
    expectUnpackError(() => unpackPluginTarball(Buffer.alloc(1024)), 'bad_tarball')
  })
})

// ─────────────────────────── manifest ───────────────────────────

describe('SEC-4 解包：manifest 校验', () => {
  function withManifest(data: string): Buffer {
    return buildTgz([
      { name: 'package/package.json', data },
      { name: 'package/lib/index.js', data: 'export {}\n' },
    ])
  }

  it('非法 JSON ⇒ invalid_manifest', () => {
    expectUnpackError(() => unpackPluginTarball(withManifest('{ not json')), 'invalid_manifest')
  })

  it('顶层是数组 ⇒ invalid_manifest', () => {
    expectUnpackError(() => unpackPluginTarball(withManifest('[1,2,3]')), 'invalid_manifest')
  })

  it('缺 name ⇒ invalid_manifest', () => {
    expectUnpackError(
      () => unpackPluginTarball(withManifest(JSON.stringify({ version: '1.0.0' }))),
      'invalid_manifest',
    )
  })

  it('缺 version ⇒ invalid_manifest', () => {
    expectUnpackError(
      () => unpackPluginTarball(withManifest(JSON.stringify({ name: 'x-plugin' }))),
      'invalid_manifest',
    )
  })

  it('name 为空串 ⇒ invalid_manifest', () => {
    expectUnpackError(
      () => unpackPluginTarball(withManifest(JSON.stringify({ name: '  ', version: '1.0.0' }))),
      'invalid_manifest',
    )
  })

  it('没有 package/package.json ⇒ invalid_manifest', () => {
    expectUnpackError(
      () =>
        unpackPluginTarball(
          buildTgz([
            { name: 'other/package.json', data: JSON.stringify(MANIFEST) },
            { name: 'package/lib/index.js', data: 'export {}\n' },
          ]),
        ),
      'invalid_manifest',
    )
  })

  it('manifest 原样保留 dsh / corum 段（MK-2③ 的追溯基础）', () => {
    const manifest = {
      ...MANIFEST,
      dsh: { client: { platform: 'web' }, bundle: { patch: 'cordis.patch.yml' } },
    }
    const result: UnpackResult = unpackPluginTarball(
      buildTgz([
        { name: 'package/package.json', data: JSON.stringify(manifest) },
        { name: 'package/lib/index.js', data: 'export {}\n' },
      ]),
    )
    expect(result.manifest['dsh']).toEqual({
      client: { platform: 'web' },
      bundle: { patch: 'cordis.patch.yml' },
    })
    expect(result.manifest['corum']).toEqual(MANIFEST.corum)
  })
})

// ─────────────────────────── icon ───────────────────────────

describe('SEC-4 解包：icon 缺失/非法都不拒收', () => {
  function tgzWithIcon(iconDeclaration: unknown, iconName: string, iconData?: Buffer): Buffer {
    return buildTgz([
      {
        name: 'package/package.json',
        data: JSON.stringify({
          ...MANIFEST,
          corum: { plugin: { api: 1, icon: iconDeclaration } },
        }),
      },
      ...(iconData === undefined ? [] : [{ name: iconName, data: iconData }]),
    ])
  }

  it('声明了但包里没有 ⇒ icon=null，不拒收', () => {
    const result = unpackPluginTarball(tgzWithIcon('assets/logo.png', ''))
    expect(result.icon).toBeNull()
    expect(result.manifest['name']).toBe('@corum-examples/hello-plugin')
  })

  it('非法扩展名（.exe / .html）⇒ icon=null', () => {
    for (const name of ['assets/logo.exe', 'assets/logo.html']) {
      const result = unpackPluginTarball(
        tgzWithIcon(name, name, Buffer.from('MZ not an icon')),
      )
      expect(result.icon).toBeNull()
    }
  })

  it('扩展名为 svg ⇒ icon=null（SVG 是可执行文档，P0 无消毒器）', () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    const result = unpackPluginTarball(tgzWithIcon('assets/logo.svg', 'package/assets/logo.svg', svg))
    expect(result.icon).toBeNull()
    // 且 SVG 字节**没有**进 files（既不当 icon，也不因别的原因被提取）
    expect(pathsOf(result.files)).toEqual(['package.json'])
  })

  it('扩展名是 .png 但内容是 SVG（伪装）⇒ icon=null', () => {
    const fake = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    const result = unpackPluginTarball(tgzWithIcon('assets/logo.png', 'package/assets/logo.png', fake))
    expect(result.icon).toBeNull()
  })

  it('webp 签名相符 ⇒ icon 正常返回，ext 是对象键后缀', () => {
    const result = unpackPluginTarball(
      tgzWithIcon('assets/logo.webp', 'package/assets/logo.webp', WEBP_BYTES),
    )
    expect(result.icon?.ext).toBe('webp')
    expect(result.icon?.data.equals(WEBP_BYTES)).toBe(true)
  })

  it('icon 超过单项上限 ⇒ icon=null，不拒收', () => {
    const big = Buffer.concat([PNG_BYTES, Buffer.alloc(4096, 1)])
    const tgz = tgzWithIcon('assets/logo.png', 'package/assets/logo.png', big)
    const result = unpackPluginTarball(tgz, { limits: { maxIconBytes: 64 } })
    expect(result.icon).toBeNull()
  })

  it('顶层 `icon` 字段也能识别（两个位置都出现过在真实插件里）', () => {
    const result = unpackPluginTarball(
      buildTgz([
        {
          name: 'package/package.json',
          data: JSON.stringify({ ...MANIFEST, icon: 'assets/logo.png', corum: { plugin: { api: 1 } } }),
        },
        { name: 'package/assets/logo.png', data: PNG_BYTES },
      ]),
    )
    expect(result.icon?.ext).toBe('png')
  })

  it('icon 声明是逃逸路径 ⇒ path_traversal（这种字段只会被写成攻击形态）', () => {
    expectUnpackError(
      () => unpackPluginTarball(tgzWithIcon('../../../etc/passwd', '')),
      'path_traversal',
    )
    expectUnpackError(() => unpackPluginTarball(tgzWithIcon('/etc/shadow', '')), 'path_traversal')
  })

  it('icon 声明不是字符串（数字/对象）⇒ icon=null，不拒收', () => {
    for (const declaration of [42, { path: 'a.png' }]) {
      const result = unpackPluginTarball(tgzWithIcon(declaration, ''))
      expect(result.icon).toBeNull()
    }
  })
})

// ─────────────────────────── 不执行 / 无写盘 ───────────────────────────

describe('SEC-4 解包：服务端永不执行包内代码（F-1）', () => {
  it('带 postinstall 的恶意包：标记文件不存在、且脚本只作为字符串出现', () => {
    const marker = join(tmpdir(), `corum-sec4-marker-${randomUUID()}`)
    expect(existsSync(marker)).toBe(false)

    const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'pwned')`
    const result = unpackPluginTarball(
      buildTgz([
        {
          name: 'package/package.json',
          data: JSON.stringify({
            ...MANIFEST,
            scripts: { postinstall: 'node ./lib/postinstall.js' },
          }),
        },
        { name: 'package/lib/postinstall.js', data: script },
      ]),
    )

    // ① 行为判据：标记文件确实不存在（没跑过）
    expect(existsSync(marker)).toBe(false)
    // ② 结构判据：脚本以**字节**形式在结果里，不是被执行的
    const extracted = result.files.find((file) => file.path === 'lib/postinstall.js')
    expect(extracted?.data.toString('utf8')).toBe(script)
    // ③ 门禁判据（MK-3⑥）：解包如实报告 lifecycle 脚本，拒收由门禁做
    expect(findLifecycleScripts(result.manifest)).toEqual(['postinstall'])
  })

  it('源码里没有执行面 / 文件系统面（静态守卫：解包模块不可能写盘或执行）', () => {
    const source = readFileSync(new URL('../../src/gate/unpack.ts', import.meta.url), 'utf8')
    const forbidden: readonly (readonly [RegExp, string])[] = [
      [/from\s+['"]node:fs['"]/, "import node:fs"],
      [/from\s+['"]node:child_process['"]/, 'import node:child_process'],
      [/from\s+['"]node:vm['"]/, 'import node:vm'],
      [/\brequire\s*\(/, 'require('],
      [/\beval\s*\(/, 'eval('],
      [/\bnew\s+Function\b/, 'new Function'],
      [/\.spawn\s*\(/, '.spawn('],
      [/\.exec\s*\(/, '.exec('],
      [/mkdtemp/, 'mkdtemp'],
      [/writeFile/, 'writeFile'],
    ]
    for (const [pattern, label] of forbidden) {
      expect(pattern.test(source), `unpack.ts 不应出现 ${label}`).toBe(false)
    }
    // 唯一允许的 node 依赖是 gzip 解压
    const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1])
    expect(imports).toEqual(['node:zlib'])
  })

  it('解包全程不创建任何临时目录（进程 tmpdir 里没有本模块命名的条目）', () => {
    const before = readdirSync(tmpdir()).filter((name) => name.startsWith('corum-sec4-'))
    const result = unpackPluginTarball(buildTgz(helloFixtures()))
    expect(result.files.length).toBeGreaterThan(0)
    const after = readdirSync(tmpdir()).filter((name) => name.startsWith('corum-sec4-'))
    expect(after).toEqual(before)
  })
})

// ─────────────────────────── lifecycle 脚本助手 ───────────────────────────

describe('SEC-4：lifecycle 脚本判据（给 MK-3⑥ / 出口门 3 的唯一事实源）', () => {
  it('四个脚本键各自可识别，顺序稳定', () => {
    for (const key of LIFECYCLE_SCRIPT_KEYS) {
      expect(findLifecycleScripts({ scripts: { [key]: 'node x.js' } })).toEqual([key])
    }
  })

  it('多个同时声明 ⇒ 全部返回，且按 LIFECYCLE_SCRIPT_KEYS 的顺序', () => {
    expect(
      findLifecycleScripts({
        scripts: { prepare: 'x', postinstall: 'y', install: 'z', preinstall: 'w', build: 'ignored' },
      }),
    ).toEqual(['preinstall', 'install', 'postinstall', 'prepare'])
  })

  it('声明了但值是空串/null 也算声明（审计上必须可区分）', () => {
    expect(findLifecycleScripts({ scripts: { postinstall: '' } })).toEqual(['postinstall'])
    expect(findLifecycleScripts({ scripts: { postinstall: null } })).toEqual(['postinstall'])
  })

  it('没有 scripts / scripts 不是对象 ⇒ 空数组', () => {
    expect(findLifecycleScripts({})).toEqual([])
    expect(findLifecycleScripts({ scripts: 'nope' })).toEqual([])
    expect(findLifecycleScripts({ scripts: ['postinstall'] })).toEqual([])
  })
})