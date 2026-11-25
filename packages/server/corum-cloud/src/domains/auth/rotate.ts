import { and, eq, isNull } from 'drizzle-orm'

import { devices, refreshTokens, users } from '../../db/schema.js'
import { writeAudit } from './audit.js'
import { AUTH_AUDIT_ACTIONS } from './codes.js'
import { ipHashOf } from './email-verify.js'
import { handleRefreshReuse } from './reuse-guard.js'
import { insertRefreshToken } from './sessions.js'
import type { AuthDeps } from './services.js'
import { hashOpaqueToken } from './tokens.js'

/**
 * refresh 轮换（A‑e，AUTH‑4）。**这是整个认证域唯一需要行级并发控制的地方**。
 *
 * 四条路径（step-02 AUTH‑4⑤ 要求端到端各覆盖一次）：
 *  1. **正常链**：命中未吊销行 ⇒ 旧行 `revoked_reason='rotated'` + `grace_until=now+45s`，
 *     新行 `rotated_from_id=旧行id`；
 *  2. **宽限期内重试**（F‑2）：命中的是「已 rotated 且 `now <= grace_until`」的行 ⇒
 *     视为网络重试：**正常签发新对**、写 `audit_logs(refresh.grace_used)`、**不吊销整设备**；
 *  3. **宽限期外重用**：`now > grace_until` ⇒ 交 `reuse-guard.ts`（该设备全部 refresh
 *     `reuse_detected` + 设备撤销 + 审计），调用方回 `401`；
 *  4. **并发双刷新**：两个请求同时拿同一个 refresh 进来。
 *
 * 并发为什么必须靠 `SELECT … FOR UPDATE` + 事务，而不是「查一次再写」：
 *  - 无锁时两个事务都读到「未吊销」，于是各自插入一条新行 ⇒ 同一个父行派生**两条活链**，
 *    且谁也没被标记成重用 —— 这就是「双发无界链」；
 *  - 加了行锁后第二个请求在锁上等待，拿到锁时读到的是**已提交的**新版本（`revoked_at`
 *    已写），于是走**宽限期**分支：它会把父行名下仍然存活的子行先撤掉，再签发新的一对。
 *    结果：**同一父行最多一条活 refresh**，链长有界，且父子关系可追溯。
 *  - 宽限期为此设了上限（45s 可配）：超出后同一父行的复现一律按泄露处置。
 */

export type RotateResult =
  | {
      kind: 'ok'
      userId: string
      deviceId: string
      accessToken: string
      refreshToken: string
      accessExpiresIn: number
      refreshTokenId: string
      /** 是否命中了宽限期（`true` ⇒ 这是重试而不是正常轮换）。 */
      graceUsed: boolean
    }
  | { kind: 'reuse_detected'; userId: string; deviceId: string; tokenId: string; revokedRefreshCount: number }
  | { kind: 'invalid' }
  | { kind: 'expired' }
  | { kind: 'device_revoked' }
  | { kind: 'account_banned' }

interface RotationPlan {
  /** 与 `RotateResult` 的 `'ok'` 刻意不同名：tx 只产出「该怎么轮换」，签发在事务外。 */
  kind: 'rotate'
  userId: string
  role: 'user' | 'admin'
  deviceId: string
  /**
   * 被本次轮换替换的父行 id（新行 `rotated_from_id` 的唯一来源）。
   *
   * 必须从事务里带出来：签发在事务外（`issueSession`），而 `row` 只活在事务回调内。
   * 漏传的后果是静默的 —— 新行 `rotated_from_id` 为 `NULL`，于是
   *  ① 轮换链不存在（AUTH‑4① 的父子追溯失效）；
   *  ② 宽限期分支「先撤掉同一父行下仍存活的子行」一条也匹配不到，
   *     「同一父行最多一条活 refresh」这条不变式在重试场景下直接失守。
   */
  rotatedFromId: string
  graceUsed: boolean
  /**
   * 事务内已经落库的那枚新 refresh（明文 + 行 id）。
   *
   * 为什么**插入必须在事务内**（2026‑12 review 修正）：原先「事务提交后再 insert 新行」留下
   * 一个双活窗口 —— 两个并发刷新都被行锁串行化后各自走完事务，然后**都在事务外**插入子行，
   * 于是同一个父行名下出现**两条活链**（`revoked_at IS NULL` 两行），「同一父行最多一条活
   * refresh」这条不变式只在串行重试下成立、在并发下失守。把插入挪进事务后，后到的那次
   * 事务在宽限期分支里能看到先到者已插入的子行并把它撤掉 ⇒ 活链恒为一条。
   *
   * JWT 的签名仍留在事务外（纯 CPU、不碰库，不该占用行锁）。
   */
  refreshToken: string
  refreshTokenId: string
}

/**
 * 轮换一次 refresh。
 *
 * 返回值是**判别联合**而不是异常：轮换失败有六种互不相同的语义（含 `expired` /
 * `device_revoked` / `reuse_detected`），路由层要据此决定状态码与错误码；让域层直接抛
 * HTTP 错误会把「事务内不该抛（抛了就回滚吊销动作）」这条约束搅乱 ——
 * 重用检测的三件事必须在**提交之后**仍然生效，所以在事务里返回结果、在事务外抛。
 */
export async function rotateRefreshToken(
  deps: AuthDeps,
  presentedToken: string,
  ip?: string | undefined,
): Promise<RotateResult> {
  const tokenHash = hashOpaqueToken(presentedToken)
  const nowDate = deps.clock.nowDate()
  const nowMs = nowDate.getTime()
  const graceMs = deps.limits.graceWindowSeconds * 1000
  const ipHash = ipHashOf(deps, ip)

  const plan = await deps.db.transaction(async (tx): Promise<RotationPlan | RotateResult> => {
    // ① 行锁：同一 refresh 的并发刷新在这里串行化（并发判据的唯一实现）
    const rows = await tx
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, tokenHash))
      .limit(1)
      .for('update')
    const row = rows[0]
    if (row === undefined) return { kind: 'invalid' }

    if (row.expiresAt.getTime() <= nowMs) return { kind: 'expired' }

    const deviceRows = await tx
      .select({ id: devices.id, revokedAt: devices.revokedAt })
      .from(devices)
      .where(eq(devices.id, row.deviceId))
      .limit(1)
    const device = deviceRows[0]
    if (device === undefined || device.revokedAt !== null) {
      return { kind: 'device_revoked' }
    }

    const userRows = await tx
      .select({ id: users.id, role: users.role, status: users.status })
      .from(users)
      .where(eq(users.id, row.userId))
      .limit(1)
    const user = userRows[0]
    if (user === undefined) return { kind: 'invalid' }
    if (user.status === 'banned') return { kind: 'account_banned' }

    if (row.revokedAt === null) {
      // ── ① 正常轮换 ────────────────────────────────────────────────────────
      await tx
        .update(refreshTokens)
        .set({
          revokedAt: nowDate,
          revokedReason: 'rotated',
          // F‑2：宽限期只对 'rotated' 行有意义（DB CHECK 也这么约束）
          graceUntil: new Date(nowMs + graceMs),
        })
        .where(eq(refreshTokens.id, row.id))
      await tx.update(devices).set({ lastSeenAt: nowDate }).where(eq(devices.id, device.id))
      // **插入在事务内**（双活窗口的修法，见 `RotationPlan#refreshToken`）
      const inserted = await insertRefreshToken(tx, deps, {
        userId: row.userId,
        deviceId: device.id,
        rotatedFromId: row.id,
        // 新行是**活的** ⇒ `grace_until` 必须为 NULL（DB CHECK：宽限只属于 'rotated' 行）
        graceUntil: null,
        issuedAt: nowDate,
      })
      return {
        kind: 'rotate',
        userId: row.userId,
        role: user.role,
        deviceId: device.id,
        rotatedFromId: row.id,
        graceUsed: false,
        refreshToken: inserted.refreshToken,
        refreshTokenId: inserted.refreshTokenId,
      }
    }

    const withinGrace =
      row.revokedReason === 'rotated' &&
      row.graceUntil !== null &&
      nowMs <= row.graceUntil.getTime()

    if (withinGrace) {
      // ── ② 宽限期内的重试（F‑2）────────────────────────────────────────────
      // 先撤掉同一父行下仍然存活的子行：保证「一个父行最多一条活链」，
      // 这样并发/连击重试不会把 token 数量放大成无界（AUTH-4⑤「不能双发无界链」）。
      //
      // **宽限窗口不重新武装**（2026-12 review 修正）：被撤的子行继承**父行原本的**
      // `graceUntil`，而不是 `now + 45s`。原写法让每个被撤的子行都拿到一枚「从现在
      // 起算 45s」的新窗口，于是「重放父 → 拿到子 → 子被撤后再重放子」可以把会话
      // 无限续期（每跳一次 +45s，窗口永不到期）。继承之后，整条链的容错窗口**收敛到
      // 首次轮换给出的那一刻**，过了就一律按重用处置。
      if (row.graceUntil === null) {
        // 理论上不可达（`withinGrace` 已判非 null）；写死在这里是为了让 CHECK 的
        // 前提在类型层面也成立，而不是靠 `as`。
        return { kind: 'invalid' }
      }
      await tx
        .update(refreshTokens)
        .set({ revokedAt: nowDate, revokedReason: 'rotated', graceUntil: row.graceUntil })
        .where(and(eq(refreshTokens.rotatedFromId, row.id), isNull(refreshTokens.revokedAt)))
      await tx.update(devices).set({ lastSeenAt: nowDate }).where(eq(devices.id, device.id))
      await writeAudit(tx, {
        action: AUTH_AUDIT_ACTIONS.refreshGraceUsed,
        actorUserId: row.userId,
        targetType: 'device',
        targetId: device.id,
        ipHash,
        metadata: {
          deviceId: device.id,
          refreshTokenId: row.id,
          graceWindowSeconds: deps.limits.graceWindowSeconds,
          // 审计里带上「这次容错窗口的绝对截止时刻」，便于事后核对「有没有被续期」
          graceUntil: row.graceUntil.toISOString(),
        },
      })
      const inserted = await insertRefreshToken(tx, deps, {
        userId: row.userId,
        deviceId: device.id,
        rotatedFromId: row.id,
        graceUntil: null,
        issuedAt: nowDate,
      })
      return {
        kind: 'rotate',
        userId: row.userId,
        role: user.role,
        deviceId: device.id,
        rotatedFromId: row.id,
        graceUsed: true,
        refreshToken: inserted.refreshToken,
        refreshTokenId: inserted.refreshTokenId,
      }
    }

    if (row.revokedReason === 'rotated') {
      // ── ③ 宽限期外重用（AUTH-4③）──────────────────────────────────────────
      const outcome = await handleRefreshReuse(tx, {
        userId: row.userId,
        deviceId: device.id,
        tokenId: row.id,
        nowDate,
        ipHash,
      })
      return {
        kind: 'reuse_detected',
        userId: row.userId,
        deviceId: device.id,
        tokenId: row.id,
        revokedRefreshCount: outcome.revokedRefreshCount,
      }
    }

    // 登出 / 改密 / 重置 / 管理吊销之后拿旧 token 来刷新：语义就是「这条凭证已失效」，
    // 不是泄露事件（否则每次登出后的重试都会把设备判定成被攻破）。
    return { kind: 'invalid' }
  })

  if (plan.kind !== 'rotate') return plan

  // ④ 事务外**只做签名**（纯 CPU、不碰库）：refresh 行已在事务内落库并带回明文。
  // 把签名放到事务外是有意的 —— JWT 的 EdDSA 签名虽然快，但没有理由占着父行的行锁。
  const access = await deps.tokens.sign({
    userId: plan.userId,
    role: plan.role,
    deviceId: plan.deviceId,
  })
  return {
    kind: 'ok',
    userId: plan.userId,
    deviceId: plan.deviceId,
    accessToken: access.token,
    refreshToken: plan.refreshToken,
    accessExpiresIn: access.expiresInSeconds,
    refreshTokenId: plan.refreshTokenId,
    graceUsed: plan.graceUsed,
  }
}