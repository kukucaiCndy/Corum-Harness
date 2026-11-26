import { randomInt } from 'node:crypto'

import { and, eq, gt } from 'drizzle-orm'

import type { Me, CloudDeviceTokenErrorCode } from '@corum/corum-cloud-contract'

import { ConfigError } from '../../config.js'
import { deviceCodes, users } from '../../db/schema.js'
import { DEVICE_WEB_PATHS, USER_CODE_QUERY_PARAM } from '../../web/device/paths.js'
import { isUniqueViolation } from './register.js'
import { createDevice, issueSession, toMeRow } from './sessions.js'
import type { AuthDeps } from './services.js'
import { generateOpaqueToken, hashOpaqueToken } from './tokens.js'

/**
 * device-code 批准流（AUTH‑7；RFC 8628 形态，后端自任 issuer）。
 *
 * ## 三个端点，本文件是**唯一业务实现**
 *
 * | 端点 | 谁接 | 本文件的函数 |
 * | --- | --- | --- |
 * | A‑m `POST /auth/device/code`（公开） | `domains/auth/routes.ts` | `requestDeviceCode()` |
 * | A‑n `POST /auth/device/token`（公开） | `domains/auth/routes.ts` | `pollDeviceToken()` |
 * | A‑o `GET/POST /device`（网页，WebSession + CSRF） | `web/device/routes.ts` | `findPendingDeviceCode()` / `decideDeviceCode()` |
 *
 * 路由层只做「入参 → 域函数 → 状态码/错误码映射」，不在这里之外再写一份判定。
 *
 * ## 票的两半（为什么明文只在响应里活一次）
 *
 * - **`deviceCode`**：32B CSPRNG（`generateOpaqueToken()`，base64url 43 字符）。桌面端持有它
 *   轮询，**库里只有 SHA‑256**（`device_codes.device_code_hash`，UNIQUE）——与
 *   `refresh_tokens` / `password_resets` 同一口径（`docs/user-management/reference/data-model.md` §6.1）。
 *   于是「拿到一份数据库 dump」不等于「能兑换任意在途设备码」。
 * - **`userCode`**：人读短码，`XXXX-XXXX`（见下）。它**不是**凭据（单独拿到它不能换 token，
 *   还要在浏览器里用**已登录的网页会话**点批准），所以它明文落库并带 UNIQUE 索引。
 *
 * ## `userCode` 规格（AUTH‑7⑧，F‑3）
 *
 * Crockford base32 去掉易混字符后的 30 字母表（`23456789A…Z`，**没有** `0 O 1 I L U`），
 * 8 位 ⇒ 30^8 ≈ 6.6e11 组合（≈ 39 bit 熵）。`XXXX-XXXX` 只是**展示形态**：库里与比较
 * 一律用同一个带横线的规范形态（`formatUserCode()`），否则「用户输入带横线的码查不到」
 * 这类缺陷只在联调时现形。
 *
 * 归一化（`normalizeUserCode()`）只做**无损**变换：大写 + 去掉分隔符（空格/横线/下划线/点）。
 * 故意**不做** Crockford 的 `O→0 / I,L→1` 折算 —— 那个折算的前提是字母表里含 `0` 与 `1`，
 * 而这里的字母表把它们全部剔除了，折算只会把一个合法码改成另一个不存在的码。
 *
 * ## `slow_down`（AUTH‑7③）与 `device-poll` 硬限流（SEC‑1⑤）是**两件事**
 *
 * - 协议退避：`interval_s` 与 `last_polled_at` 判定「轮询快于间隔」⇒ `slow_down` 且
 *   `interval = 基准 + 5`，**每次再快就再加 5，上限 60**，并把新值**持久**回 `interval_s`
 *   （客户端不是唯一记得这件事的一方）。
 * - 硬上限：`device-poll` 桶（`src/http/rate-limit.ts`，120/5min/IP）由路由层消费，
 *   与本文件无关。两者互不替代：桶挡住的是「炸库」，`slow_down` 挡的是「不合规的轮询节奏」。
 *
 * ## 一次性兑换（AUTH‑7④）
 *
 * 「同一 deviceCode 只能兑换一次」不靠读后判断，而靠**条件更新**：
 * `UPDATE … SET status='redeemed' WHERE id = ? AND status = 'approved'`。并发的第二轮
 * 拿到 0 行 ⇒ 退回 `expired_token`。判定与写入是**同一条语句**，中间没有窗口。
 * 设备创建 + refresh 落库在同一条事务里（`createDevice()` / `issueSession()` 都接受
 * `writer`）：事务失败则票**也**回到 `approved`（整体回滚），不会出现「票已烧、凭据没发」。
 */

/** 票的有效期（秒）：10 分钟（api.md §5.2 定稿值，AUTH‑7① 的 `expiresIn`）。 */
export const DEVICE_CODE_TTL_SECONDS = 600

/** 轮询基准间隔（秒，AUTH‑7① 的 `interval`）。 */
export const DEVICE_CODE_INTERVAL_SECONDS = 5

/** 每次 `slow_down` 的步长（秒，RFC 8628 / AUTH‑7③）。 */
export const DEVICE_CODE_INTERVAL_STEP_SECONDS = 5

/** 间隔上限（秒，AUTH‑7③ 的「上限 60」）。DB 侧同一条约束见 `device_codes_interval_s_range`。 */
export const DEVICE_CODE_INTERVAL_MAX_SECONDS = 60

/**
 * 人读码字母表：Crockford base32 去掉 `0 O 1 I L U`（30 个符号）。
 *
 * 为什么要去：这六个字符在无衬线字体里两两相似（`0/O`、`1/I/L`、`U/V` 的边缘情形），
 * 而 userCode 是**人眼读、人手敲**的短码 —— 相像字符直接把「正确的人」变成「失败尝试」，
 * 而失败尝试正好消耗 F‑3 的冷却额度（善意的用户被自己的键盘锁在门外）。
 */
export const USER_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ'

/** 人读码的位数（去掉横线后）。 */
export const USER_CODE_LENGTH = 8

/** 展示时的分组长度（`XXXX-XXXX`）。 */
export const USER_CODE_GROUP_LENGTH = 4

/** 归一化后的合法形态（8 位字母表内字符）。 */
const USER_CODE_PATTERN = new RegExp(`^[${USER_CODE_ALPHABET}]{${USER_CODE_LENGTH}}$`)

/** 同一张票的 userCode 分配重试次数（30^8 空间下 2 次仍碰撞 ≈ 不可能）。 */
const USER_CODE_ALLOCATION_ATTEMPTS = 4

/**
 * 批准页的 IP 粗粒度归属：**P0 固定「未知地点」**（而不是隐藏该行）。
 *
 * F‑3 / api.md §5.2 要求「无法判定时明确写『未知地点』而不隐藏该项」——所以这条**不是**
 * 占位文案，而是**当前部署能力下的正确渲染**：
 *  · `device_codes` 表没有 `ip_hash` 列（data-model §6.1 的列清单里没有它），本单元不改
 *    表结构 ⇒ 票本身没有来源地址可展示；
 *  · P0 也没有 IP 地理位置库 / 反代归属头的解析器。
 * 将来接线时只改 `describeCoarseLocation()` 这一个函数（返回值直接进模板的第 4 项），
 * 页面结构、转义与用例都不用动。
 */
export const COARSE_LOCATION_UNKNOWN = '未知地点'

/**
 * A‑n 的四个非致命失败码（落在**统一信封的 `error.code`** 上，见 api.md A‑n 注）。
 *
 * `satisfies` 把这张表钉在契约枚举上：契约把某个码改名，这里当场编不过。
 */
export const DEVICE_TOKEN_ERROR_CODES = {
  authorizationPending: 'authorization_pending',
  slowDown: 'slow_down',
  expiredToken: 'expired_token',
  accessDenied: 'access_denied',
} as const satisfies Record<string, CloudDeviceTokenErrorCode>

/** 设备名兜底（客户端自报可能为空/空串；`devices.name` NOT NULL）。 */
export const DEFAULT_DEVICE_NAME = '未命名设备'

/** 平台兜底：**不猜**（猜错的平台会误导 F‑3 的批准页）。 */
export const DEFAULT_DEVICE_PLATFORM = 'unknown'

// ─────────────────────────────────────────────────────────────────────────────
// userCode：生成 / 归一化 / 展示
// ─────────────────────────────────────────────────────────────────────────────

/** 生成一个 8 位人读码（无横线形态）。`randomInt` 是无偏的（`% 30` 会偏 16/256）。 */
export function generateUserCode(): string {
  let out = ''
  for (let index = 0; index < USER_CODE_LENGTH; index += 1) {
    out += USER_CODE_ALPHABET[randomInt(0, USER_CODE_ALPHABET.length)]
  }
  return out
}

/** 8 位无横线形态 ⇒ 展示/落库形态（`XXXX-XXXX`）。 */
export function formatUserCode(raw: string): string {
  const groups: string[] = []
  for (let index = 0; index < raw.length; index += USER_CODE_GROUP_LENGTH) {
    groups.push(raw.slice(index, index + USER_CODE_GROUP_LENGTH))
  }
  return groups.join('-')
}

/**
 * 用户输入 ⇒ 规范形态（大写、去分隔符），非法形状返回 `null`。
 *
 * 只做无损变换：大写 + 丢掉空格/横线/下划线/点。**不**做 `O→0` 类折算（理由见文件头）。
 * 非法形状（位数不对 / 含字母表外字符）返回 `null`，由调用方按「查不到」处理 ——
 * 这条路**不消耗**数据库查询，但**要**记一次失败（否则「形状对不对」会变成一条免费探针）。
 */
export function normalizeUserCode(input: string): string | null {
  const stripped = input
    .toUpperCase()
    .replace(/[\s_\-.]/g, '')
  if (!USER_CODE_PATTERN.test(stripped)) return null
  return stripped
}

/** 输入 ⇒ 落库/比较用的规范形态（带横线）；非法 ⇒ `null`。 */
export function canonicalUserCode(input: string): string | null {
  const normalized = normalizeUserCode(input)
  return normalized === null ? null : formatUserCode(normalized)
}

// ─────────────────────────────────────────────────────────────────────────────
// verificationUri 基址（AUTH‑7⑦：绝对 http(s)；生产必须 https）
// ─────────────────────────────────────────────────────────────────────────────

export interface ResolveVerificationBaseUrlInput {
  /** 显式配置（`BuildAppOptions.publicBaseUrl` / `CreateAuthServicesOptions.deviceVerificationBaseUrl`）。 */
  configured?: string | undefined
  /** 缺省来源：`webBaseUrl`（与邮件链接、`avatarUrl` 同源）。 */
  fallback: string
  nodeEnv: 'development' | 'test' | 'production'
}

/**
 * 解析 `verificationUri` 的基址，并**在装配期**把「生产用明文 http」判死。
 *
 * 为什么必须 fail-closed（而不是「生产也 http，反正 openExternal 放行 http」）：
 * `verificationUriComplete` 里带着 `user_code`，走明文 http 等于把这个码暴露在同链路上
 * （咖啡店 Wi-Fi / 反代日志 / 中间设备），而 `user_code` 正是 F‑3 钓鱼攻击的**唯一**门槛。
 * 桌面侧 `openExternal` 只放行 http/https，所以「生产必须 https」是**服务端**的责任。
 *
 * 测试/开发保留 `http://127.0.0.1:<port>`（用户与集成测试真的点得开），**不**硬编一个
 * 打不开的 https 地址 —— 判据是「可访问」，不是「看起来安全」。
 */
export function resolveDeviceVerificationBaseUrl(input: ResolveVerificationBaseUrlInput): string {
  const candidate = (input.configured ?? input.fallback).trim()
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    // 值不打印（可能含内网主机名）：与 `src/config.ts` 同一纪律
    throw new ConfigError('device-code 的 verificationUri 基址不是合法的绝对 URL（值不打印）')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(
      `device-code 的 verificationUri 基址必须是 http/https（当前协议 ${parsed.protocol}；值不打印）`,
    )
  }
  if (input.nodeEnv === 'production' && parsed.protocol !== 'https:') {
    throw new ConfigError(
      '生产环境的 device-code verificationUri 基址必须是 https://' +
        '（user_code 会出现在这个 URL 上；明文链路等于把 F‑3 的唯一门槛交出去。' +
        '请为部署注入对外 https 基址，例如 BuildAppOptions.publicBaseUrl / PUBLIC_BASE_URL）',
    )
  }
  // 丢掉 query / hash / 末尾斜杠：基址只表示「站点根 + 可选路径前缀」
  const path = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.origin}${path}`
}

/** 批准页的地址与完整地址（`verificationUri` / `verificationUriComplete`）。 */
export function buildVerificationUris(
  baseUrl: string,
  userCode: string,
): { verificationUri: string; verificationUriComplete: string } {
  const verificationUri = `${baseUrl}${DEVICE_WEB_PATHS.approve}`
  const verificationUriComplete = `${verificationUri}?${USER_CODE_QUERY_PARAM}=${encodeURIComponent(userCode)}`
  return { verificationUri, verificationUriComplete }
}

// ─────────────────────────────────────────────────────────────────────────────
// A‑m：申请设备码
// ─────────────────────────────────────────────────────────────────────────────

export interface DeviceCodeRequestInput {
  clientId: string
  deviceName: string
  platform: string
}

export interface DeviceCodeIssue {
  deviceCode: string
  userCode: string
  verificationUri: string
  verificationUriComplete: string
  expiresIn: number
  interval: number
}

/**
 * 造一张 `pending` 票并返回给桌面端（A‑m）。
 *
 * `deviceCode` 明文**只在这个返回值里存在一次**；库里落的是 `hashOpaqueToken(deviceCode)`。
 * 同一个 `deviceCodeHash` 在分配重试中复用（hash 与 userCode 是两件事：重试只为 user_code
 * 的唯一索引，不是为 hash —— hash 撞上说明 CSPRNG 坏了，唯一索引会当场把它变成 500）。
 */
export async function requestDeviceCode(
  deps: AuthDeps,
  input: DeviceCodeRequestInput,
): Promise<DeviceCodeIssue> {
  const now = deps.clock.nowDate()
  const expiresAt = new Date(now.getTime() + DEVICE_CODE_TTL_SECONDS * 1000)
  const deviceCode = generateOpaqueToken()
  const deviceCodeHash = hashOpaqueToken(deviceCode)

  for (let attempt = 0; attempt < USER_CODE_ALLOCATION_ATTEMPTS; attempt += 1) {
    const userCode = formatUserCode(generateUserCode())
    try {
      await deps.db.insert(deviceCodes).values({
        deviceCodeHash,
        userCode,
        clientId: input.clientId,
        deviceName: input.deviceName,
        platform: input.platform,
        status: 'pending',
        expiresAt,
        intervalS: DEVICE_CODE_INTERVAL_SECONDS,
      })
    } catch (error) {
      // 只有 user_code 的 UNIQUE 值得重试；其它 23505（device_code_hash）说明 CSPRNG
      // 撞了 32B 随机量 —— 再抽一次不会更安全，直接抛（500 是正确的外显）。
      if (isUniqueViolation(error) && attempt < USER_CODE_ALLOCATION_ATTEMPTS - 1) continue
      throw error
    }
    const uris = buildVerificationUris(deps.deviceVerificationBaseUrl, userCode)
    return {
      deviceCode,
      userCode,
      verificationUri: uris.verificationUri,
      verificationUriComplete: uris.verificationUriComplete,
      expiresIn: DEVICE_CODE_TTL_SECONDS,
      interval: DEVICE_CODE_INTERVAL_SECONDS,
    }
  }
  // 30^8 空间下连续 4 次碰撞不可达；到这里说明生成器坏了，宁可 500 也不静默降级
  throw new Error('requestDeviceCode: userCode 连续碰撞（生成器异常）')
}

// ─────────────────────────────────────────────────────────────────────────────
// A‑n：轮询兑换
// ─────────────────────────────────────────────────────────────────────────────

export type DeviceTokenPollResult =
  | { kind: 'ok'; accessToken: string; refreshToken: string; user: Me }
  | { kind: 'authorization_pending' }
  | { kind: 'slow_down'; interval: number }
  | { kind: 'expired_token' }
  | { kind: 'access_denied' }

/**
 * 轮询一次（A‑n）。判定顺序是**判据**，不要重排：
 *
 * 1. **查不到**（含哈希不存在）⇒ `expired_token`。不区分「不存在」与「过期」：
 *    区分会给攻击者一条「这个 deviceCode 曾经存在」的探针，而客户端对两者动作相同。
 * 2. **已兑换**（`redeemed`）⇒ `expired_token`（AUTH‑7④：同一码二次兑换）。
 * 3. **已过期**（状态或 `expires_at`）⇒ 顺手把状态收敛成 `expired` 再回 `expired_token`。
 * 4. **已拒绝** ⇒ `access_denied`（AUTH‑7⑤）。
 * 5. **已批准** ⇒ 一次性兑换（见文件头「一次性兑换」）。
 * 6. **仍 pending** ⇒ 先判节奏：太快 ⇒ `slow_down`（并**持久**抬升 `interval_s`）；
 *    否则刷新 `last_polled_at` 并回 `authorization_pending`。
 *
 * 为什么 `slow_down` 只对 pending 生效：已批准时把用户挡在 `slow_down` 上（明明可以发
 * token）是纯粹的体验损失，而节奏控制的目的是「别让未完成的票被刷爆」，两者不冲突。
 */
export async function pollDeviceToken(
  deps: AuthDeps,
  input: { deviceCode: string },
): Promise<DeviceTokenPollResult> {
  const rows = await deps.db
    .select()
    .from(deviceCodes)
    .where(eq(deviceCodes.deviceCodeHash, hashOpaqueToken(input.deviceCode)))
    .limit(1)
  const ticket = rows[0]
  if (ticket === undefined) return { kind: 'expired_token' }

  const now = deps.clock.nowDate()

  if (ticket.status === 'redeemed') return { kind: 'expired_token' }
  if (ticket.status === 'denied') return { kind: 'access_denied' }

  if (ticket.status === 'expired' || ticket.expiresAt.getTime() <= now.getTime()) {
    if (ticket.status !== 'expired') {
      await deps.db
        .update(deviceCodes)
        .set({ status: 'expired', lastPolledAt: now })
        .where(and(eq(deviceCodes.id, ticket.id), eq(deviceCodes.status, ticket.status)))
    } else {
      await deps.db
        .update(deviceCodes)
        .set({ lastPolledAt: now })
        .where(eq(deviceCodes.id, ticket.id))
    }
    return { kind: 'expired_token' }
  }

  if (ticket.status === 'approved') return redeemApprovedTicket(deps, ticket.id, now)

  // ── pending：节奏判定（AUTH‑7③）─────────────────────────────────────────
  const interval = ticket.intervalS
  const tooFast =
    ticket.lastPolledAt !== null && now.getTime() - ticket.lastPolledAt.getTime() < interval * 1000
  if (tooFast) {
    const bumped = Math.min(interval + DEVICE_CODE_INTERVAL_STEP_SECONDS, DEVICE_CODE_INTERVAL_MAX_SECONDS)
    await deps.db
      .update(deviceCodes)
      .set({ intervalS: bumped, lastPolledAt: now })
      .where(eq(deviceCodes.id, ticket.id))
    return { kind: 'slow_down', interval: bumped }
  }

  await deps.db.update(deviceCodes).set({ lastPolledAt: now }).where(eq(deviceCodes.id, ticket.id))
  return { kind: 'authorization_pending' }
}

/**
 * 把一张 `approved` 票兑换成「设备 + token 对」。**单事务 + 条件更新**。
 *
 * 条件更新（`WHERE status = 'approved'`）是唯一性判据：`deviceCodes.id` 上的两轮并发
 * 轮询，只有一条 UPDATE 能拿到行；另一条拿到 0 行 ⇒ `expired_token`（对外与「已兑换」
 * 同形，不需要新码）。行锁与判定在同一条语句里，没有「先查后写」的窗口。
 *
 * 事务里的三步顺序固定：**先烧票，再建设备，最后签 token**。反过来（先建设备）在失败
 * 时会留下「有设备行、有活 refresh、票还在」的半态，而那个 refresh 谁都拿不到 —— 一个
 * 永不过期的幽灵凭据。这里的顺序保证：票烧掉之后的任何失败都整体回滚。
 */
async function redeemApprovedTicket(
  deps: AuthDeps,
  ticketId: string,
  now: Date,
): Promise<DeviceTokenPollResult> {
  return deps.db.transaction(async (tx) => {
    const claimedRows = await tx
      .update(deviceCodes)
      .set({ status: 'redeemed', lastPolledAt: now })
      .where(and(eq(deviceCodes.id, ticketId), eq(deviceCodes.status, 'approved')))
      .returning({
        userId: deviceCodes.userId,
        deviceName: deviceCodes.deviceName,
        platform: deviceCodes.platform,
      })
    const claimed = claimedRows[0]
    // 0 行 = 另一轮并发轮询已经兑换过（或票在这瞬间被改成别的状态）
    if (claimed === undefined) return { kind: 'expired_token' as const }
    if (claimed.userId === null) {
      // 批准时必然写 user_id（`decideDeviceCode()` 的 SET 里就有），所以这是数据损坏
      return { kind: 'access_denied' as const }
    }

    const userRows = await tx.select().from(users).where(eq(users.id, claimed.userId)).limit(1)
    const user = userRows[0]
    // 账号在批准与兑换之间被删/匿名化 ⇒ 不再签发凭据（票已烧，需重新发起）
    if (user === undefined) return { kind: 'access_denied' as const }
    if (user.status !== 'active') return { kind: 'access_denied' as const }

    const device = await createDevice(
      deps,
      {
        userId: user.id,
        name: claimed.deviceName ?? DEFAULT_DEVICE_NAME,
        platform: claimed.platform ?? DEFAULT_DEVICE_PLATFORM,
      },
      tx,
    )
    const session = await issueSession(
      deps,
      { userId: user.id, role: user.role, deviceId: device.id },
      tx,
    )
    return {
      kind: 'ok' as const,
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      user: toMeRow(user),
    }
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// A‑o 的数据面：批准页读票 / 批准或拒绝
// ─────────────────────────────────────────────────────────────────────────────

/** 批准页要展示的票（F‑3 的四项信息 + 警示文案由模板负责）。 */
export interface DeviceCodeApprovalView {
  readonly userCode: string
  readonly deviceName: string
  readonly platform: string
  readonly createdAt: Date
  readonly expiresAt: Date
  /** IP 粗粒度归属（P0 恒为「未知地点」，见 `COARSE_LOCATION_UNKNOWN`）。 */
  readonly coarseLocation: string
}

/**
 * 查一张**仍可批准**的票（`pending` 且未过期）；查不到/不可批准/形状非法 ⇒ `null`。
 *
 * 只查 `pending`：已批准/已拒绝/已兑换/已过期的码在批准页上没有任何可执行动作，展示它
 * 只会让用户以为「还能点一下」，也让状态成为可枚举的探针。
 */
export async function findPendingDeviceCode(
  deps: AuthDeps,
  rawUserCode: string,
): Promise<DeviceCodeApprovalView | null> {
  const userCode = canonicalUserCode(rawUserCode)
  if (userCode === null) return null
  const now = deps.clock.nowDate()
  const rows = await deps.db
    .select()
    .from(deviceCodes)
    .where(
      and(
        eq(deviceCodes.userCode, userCode),
        eq(deviceCodes.status, 'pending'),
        gt(deviceCodes.expiresAt, now),
      ),
    )
    .limit(1)
  const ticket = rows[0]
  if (ticket === undefined) return null
  return {
    userCode: ticket.userCode,
    deviceName: ticket.deviceName ?? DEFAULT_DEVICE_NAME,
    platform: ticket.platform ?? DEFAULT_DEVICE_PLATFORM,
    createdAt: ticket.createdAt,
    expiresAt: ticket.expiresAt,
    coarseLocation: describeCoarseLocation(),
  }
}

/**
 * IP 粗粒度归属（F‑3 第 4 项）。
 *
 * P0 恒为 `COARSE_LOCATION_UNKNOWN`（理由见该常量的注释）。接线时（给 `device_codes`
 * 加 `ip_hash` 列 + 接 IP 库/反代归属头）只改这一个函数。
 */
export function describeCoarseLocation(): string {
  return COARSE_LOCATION_UNKNOWN
}

export type DeviceCodeDecision = 'approve' | 'deny'

export type DeviceCodeDecisionResult = 'approved' | 'denied' | 'not_found'

/**
 * 批准 / 拒绝（A‑o）。**单条条件更新**，与 `pollDeviceToken` 的兑换是同一套并发口径。
 *
 * `WHERE status = 'pending' AND expires_at > now()` 保证：
 *  · 同一张票被批准两次 ⇒ 第二次 0 行 ⇒ `not_found`（不会把 `user_id` 换成另一个人）；
 *  · 过期的票不能被批准（否则「10 分钟有效」只是显示值）；
 *  · 已被拒绝的票不能再被批准（拒绝是终态）。
 *
 * 对外只给一个 `not_found`（无效 / 已过期 / 已处理三合一）：区分它们等于把票的状态面
 * 暴露给任何能提交表单的人。
 */
export async function decideDeviceCode(
  deps: AuthDeps,
  input: { userCode: string; userId: string; decision: DeviceCodeDecision },
): Promise<DeviceCodeDecisionResult> {
  const userCode = canonicalUserCode(input.userCode)
  if (userCode === null) return 'not_found'
  const now = deps.clock.nowDate()
  const rows = await deps.db
    .update(deviceCodes)
    .set({
      status: input.decision === 'approve' ? 'approved' : 'denied',
      userId: input.userId,
    })
    .where(
      and(
        eq(deviceCodes.userCode, userCode),
        eq(deviceCodes.status, 'pending'),
        gt(deviceCodes.expiresAt, now),
      ),
    )
    .returning({ id: deviceCodes.id })
  if (rows.length !== 1) return 'not_found'
  return input.decision === 'approve' ? 'approved' : 'denied'
}