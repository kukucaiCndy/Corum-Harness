/**
 * DT‑2 的验收测试：token 落 ref、**锁内刷新**、宽限期语义、刷新失效即清 ref、R‑9 写即抛。
 *
 * 断言对象是 `token-store.ts` 的**可观测行为**，其中三条是本文件的核心判据：
 *
 * 1. **锁内刷新**：注入的 `refresh` 被调用那一刻，假 provider 必须报告「文档锁在手」
 *    （`lockHeld === true`）——这是 `modifyRecord(key, mutate)` 的唯一证据面；
 * 2. **不嵌套写**：假 provider 在锁内看到 `set/unset` 会直接抛（真 provider 会永久死锁），
 *    所以「两条 ref 在锁外写」是被机制守住的，不是靠注释；
 * 3. **宽限期**：刷新超时 ⇒ **一条 ref 都不许清**，重试仍能用同一 refresh token 换到新对。
 *
 * @module tests/token-store.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { FakeCredentials } from './fake-credentials.ts'
import { EXPIRED_AT, FRESH_AT, NOW, USER, fakeJwt } from './fixtures.ts'
import { EXPIRY_SKEW_MS, TokenStore, accessTokenExpiry, type RefreshOutcome } from '../src/token-store.ts'

/** 造一个 store + 假 provider + 可控的刷新脚本。 */
function harness(options: {
  refresh?: (refreshToken: string) => Promise<RefreshOutcome>
  masterKeyAvailable?: boolean
} = {}): {
  credentials: FakeCredentials
  store: TokenStore
  refreshCalls: string[]
  locksSeenByRefresh: boolean[]
} {
  const credentials = new FakeCredentials()
  credentials.masterKeyAvailable = options.masterKeyAvailable ?? true
  const refreshCalls: string[] = []
  const locksSeenByRefresh: boolean[] = []
  const store = new TokenStore({
    credentials: () => credentials,
    now: () => NOW,
    refresh: async (refreshToken) => {
      refreshCalls.push(refreshToken)
      // 「网络往返发生在锁内」的探针：这一刻文档锁必须还握着。
      locksSeenByRefresh.push(credentials.lockHeld)
      if (options.refresh !== undefined) return options.refresh(refreshToken)
      return { ok: true, pair: { accessToken: fakeJwt(FRESH_AT, 'new'), refreshToken: 'refresh-2' } }
    },
  })
  return { credentials, store, refreshCalls, locksSeenByRefresh }
}

test('登录落盘：两条 ref 都进密文区，record 里没有 token（DT-2①）', async () => {
  const { credentials, store } = harness()
  const persisted = await store.persistSession({
    accessToken: fakeJwt(FRESH_AT),
    refreshToken: 'refresh-1',
    user: USER,
  })
  assert.equal(persisted.ok, true)
  // 两条 ref 存在，且都是 enc:v1 密文；写顺序是 refresh → access（崩溃可恢复）
  assert.deepEqual(credentials.events.filter(event => event.kind === 'set'), [
    { kind: 'set', ref: 'CORUM_CLOUD_REFRESH_TOKEN' },
    { kind: 'set', ref: 'CORUM_CLOUD_ACCESS_TOKEN' },
  ])
  for (const stored of credentials.refs.values()) assert.match(stored, /^enc:v1:/)
  // record（明文区）里绝不能出现 token 原文
  const record = credentials.records.get('corum-account/profile')
  assert.ok(record !== undefined)
  const serialized = JSON.stringify(record)
  assert.ok(!serialized.includes('refresh-1'))
  assert.ok(!serialized.includes(fakeJwt(FRESH_AT)))
  // 快照可读回
  const snapshot = await store.readSnapshot()
  assert.equal(snapshot?.user?.displayName, USER.displayName)
  assert.equal(snapshot?.accessExpiresAt, FRESH_AT * 1000)
})

test('access 未过期时 ensureAccessToken 不发刷新（零网络）', async () => {
  const { credentials, store, refreshCalls } = harness()
  await store.persistSession({ accessToken: fakeJwt(FRESH_AT), refreshToken: 'refresh-1', user: USER })
  credentials.events.length = 0
  const grant = await store.ensureAccessToken()
  assert.equal(grant.ok, true)
  assert.equal(grant.ok && grant.data.refreshed, false)
  assert.deepEqual(refreshCalls, [])
  assert.deepEqual(credentials.events, [])
})

test('access 过期 ⇒ 刷新在 modifyRecord 锁内完成，记录锁只拿一次（DT-2②）', async () => {
  const { credentials, store, refreshCalls, locksSeenByRefresh } = harness()
  await store.persistSession({ accessToken: fakeJwt(EXPIRED_AT), refreshToken: 'refresh-1', user: USER })
  credentials.events.length = 0
  credentials.lockEpisodes = 0
  const grant = await store.ensureAccessToken()
  assert.equal(grant.ok, true, '过期后应当自动刷到新票')
  assert.equal(grant.ok && grant.data.refreshed, true)
  // ① 刷新发生在锁内
  assert.deepEqual(locksSeenByRefresh, [true], '网络往返必须发生在文档锁内')
  assert.deepEqual(refreshCalls, ['refresh-1'])
  // ② 一次刷新只进一次记录锁（不重复取锁）
  assert.equal(credentials.lockEpisodes, 1)
  // ③ 出锁之后才写两条 ref，且顺序仍是 refresh → access
  assert.equal(credentials.lockHeld, false)
  assert.deepEqual(credentials.events.filter(event => event.kind === 'set'), [
    { kind: 'set', ref: 'CORUM_CLOUD_REFRESH_TOKEN' },
    { kind: 'set', ref: 'CORUM_CLOUD_ACCESS_TOKEN' },
  ])
  assert.equal(credentials.plaintextOf('CORUM_CLOUD_REFRESH_TOKEN'), 'refresh-2')
  // 新 access token 确实换了（不是把旧的又写一遍）
  assert.equal(grant.ok && grant.data.token, credentials.plaintextOf('CORUM_CLOUD_ACCESS_TOKEN'))
  assert.equal(accessTokenExpiry(credentials.plaintextOf('CORUM_CLOUD_ACCESS_TOKEN') ?? ''), FRESH_AT * 1000)
})

test('刷新超时 ⇒ 不清 ref，重试仍能用同一 refresh token（DT-2⑥ 宽限期）', async () => {
  let attempt = 0
  const { credentials, store, refreshCalls } = harness({
    refresh: async () => {
      attempt += 1
      if (attempt === 1) {
        // 第一次：超时（服务端可能已经轮换，只是响应没回来）⇒ 可重试
        return { ok: false, error: 'timeout', message: '请求在 15000ms 内未返回', retryable: true }
      }
      return { ok: true, pair: { accessToken: fakeJwt(FRESH_AT, 'grace'), refreshToken: 'refresh-2' } }
    },
  })
  await store.persistSession({ accessToken: fakeJwt(EXPIRED_AT), refreshToken: 'refresh-1', user: USER })

  const first = await store.ensureAccessToken()
  assert.equal(first.ok, false)
  assert.equal(first.ok === false && first.error, 'timeout')
  // 关键：宽限期内旧 refresh 仍必须留在盘上
  assert.equal(credentials.plaintextOf('CORUM_CLOUD_REFRESH_TOKEN'), 'refresh-1')

  const second = await store.ensureAccessToken()
  assert.equal(second.ok, true, '重试必须能成功（服务端 grace_until 内放行旧 token）')
  assert.deepEqual(refreshCalls, ['refresh-1', 'refresh-1'])
  assert.equal(credentials.plaintextOf('CORUM_CLOUD_REFRESH_TOKEN'), 'refresh-2')
})

test('刷新凭据失效 ⇒ 两条 ref 与快照全部清掉（DT-2③）', async () => {
  const { credentials, store } = harness({
    refresh: async () => ({ ok: false, error: 'invalid-grant', message: 'refresh token 已失效', retryable: false }),
  })
  await store.persistSession({ accessToken: fakeJwt(EXPIRED_AT), refreshToken: 'refresh-1', user: USER })
  assert.equal(credentials.refs.size, 2)

  const grant = await store.ensureAccessToken()
  assert.equal(grant.ok, false)
  assert.equal(grant.ok === false && grant.error, 'invalid-grant')
  assert.equal(credentials.refs.size, 0, '两条 ref 必须被清掉')
  assert.equal(credentials.records.size, 0, 'profile 快照也要清（未登录 = 无快照）')
  assert.equal(await store.hasRefreshToken(), false)
})

test('无主密钥时写即抛（R-9）且什么都没写进去', async () => {
  const { credentials, store } = harness({ masterKeyAvailable: false })
  await assert.rejects(
    () => store.persistSession({ accessToken: fakeJwt(FRESH_AT), refreshToken: 'refresh-1', user: USER }),
    (error: unknown) => error instanceof Error && error.name === 'MasterKeyUnavailableError',
    '有主密钥才写：缺主密钥必须抛而不是静默降级',
  )
  assert.equal(credentials.refs.size, 0)
  assert.equal(credentials.records.size, 0)
})

test('刷新后的 ref 写入遇到无主密钥 ⇒ 继续抛（不在刷新路径上被吞）', async () => {
  const { credentials, store } = harness()
  await store.persistSession({ accessToken: fakeJwt(EXPIRED_AT), refreshToken: 'refresh-1', user: USER })
  credentials.masterKeyAvailable = false
  await assert.rejects(
    () => store.ensureAccessToken(),
    (error: unknown) => error instanceof Error && error.name === 'MasterKeyUnavailableError',
  )
  // 旧的那一对还在（写失败不毁掉已有会话），只是无法更新
  assert.equal(credentials.refs.size, 2)
})

test('并发调用只换一次票（进程内单飞）', async () => {
  let attempts = 0
  const { store, refreshCalls } = harness({
    refresh: async () => {
      attempts += 1
      await new Promise(resolve => setTimeout(resolve, 10))
      return { ok: true, pair: { accessToken: fakeJwt(FRESH_AT, 'race'), refreshToken: 'refresh-2' } }
    },
  })
  await store.persistSession({ accessToken: fakeJwt(EXPIRED_AT), refreshToken: 'refresh-1', user: USER })
  const results = await Promise.all([store.ensureAccessToken(), store.ensureAccessToken(), store.ensureAccessToken()])
  assert.equal(results.every(result => result.ok), true)
  assert.equal(attempts, 1, '三个并发调用只应换一次票')
  assert.deepEqual(refreshCalls, ['refresh-1'])
})

test('另一个进程已刷过且本地已同步 ⇒ 零网络（marker 与 ref 都新）', async () => {
  const { credentials, store, refreshCalls } = harness()
  const futureExp = Math.floor((NOW + 900_000) / 1000)
  // 模拟「另一个进程刚换完票、本进程已读回」：两条 ref 与 marker 都是新的
  credentials.refs.set('CORUM_CLOUD_REFRESH_TOKEN', `enc:v1:${Buffer.from('refresh-9').toString('base64')}`)
  credentials.refs.set('CORUM_CLOUD_ACCESS_TOKEN', `enc:v1:${Buffer.from(fakeJwt(futureExp, 'other')).toString('base64')}`)
  credentials.records.set('corum-account/profile', {
    kind: 'grant',
    payload: { user: USER, accessExpiresAt: futureExp * 1000, savedAt: '2026-11-27T00:00:00.000Z' },
  })
  const grant = await store.ensureAccessToken()
  assert.equal(grant.ok, true)
  assert.equal(grant.ok && grant.data.refreshed, false)
  assert.deepEqual(refreshCalls, [], '票还新鲜 ⇒ 不该再发刷新请求')
})

test('marker 比本地 ref 新（上一轮写 ref 失败）⇒ 自愈：第二轮忽略 marker 仍然换到新票', async () => {
  const { credentials, store, refreshCalls } = harness()
  const futureExp = Math.floor((NOW + 900_000) / 1000)
  await store.persistSession({ accessToken: fakeJwt(EXPIRED_AT), refreshToken: 'refresh-1', user: USER })
  // 只把 marker 推到未来（ref 仍是过期票）：模拟「marker 已提交、ref 没写成功」
  credentials.records.set('corum-account/profile', {
    kind: 'grant',
    payload: { user: USER, accessExpiresAt: futureExp * 1000, savedAt: '2026-11-27T00:00:00.000Z' },
  })
  const grant = await store.ensureAccessToken()
  assert.equal(grant.ok, true, '不能因为 marker 不可信就永远刷不出票')
  assert.equal(grant.ok && grant.data.refreshed, true)
  assert.deepEqual(refreshCalls, ['refresh-1'], '第二轮忽略 marker 后确实换了一次票')
})

test('accessTokenExpiry：只认 JWT 的 exp，形状不认识就返回 null', () => {
  assert.equal(accessTokenExpiry(fakeJwt(FRESH_AT)), FRESH_AT * 1000)
  assert.equal(accessTokenExpiry(fakeJwt(undefined)), null)
  assert.equal(accessTokenExpiry('not-a-jwt'), null)
  assert.equal(accessTokenExpiry('a.b'), null)
  assert.equal(accessTokenExpiry('a.!!!.c'), null)
  assert.equal(EXPIRY_SKEW_MS, 60_000)
})

test('无凭据服务 ⇒ no-credentials 信封，不抛', async () => {
  const store = new TokenStore({ credentials: () => undefined, refresh: async () => ({ ok: false, error: 'network', message: 'x', retryable: true }) })
  const grant = await store.ensureAccessToken()
  assert.equal(grant.ok, false)
  assert.equal(grant.ok === false && grant.error, 'no-credentials')
  assert.equal(await store.hasRefreshToken(), false)
  assert.equal(await store.readSnapshot(), undefined)
})