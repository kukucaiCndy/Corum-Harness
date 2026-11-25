import { and, eq, isNull, lt } from 'drizzle-orm'

import type { CorumCloudDb } from '../../db/client.js'
import { users, webSessions } from '../../db/schema.js'
import type { Clock } from './clock.js'
import { generateOpaqueToken, hashOpaqueToken, tokenFingerprint } from './tokens.js'

/**
 * WebSession 域逻辑（AUTH‑10）：网页面 / device 批准页 / `/admin` 的浏览器会话。
 *
 * 事实源：`reference/api.md` §5.2 的「WebSession」段 + `reference/data-model.md` §6.1 的
 * `web_sessions`（`id / session_hash bytea UNIQUE / user_id / expires_at / last_seen_at /
 * revoked_at`）+ `steps/step-02-auth-profile-web.md` AUTH‑10①–④。
 *
 * ## 四条不变量（改动前先读）
 *
 * 1. **明文只活一次**：`createWebSession()` 返回的 `secret` 是明文 cookie 值的唯一副本，
 *    之后库里只有 `session_hash`（SHA‑256 原始 32 字节，`bytea`）—— 与 refresh token 同一口径
 *    （`tokens.ts` 文件头）。任何「按明文查库」的写法都不可能成立。
 * 2. **三层凭证互不替代**（architecture.md §4.2）：WebSession cookie **永不**参与
 *    `Authorization: Bearer`；本模块不知道也不看 `Authorization` 头。Bearer 的解析属认证
 *    核心（另一单元），两边只共享 `src/http/context.ts` 的 `ActorContext`。
 * 3. **过期即删行**（AUTH‑10④ 的落地口径）：`expires_at <= now` 的会话在**第一次被看见时**
 *    硬删（不是软标记）。`revoked_at` 只给「已经删过一半」的防御性分支兜底 —— 登出/改密/
 *    封禁都走硬删（`revokeAllWebSessionsForUser` / `revokeWebSessionBySecret`）。
 * 4. **封禁立刻生效**：解析时读 `users.status`，非 `active` 就删掉该用户全部网页会话并拒绝
 *    （AUTH‑10④「封禁时服务端删 `web_sessions` 行，旧 cookie 立刻失效」—— 封禁那一次
 *    `/admin` 请求不必等本模块，这里的读侧是第二道腿）。
 *
 * ## 滚动续期：**滑动过期**（同一 secret，续 `expires_at`）
 *
 * AUTH‑10② 的原文是「TTL 12h，剩余 <6h 自动滚动重签 `Set-Cookie`」。实现选**滑动过期**：
 * 剩余不足 6h 时把 `expires_at` 推到 `now + 12h`、`last_seen_at` 置 now，并**重新发一次**
 * `Set-Cookie`（同一个 secret、新的 `Max-Age=43200`）。
 *
 * 为什么不换成新 secret（那样才叫「重签」的字面义）：`web_sessions` 只有**一列**
 * `session_hash`（data-model §6.1 定稿，没有 `previous_hash` / `rotated_from`），换 secret
 * 就没法给旧值留任何宽限窗口 ⇒ 多标签页/并发请求里必有一方拿着刚被换掉的 cookie，
 * 表现为「莫名其妙掉登录」（F‑2 踩过的同一类体验坑）。要么加列、要么滑动 —— 本单元
 * 不改 schema（§6.1 是定稿），故选滑动，并在返回值里把「这次该重发 cookie」显式告知调用方。
 */

/** cookie 名（`corum_session`；与 `corum_csrf` 并列，两者互不替代）。 */
export const WEB_SESSION_COOKIE_NAME = 'corum_session'

/** TTL 12h（秒；= 43200，也是 `Max-Age` 的值）。 */
export const WEB_SESSION_TTL_SECONDS = 12 * 60 * 60

/**
 * 滚动阈值 6h（秒）：**剩余**有效期低于它时续期并重发 `Set-Cookie`。
 *
 * 与 TTL 的关系是「剩余 < 一半」⇒ 一个活跃用户每 ~6h 续一次，一天最多两次
 * `Set-Cookie`；完全空闲的会话在 12h 后过期（不再无限续命）。
 */
export const WEB_SESSION_RENEW_THRESHOLD_SECONDS = 6 * 60 * 60

/**
 * `last_seen_at` 的写入降频窗口（秒）。
 *
 * 为什么要有它（Step 2 review 的实际问题）：`last_seen_at` 只有「最近活跃」一种用途
 * （`/admin` 的会话列表、排障），却原来是**每个请求一次 UPDATE**。网页面每屏要渲染若干
 * 资源、每次都要走 cookie 解析 ⇒ 一个开着的标签页就能把 `web_sessions` 变成写热点，
 * 而写入的精度（毫秒级）没有任何消费者。60s 的粒度足够表达「最近活跃」，
 * 与 `devices.last_seen_at` 的更新节奏同档。
 *
 * 例外：**真的续期时必定写**（同一个 UPDATE 里带 `last_seen_at` 与 `expires_at`）。
 * 那一次写不是「活跃度采样」而是「会话延期」，跳过它会让「库续了、活跃时间没动」自相矛盾。
 */
export const WEB_SESSION_LAST_SEEN_TOUCH_SECONDS = 60

/** 会话主体（解析成功的产物；`role` 是 `users.role` 的投影）。 */
export type WebSessionRole = 'user' | 'admin'

export interface WebSessionPrincipal {
  /** `web_sessions.id`（走 `ActorContext.sessionId`）。 */
  sessionId: string
  userId: string
  role: WebSessionRole
  /** 当前（可能已被本次请求续过的）到期时刻。 */
  expiresAt: Date
}

export interface IssuedWebSession {
  sessionId: string
  /** **明文** secret（cookie 值）——调用方发完 cookie 就该丢掉它。 */
  secret: string
  expiresAt: Date
}

export interface ResolvedWebSession {
  principal: WebSessionPrincipal
  /**
   * 本次请求续期后的到期时刻；`null` = 未触发滚动（剩余仍 >6h）。
   * 非 `null` 时调用方必须**重发一次 `Set-Cookie`**（AUTH‑10②）。
   */
  renewedExpiresAt: Date | null
}

/** 本模块的依赖面（最小能力集：只要库与可注入时钟）。 */
export interface WebSessionDeps {
  /**
   * 库写入面：**连接池或事务**都行（`DbWriter` 同款口径）。
   *
   * 收窄成 4 个方法而不是收 `CorumCloudDb` 整型，是为了让「改密时连带删网页会话」
   * 能在**改密那个事务里**完成（`change-password.ts` 传 `tx`）—— 分两次写会出现
   * 「密码已换、网页会话还在」的中间态。
   */
  readonly db: WebSessionWriter
  readonly clock: Clock
  /** 可选日志：**只允许**打印 `tokenFingerprint`，绝不打印 secret（AUTH‑10 的秘密保护）。 */
  readonly log?: WebSessionLog | undefined
}

/** 本模块用到的库能力（连接池与事务都满足）。 */
export type WebSessionWriter = Pick<CorumCloudDb, 'insert' | 'update' | 'select' | 'delete'>

export interface WebSessionLog {
  info(fields: Record<string, unknown>, message: string): void
  warn(fields: Record<string, unknown>, message: string): void
}

function ttlMs(): number {
  return WEB_SESSION_TTL_SECONDS * 1000
}

/** 剩余有效期是否已低于滚动阈值（纯函数，测试直接断言边界）。 */
export function shouldRenewWebSession(
  expiresAt: Date,
  nowMs: number,
): boolean {
  const remainingMs = expiresAt.getTime() - nowMs
  return remainingMs < WEB_SESSION_RENEW_THRESHOLD_SECONDS * 1000
}

/**
 * 签发会话：造 32B 随机 secret，**只把 SHA‑256 存库**（不变式 1）。
 *
 * 调用方（`src/http/web-session.ts`）负责把 secret 发进 `Set-Cookie`；本函数不碰 HTTP。
 */
export async function createWebSession(
  deps: WebSessionDeps,
  input: { userId: string },
): Promise<IssuedWebSession> {
  const secret = generateOpaqueToken()
  const nowMs = deps.clock.nowMs()
  const expiresAt = new Date(nowMs + ttlMs())

  const rows = await deps.db
    .insert(webSessions)
    .values({
      sessionHash: hashOpaqueToken(secret),
      userId: input.userId,
      expiresAt,
      lastSeenAt: new Date(nowMs),
    })
    .returning({ id: webSessions.id })
  const row = rows[0]
  if (row === undefined) throw new Error('createWebSession: 未返回行')

  return { sessionId: row.id, secret, expiresAt }
}

/**
 * 解析一个 cookie 明文 ⇒ 主体；无效一律 `null`（**不抛** —— 「没登录」是正常分支，
 * 网页面的匿名 GET 必须照常渲染）。
 *
 * 顺带做三件事：过期删行、封禁清空、剩余 <6h 续期（返回值里告知是否要重发 cookie）。
 *
 * `last_seen_at` 走降频（`WEB_SESSION_LAST_SEEN_TOUCH_SECONDS`）：未续期且距上次活跃不足
 * 60s 时**一个字节都不写**（读路径不再把 `web_sessions` 变成写热点）。
 */
export async function resolveWebSession(
  deps: WebSessionDeps,
  secret: string | undefined | null,
): Promise<ResolvedWebSession | null> {
  if (typeof secret !== 'string' || secret.trim() === '') return null

  const nowMs = deps.clock.nowMs()
  const nowDate = new Date(nowMs)
  const sessionHash = hashOpaqueToken(secret.trim())

  const rows = await deps.db
    .select({
      id: webSessions.id,
      userId: webSessions.userId,
      expiresAt: webSessions.expiresAt,
      lastSeenAt: webSessions.lastSeenAt,
      revokedAt: webSessions.revokedAt,
      role: users.role,
      status: users.status,
    })
    .from(webSessions)
    .innerJoin(users, eq(users.id, webSessions.userId))
    .where(eq(webSessions.sessionHash, sessionHash))
    .limit(1)

  const row = rows[0]
  if (row === undefined) return null

  // 已撤销（硬删之外的防御性分支）：当作无效并清掉这一行
  if (row.revokedAt !== null) {
    await deps.db.delete(webSessions).where(eq(webSessions.id, row.id))
    return null
  }

  // 过期 ⇒ 硬删（不变式 3）
  if (row.expiresAt.getTime() <= nowMs) {
    await deps.db.delete(webSessions).where(eq(webSessions.id, row.id))
    deps.log?.info({ sessionHash: tokenFingerprint(secret) }, '网页会话已过期，行已删除')
    return null
  }

  // 封禁 / 注销中 / 已匿名化 ⇒ 该用户全部网页会话作废（不变式 4）
  if (row.status !== 'active') {
    await deps.db.delete(webSessions).where(eq(webSessions.userId, row.userId))
    deps.log?.warn(
      { sessionHash: tokenFingerprint(secret), status: row.status },
      '账号非 active，网页会话已全部作废',
    )
    return null
  }

  const renew = shouldRenewWebSession(row.expiresAt, nowMs)
  const renewedExpiresAt = renew ? new Date(nowMs + ttlMs()) : null

  // `expires_at` 只在**真的续期**时才写：`expiresAt` 列是 `NOT NULL`，把 `null`
  // 交给 drizzle 会直接编译失败（TS2345）。这里用 `=== null` 收窄而不是沿用 `renew`
  // 布尔，是为了让「要不要写 expires_at」与「要不要重发 Set-Cookie」由**同一个值**决定
  // （两处各判一次 `renew` 的话，将来改了一处就会出现「库续了、cookie 没续」的静默错位）。
  //
  // `last_seen_at` 降频（`WEB_SESSION_LAST_SEEN_TOUCH_SECONDS`）：不续期时最多每 60s 写一次，
  // 续期时必定写（那是一次「延期」而不是「活跃采样」）。
  const touchLastSeen =
    renewedExpiresAt !== null ||
    nowMs - row.lastSeenAt.getTime() >= WEB_SESSION_LAST_SEEN_TOUCH_SECONDS * 1000

  if (touchLastSeen) {
    const update =
      renewedExpiresAt === null
        ? { lastSeenAt: nowDate }
        : { lastSeenAt: nowDate, expiresAt: renewedExpiresAt }

    await deps.db.update(webSessions).set(update).where(eq(webSessions.id, row.id))
  }

  return {
    principal: {
      sessionId: row.id,
      userId: row.userId,
      role: row.role,
      expiresAt: renewedExpiresAt ?? row.expiresAt,
    },
    renewedExpiresAt,
  }
}

/** 按 cookie 明文删行（登出）。返回「删之前是否存在」。 */
export async function revokeWebSessionBySecret(
  deps: WebSessionDeps,
  secret: string,
): Promise<boolean> {
  const trimmed = secret.trim()
  if (trimmed === '') return false
  const deleted = await deps.db
    .delete(webSessions)
    .where(eq(webSessions.sessionHash, hashOpaqueToken(trimmed)))
    .returning({ id: webSessions.id })
  return deleted.length > 0
}

/** 按会话 id 删行（`/admin` 会话列表里的「踢掉这个浏览器」）。 */
export async function revokeWebSessionById(
  deps: WebSessionDeps,
  sessionId: string,
): Promise<boolean> {
  const deleted = await deps.db
    .delete(webSessions)
    .where(eq(webSessions.id, sessionId))
    .returning({ id: webSessions.id })
  return deleted.length > 0
}

/**
 * 删掉某用户的**全部**网页会话（登出全部 / 改密 / 封禁）。
 *
 * AUTH‑10④ / AUTH‑11② 的落点：改密成功后调它，于是所有浏览器的旧 cookie **立刻**失效
 * （不只是当前那个）。返回删掉的行数（用例据此断言「确实删了 N 行」）。
 */
export async function revokeAllWebSessionsForUser(
  deps: WebSessionDeps,
  userId: string,
): Promise<number> {
  const deleted = await deps.db
    .delete(webSessions)
    .where(eq(webSessions.userId, userId))
    .returning({ id: webSessions.id })
  return deleted.length
}

/**
 * 清理到期行（给 BE‑7 的 purge job 复用；也可由 `resolveWebSession` 之外的路径按需调用）。
 *
 * 只删 `expires_at < now` 且未撤销的行 —— `revoked_at` 分支不参与，因为撤销即硬删。
 */
export async function purgeExpiredWebSessions(deps: WebSessionDeps): Promise<number> {
  const nowDate = deps.clock.nowDate()
  const deleted = await deps.db
    .delete(webSessions)
    .where(and(lt(webSessions.expiresAt, nowDate), isNull(webSessions.revokedAt)))
    .returning({ id: webSessions.id })
  return deleted.length
}