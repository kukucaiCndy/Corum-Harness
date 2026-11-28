import { gzipSync } from 'node:zlib'

/**
 * 合成插件包的 tarball 构造器（MK‑2 / MK‑3 的测试基座）。
 *
 * ## 为什么要造包而不是用磁盘 fixture
 *
 * 判据面是「服务端收到**任意字节**后怎么判」，而 fixture 目录只有那几种包、还需要随仓库
 * 一起版本化。用例要的是「同一份 manifest + 不同的一处坏味道」的组合矩阵，所以用代码造：
 * 路径是 `package/<path>`（npm 的单一包根），字节由 `node:zlib` 压成 `.tgz`。
 *
 * ## 与 `test/gate/unpack.spec.ts` 的构造器是什么关系
 *
 * 那个构造器（1005 行的 SEC‑4 用例里）刻意覆盖了 ustar 的**全部**扩展形态：GNU `'L'` 长名、
 * POSIX PAX `'x'`、符号链接、截断包、伪造校验和 …… 那是「解析器能不能被绕过」的判据面。
 * 这里只需要**合法**的普通条目，于是写一份最小的 ustar 写入器（512 块 / 八进制字段 /
 * `ustar\0` magic / 六位八进制校验和），**不复用**那份用例的内部函数：
 *  · 让 SEC‑4 的用例保持自洽（它要能独立证明解析器，不依赖别的文件的实现）；
 *  · 让这里的构造器只承诺「产出合法 tar」这一件事。
 *
 * ## 门禁干净的 manifest 是什么样
 *
 * `helloPluginManifest()` 是 MK‑3 判据的**最小通过集**（third-party 档）：
 *  · `exports` 有 `.`（指 `./lib/`）与 `./package.json`，且只用登记过的子路径；
 *  · `dsh.client` 与 `exports["./client"]` 成对（否则 B.1‑CLIENT‑PAIR）；
 *  · `scripts.build` 含 `tsc -b`，且客户端半走闭包产物 ⇒ 还要含 `tsdown`；
 *  · `corum.plugin` 声明 `api`（整数）/ `host`（合法 semver range）/ `kind`；
 *  · 没有 lifecycle 脚本（SEC‑9）、没有 `@deepseek-ai/*` 与 react 依赖（B.5 警告）。
 * 具体规则 id 由脚本判定，本文件**不写任何规则码**（同 `src/gate/verify-plugin.ts` 的纪律）。
 */

/** 一个普通文件条目（路径**相对包根**，写进 tar 时补 `package/` 前缀）。 */
export interface PackageEntry {
  /** 相对包根的路径（`lib/index.js` / `README.md` / `icon.png`）。 */
  path: string
  data: Buffer | string
}

/** 合成包的定义。 */
export interface PackageSpec {
  /** `package.json` 的内容（原样序列化；用例可故意塞坏字段）。 */
  manifest: Record<string, unknown>
  /** 额外文件（相对包根）；`package.json` / README / icon 由本构造器自己写，不要重复给。 */
  files?: readonly PackageEntry[]
  /** 包根 README.md 的文本；`null` ⇒ 不写（验「缺 README 不报错」）。 */
  readme?: string | null
  /** icon 文件（路径必须与 manifest 的 `icon` 字段一致才会被 SEC‑4 提取）。 */
  icon?: PackageEntry | null
}

/** 合成包构造的结果（tarball 字节 + 里面到底有什么，便于断言提取结果）。 */
export interface PackageBuild {
  tarball: Buffer
  /** 相对包根的文件表（**也就是 gate 会看到的目录内容**）。 */
  entries: PackageEntry[]
}

// ─────────────────────────── ustar 写入器 ───────────────────────────

const BLOCK_SIZE = 512
const TAR_ROOT = 'package'

/** 写八进制字段（`length-1` 位数字 + NUL）。 */
function writeOctal(block: Buffer, offset: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, '0')
  block.write(text.slice(-(length - 1)), offset, 'latin1')
  block[offset + length - 1] = 0
}

/** 校验和：头部自身算 0x20。 */
function checksumOf(block: Buffer): number {
  let sum = 0
  for (let index = 0; index < BLOCK_SIZE; index += 1) {
    sum += index >= 148 && index < 156 ? 0x20 : (block[index] ?? 0)
  }
  return sum
}

/** 一个文件条目的头部块（普通文件：typeflag `'0'`）。 */
function buildHeader(archivePath: string, size: number): Buffer {
  const block = Buffer.alloc(BLOCK_SIZE)
  const nameBytes = Buffer.from(archivePath, 'utf8')
  if (nameBytes.byteLength > 100) {
    throw new Error(`测试构造器只支持 ≤100 字节的路径（收到 ${archivePath}）`)
  }
  nameBytes.copy(block, 0)
  writeOctal(block, 100, 8, 0o644)
  writeOctal(block, 108, 8, 0)
  writeOctal(block, 116, 8, 0)
  writeOctal(block, 124, 12, size)
  writeOctal(block, 136, 12, 0)
  block.write('0', 156, 1, 'latin1')
  block.write('ustar\0', 257, 6, 'latin1')
  block.write('00', 263, 2, 'latin1')
  block.fill(0x20, 148, 156)
  block.write(checksumOf(block).toString(8).padStart(6, '0'), 148, 'latin1')
  block[154] = 0
  block[155] = 0x20
  return block
}

/** 裸 tar（结尾两个零块）。 */
function buildTar(entries: readonly PackageEntry[]): Buffer {
  const chunks: Buffer[] = []
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8')
    chunks.push(buildHeader(`${TAR_ROOT}/${entry.path}`, data.byteLength))
    if (data.byteLength > 0) {
      chunks.push(data)
      const padding = (BLOCK_SIZE - (data.byteLength % BLOCK_SIZE)) % BLOCK_SIZE
      if (padding > 0) chunks.push(Buffer.alloc(padding))
    }
  }
  chunks.push(Buffer.alloc(BLOCK_SIZE * 2))
  return Buffer.concat(chunks)
}

/**
 * 造一个插件 tarball。
 *
 * `package.json` 永远被写（内容 = `spec.manifest` 的 JSON），README/icon 按 `spec` 决定。
 * 条目顺序固定（manifest → README → icon → files）⇒ 同一份 spec 的字节**完全可复现**，
 * 于是「服务端复算的哈希」在用例里可以独立算一遍做等值断言。
 */
export function buildPluginTarball(spec: PackageSpec): PackageBuild {
  const entries: PackageEntry[] = [
    { path: 'package.json', data: `${JSON.stringify(spec.manifest, null, 2)}\n` },
  ]
  if (spec.readme !== null && spec.readme !== undefined) {
    entries.push({ path: 'README.md', data: spec.readme })
  }
  if (spec.icon !== null && spec.icon !== undefined) entries.push(spec.icon)
  for (const file of spec.files ?? []) entries.push(file)
  return { tarball: gzipSync(buildTar(entries)), entries }
}

// ─────────────────────────── 现成的包 ───────────────────────────

/** `hello-plugin` 形态的 manifest（MK‑3 第三档的最小通过集，见文件头）。 */
export function helloPluginManifest(
  name: string,
  version: string,
): Record<string, unknown> {
  return {
    name,
    version,
    description: '合成的最小第三方插件包（MK‑2/MK‑3 用例基座）',
    displayName: 'Hello Plugin',
    license: 'Apache-2.0',
    type: 'module',
    exports: {
      '.': './lib/index.js',
      './client': './lib/client.js',
      './package.json': './package.json',
    },
    dsh: {
      client: { platform: 'web' },
      bundle: { patch: 'cordis.patch.yml' },
    },
    corum: {
      plugin: { api: 1, host: '>=0.1.0 <1.0.0', kind: 'bundle' },
    },
    files: ['lib', 'README.md'],
    scripts: { build: 'tsc -b && tsdown' },
  }
}

/** 一组 PNG 魔术字节 + 可辨认负载（≥12 字节，SEC‑4 的 icon 判定按签名）。 */
export function pngBytes(tag: string): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(`corum-plugin-icon-${tag}`, 'utf8'),
    Buffer.alloc(32, 0x02),
  ])
}

/** `hello-plugin` 形态的完整合成包（带 lib 产物、README、合法 icon）。 */
export function buildHelloPlugin(options: {
  name: string
  version: string
  /** 覆盖 manifest 的局部（用例造坏包用）。 */
  manifestPatch?: Record<string, unknown>
  /** 是否带 README（默认带）。 */
  withReadme?: boolean
  /** 是否带 icon（默认带；路径写进 manifest 的 `icon` 字段）。 */
  withIcon?: boolean
}): PackageBuild {
  const manifest: Record<string, unknown> = {
    ...helloPluginManifest(options.name, options.version),
    ...(options.withIcon === false ? {} : { icon: 'icon.png' }),
    ...(options.manifestPatch ?? {}),
  }
  return buildPluginTarball({
    manifest,
    readme: options.withReadme === false ? null : '# Hello Plugin\n\n合成包的 README。\n',
    icon:
      options.withIcon === false
        ? null
        : { path: 'icon.png', data: pngBytes(`${options.name}-${options.version}`) },
    files: [
      { path: 'lib/index.js', data: 'export const hello = (): string => "hello"\n' },
      // client 半必须是宿主可装载的模块形态（门禁 `C.2-CLIENT-NOT-MODULE-LOADER`）：
      // 这里照抄真实构建产物的形态（`window.__ModuleLoader__.load({ id, factory })`），
      // 不要图省事写成裸 ESM —— 裸 ESM 的包在真机上会让整个应用打不开，门禁会（正确地）拒收它。
      {
        path: 'lib/client.js',
        data: 'window.__ModuleLoader__.load({\n\tid: "hello-plugin",\n\tfactory: () => ({ mount: () => "client" })\n})\n',
      },
      // patch 必须是**挂载行**（`insert:`，不带 id ⇒ 追加到组件树根）：门禁
      // `C.1-BUNDLE-PATCH-NO-INSERT` 要的正是这一条。原先写 `- id: hello-plugin`
      // （只有 id 定向覆盖、没有 insert）——那是**幽灵安装**形态：装得上但永不进
      // composition，用户看不到也卸不掉（staging 实测，证据
      // `docs/user-management/server/EVIDENCE/bundle-patch-privilege.md`），所以门禁
      // 现在（正确地）拒收它。
      { path: 'cordis.patch.yml', data: `- insert:\n    - id: hello-plugin\n      name: '${options.name}'\n` },
    ],
  })
}