import { writeAudit, type DbWriter } from './audit.js'
import { AUTH_AUDIT_ACTIONS } from './codes.js'
import { markDeviceRevoked, revokeAllRefreshForDevice } from './sessions.js'

/**
 * refresh 重用检测的**处置动作**（F‑2 的另一半，AUTH‑4③）。
 *
 * 触发条件（唯一一处判定，见 `rotate.ts`）：收到的 refresh 命中一行
 * `revoked_at IS NOT NULL AND revoked_reason='rotated'` **且 `now > grace_until`**。
 * 也就是说：宽限期内的复现是网络重试（放行 + 记 `grace_used`），**过了宽限期**才算泄露。
 *
 * 处置（三件事同事务，缺一不算）：
 *  1. 该 **device** 下全部仍有效的 refresh 置 `revoked_reason='reuse_detected'`；
 *  2. 该设备标记 `revoked_at`（此后它的任何 refresh 都被判 `device_revoked`）；
 *  3. `audit_logs(refresh_reuse_detected)` 一行（actor=用户，target=device）。
 *
 * 为什么只吊销**该设备**而不是该用户所有设备：reference/api.md §5.2 与 step-02 AUTH‑4③
 * 的措辞都是「该 device 下全部 refresh」。按设备收敛既覆盖了「一台机器上的 token 被盗」，
 * 又不会让「手机上的误判」把用户在桌面端的会话一起踢掉 —— 后者是 F‑2 明确要避免的
 * 「莫名其妙掉登录」。要扩到全用户是**策略变更**，不是本文件的实现细节。
 *
 * access token 不受影响（无状态，最多 15min 自然过期）；deviceId 黑名单属 Step 8（SEC 线），
 * 这里不假装已经具备即时吊销能力。
 */

export interface RefreshReuseParams {
  userId: string
  deviceId: string
  /** 被重用的那条 refresh 行 id（审计定位用）。 */
  tokenId: string
  nowDate: Date
  ipHash?: Buffer | null
}

export interface RefreshReuseOutcome {
  revokedRefreshCount: number
}

export async function handleRefreshReuse(
  writer: DbWriter,
  params: RefreshReuseParams,
): Promise<RefreshReuseOutcome> {
  const revokedRefreshCount = await revokeAllRefreshForDevice(
    writer,
    params.deviceId,
    'reuse_detected',
    params.nowDate,
  )
  await markDeviceRevoked(writer, params.deviceId, params.nowDate)
  await writeAudit(writer, {
    action: AUTH_AUDIT_ACTIONS.refreshReuseDetected,
    actorUserId: params.userId,
    targetType: 'device',
    targetId: params.deviceId,
    ipHash: params.ipHash ?? null,
    metadata: {
      deviceId: params.deviceId,
      refreshTokenId: params.tokenId,
      revokedRefreshCount,
      // 只记「怎么判定的」，不记 token 明文/哈希
      policy: 'device_scoped_revocation',
    },
  })
  return { revokedRefreshCount }
}