import { eq } from 'drizzle-orm'
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { z } from 'zod'

import {
  pluginNameParamSchema,
  versionStatusPatchRequestSchema,
  versionStatusResponseSchema,
  type VersionStatusAction,
  type VersionStatusResponse,
} from '@corum/corum-cloud-contract'

import type { CorumCloudDb } from '../../db/client.js'
import { pluginVersions, plugins } from '../../db/schema.js'
import { hashIp } from '../auth/tokens.js'
import { createBearerGuard } from '../auth/bearer.js'
import { createClock, type Clock } from '../auth/clock.js'
import type { TokenService } from '../auth/jwt.js'
import { apiErrors, createApiError } from '../../http/errors.js'
import { clientIpOf, enforceRateLimit, type RateLimiter } from '../../http/rate-limit.js'
import { validateBody, validateParams } from '../../http/validate.js'
import { requireBearerActor } from '../../http/web-session.js'
import { getPluginByName } from './plugins.js'
import {
  STATE_MACHINE_ERROR_CODES,
  applyVersionTransition,
  type AuditActor,
  type AuditStatus,
  type TransitionWriter,
} from './state-machine.js'
import { compareSemverCore, getVersion } from './versions.js'

/**
 * 市场域 · **作者侧版本状态迁移端点**（MK‑4，api.md **M‑c**
 * `PATCH /plugins/:name/versions/:version/status`）。
 *
 * 事实源：`steps/step-04-market-core.md` MK‑4③④⑤、`reference/api.md` §5.4 M‑c、
 * `reference/architecture.md` T‑6（状态图）。
 *
 * ## 判据 ↔ 代码（MK‑4 的三条判据落在本文件）
 *
 * | 判据 | 落点 |
 * |---|---|
 * | ③ **非 owner `yank` ⇒ `403`** | `assertPluginOwner()`（`details` 带 `pluginId`，不给「包名是否存在」留枚举口子的是 404 那一档，不是这里） |
 * | ⑤ **非法迁移 ⇒ `409`**（作者只能 submit/yank 自己版本） | **不在这里判** —— 走 `applyVersionTransition(actor='author')`，表里没边 ⇒ `409 invalid_status_transition`；边存在但作者没被授予 ⇒ `403 transition_forbidden` |
 * | ④ `yank` 后三处同时消失 | 判据本体在 `visibility.ts`（MK‑5/MK‑6 接线）；本文件只负责**把版本真的迁到 `yanked`**，并在同事务里重算 `plugins.latest_approved_version` |
 * | ②′ 严格的 semver 递增 | 不在本文件（`yank`/`submit` 不改版本号）；由 `versions.ts` 的 `createVersion()` 覆盖上传路径 |
 *
 * ## 为什么本文件**不**自己写 `update plugin_versions …`
 *
 * `state-machine.ts` 是 `audit_status` 的**唯一写入口**（ADM‑1a③）：它连带维护
 * `submitted_at` / `reviewed_at` / `reviewer_id` / `reject_reason` 四个列 + 一条审计，
 * 并用条件更新（`WHERE audit_status = from`）兜并发。本文件即使只有两条边
 * （`draft→submitted`、`approved→yanked`）也**必须**走它：否则「作者 submit 之后
 * `submitted_at` 为空」这类缺陷只有等到 AD‑a 队列算等待时长时才会露头。
 *
 * ## 迁移表（作者这一入口被授予的边，`AUDIT_STATUS_TRANSITIONS` 的子集）
 *
 * ```
 * submit : draft    → submitted   （作者显式提交，进审核队列）
 * yank   : approved → yanked      （作者自行下架，终态）
 * ```
 *
 * 其余组合一律被表拒 ⇒ `409`（表里没这条边，例如 `draft → yanked`、`rejected → submitted`）
 * 或 `403`（边存在但这个入口没被授予，例如作者想 `reviewing → approved`）。
 * **动作到目标状态的映射是 `VERSION_STATUS_ACTION_TARGET` 这一张表**：新增动作时只改它，
 * 不要在 handler 里加 if。
 *
 * ## yank 的同事务义务：把最新 approved 版本 `plugins.latest_approved_version` 重算
 *
 * M‑d（我的插件）/ M‑h（`dist-tags.latest`）/ 桌面安装侧都以 `plugins.latest_approved_version`
 * 作为「当前该给谁」的一处冗余。作者 yank 掉最新版本后若不同步，就会出现
 * 「packument 只列 approved 版本，但 `dist-tags.latest` 指向一个已 yank 的号」——
 * 下游 `pnpm add <name>` 会拿一个不存在的版本号去请求 tarball ⇒ 404。
 *
 * 因此 yank 的**状态迁移 + 重算**在**同一个事务**里（`db.transaction()`）：要么都成功，
 * 要么都没发生。重算口径 = 「该插件剩余 `approved` 版本里 semver 最大者，没有则 `NULL`」
 * —— 用 `compareSemverCore()` 而不是 SQL `max()`（`version` 是 `text`，
 * 字典序会把 `1.10.0` 排在 `1.9.0` 前面）。
 *
 * `submit` **不需要**重算：`draft → submitted` 不会让版本进入可见集合（可见判据只认
 * `approved`，见 `visibility.ts`），`latest_approved_version` 与它无关。
 *
 * ## 鉴权 / 限流 / 审计
 *
 * · Bearer：本插件自己挂 `createBearerGuard()`（auth 域的 preHandler 不继承到这里）；
 * · 限流：**`upload` 桶（ip + account 双维）**，且**先认人再记桶** —— `upload` 桶声明了
 *   `account` 维，而 account 就是 `actor.userId`；反过来只能按 IP 计（等于把「同账户换 IP」
 *   那把锁拆掉）。选 `upload` 而不新开桶：M‑c 与 M‑a/M‑b 属**同一个作者写面**
 *   （20/h/账户，正常作者绝碰不到），新开桶等于改契约（桶名出现在 `429` 的 `details.bucket`）；
 * · 审计：`applyVersionTransition()` 默认写 `market.version_status_changed`，
 *   `metadata = {from, to, actorKind:'author', pluginId}`，`ip_hash` 走 HMAC（F‑12c，库里无明文 IP）。
 *
 * ## 401 / 403 / 404 的先后（别重排）
 *
 * `401`（无/坏 token）⇒ `403`（不是 owner）⇒ `404`（版本不存在）。owner 判在版本存在性
 * **之前**：否则「别人的插件 + 一个不存在的版本」会返回 404、而「别人的插件 + 真实版本」
 * 返回 403 —— 那本身就是一条「碰运气枚举版本号」的信道（403/404 差异即信息）。
 *
 * @module src/domains/market/version-status
 */

/** 本文件新增的错误码（域码在域内登记一处）。 */
export const VERSION_STATUS_ERROR_CODES = {
  /**
   * 不是该插件的 owner（`403`，MK‑4③）。
   *
   * 与 MK‑2 的 `UPLOAD_ERROR_CODES.notOwner` **同一个字符串**（api.md M‑b/M‑c 的
   * 「仅 owner」是同一口径：M‑b 给别人的插件加版本、M‑c 下架别人的版本，都叫 `not_owner`）。
   * 两边在各自的文件里登记同一份域码表，是「不改对方的文件」这条分工的下限代价；
   * 改这个名字时必须两处一起改（`test/domains/version-status.spec.ts` 有断言钉住它）。
   */
  notOwner: 'not_owner',
} as const

/** M‑c 的 `action` ⇒ 目标状态（**唯一**映射点，见文件头「迁移表」）。 */
export const VERSION_STATUS_ACTION_TARGET: Readonly<Record<VersionStatusAction, AuditStatus>> = {
  submit: 'submitted',
  yank: 'yanked',
}

/** M‑c 的路径参数：`pluginNameParamSchema`（契约）+ `version`（非空）。 */
const versionStatusParamSchema = pluginNameParamSchema.extend({ version: z.string().min(1) })

export interface MarketVersionStatusOptions {
  /** 业务 DB 句柄（`buildApp` 的同一个实例，**不要**再建池）。 */
  readonly db: CorumCloudDb
  /** 令牌服务（本插件自己挂 `createBearerGuard()`）。 */
  readonly tokens: TokenService
  /**
   * 分桶限流器：**必须是 `app.auth.rateLimiter` 那一个实例**（SEC‑1①：桶之间独立、
   * 端点之间共享）。`upload` 桶与上传端点共享计数 —— 这是刻意的。
   */
  readonly rateLimiter: RateLimiter
  /** 时钟（`submitted_at` 的来源；测试可注入，别处不要现取 `Date.now`）。缺省系统时钟。 */
  readonly clock?: Clock | undefined
  /** IP 哈希盐（F‑12c）；缺省空串 ⇒ 审计里仍有哈希，但与别的部署不可比（与 review 域同口径）。 */
  readonly ipHashSalt?: string | undefined
}

/** 装 M‑c 端点（Fastify 插件片段：**导出、不自己挂 app**）。 */
export async function registerMarketVersionStatusRoutes(
  app: FastifyInstance,
  options: MarketVersionStatusOptions,
): Promise<void> {
  const { db, rateLimiter } = options
  const clock = options.clock ?? createClock()
  const ipHashSalt = options.ipHashSalt ?? ''
  const bearerGuard = createBearerGuard(options.tokens)

  /**
   * 限流闸门（`upload` 桶：ip + account）。必须排在 `bearerGuard` 之后 ——
   * 顺序是判据，理由见文件头「鉴权 / 限流 / 审计」。
   */
  const statusRateLimitGuard = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> => {
    const actor = requireBearerActor(request)
    enforceRateLimit(reply, rateLimiter, {
      bucket: 'upload',
      keys: { ip: clientIpOf(request), account: actor.userId },
    })
  }

  app.patch(
    '/plugins/:name/versions/:version/status',
    {
      preHandler: [bearerGuard, statusRateLimitGuard] as preHandlerHookHandler[],
    },
    async (request): Promise<VersionStatusResponse> => {
      const actor = requireBearerActor(request)
      // 入参顺序按 `http/validate.ts` 的签名 `(request, schema)`（MK‑4 分支写反了，集成时修正）
      const params = validateParams(request, versionStatusParamSchema)
      const body = validateBody(request, versionStatusPatchRequestSchema)

      const plugin = await getPluginByName(db, params.name)
      if (plugin === null) throw apiErrors.notFound('插件不存在')
      assertPluginOwner(plugin.ownerUserId, actor.userId, plugin.id, params.name)

      const versionRow = await getVersion(db, plugin.id, params.version)
      if (versionRow === null) {
        throw createApiError(
          404,
          STATE_MACHINE_ERROR_CODES.versionNotFound,
          '版本不存在',
          { name: plugin.name, version: params.version },
        )
      }

      const target = VERSION_STATUS_ACTION_TARGET[body.action]
      const authorActor: AuditActor = { kind: 'author', userId: actor.userId }
      const ipHash = hashIp(ipHashSalt, clientIpOf(request))
      const now = clock.nowDate()

      // 状态迁移 + （yank 时）插件级冗余列重算 = **一个事务**
      const transitioned = await db.transaction(async (tx) => {
        const result = await applyVersionTransition(tx, versionRow.id, target, authorActor, now, {
          ipHash,
        })
        // `submit` 不重算：`draft → submitted` 不改变可见集合（见文件头）
        if (result.to === 'yanked') {
          await recomputeLatestApprovedVersion(tx, plugin.id)
        }
        return result
      })

      return versionStatusResponseSchema.parse({ auditStatus: transitioned.to })
    },
  )
}

/**
 * 判据③：只有 owner 能动自己插件的版本（`403 not_owner`）。
 *
 * `details` 带 `pluginId`（不是 `ownerUserId`）：审计/排障需要的是「哪个插件被动了」，
 * 而 owner 的 id 是别人的身份信息，没有给调用方的理由。
 */
function assertPluginOwner(
  ownerUserId: string,
  actorUserId: string,
  pluginId: string,
  name: string,
): void {
  if (ownerUserId === actorUserId) return
  throw createApiError(403, VERSION_STATUS_ERROR_CODES.notOwner, '只有插件所有者可以提交或下架版本', {
    field: 'name',
    name,
    pluginId,
  })
}

/**
 * yank 的同事务义务：把 `plugins.latest_approved_version` 重算成「剩余 approved 版本里
 * semver 最大者」，一个都不剩 ⇒ `NULL`。
 *
 * 收 `TransitionWriter` 而不是 `CorumCloudDb`：调用方在事务里传 `tx`，于是
 * 「状态列 + 冗余列」原子地一起变（见文件头）。重算**只看 approved**，
 * 且此时被 yank 的那一行状态已经是 `yanked` ⇒ 自然被排除（不需要额外过滤 id）。
 */
export async function recomputeLatestApprovedVersion(
  writer: TransitionWriter,
  pluginId: string,
): Promise<string | null> {
  const rows = await writer
    .select({ version: pluginVersions.version, auditStatus: pluginVersions.auditStatus })
    .from(pluginVersions)
    .where(eq(pluginVersions.pluginId, pluginId))

  let latest: string | null = null
  for (const row of rows) {
    // 只认 approved：`latest_approved_version` 的语义就是「当前可安装的版本」，
    // draft/submitted/reviewing/rejected/yanked 一个都不算（被 yank 的那一行在事务里
    // 已经是 `yanked`，于是自然被这一行排除）
    if (row.auditStatus !== 'approved') continue
    if (latest === null || compareSemverCore(row.version, latest) > 0) latest = row.version
  }

  await writer.update(plugins).set({ latestApprovedVersion: latest }).where(eq(plugins.id, pluginId))
  return latest
}