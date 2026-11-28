import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createDb } from '../../src/db/client.js'
import {
  probeStorage,
  READINESS_PROBE_BODY,
  READINESS_PROBE_KEY,
} from '../../src/http/ready.js'
import { LocalStorage, type ObjectStorage } from '../../src/storage/index.js'
import { createTestApp, useTestApp, type TestApp } from '../helpers/app.js'
import { TEST_READINESS_CONFIG_WITH_CACHE } from '../helpers/config.js'
import { useTestDatabase } from '../helpers/db.js'

/**
 * OPS‑2①：`/readyz`（就绪探针）。
 *
 * 判据（`steps/step-09-ops-and-docs.md` OPS‑2①）：
 * **停 DB ⇒ `/readyz` 非 200 而 `/healthz` 仍 200**。healthz 的形状**冻结**，一条都不许动。
 *
 * ## 存储那条判据为什么是「写」而不是 `head()`
 *
 * 旧实现只对一枚永不存在的键 `head()`（语义：`null` ⇒ 存储可达），它验的是**读可达**。
 * 磁盘写满 / 存储被挂成只读 / 权限降级成只读时，`head` 照样返回 `null` ⇒ `/readyz` 200，
 * 而**每次上传都会 500**。发布门（`deploy_release` / `scripts/rollback.sh`）等的正是
 * readyz 绿 ⇒ 「readyz 假绿」会让部署/回滚报告成功而服务实际上传不了。
 *
 * 所以探针必须**真往返**：`put` 一个 4 字节探针对象 → `delete` 掉。用例 ④ 就是那条
 * **旧实现会给 200、新实现必须给 503** 的判据（`put` 抛错、`head` 正常 = 只读存储）。
 *
 * ## 三条用例怎么证明「停 DB」而不真的停掉共享测试库
 *
 * 共享测试库是这一轮所有用例的底座，绝不能停。所以「DB 停掉」用一个**指向不可达端口**的
 * 真连接池来造（`127.0.0.1:1` ⇒ ECONNREFUSED）：对 `/readyz` 而言它与「DB 挂了」不可区分
 * （`SELECT 1` 那一层拿不到连接），而它不影响任何别的用例。存储同理：一个 `put()` 抛错的
 * 真 `ObjectStorage` 实现（不是 `Object.create(storage)` —— `LocalStorage` 的私有字段有
 * 品牌校验，借壳对象会在 `#resolve` 处抛 TypeError，测出来的红是假的）。
 *
 * ## 缓存
 *
 * 生产里存储探针的成功结果按 `readiness.probeCacheMs` 缓存（写放大控制，见 ready.ts 文件头⑤）。
 * 测试的缺省配置是 **`0`（关闭）**（`test/helpers/config.ts` 的 `TEST_READINESS_CONFIG`）：
 * 开着它，「上一个用例存储是好的」会把「这个用例存储只读」掩盖成 200 —— 那正是本文件要验的
 * 判据。缓存本身的行为在用例 ⑥/⑦ 用注入的时钟单独验。
 *
 * ## 与既有的 `/healthz` 用例的分工
 *
 * `/healthz` 的四字段形状由 `test/http.spec.ts` / `test/base.spec.ts` 负责（**冻结**）。
 * 本文件只在每个用例里顺带断言「DB 挂了时 healthz 仍然 200」，**不重复**形状断言。
 */

/** 一个最小 `ObjectStorage` 桩：`put` 的成败按 `mode` 决定，并记下调用次数/键。 */
interface StorageStub {
  readonly storage: ObjectStorage
  putKeys: string[]
  deleteKeys: string[]
  /** 切「存储坏了」（只读 / 写满 / 不可达都由 `put` 抛错表达）。 */
  setMode(mode: 'writable' | 'read-only'): void
}

function createStorageStub(initialMode: 'writable' | 'read-only'): StorageStub {
  let mode = initialMode
  const stub: StorageStub = {
    putKeys: [],
    deleteKeys: [],
    setMode: (next) => {
      mode = next
    },
    storage: {
      driver: 'local',
      ensureReady: async () => undefined,
      put: async (key: string, body: unknown) => {
        stub.putKeys.push(key)
        if (mode === 'read-only') {
          // 磁盘写满 / 只读挂载 / 权限只读在驱动层都是同一个形态：写抛错
          throw new Error('EROFS: read-only file system (test double)')
        }
        // 探针只写 4 字节；断言负载没被写大（写放大控制的前提）
        expect(Buffer.isBuffer(body)).toBe(true)
        expect((body as Buffer).byteLength).toBe(READINESS_PROBE_BODY.byteLength)
        return {
          key,
          size: READINESS_PROBE_BODY.byteLength,
          contentType: null,
          etag: null,
          lastModified: null,
          metadata: {},
        }
      },
      get: async () => {
        throw new Error('未使用：探针不读对象体')
      },
      getStream: async () => {
        throw new Error('未使用：探针不读对象体')
      },
      /**
       * **`head` 恒正常**（返回 `null`）—— 正是旧实现的判据：只读存储下它照样「可达」。
       * 用例 ④ 用这一点证明「旧实现 200 / 新实现 503」。
       */
      head: async () => null,
      delete: async (key: string) => {
        stub.deleteKeys.push(key)
        return true
      },
      close: async () => undefined,
    },
  }
  return stub
}

describe('OPS‑2① · /readyz 就绪探针（依赖可用性）', () => {
  const database = useTestDatabase()
  const storageRoot = mkdtempSync(join(tmpdir(), 'corum-readyz-'))
  const storage = new LocalStorage(storageRoot)

  // 「DB 挂了」：指向不可达端口的**真**连接池（懒连接，不建池就不连）
  const unreachableDb = createDb(
    'postgresql://corum_app:not-a-real-password@127.0.0.1:1/corum_test_readyz_unreachable',
    { max: 1, connectTimeoutSeconds: 1 },
  )

  /** 「存储挂了」：`put` 抛（探针现在验的是写，所以失败点在 `put`）。 */
  const storageDownStub = createStorageStub('read-only')
  const failingStorage = storageDownStub.storage

  /** 「存储只读」：`put` 抛错、`head` 正常 —— 旧实现会给 200 的那一格（用例 ④）。 */
  const readOnlyStub = createStorageStub('read-only')

  /** 走真 `LocalStorage` 的「可写」桩：验「探完后不留对象」（用例 ⑤）用真驱动。 */
  const countingStub = createStorageStub('writable')

  const healthy = useTestApp({ database, storage, upstream: null })
  const dbDown = useTestApp({ database, db: unreachableDb.db, storage, upstream: null })
  const storageDown = useTestApp({ database, storage: failingStorage, upstream: null })
  const storageReadOnly = useTestApp({ database, storage: readOnlyStub.storage, upstream: null })

  // 缓存**开着**的那一个 app（只给「缓存被 buildApp 接上」这条用例用）
  let cacheApp: TestApp | null = null
  beforeAll(async () => {
    const ready = await database.ready
    cacheApp = await createTestApp({
      config: { ...ready.config, readiness: TEST_READINESS_CONFIG_WITH_CACHE },
      db: ready.db,
      storage: countingStub.storage,
      upstream: null,
    })
  })

  afterAll(async () => {
    await cacheApp?.close()
    await unreachableDb.close().catch(() => undefined)
    rmSync(storageRoot, { recursive: true, force: true })
  })

  it('① 依赖全好 ⇒ 200 + `ok:true` + 两个 check 都是 ok（且 `healthz` 仍 200）', async () => {
    const res = await healthy.get('/readyz')
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('application/json')

    const body = res.json<{
      ok: boolean
      service: string
      version: string
      uptimeSeconds: number
      checks: { db: { status: string; durationMs: number }; storage: { status: string } }
    }>()
    expect(body.ok).toBe(true)
    expect(body.service).toBe('corum-cloud')
    expect(body.version).toBe(healthy.config.version)
    expect(typeof body.uptimeSeconds).toBe('number')
    expect(body.checks.db.status).toBe('ok')
    expect(body.checks.storage.status).toBe('ok')
    expect(body.checks.db.durationMs).toBeGreaterThanOrEqual(0)

    const healthz = await healthy.get('/healthz')
    expect(healthz.statusCode).toBe(200)
  })

  it('② **停 DB ⇒ `/readyz` 503（checks.db=fail）而 `/healthz` 仍 200**（OPS‑2① 的核心判据）', async () => {
    const res = await dbDown.get('/readyz')
    expect(res.statusCode).toBe(503)
    const body = res.json<{
      ok: boolean
      checks: { db: { status: string }; storage: { status: string } }
    }>()
    expect(body.ok).toBe(false)
    expect(body.checks.db.status).toBe('fail')
    // 存储本身没问题 ⇒ 只报 DB 这一条（否则「503」定位不到是哪个依赖）
    expect(body.checks.storage.status).toBe('ok')

    // liveness 不受影响：DB 挂不该让编排**重启进程**（重启解决不了 DB）
    const healthz = await dbDown.get('/healthz')
    expect(healthz.statusCode).toBe(200)
    expect(healthz.json<{ ok: boolean }>().ok).toBe(true)

    // 失败原因不外泄（`/readyz` 匿名可达）：响应体里没有驱动/连接细节
    expect(res.body).not.toContain('ECONNREFUSED')
    expect(res.body).not.toContain('not-a-real-password')
    expect(res.body).not.toContain('127.0.0.1:1')
  })

  it('③ 存储不可用 ⇒ 503（checks.storage=fail）、DB 那条仍 ok；错误文本不出站', async () => {
    const res = await storageDown.get('/readyz')
    expect(res.statusCode).toBe(503)
    const body = res.json<{
      ok: boolean
      checks: { db: { status: string }; storage: { status: string } }
    }>()
    expect(body.ok).toBe(false)
    expect(body.checks.db.status).toBe('ok')
    expect(body.checks.storage.status).toBe('fail')

    const healthz = await storageDown.get('/healthz')
    expect(healthz.statusCode).toBe(200)

    // 探针的异常消息绝不进响应体（存储只读 / 驱动内部细节都一样）
    expect(res.body).not.toContain('EROFS')
    expect(res.body).not.toContain('read-only file system')
  })

  it('④ **存储只读（`put` 抛错、`head` 正常）⇒ 503**（旧实现只 `head` ⇒ 会给 200，这正是本次补的判据）', async () => {
    const before = readOnlyStub.putKeys.length
    const res = await storageReadOnly.get('/readyz')
    expect(res.statusCode).toBe(503)
    const body = res.json<{
      ok: boolean
      checks: { db: { status: string }; storage: { status: string } }
    }>()
    expect(body.ok).toBe(false)
    expect(body.checks.db.status).toBe('ok')
    expect(body.checks.storage.status).toBe('fail')

    // 判据的来源：探针**真的去写了**（而不是去 `head` 看了一眼）
    expect(readOnlyStub.putKeys.length).toBe(before + 1)
    expect(readOnlyStub.putKeys.at(-1)).toBe(READINESS_PROBE_KEY)

    // liveness 仍然不受影响（只读存储不该让编排重启进程 —— 重启也写不进去）
    const healthz = await storageReadOnly.get('/healthz')
    expect(healthz.statusCode).toBe(200)
  })

  it('⑤ 探完之后**探针对象不存在**（正常路径不在存储里留垃圾）', async () => {
    // 起点：探针键不该存在（真 `LocalStorage`，读的是真文件系统）
    expect(await storage.head(READINESS_PROBE_KEY)).toBeNull()

    const res = await healthy.get('/readyz')
    expect(res.statusCode).toBe(200)
    expect(res.json<{ checks: { storage: { status: string } } }>().checks.storage.status).toBe('ok')

    // 探针自己写、自己删 ⇒ 探完后仍然是 null
    expect(await storage.head(READINESS_PROBE_KEY)).toBeNull()
  })

  it('⑥ 成功结果在 TTL 内**命中缓存**（不再写存储）、过期后重新真往返；缓存命中的形状不变', async () => {
    const stub = createStorageStub('writable')
    let clock = 1_000_000
    const now = (): number => clock
    const cacheMs = 10_000

    const first = await probeStorage(stub.storage, 500, { cacheMs, now })
    expect(first.status).toBe('ok')
    expect(stub.putKeys).toEqual([READINESS_PROBE_KEY])
    // 正常路径不留对象：写了一次，也删了一次
    expect(stub.deleteKeys).toEqual([READINESS_PROBE_KEY])

    clock += cacheMs - 1
    const cached = await probeStorage(stub.storage, 500, { cacheMs, now })
    expect(cached.status).toBe('ok')
    // TTL 内**没有**再碰存储（写放大控制生效）
    expect(stub.putKeys.length).toBe(1)
    // 命中也报「上次真实往返」的耗时（不是 0 —— 免得监控把「被缓存」误读成「探针瞬间完成」）
    expect(cached.durationMs).toBe(first.durationMs)

    // 越过 TTL ⇒ 重新真往返
    clock += 1
    const refreshed = await probeStorage(stub.storage, 500, { cacheMs, now })
    expect(refreshed.status).toBe('ok')
    expect(stub.putKeys.length).toBe(2)

    // `cacheMs: 0` ⇒ 关闭缓存（每次调用都真往返）
    await probeStorage(stub.storage, 500, { cacheMs: 0, now })
    expect(stub.putKeys.length).toBe(3)
  })

  it('⑦ **失败不缓存**（两次连续调用都真往返 ⇒ 恢复立刻可见），且 `delete` 仍被尝试', async () => {
    const stub = createStorageStub('read-only')
    const cacheMs = 60_000
    let clock = 5_000_000
    const now = (): number => clock

    const first = await probeStorage(stub.storage, 500, { cacheMs, now })
    expect(first.status).toBe('fail')
    const second = await probeStorage(stub.storage, 500, { cacheMs, now })
    expect(second.status).toBe('fail')

    // 两次都真的去写了（失败不被缓存 ⇒ 修好存储后第一次探针就能转绿）
    expect(stub.putKeys.length).toBe(2)
    // `put` 失败也要尝试清理（`finally` 保证），只 warn 不判 fail
    expect(stub.deleteKeys.length).toBe(2)

    // 存储「修好了」⇒ 下一次立刻转 ok（同一个实例、同一个 TTL 内 → 证明失败没被缓存下来）
    stub.setMode('writable')
    clock += 1
    const recovered = await probeStorage(stub.storage, 500, { cacheMs, now })
    expect(recovered.status).toBe('ok')
    expect(stub.putKeys.length).toBe(3)
  })

  it('⑧ `delete` 失败只 warn、**不影响判据**（探针自己留垃圾不该把服务报成不健康）', async () => {
    const cleanupErrors: unknown[] = []
    const stub = createStorageStub('writable')
    const undeletable: ObjectStorage = {
      ...stub.storage,
      delete: async () => {
        throw new Error('Access Denied (test double)')
      },
    }

    const check = await probeStorage(undeletable, 500, {
      cacheMs: 0,
      onCleanupError: (error) => cleanupErrors.push(error),
    })
    expect(check.status).toBe('ok')
    expect(cleanupErrors).toHaveLength(1)
    expect(String(cleanupErrors[0])).toContain('Access Denied')
  })

  it('⑨ 探针自带的超时闸门：`put()` 永不返回 ⇒ 判 fail（不吊死编排），且用的是**探针键**', async () => {
    const seenKeys: string[] = []
    const hanging: ObjectStorage = {
      ...failingStorage,
      put: async (key: string) => {
        seenKeys.push(key)
        return await new Promise<never>(() => undefined)
      },
    }

    const startedAt = Date.now()
    const check = await probeStorage(hanging, 30, { cacheMs: 0 })
    expect(check.status).toBe('fail')
    // 30ms 的闸门（给 10 倍余量，避免 CI 上的调度抖动）
    expect(Date.now() - startedAt).toBeLessThan(300)
    // `put()` 打的是那枚**固定的**探针键（写成功即「可读可写」，见 ready.ts 文件头②）
    expect(seenKeys).toEqual([READINESS_PROBE_KEY])
  })

  it('⑩ `buildApp` 把 `readiness.probeCacheMs` 接到了探针上（两次 `/readyz` 只写一次存储）', async () => {
    expect(cacheApp).not.toBeNull()
    const app = cacheApp as TestApp

    const first = await app.get('/readyz')
    expect(first.statusCode).toBe(200)
    const writesAfterFirst = countingStub.putKeys.length
    expect(writesAfterFirst).toBeGreaterThan(0)

    const second = await app.get('/readyz')
    expect(second.statusCode).toBe(200)
    // TTL 内命中缓存 ⇒ 不再写存储（否则反代每几秒打一次就是持续写放大）
    expect(countingStub.putKeys.length).toBe(writesAfterFirst)
  })
})
