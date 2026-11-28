import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { createDb } from '../../src/db/client.js'
import { probeStorage, READINESS_PROBE_KEY } from '../../src/http/ready.js'
import { LocalStorage, type ObjectStorage } from '../../src/storage/index.js'
import { useTestApp } from '../helpers/app.js'
import { useTestDatabase } from '../helpers/db.js'

/**
 * OPS‑2①：`/readyz`（就绪探针）。
 *
 * 判据（`steps/step-09-ops-and-docs.md` OPS‑2①）：
 * **停 DB ⇒ `/readyz` 非 200 而 `/healthz` 仍 200**。healthz 的形状**冻结**，一条都不许动。
 *
 * ## 三条用例怎么证明「停 DB」而不真的停掉共享测试库
 *
 * 共享测试库是这一轮所有用例的底座，绝不能停。所以「DB 停掉」用一个**指向不可达端口**的
 * 真连接池来造（`127.0.0.1:1` ⇒ ECONNREFUSED）：对 `/readyz` 而言它与「DB 挂了」不可区分
 * （`SELECT 1` 那一层拿不到连接），而它不影响任何别的用例。存储同理：一个 `head()` 抛错的
 * 真 `ObjectStorage` 实现（不是 `Object.create(storage)` —— `LocalStorage` 的私有字段有
 * 品牌校验，借壳对象会在 `#resolve` 处抛 TypeError，测出来的红是假的）。
 *
 * ## 与既有的 `/healthz` 用例的分工
 *
 * `/healthz` 的四字段形状由 `test/http.spec.ts` / `test/base.spec.ts` 负责（**冻结**）。
 * 本文件只在每个用例里顺带断言「DB 挂了时 healthz 仍然 200」，**不重复**形状断言。
 */

describe('OPS‑2① · /readyz 就绪探针（依赖可用性）', () => {
  const database = useTestDatabase()
  const storageRoot = mkdtempSync(join(tmpdir(), 'corum-readyz-'))
  const storage = new LocalStorage(storageRoot)

  // 「DB 挂了」：指向不可达端口的**真**连接池（懒连接，不建池就不连）
  const unreachableDb = createDb(
    'postgresql://corum_app:not-a-real-password@127.0.0.1:1/corum_test_readyz_unreachable',
    { max: 1, connectTimeoutSeconds: 1 },
  )

  /** 「存储挂了」：最小 `ObjectStorage` 实现，只有 `head()` 抛（其余方法不该被探针调到）。 */
  const failingStorage: ObjectStorage = {
    driver: 'local',
    ensureReady: async () => undefined,
    put: async () => {
      throw new Error('未使用：本用例只测探针')
    },
    get: async () => {
      throw new Error('未使用：本用例只测探针')
    },
    getStream: async () => {
      throw new Error('未使用：本用例只测探针')
    },
    head: async () => {
      throw new Error('minio down (test double)')
    },
    delete: async () => false,
    close: async () => undefined,
  }

  const healthy = useTestApp({ database, storage, upstream: null })
  const dbDown = useTestApp({ database, db: unreachableDb.db, storage, upstream: null })
  const storageDown = useTestApp({ database, storage: failingStorage, upstream: null })

  afterAll(async () => {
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

    // 探针的异常消息（'minio down (test double)'）绝不进响应体
    expect(res.body).not.toContain('minio down')
  })

  it('④ 探针自带的超时闸门：`head()` 永不返回 ⇒ 判 fail（不吊死编排），且用的是**探针键**', async () => {
    const seenKeys: string[] = []
    const hanging: ObjectStorage = {
      ...failingStorage,
      head: async (key: string) => {
        seenKeys.push(key)
        return await new Promise<never>(() => undefined)
      },
    }

    const startedAt = Date.now()
    const check = await probeStorage(hanging, 30)
    expect(check.status).toBe('fail')
    // 30ms 的闸门（给 10 倍余量，避免 CI 上的调度抖动）
    expect(Date.now() - startedAt).toBeLessThan(300)
    // `head()` 打的是那枚**永远不会存在**的探针键（`null` = 存储可达，见 ready.ts 文件头②）
    expect(seenKeys).toEqual([READINESS_PROBE_KEY])
  })
})