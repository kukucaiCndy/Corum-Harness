import { and, desc, eq, isNotNull, isNull } from 'drizzle-orm'

import type { CloudSession } from '@corum/corum-cloud-contract'

import { devices, refreshTokens, users } from '../../db/schema.js'
import { createApiError } from '../../http/errors.js'
import type { DbWriter } from './audit.js'
import type { AuthDeps } from './services.js'
import { generateOpaqueToken, hashOpaqueToken } from './tokens.js'

/**
 * 设备与 refresh 会话的**唯一写入口**（AUTH‑3 / AUTH‑8 / AUTH‑4 共用）。
 *
 * 三条不变量（改动前先读）：
 *  1. **明文 refresh 只出现过一次**：`issueRefreshToken()` 的返回值是它唯一的明文副本，
 *     之后库里只有 `token_hash`（SHA‑256 原始 32 字节）。任何「再查一次拿明文」的写法都
 *     不可能成立 —— 这是不存明文的意思；
 *  2. **`devices` 是会话的载体**：refresh 绑 `device_id`，access 的 claims 里也带
 *     `deviceId`。两设备登录 ⇒ 两条 `devices` + 两条互不影响的 refresh 链（AUTH‑3④）；
 *  3. **吊销只走本文件的三个函数**（按 user / 按 device / 按单条）。散着写 `update
 *     refresh_tokens set revoked_at` 是「同一状态有多个写者」，Step 4 的轮换逻辑会漏判。
 */

/** `refresh_tokens.revoked_reason` 的取值（与 schema 的 pgEnum 同源）。 */
export type RefreshRevokedReason = NonNullable<
  typeof refreshTokens.$inferInsert.revokedReason
>

export interface DeviceSeed {
  userId: string
  name: string
  platform: string
}

/**
 * 新建一条设备行（登录 / device-code 兑换都会走它）。
 *
 * `writer` 与 `insertRefreshToken()` / `issueSession()` 同一口径（连接池或事务）：
 * device-code 的兑换必须在**一个事务**里「烧票 → 建设备 → 签 token」（AUTH‑7④ 的一次性
 * 判定），所以这条插入也要能落在 `tx` 上 —— 否则要么在事务外留下一条幽灵设备行，
 * 要么在 `device-code.ts` 里抄一份插入语句（两份列清单必然漂移）。
 */
export async function createDevice(
  deps: AuthDeps,
  seed: DeviceSeed,
  writer: DbWriter = deps.db,
): Promise<{ id: string }> {
  const now = deps.clock.nowDate()
  const rows = await writer
    .insert(devices)
    .values({
      userId: seed.userId,
      name: seed.name,
      platform: seed.platform,
      firstSeenAt: now,
      lastSeenAt: now,
    })
    .returning({ id: devices.id })
  const row = rows[0]
  if (row === undefined) throw new Error('createDevice: 未返回行')
  return row
}

export interface IssuedSession {
  deviceId: string
  accessToken: string
  refreshToken: string
  accessExpiresIn: number
  refreshTokenId: string
}

export interface IssueSessionInput {
  userId: string
  role: 'user' | 'admin'
  deviceId: string
  /** 轮换链的父行（AUTH‑4①；首次登录为 `null`）。 */
  rotatedFromId?: string | null
}

export interface InsertRefreshTokenInput {
  userId: string
  deviceId: string
  /** 轮换链的父行；首次登录为 `null`/省略。 */
  rotatedFromId?: string | null
  /**
   * 宽限期截止时刻。**只有「正在被轮换掉的父行」才允许有值**（DB CHECK：
   * `grace_until IS NULL OR revoked_reason = 'rotated'`）；新签发的活行必须传 `null`。
   */
  graceUntil?: Date | null
  /** 签发时刻（缺省取注入时钟的「现在」）。 */
  issuedAt?: Date | undefined
}

export interface InsertedRefreshToken {
  refreshTokenId: string
  /** 明文 refresh —— **这是它唯一一次存在**，之后库里只有 `token_hash`。 */
  refreshToken: string
}

/**
 * 只做「造一枚 refresh 并落库」，不签 access。
 *
 * 单独抽出来的理由（2026‑12 review 修正的双活窗口）：`rotate.ts` 必须在**轮换事务内**
 * 插入新行，否则「事务提交后才插入」会让两个并发刷新各自插入一条子行 ⇒ 同一父行下
 * 两条活链。把插入与事务解耦后，`issueSession()`（登录路径，无并发约束）继续复用同一份
 * 实现，不会出现「两处各写一份插入逻辑」。
 *
 * `writer` 既可以是连接池也可以是事务（`DbWriter` 同款口径）。
 */
export async function insertRefreshToken(
  writer: DbWriter,
  deps: AuthDeps,
  input: InsertRefreshTokenInput,
): Promise<InsertedRefreshToken> {
  const issuedAt = input.issuedAt ?? deps.clock.nowDate()
  const refreshToken = generateOpaqueToken()
  const rows = await writer
    .insert(refreshTokens)
    .values({
      userId: input.userId,
      deviceId: input.deviceId,
      tokenHash: hashOpaqueToken(refreshToken),
      issuedAt,
      expiresAt: new Date(issuedAt.getTime() + deps.limits.refreshTtlSeconds * 1000),
      rotatedFromId: input.rotatedFromId ?? null,
      graceUntil: input.graceUntil ?? null,
    })
    .returning({ id: refreshTokens.id })
  const row = rows[0]
  if (row === undefined) throw new Error('insertRefreshToken: refresh token 未返回行')
  return { refreshTokenId: row.id, refreshToken }
}

/**
 * 签发一对 token（access JWT + 不透明 refresh），并把 refresh 落库。
 *
 * **不在这里做轮换判定**：谁该被吊销、宽限期是否命中，属于 `rotate.ts` 的事务；
 * 本函数只负责「造一对新的」。登录 / device-code 兑换走这条；轮换走
 * `insertRefreshToken()` + 事务外签名（见 `rotate.ts`）。
 */
export async function issueSession(
  deps: AuthDeps,
  input: IssueSessionInput,
  writer: DbWriter = deps.db,
): Promise<IssuedSession> {
  const inserted = await insertRefreshToken(writer, deps, {
    userId: input.userId,
    deviceId: input.deviceId,
    rotatedFromId: input.rotatedFromId ?? null,
    graceUntil: null,
  })

  const access = await deps.tokens.sign({
    userId: input.userId,
    role: input.role,
    deviceId: input.deviceId,
  })
  return {
    deviceId: input.deviceId,
    accessToken: access.token,
    refreshToken: inserted.refreshToken,
    accessExpiresIn: access.expiresInSeconds,
    refreshTokenId: inserted.refreshTokenId,
  }
}

/**
 * 关掉「历史 rotated 行」的宽限窗口（`grace_until = NULL`），按用户或按设备收窄。
 *
 * **为什么必须单独做一条 UPDATE**（终验 F1，2026‑12）：上面两个吊销函数的 UPDATE 只碰
 * `revoked_at IS NULL` 的**活行**，而**已经被轮换掉的父行仍然是一枚可用的凭证** —— 只要
 * 它的 `grace_until` 还在未来，`rotate.ts` 的宽限分支（②）就抢在「`password_reset` /
 * `logout` ⇒ invalid」之前把这枚旧 refresh 当成网络重试，**换出一对全新的 token**。
 * 于是改密 / 重置 / `allDevices` 登出承诺的「所有会话立刻失效」留下一个 45s 的绕过口
 * （实测：改密 204 后重放父 refresh ⇒ 200 + 库里重新出现一条活 refresh）。
 *
 * **只清 `grace_until`**：不动 `revoked_at` / `revoked_reason`、不删行、不写审计 ——
 * 轮换链的追溯（AUTH‑4①）与既有审计事实都必须原样保留。清空之后，同一枚父 refresh
 * 在宽限分支上的前置条件（`grace_until` 非空且未过期）不再成立 ⇒ 一律落进重用检测（③）
 * ⇒ `401`。**F‑2 的 45s 容错窗口本身不受影响**：没有吊销动作时父行照旧带着宽限期，
 * 45s 内的正常网络重试仍然是 200。
 *
 * 必须在**同一个事务里**紧跟着主 UPDATE 跑（改密 / 重置的调用点传的是 `tx`）：否则
 * 「活行已撤、旧父行的宽限窗口还开着」的中间态就是 F1 本身。
 */
async function closeRotatedGraceWindows(
  writer: DbWriter,
  scope: { userId: string } | { deviceId: string },
): Promise<number> {
  const owner =
    'userId' in scope
      ? eq(refreshTokens.userId, scope.userId)
      : eq(refreshTokens.deviceId, scope.deviceId)
  const rows = await writer
    .update(refreshTokens)
    .set({ graceUntil: null })
    .where(
      and(
        owner,
        eq(refreshTokens.revokedReason, 'rotated'),
        // 只碰「还开着窗口」的行：已经是 NULL 的行不必写（也让返回条数可解释）
        isNotNull(refreshTokens.graceUntil),
      ),
    )
    .returning({ id: refreshTokens.id })
  return rows.length
}

/**
 * 按用户吊销全部仍有效的 refresh（改密 / 重置 / `allDevices` 登出）。
 *
 * 两件事在同一事务内完成（顺序不可颠倒）：
 *  1. 活行 ⇒ `revoked_at` + `reason`；
 *  2. 该用户**全部**历史 `rotated` 行的 `grace_until` 清空（不限 `revoked_at` 是否为空）
 *     —— 否则 F‑2 的宽限窗口会绕过「所有会话失效」的承诺，见 `closeRotatedGraceWindows()`。
 *
 * 返回的是**活行**条数（审计 `metadata.revokedRefreshCount` 的口径不变）。
 */
export async function revokeAllRefreshForUser(
  writer: DbWriter,
  userId: string,
  reason: RefreshRevokedReason,
  nowDate: Date,
): Promise<number> {
  const rows = await writer
    .update(refreshTokens)
    .set({ revokedAt: nowDate, revokedReason: reason, graceUntil: null })
    .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)))
    .returning({ id: refreshTokens.id })
  await closeRotatedGraceWindows(writer, { userId })
  return rows.length
}

/**
 * 按设备吊销（登出单设备 / 撤销设备 / 重用检测）。
 *
 * 与按用户同形：活行吊销 + 该设备历史 `rotated` 行的 `grace_until` 一并清空。后者的必要性
 * 在于「撤销」这个语义**不能被宽限窗口绕过** —— 设备行标记撤销之后 `rotate.ts` 会先撞
 * `device_revoked`，但那两条语句之间仍有一个窗口；而且 `logout`（点名单条）只吊销一条
 * refresh、随后才标记设备，中间的活行更不该靠 45s 窗口续命。
 */
export async function revokeAllRefreshForDevice(
  writer: DbWriter,
  deviceId: string,
  reason: RefreshRevokedReason,
  nowDate: Date,
): Promise<number> {
  const rows = await writer
    .update(refreshTokens)
    .set({ revokedAt: nowDate, revokedReason: reason, graceUntil: null })
    .where(and(eq(refreshTokens.deviceId, deviceId), isNull(refreshTokens.revokedAt)))
    .returning({ id: refreshTokens.id })
  await closeRotatedGraceWindows(writer, { deviceId })
  return rows.length
}

/** 吊销单条 refresh（登出时点名的那一条）。 */
export async function revokeRefreshById(
  writer: DbWriter,
  tokenId: string,
  reason: RefreshRevokedReason,
  nowDate: Date,
): Promise<void> {
  await writer
    .update(refreshTokens)
    .set({ revokedAt: nowDate, revokedReason: reason, graceUntil: null })
    .where(eq(refreshTokens.id, tokenId))
}

/** 标记设备已撤销（撤销该设备后 refresh 立刻 401 的判据之一）。 */
export async function markDeviceRevoked(
  writer: DbWriter,
  deviceId: string,
  nowDate: Date,
): Promise<void> {
  await writer.update(devices).set({ revokedAt: nowDate }).where(eq(devices.id, deviceId))
}

/** 按用户撤销全部设备（`logout { allDevices: true }`）。 */
export async function markAllDevicesRevoked(
  writer: DbWriter,
  userId: string,
  nowDate: Date,
): Promise<void> {
  await writer
    .update(devices)
    .set({ revokedAt: nowDate })
    .where(and(eq(devices.userId, userId), isNull(devices.revokedAt)))
}

/** 设备行（登出/撤销时要判「这条 refresh 属于谁」）。 */
export interface DeviceRowView {
  id: string
  userId: string
  name: string
  platform: string
  firstSeenAt: Date
  lastSeenAt: Date
  revokedAt: Date | null
}

export async function findDevice(
  writer: DbWriter,
  deviceId: string,
): Promise<DeviceRowView | null> {
  const rows = await writer
    .select({
      id: devices.id,
      userId: devices.userId,
      name: devices.name,
      platform: devices.platform,
      firstSeenAt: devices.firstSeenAt,
      lastSeenAt: devices.lastSeenAt,
      revokedAt: devices.revokedAt,
    })
    .from(devices)
    .where(eq(devices.id, deviceId))
    .limit(1)
  return rows[0] ?? null
}

/**
 * `GET /auth/sessions`（A‑g）。
 *
 * 只列**未撤销**的设备，按 `last_seen_at` 倒序；`current` = 与本次请求 access 的
 * `deviceId` 相同。撤销过的设备不进列表（用户在 UI 上「已登出」的设备不该继续出现）。
 */
export async function listSessions(
  deps: AuthDeps,
  userId: string,
  currentDeviceId: string | null,
): Promise<CloudSession[]> {
  const rows = await deps.db
    .select({
      id: devices.id,
      name: devices.name,
      platform: devices.platform,
      firstSeenAt: devices.firstSeenAt,
      lastSeenAt: devices.lastSeenAt,
    })
    .from(devices)
    .where(and(eq(devices.userId, userId), isNull(devices.revokedAt)))
    .orderBy(desc(devices.lastSeenAt))
  return rows.map((row) => ({
    deviceId: row.id,
    name: row.name,
    platform: row.platform,
    firstSeenAt: row.firstSeenAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
    current: row.id === currentDeviceId,
  }))
}

export interface LogoutInput {
  refreshToken?: string | undefined
  allDevices?: boolean | undefined
}

/**
 * `POST /auth/logout`（A‑f）。
 *
 * 三种形态，语义各不相同（别合并成一条 UPDATE）：
 *  - `allDevices: true` ⇒ 该用户**全部** refresh + 全部设备吊销；
 *  - 给了 `refreshToken` ⇒ 只吊销那一条（及其设备）。不属于本人的 refresh ⇒ 404
 *    （既不确认也不否认别人的 token 存在，但也不假装成功）；
 *  - 两者都没给 ⇒ 吊销**当前设备**（access 的 `deviceId`）。
 */
export async function logout(
  deps: AuthDeps,
  actor: { userId: string; deviceId: string | null },
  input: LogoutInput,
): Promise<void> {
  const nowDate = deps.clock.nowDate()
  if (input.allDevices === true) {
    await revokeAllRefreshForUser(deps.db, actor.userId, 'logout', nowDate)
    await markAllDevicesRevoked(deps.db, actor.userId, nowDate)
    return
  }
  if (input.refreshToken !== undefined) {
    const rows = await deps.db
      .select({ id: refreshTokens.id, userId: refreshTokens.userId, deviceId: refreshTokens.deviceId })
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, hashOpaqueToken(input.refreshToken)))
      .limit(1)
    const row = rows[0]
    if (row === undefined || row.userId !== actor.userId) {
      throw createApiError(404, 'not_found', '会话不存在')
    }
    await revokeRefreshById(deps.db, row.id, 'logout', nowDate)
    await markDeviceRevoked(deps.db, row.deviceId, nowDate)
    return
  }
  if (actor.deviceId === null) {
    throw createApiError(400, 'bad_request', '缺少 refreshToken 或 deviceId，无法确定要登出的会话')
  }
  await revokeAllRefreshForDevice(deps.db, actor.deviceId, 'logout', nowDate)
  await markDeviceRevoked(deps.db, actor.deviceId, nowDate)
}

/**
 * `DELETE /auth/sessions/:deviceId`（A‑h）。
 *
 * 撤销**指定**设备：该设备的 refresh 全部 `revoked_reason='logout'` + 设备行标记撤销。
 * 其它设备完全不受影响（AUTH‑8③ 的判据）。不属于本人的设备 ⇒ 404。
 */
export async function revokeDevice(
  deps: AuthDeps,
  input: { userId: string; deviceId: string },
): Promise<void> {
  const nowDate = deps.clock.nowDate()
  const device = await findDevice(deps.db, input.deviceId)
  if (device === null || device.userId !== input.userId) {
    throw createApiError(404, 'not_found', '设备不存在')
  }
  await revokeAllRefreshForDevice(deps.db, device.id, 'logout', nowDate)
  await markDeviceRevoked(deps.db, device.id, nowDate)
}

/** `Me` 投影（`GET /me` 与 A‑d 的 `user` 同形，由 `corum-cloud-contract` 单一钉死）。 */
export function toMeRow(row: typeof users.$inferSelect): {
  id: string
  email: string
  emailVerified: boolean
  displayName: string
  avatarUrl: string | null
  bio: string | null
  locale: string
  role: 'user' | 'admin'
  publisherName: string | null
  createdAt: string
} {
  const displayName =
    row.displayName !== null && row.displayName.trim() !== ''
      ? row.displayName
      : row.email.split('@')[0] ?? row.email
  return {
    id: row.id,
    email: row.email,
    emailVerified: row.emailVerifiedAt !== null,
    displayName,
    // P0 的头像 URL 由 PROF-2 的静态路由提供；未上传时为 null（不用空串冒充）
    avatarUrl: null,
    bio: row.bio,
    locale: row.locale ?? 'zh-CN',
    role: row.role,
    publisherName: row.publisherName,
    createdAt: row.createdAt.toISOString(),
  }
}