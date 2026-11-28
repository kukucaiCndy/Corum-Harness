import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { eq } from 'drizzle-orm'

import { afterAll, beforeEach, describe, expect, it } from 'vitest'

import { users } from '../../src/db/schema.js'
import { avatarObjectKey } from '../../src/domains/profile/avatar.js'
import { findJob, runJobOnce, type JobLogger, type JobRunOutcome } from '../../src/jobs/index.js'
import { PURGE_AUDIT_ACTION } from '../../src/jobs/auth-purge-due.js'
import { objectKeyToLocalPath, type ObjectStorage } from '../../src/storage/index.js'
import { LocalStorage } from '../../src/storage/local.js'
import {
  API,
  auditRows,
  bearer,
  loginAccount,
  registerAndVerify,
  resetRateLimits,
  useAuthHarness,
} from './support.js'

/**
 * **AUTH‑9④ · 注销匿名化必须把对象存储里的头像一并删掉**（2026‑12 补的隐私缺口回归网）。
 *
 * ## 缺口的历史形态（为什么这个文件存在）
 *
 * 匿名化那条 SQL 把 `users.avatar_key` 置 `NULL`，但**没有任何一处** `storage.delete` ——
 * 也就是说头像文件在对象存储里原样留着，而且「已注销用户」的头像仍然可以按旧 URL
 * （`GET /avatars/<userId>/<hash>.png`）直接取到：静态读面不带身份、不做归属校验。
 * 断开指针却留着对象 = 匿名化只做了一半，用户要求删掉的数据还在。
 *
 * `src/domains/profile/avatar.ts` 里那两处 `storage.delete(...)` 是**换头像**时删旧图
 * （PROF‑2③），与注销路径毫无关系 —— 这正是缺口能长期不被发现的原因：代码库里
 * 「有 storage.delete」是成立的，只是没长在注销那条链上。
 *
 * ## 判据（全部**查真东西**，不信 job 的自述）
 *
 *  ① 匿名化后**对象没了**：`storage.head(key) === null` **且** local 驱动的落盘路径
 *     `existsSync(...)` 为 false（只查 head 会被「驱动层自己说的话」骗过，所以还查了文件系统）；
 *  ② `users.avatar_key` 仍为 `NULL`（删对象不能替代清列，反之亦然）；
 *  ③ 审计 `account.anonymized` 的 `metadata.avatarObject === 'deleted'`（可观测、可对账）；
 *  ④ **删除失败不阻断匿名化**：`storage.delete` 抛错时，账户照样 `anonymized`、`avatar_key`
 *     照样 `NULL`、审计记 `delete-failed`（对象残留是**已知并被接受**的代价，见 job 文件头
 *     「头像对象」②：头像残留比注销失败好）；
 *  ⑤ 本来就没有头像的账户 ⇒ 一次 `delete` 都不发（`avatarObject: 'none'`）。
 */

const silentLogger: JobLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

const DAY_MS = 24 * 60 * 60 * 1000

/** PNG 签名 + 可辨认负载（够 `sniffImageType` 认，也够大到能在盘上看见）。 */
function pngBytes(tag: string): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(`corum-avatar-purge-${tag}`, 'utf8'),
    Buffer.alloc(32, 0x02),
  ])
}

/**
 * 包一层存储，只改 `delete` 的行为（抛错 / 计数 / 委托），其余全量交给真驱动。
 *
 * 为什么不用 mock 库：`ObjectStorage` 是个窄接口，手写一层**行为可读**的委托比一串
 * `vi.fn` 更难写错；`driver` 等字段仍然来自真实现，「job 是不是在跟真驱动对话」这件事
 * 不会被替换掉。
 */
function wrapStorage(
  inner: ObjectStorage,
  override: { delete?: (key: string) => Promise<boolean> },
): ObjectStorage {
  return {
    driver: inner.driver,
    ensureReady: () => inner.ensureReady(),
    put: (key, body, options) => inner.put(key, body, options),
    get: (key) => inner.get(key),
    getStream: (key, options) => inner.getStream(key, options),
    head: (key) => inner.head(key),
    delete: override.delete ?? ((key) => inner.delete(key)),
    close: () => inner.close(),
  }
}

describe('AUTH-9④ · 匿名化要删掉对象存储里的头像', () => {
  // 存储注入**临时目录**的真 `LocalStorage`：判据①要查盘上文件，所以必须真落盘
  const storageRoot = mkdtempSync(join(tmpdir(), 'corum-avatar-purge-'))
  const storage = new LocalStorage(storageRoot)
  const harness = useAuthHarness({ storage })

  afterAll(() => {
    rmSync(storageRoot, { recursive: true, force: true })
  })

  beforeEach(() => {
    resetRateLimits(harness)
  })

  /** 登录拿真 Bearer token（`DELETE /account` 要它）。 */
  async function login(account: { email: string; password: string }): Promise<string> {
    const body = await loginAccount(harness, { email: account.email, password: account.password })
    return body.accessToken
  }

  /**
   * 造一个「已上传头像」的账户：对象**真的落进存储**，`users.avatar_key` 指向它。
   *
   * 对象键由生产同一个 `avatarObjectKey()` 算（不是测试里手拼的字符串）⇒ 键形态与
   * `POST /me/avatar` 落下的完全一致。上传接口本身由 `test/domains/profile.spec.ts`
   * 的 PROF‑2 组覆盖，这里要证的是 **job 会不会删掉它**。
   */
  async function accountWithAvatar(tag: string): Promise<{
    userId: string
    password: string
    accessToken: string
    avatarKey: string
  }> {
    const account = await registerAndVerify(harness)
    const data = pngBytes(tag)
    const avatarKey = avatarObjectKey(account.userId, data, 'png')
    await storage.put(avatarKey, data, { contentType: 'image/png' })
    await harness.database.db.update(users).set({ avatarKey }).where(eq(users.id, account.userId))
    const accessToken = await login(account)
    return {
      userId: account.userId,
      password: account.password,
      accessToken,
      avatarKey,
    }
  }

  /** 走真接口排期（`DELETE /account`），再把排期改到过去 —— 冷静期不必真等 14 天。 */
  async function scheduleDeletionNow(
    userId: string,
    accessToken: string,
    password: string,
  ): Promise<void> {
    const res = await harness.api.inject({
      method: 'DELETE',
      url: `${API}/account`,
      payload: { password },
      headers: bearer(accessToken),
    })
    expect(res.statusCode).toBe(202)
    await harness.database.sql.unsafe(
      'update public.users set deletion_scheduled_at = $2::timestamptz where id = $1::uuid',
      [userId, new Date(harness.clock.now() - DAY_MS).toISOString()],
    )
  }

  /** 跑一次 `auth/purge-due`（真 job、真 advisory lock、真事务）。 */
  async function runPurge(overrideStorage: ObjectStorage = storage): Promise<JobRunOutcome> {
    const job = findJob('auth/purge-due')
    if (job === undefined) throw new Error('auth/purge-due 未注册')
    return runJobOnce({
      sql: harness.database.sql,
      job,
      config: harness.services.config,
      storage: overrideStorage,
      logger: silentLogger,
      now: () => new Date(harness.clock.now()),
    })
  }

  /** 该账户的 `avatar_key`（判据②：删对象之后列值仍然是 NULL）。 */
  async function avatarKeyOf(userId: string): Promise<string | null> {
    const rows = await harness.database.sql.unsafe<Array<{ avatar_key: string | null }>>(
      'select avatar_key from public.users where id = $1::uuid',
      [userId],
    )
    return rows[0]?.avatar_key ?? null
  }

  it('④ 匿名化后头像对象从存储里消失、avatar_key 为 NULL、审计记 deleted', async () => {
    const account = await accountWithAvatar('happy')
    const diskPath = objectKeyToLocalPath(storageRoot, account.avatarKey)

    // 前置条件（否则下面的「没了」是空证）：对象在存储里、文件在盘上、列指向它
    expect(await storage.head(account.avatarKey)).not.toBeNull()
    expect(existsSync(diskPath)).toBe(true)
    expect(await avatarKeyOf(account.userId)).toBe(account.avatarKey)

    await scheduleDeletionNow(account.userId, account.accessToken, account.password)

    const run = await runPurge()
    expect(run.status).toBe('executed')

    // ① 对象**真的**没了：驱动层与文件系统两条腿都查
    expect(await storage.head(account.avatarKey)).toBeNull()
    expect(existsSync(diskPath)).toBe(false)
    // ② 列仍被清空（删对象不替代清指针）
    expect(await avatarKeyOf(account.userId)).toBeNull()

    // ③ 审计把这件事记下来（运维能据此对账「该删的都删了」）
    const audit = await auditRows(harness, PURGE_AUDIT_ACTION, { userId: account.userId })
    expect(audit).toHaveLength(1)
    expect(audit[0]?.metadata?.avatarObject).toBe('deleted')
  })

  it('④ 删对象失败**不阻断**匿名化：账户照样 anonymized、avatar_key 照样 NULL、审计记 delete-failed', async () => {
    const account = await accountWithAvatar('failing')
    const diskPath = objectKeyToLocalPath(storageRoot, account.avatarKey)

    await scheduleDeletionNow(account.userId, account.accessToken, account.password)

    // 存储层抖一下（S3 5xx / 键不合法 / 网络）—— job 必须把它吞成「记一笔就继续」
    const exploding = wrapStorage(storage, {
      delete: async () => {
        throw new Error('probe: storage delete failed')
      },
    })
    const run = await runPurge(exploding)
    expect(run.status).toBe('executed')

    // 匿名化本身必须完成（**头像残留比注销失败好**，见 job 文件头「头像对象」②）
    const rows = await harness.database.sql.unsafe<
      Array<{ status: string; avatar_key: string | null; password_hash: string | null }>
    >('select status, avatar_key, password_hash from public.users where id = $1::uuid', [
      account.userId,
    ])
    expect(rows[0]?.status).toBe('anonymized')
    expect(rows[0]?.avatar_key).toBeNull()
    expect(rows[0]?.password_hash).toBeNull()

    // 对象确实还在 —— 这是**被接受**的残留代价，明写出来，防止有人以为这里应该是「已删」
    expect(existsSync(diskPath)).toBe(true)
    expect(await storage.head(account.avatarKey)).not.toBeNull()

    // 审计如实记「尝试过但失败」⇒ 残留是**可发现**的（否则它永远不会被人清理）
    const audit = await auditRows(harness, PURGE_AUDIT_ACTION, { userId: account.userId })
    expect(audit).toHaveLength(1)
    expect(audit[0]?.metadata?.avatarObject).toBe('delete-failed')

    // details 里也有聚合口径（失败数 > 0 ⇒ 有对象待人工清理）
    expect(Number(run.details?.avatarObjectDeleteFailures)).toBeGreaterThanOrEqual(1)
  })

  it('④ 没有头像的账户 ⇒ 一次 delete 都不发（avatarObject=none，不打无谓的存储调用）', async () => {
    const account = await registerAndVerify(harness)
    const accessToken = await login(account)
    // 该账户从未上传头像 ⇒ avatar_key 为 NULL
    expect(await avatarKeyOf(account.userId)).toBeNull()

    await scheduleDeletionNow(account.userId, accessToken, account.password)

    const deleteCalls: string[] = []
    const counting = wrapStorage(storage, {
      delete: async (key) => {
        deleteCalls.push(key)
        return storage.delete(key)
      },
    })
    const run = await runPurge(counting)
    expect(run.status).toBe('executed')

    expect(deleteCalls).toEqual([])
    expect(await avatarKeyOf(account.userId)).toBeNull()
    const audit = await auditRows(harness, PURGE_AUDIT_ACTION, { userId: account.userId })
    expect(audit).toHaveLength(1)
    expect(audit[0]?.metadata?.avatarObject).toBe('none')
  })
})
