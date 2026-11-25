import { randomBytes } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join as joinPath, relative, sep, win32 } from 'node:path'
import { Readable } from 'node:stream'

import {
  DeleteBucketCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { PKG_ROOT, loadConfig, loadEnvFiles } from '../src/config.js'
import type { AppConfig, S3Config } from '../src/config.js'
import {
  LocalStorage,
  type ObjectStorage,
  PLUGIN_OBJECT_PREFIX,
  S3Storage,
  StorageKeyError,
  StorageObjectNotFoundError,
  assertObjectKey,
  createStorage,
  objectKeyToLocalPath,
  objectKeyToSegments,
  pluginIconKey,
  pluginReadmeKey,
  pluginTarballKey,
  resolveLocalStorageRoot,
} from '../src/storage/index.js'

/**
 * BE-5 的对象存储测试（本文件是 storage 的专属用例；测试台 helpers 由测试 worker 提供，
 * 这里刻意**自包含**，只依赖 `src/**` 与 node 内建）。
 *
 * 三层：
 *  ① **键规则**（纯函数）：§6.6 的键形状被接受；绝对路径 / `..` / 反斜杠 / NUL / 空段 /
 *     win32 非法字符被 `StorageKeyError` 拒。
 *  ② **win32 判据**（纯函数 + `path.win32`）：**不 mock `process.platform`** —— 那样
 *     `node:path` 仍是宿主平台实现，断言的是假象。这里把 `path.win32` 注入纯函数，
 *     直接断言「键仍是 `/`、文件系统路径是 `\`、且不逃出根目录」。
 *  ③ **两驱动同一组契约用例**：`local`（tmp 目录）与 `s3`（真 MinIO）跑**同一组**
 *     put/get/getStream/head/delete，用例体只写一次（`defineObjectStorageContract`）。
 *     MinIO 不可达时整组**显式 skip**（不是静默通过）。
 */

// ───────────────────────── 环境（MinIO）探测 ─────────────────────────

/** 读 `.env.local`/`.env` 并按指定驱动解析配置；缺键或不合法返回 `null`（由用例 skip）。 */
function tryLoadConfig(driver: 'local' | 's3'): AppConfig | null {
  try {
    loadEnvFiles()
    return loadConfig({ ...process.env, STORAGE_DRIVER: driver })
  } catch {
    return null
  }
}

/** 端点 TCP 探活（1s 超时）——只看端口有没有人听，不消耗凭据。 */
function probeTcp(url: string, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const parsed = new URL(url)
    const socket = connect({
      host: parsed.hostname,
      port: Number(parsed.port === '' ? 80 : parsed.port),
    })
    let settled = false
    const done = (value: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolvePromise(value)
    }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.setTimeout(timeoutMs, () => done(false))
  })
}

const s3ConfigSource = tryLoadConfig('s3')
const s3Reachable =
  s3ConfigSource !== null &&
  s3ConfigSource.storage.s3 !== null &&
  (await probeTcp(s3ConfigSource.storage.s3.endpoint))
const s3SkipReason =
  s3ConfigSource === null
    ? '未配置 S3（.env.local 缺键或 S3 凭据缺失）'
    : s3ConfigSource.storage.s3 === null
      ? 'STORAGE_DRIVER=s3 解析不出 S3 段'
      : `MinIO 端点 ${s3ConfigSource.storage.s3.endpoint} 不可达`

// ───────────────────────── ① 键规则 ─────────────────────────

describe('对象键规则（BE-5④ / data-model §6.6）', () => {
  it('§6.6 的键形状：tarball / README / icon 都是 `/` 分隔的 `plugins/<id>/<ver>/…`', () => {
    expect(pluginTarballKey('p-1', '1.2.3', 'hello-plugin')).toBe(
      'plugins/p-1/1.2.3/hello-plugin-1.2.3.tgz',
    )
    expect(pluginReadmeKey('p-1', '1.2.3')).toBe('plugins/p-1/1.2.3/README.md')
    expect(pluginIconKey('p-1', '1.2.3', 'png')).toBe('plugins/p-1/1.2.3/icon.png')
    expect(PLUGIN_OBJECT_PREFIX).toBe('plugins')
  })

  it('scope 名里的 `/` 被编码，键的层级不被打散', () => {
    const key = pluginTarballKey('p-1', '1.2.3', '@corum/hello')
    expect(key.split('/')).toHaveLength(4)
    expect(objectKeyToSegments(key)).toEqual(['plugins', 'p-1', '1.2.3', '@corum%2Fhello-1.2.3.tgz'])
  })

  it('合法键 → 段数组（不含任何分隔符）', () => {
    expect(objectKeyToSegments('plugins/a/1.0.0/x.tgz')).toEqual(['plugins', 'a', '1.0.0', 'x.tgz'])
    expect(objectKeyToSegments('a')).toEqual(['a'])
    expect(objectKeyToSegments('a.b-c_d/e%2Ff')).toEqual(['a.b-c_d', 'e%2Ff'])
  })

  it.each([
    ['空键', ''],
    ['绝对路径（`/` 开头）', '/etc/passwd'],
    ['`..` 段（路径逃逸）', 'plugins/../../etc/passwd'],
    ['`..` 段（中间）', 'plugins/x/../../y'],
    ['`.` 段', 'plugins/./x'],
    ['反斜杠（键必须 `/` 分隔）', 'plugins\\x.tgz'],
    ['win32 绝对路径（盘符）', 'C:/temp/x.tgz'],
    ['反斜杠绝对路径', '..\\..\\windows\\system32'],
    ['NUL 字符', 'plugins/a\0b'],
    ['空段（`//`）', 'plugins//x.tgz'],
    ['空段（结尾 `/`）', 'plugins/x/'],
    ['win32 非法字符 `:`', 'plugins/a:b.tgz'],
    ['win32 非法字符 `*`（同时是 glob）', 'plugins/a*.tgz'],
    ['win32 非法字符 `?`', 'plugins/a?.tgz'],
    ['控制字符', 'plugins/a\u0001b.tgz'],
    ['段尾 `.`（Windows 会吃掉）', 'plugins/x./y.tgz'],
    ['段尾空格（Windows 会吃掉）', 'plugins/x /y.tgz'],
    ['超长键（>1024）', `${'a/'.repeat(520)}x`],
  ])('拒绝 %s', (_label, key) => {
    expect(() => objectKeyToSegments(key)).toThrow(StorageKeyError)
    expect(() => assertObjectKey(key)).toThrow(StorageKeyError)
  })

  it('拒绝时抛的是带 code/key/reason 的 StorageKeyError（HTTP 层可映射 400）', () => {
    try {
      assertObjectKey('../etc/passwd')
      throw new Error('应当抛错')
    } catch (error) {
      expect(error).toBeInstanceOf(StorageKeyError)
      const typed = error as StorageKeyError
      expect(typed.code).toBe('STORAGE_INVALID_KEY')
      expect(typed.key).toBe('../etc/passwd')
      expect(typed.reason).toContain('..')
    }
  })

  it('校验是纯函数：不做「清洗后继续」（非法键一律拒，不静默改写）', () => {
    expect(() => assertObjectKey('plugins/../x')).toThrow(StorageKeyError)
    // 合法键原样返回（大小写/百分号编码都不动）
    expect(assertObjectKey('plugins/A/1.0.0/x%2Fy.tgz')).toBe('plugins/A/1.0.0/x%2Fy.tgz')
  })
})

// ───────────────────────── ② win32 判据（path.win32 纯函数） ─────────────────────────

describe('win32 落盘路径（path.win32 纯函数；不 mock process.platform）', () => {
  const WIN_ROOT = 'C:\\srv\\corum\\var\\storage'
  const KEY = 'plugins/p-1/1.2.3/hello-plugin-1.2.3.tgz'

  it('同一键：键仍是 `/` 分隔，文件系统路径是 `\\` 分隔', () => {
    const target = objectKeyToLocalPath(WIN_ROOT, KEY, win32)
    expect(target).toBe('C:\\srv\\corum\\var\\storage\\plugins\\p-1\\1.2.3\\hello-plugin-1.2.3.tgz')
    expect(target).toContain(win32.sep)
    expect(target.split(win32.sep)).toEqual([
      'C:',
      'srv',
      'corum',
      'var',
      'storage',
      'plugins',
      'p-1',
      '1.2.3',
      'hello-plugin-1.2.3.tgz',
    ])
    // 键本身没有被改写成 `\`
    expect(KEY.includes('/')).toBe(true)
    expect(KEY.includes('\\')).toBe(false)
  })

  it('win32 下路径不逃出根目录（含大小写不敏感的包含判定）', () => {
    const target = objectKeyToLocalPath(WIN_ROOT, KEY, win32)
    expect(win32.resolve(target).toLowerCase().startsWith(win32.resolve(WIN_ROOT).toLowerCase() + '\\')).toBe(true)
    // 根目录大小写不同也算同一目录（Windows 路径大小写不敏感）
    expect(() => objectKeyToLocalPath('c:\\SRV\\corum\\var\\storage', KEY, win32)).not.toThrow()
  })

  it('win32 下反斜杠/绝对路径/逃逸段在拼路径之前就被拒', () => {
    expect(() => objectKeyToLocalPath(WIN_ROOT, 'plugins\\..\\..\\evil', win32)).toThrow(StorageKeyError)
    expect(() => objectKeyToLocalPath(WIN_ROOT, '\\\\server\\share\\x', win32)).toThrow(StorageKeyError)
    expect(() => objectKeyToLocalPath(WIN_ROOT, 'D:\\x', win32)).toThrow(StorageKeyError)
    expect(() => objectKeyToLocalPath(WIN_ROOT, '../evil', win32)).toThrow(StorageKeyError)
    // win32 非法字符的段在解析前被拒（否则 Windows 上会静默换名）
    expect(() => objectKeyToLocalPath(WIN_ROOT, 'plugins/a?b.tgz', win32)).toThrow(StorageKeyError)
  })

  it('宿主平台实现（默认 path）也满足同一判据：分隔符来自运行期 path，不是硬编码', () => {
    const runtimeTarget = objectKeyToLocalPath(tmpdir(), KEY)
    expect(runtimeTarget).toBe(joinPath(tmpdir(), 'plugins', 'p-1', '1.2.3', 'hello-plugin-1.2.3.tgz'))
    expect(runtimeTarget.startsWith(tmpdir() + sep)).toBe(true)
    if (sep === '\\') {
      expect(runtimeTarget).toContain('\\')
    } else {
      expect(runtimeTarget).not.toContain('\\')
    }
  })

  it('存储根由 config 决定；相对根（默认 var/storage）按包根解析', () => {
    expect(resolveLocalStorageRoot('var/storage')).toBe(joinPath(PKG_ROOT, 'var', 'storage'))
    const absolute = joinPath(tmpdir(), 'abs-root')
    expect(resolveLocalStorageRoot(absolute)).toBe(absolute)
    expect(isAbsolute(resolveLocalStorageRoot('var/storage'))).toBe(true)
  })
})

// ───────────────────────── ③ 两驱动同一组契约用例 ─────────────────────────

/** 契约用例的公共形状：每个驱动一个实例 + 收尾清理。 */
interface DriverHarness {
  storage: ObjectStorage
  /** 本轮用例专属的键前缀（两驱动都用 `/`）。 */
  prefix: string
  cleanup: () => Promise<void>
}

/**
 * **同一组** put/get/getStream/head/delete 用例，对传入的驱动逐一执行
 * （local 与 s3 只差 `makeHarness`，用例体一字不改）。
 */
function defineObjectStorageContract(label: string, makeHarness: () => Promise<DriverHarness>): void {
  describe(`${label} 驱动：对象存储契约`, () => {
    let harness: DriverHarness
    let seq = 0
    const key = (name: string): string => `${harness.prefix}/${name}`

    beforeAll(async () => {
      harness = await makeHarness()
    })

    afterAll(async () => {
      await harness?.cleanup()
    })

    it('put → get → head：字节一致、元数据 size 正确', async () => {
      const payload = Buffer.from('hello corum-cloud storage\n')
      const objectKey = key(`roundtrip-${(seq += 1)}.txt`)

      const putMeta = await harness.storage.put(objectKey, payload, {
        contentType: 'text/plain',
      })
      expect(putMeta.key).toBe(objectKey)
      expect(putMeta.size).toBe(payload.byteLength)

      const got = await harness.storage.get(objectKey)
      expect(got.metadata.key).toBe(objectKey)
      expect(got.metadata.size).toBe(payload.byteLength)
      expect(got.body.equals(payload)).toBe(true)

      const head = await harness.storage.head(objectKey)
      expect(head).not.toBeNull()
      expect(head?.size).toBe(payload.byteLength)
      expect(head?.lastModified).toBeInstanceOf(Date)
    })

    it('二进制对象（256 KiB 随机字节）逐字节一致', async () => {
      const payload = randomBytes(256 * 1024)
      const objectKey = key(`binary-${(seq += 1)}.bin`)
      await harness.storage.put(objectKey, payload)
      const got = await harness.storage.get(objectKey)
      expect(got.body.byteLength).toBe(payload.byteLength)
      expect(got.body.equals(payload)).toBe(true)
    })

    it('getStream 读出的字节与 get 相同（tarball 下载路径）', async () => {
      const payload = randomBytes(64 * 1024)
      const objectKey = key(`stream-${(seq += 1)}.tgz`)
      await harness.storage.put(objectKey, payload)

      const streamed = await harness.storage.getStream(objectKey)
      expect(streamed.metadata.size).toBe(payload.byteLength)
      const chunks: Buffer[] = []
      for await (const chunk of streamed.body) chunks.push(Buffer.from(chunk as Uint8Array))
      expect(Buffer.concat(chunks).equals(payload)).toBe(true)
    })

    it('getStream 支持 Range（MK-5⑦：越界不崩、字节正确）', async () => {
      const payload = Buffer.from('0123456789abcdef')
      const objectKey = key(`range-${(seq += 1)}.txt`)
      await harness.storage.put(objectKey, payload)

      const sliced = await harness.storage.getStream(objectKey, { range: { start: 4, end: 7 } })
      const chunks: Buffer[] = []
      for await (const chunk of sliced.body) chunks.push(Buffer.from(chunk as Uint8Array))
      expect(Buffer.concat(chunks).toString()).toBe('4567')

      // 越界：起点超过末尾 —— 不许抛，读空即可
      const beyond = await harness.storage.getStream(objectKey, { range: { start: 9999 } })
      const beyondChunks: Buffer[] = []
      for await (const chunk of beyond.body) beyondChunks.push(Buffer.from(chunk as Uint8Array))
      expect(Buffer.concat(beyondChunks).byteLength).toBeLessThanOrEqual(1)
    })

    it('流式上传（Readable）与 Buffer 上传等价', async () => {
      const payload = randomBytes(32 * 1024)
      const objectKey = key(`stream-put-${(seq += 1)}.bin`)
      await harness.storage.put(objectKey, Readable.from([payload.subarray(0, 1000), payload.subarray(1000)]))
      const got = await harness.storage.get(objectKey)
      expect(got.metadata.size).toBe(payload.byteLength)
      expect(got.body.equals(payload)).toBe(true)
    })

    it('覆盖写：同键再 put，读到的是新字节、size 跟着变', async () => {
      const objectKey = key(`overwrite-${(seq += 1)}.txt`)
      await harness.storage.put(objectKey, Buffer.from('short'))
      await harness.storage.put(objectKey, Buffer.from('a much longer payload'))
      const got = await harness.storage.get(objectKey)
      expect(got.body.toString()).toBe('a much longer payload')
      expect((await harness.storage.head(objectKey))?.size).toBe('a much longer payload'.length)
    })

    it('head 缺对象 ⇒ null；get 缺对象 ⇒ StorageObjectNotFoundError', async () => {
      const objectKey = key(`missing-${(seq += 1)}.txt`)
      expect(await harness.storage.head(objectKey)).toBeNull()
      await expect(harness.storage.get(objectKey)).rejects.toBeInstanceOf(StorageObjectNotFoundError)
      await expect(harness.storage.getStream(objectKey)).rejects.toBeInstanceOf(
        StorageObjectNotFoundError,
      )
    })

    it('delete：第一次 true、再删 false（幂等），删后 head 为 null、get 抛错', async () => {
      const objectKey = key(`delete-${(seq += 1)}.txt`)
      await harness.storage.put(objectKey, Buffer.from('bye'))
      expect(await harness.storage.delete(objectKey)).toBe(true)
      expect(await harness.storage.head(objectKey)).toBeNull()
      expect(await harness.storage.delete(objectKey)).toBe(false)
      await expect(harness.storage.get(objectKey)).rejects.toBeInstanceOf(StorageObjectNotFoundError)
    })

    it('深层嵌套键自动成型（a/b/c/d.txt）', async () => {
      const objectKey = key(`deep/a/b/c/${(seq += 1)}.txt`)
      await harness.storage.put(objectKey, Buffer.from('deep'))
      const got = await harness.storage.get(objectKey)
      expect(got.body.toString()).toBe('deep')
      expect(await harness.storage.head(objectKey)).not.toBeNull()
    })

    it('驱动层自己拒绝非法键（不依赖调用方先校验）', async () => {
      for (const bad of ['../escape.txt', '/absolute.txt', 'a\\b.txt', 'a//b.txt', 'a\0b.txt']) {
        await expect(harness.storage.put(bad, Buffer.from('x'))).rejects.toBeInstanceOf(StorageKeyError)
        await expect(harness.storage.get(bad)).rejects.toBeInstanceOf(StorageKeyError)
        await expect(harness.storage.head(bad)).rejects.toBeInstanceOf(StorageKeyError)
        await expect(harness.storage.delete(bad)).rejects.toBeInstanceOf(StorageKeyError)
      }
    })

    it('contentType 语义：s3 保留，local 恒为 null（接口已写明的差异，不是意外）', async () => {
      const objectKey = key(`ctype-${(seq += 1)}.md`)
      await harness.storage.put(objectKey, Buffer.from('# hi'), { contentType: 'text/markdown' })
      const head = await harness.storage.head(objectKey)
      if (harness.storage.driver === 's3') {
        expect(head?.contentType).toBe('text/markdown')
        expect(head?.etag).toMatch(/^[0-9a-f]{32}-?\d*$/i)
      } else {
        expect(head?.contentType).toBeNull()
        expect(head?.etag).toBeNull()
      }
    })
  })
}

// ── local 驱动：临时根目录，用完删干净 ──

let localRoot = ''
defineObjectStorageContract('local', async () => {
  localRoot = await mkdtemp(joinPath(tmpdir(), 'corum-cloud-storage-local-'))
  const storage = new LocalStorage(localRoot)
  await storage.ensureReady()
  return {
    storage,
    prefix: 'plugins',
    cleanup: async () => {
      await storage.close()
      await rm(localRoot, { recursive: true, force: true })
    },
  }
})

// ── local 驱动专属：落盘位置与 BE-5① 的「var/storage/plugins/…」一致 ──

describe('local 驱动：落盘结构', () => {
  const root = joinPath(tmpdir(), 'corum-cloud-storage-shape')
  const storage = new LocalStorage(root)

  beforeAll(async () => {
    await rm(root, { recursive: true, force: true })
    await storage.ensureReady()
  })

  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('键 plugins/<id>/<ver>/<name>-<ver>.tgz 落成同层级的文件（BE-5①）', async () => {
    const key = pluginTarballKey('p-9', '0.1.0', 'hello-plugin')
    await storage.put(key, Buffer.from('tarball-bytes'))
    const onDisk = joinPath(root, 'plugins', 'p-9', '0.1.0', 'hello-plugin-0.1.0.tgz')
    expect(existsSync(onDisk)).toBe(true)
    // 目录里只有对象本身，没有 sidecar 元数据文件（MK-2 的 `ls` 行数判据）
    expect(await readdir(joinPath(root, 'plugins', 'p-9', '0.1.0'))).toEqual([
      'hello-plugin-0.1.0.tgz',
    ])
  })

  it('键的 `/` 与文件系统的段一一对应（落盘用平台分隔符，不做字符串拼接）', async () => {
    const key = 'plugins/p-9/0.1.0/README.md'
    await storage.put(key, Buffer.from('# readme'))
    const onDisk = joinPath(root, ...key.split('/'))
    expect(existsSync(onDisk)).toBe(true)
    // 磁盘上「一个键段 = 一个路径段」；段内不含任何分隔符
    const segmentsOnDisk = relative(root, onDisk).split(sep)
    expect(segmentsOnDisk).toEqual(key.split('/'))
    for (const segment of segmentsOnDisk) expect(segment).not.toMatch(/[/\\]/)
  })

  it('原子落盘：写失败不留半截正式对象、也不留临时文件', async () => {
    const key = 'plugins/p-9/0.1.0/broken.tgz'
    const exploding = Readable.from(
      (async function* boom(): AsyncGenerator<Buffer> {
        yield Buffer.from('partial')
        throw new Error('body stream exploded')
      })(),
    )
    await expect(storage.put(key, exploding)).rejects.toThrow('body stream exploded')
    await expect(storage.head(key)).resolves.toBeNull()
    const leftovers = await readdir(joinPath(root, 'plugins', 'p-9', '0.1.0'))
    expect(leftovers.some((name) => name.includes('broken.tgz.tmp'))).toBe(false)
  })

  it('路径逃逸被拒：根目录外没有文件被创建（`..`/绝对路径两种形态）', async () => {
    const escapeTarget = joinPath(root, '..', 'escaped.txt')
    await expect(storage.put('../escaped.txt', Buffer.from('x'))).rejects.toBeInstanceOf(
      StorageKeyError,
    )
    await expect(storage.put(escapeTarget, Buffer.from('x'))).rejects.toBeInstanceOf(
      StorageKeyError,
    )
    expect(existsSync(escapeTarget)).toBe(false)
  })
})

// ── s3 驱动：真 MinIO，专用桶，结束时清空并删桶 ──

/** 用完即弃的 S3 客户端（清理用；不参与被测逻辑）。 */
function rawClient(config: S3Config): S3Client {
  return new S3Client({
    region: config.region,
    endpoint: config.endpoint,
    forcePathStyle: config.forcePathStyle,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
  })
}

/** 清空并删桶（幂等：桶/对象都不在也算成功）。 */
async function purgeBucket(config: S3Config, bucket: string): Promise<void> {
  const client = rawClient(config)
  try {
    let token: string | undefined
    do {
      const listed = await client.send(
        new ListObjectsV2Command({ Bucket: bucket, ...(token === undefined ? {} : { ContinuationToken: token }) }),
      )
      const objects = (listed.Contents ?? [])
        .map((entry) => entry.Key)
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => ({ Key: entry }))
      if (objects.length > 0) {
        await client.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects } }))
      }
      token = listed.IsTruncated === true ? listed.NextContinuationToken : undefined
    } while (token !== undefined)
    await client.send(new DeleteBucketCommand({ Bucket: bucket })).catch((error: unknown) => {
      if (!isS3NotFound(error)) throw error
    })
  } catch (error) {
    if (!isS3NotFound(error)) throw error
  } finally {
    client.destroy()
  }
}

/** S3 的 404（桶/对象都不在）——清理时视为成功。 */
function isS3NotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const typed = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } }
  return (
    typed.name === 'NoSuchBucket' ||
    typed.name === 'NotFound' ||
    typed.$metadata?.httpStatusCode === 404
  )
}


describe.skipIf(!s3Reachable)(`s3 驱动（MinIO：${s3ConfigSource?.storage.s3?.endpoint ?? 'n/a'}）`, () => {
  // 专用测试桶（名字带随机后缀，避免与 dev 桶/并发跑冲突）
  const bucket = `corum-cloud-test-storage-${randomBytes(3).toString('hex')}`
  /** 桶名在收集期就确定；配置在用例真正跑时才解析（skip 时不会走到这里）。 */
  const resolveS3Config = (): S3Config => {
    const base = s3ConfigSource?.storage.s3
    if (base === null || base === undefined) throw new Error('S3 配置缺失（本组应已 skip）')
    return { ...base, bucket }
  }

  defineObjectStorageContract('s3', async () => {
    const s3Config = resolveS3Config()
    const storage = new S3Storage(s3Config)
    await storage.ensureReady()
    return {
      storage,
      prefix: `__be5-test__/${randomBytes(4).toString('hex')}`,
      cleanup: async () => {
        try {
          await purgeBucket(s3Config, bucket)
        } finally {
          await storage.close()
        }
      },
    }
  })

  it('ensureReady 幂等：桶已存在时再调不抛（专用测试桶名带随机后缀）', async () => {
    const s3Config = resolveS3Config()
    const storage = new S3Storage(s3Config)
    await storage.ensureReady()
    await storage.ensureReady() // 第二次不该抛
    expect(storage.bucket).toBe(bucket)
    // 本用例自己建、自己拆（这条用例排在契约 cleanup 之后，别留残留桶）
    await purgeBucket(s3Config, bucket)
    await storage.close()
  })
})

if (!s3Reachable) {
  // 显式记账：不是「静默通过」，而是这一组**没跑**
  describe('s3 驱动契约（未执行）', () => {
    it.skip(`skip 原因：${s3SkipReason}`, () => {
      /* 无 MinIO 可达时不假装通过 */
    })
  })
}

// ───────────────────────── 工厂与配置接线 ─────────────────────────

const localConfigSource = tryLoadConfig('local')

describe.skipIf(localConfigSource === null)('createStorage：驱动由 config 决定', () => {
  it('STORAGE_DRIVER=local ⇒ LocalStorage，根目录取自 STORAGE_LOCAL_ROOT', () => {
    const root = joinPath(tmpdir(), 'corum-cloud-storage-factory')
    const config = {
      ...(localConfigSource as AppConfig),
      storage: {
        driver: 'local' as const,
        localRoot: root,
        s3: null,
      },
    }
    const storage = createStorage(config)
    expect(storage.driver).toBe('local')
    expect(storage).toBeInstanceOf(LocalStorage)
    expect((storage as LocalStorage).root).toBe(root)
  })

  it('相对根（默认 var/storage）落成 <包根>/var/storage', () => {
    const config = {
      ...(localConfigSource as AppConfig),
      storage: { driver: 'local' as const, localRoot: 'var/storage', s3: null },
    }
    const storage = createStorage(config) as LocalStorage
    expect(storage.root).toBe(joinPath(PKG_ROOT, 'var', 'storage'))
  })

  it('STORAGE_DRIVER=s3 ⇒ S3Storage（同接口、桶名来自配置）', () => {
    const s3: S3Config = {
      endpoint: 'http://127.0.0.1:9000',
      region: 'us-east-1',
      bucket: 'corum-plugins-local',
      accessKeyId: 'test-key',
      secretAccessKey: 'test-secret',
      forcePathStyle: true,
    }
    const config = {
      ...(localConfigSource as AppConfig),
      storage: { driver: 's3' as const, localRoot: 'var/storage', s3 },
    }
    const storage = createStorage(config)
    expect(storage.driver).toBe('s3')
    expect(storage).toBeInstanceOf(S3Storage)
    expect((storage as S3Storage).bucket).toBe('corum-plugins-local')
  })

  it('两驱动对「合法键」只有一个答案（同键可平移到同一实现）', () => {
    const key = pluginTarballKey('p-1', '1.0.0', 'hello-plugin')
    expect(objectKeyToSegments(key)).toEqual(key.split('/'))
    expect(objectKeyToLocalPath('D:\\srv\\storage', key, win32)).toBe(
      'D:\\srv\\storage\\plugins\\p-1\\1.0.0\\hello-plugin-1.0.0.tgz',
    )
  })
})