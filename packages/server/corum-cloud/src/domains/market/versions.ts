import { and, asc, desc, eq } from 'drizzle-orm'

import type { CorumCloudDb } from '../../db/client.js'
import { pluginVersions, plugins } from '../../db/schema.js'
import { createApiError, apiErrors } from '../../http/errors.js'
import { isUniqueViolation } from '../auth/register.js'

/**
 * 市场域 · 版本仓储（MK‑1，`steps/step-03-device-code-deletion.md` MK‑1 ②③）。
 *
 * 事实源：`reference/data-model.md` §6.1（`plugin_versions` 列）、§6.6（对象键与 tarball 四列）、
 * `reference/api.md` M‑a/M‑b/M‑c。**本文件只到仓储层**：不装路由、不做 multipart、不跑门禁、
 * **不实现审核状态机**（那是 Step 4 的 M‑c；本步只保证「新版本一律落在 `draft`」这一条）。
 *
 * ## 三条判据
 *
 * ① **`(plugin_id, version)` 唯一**（`plugin_versions_plugin_id_version_unique`）：同版本
 *    不可重传 ⇒ `409 version_taken`。理由不是洁癖而是**版本不可变性**（data-model §6.1）：
 *    已发布版本的 tarball 一旦可被覆盖，`dist.shasum` 的校验意义就没了（同一版本号两次下载
 *    内容不同）。所以仓储层没有 `updateVersion()` —— 只有 yank（Step 4 的 M‑c 改
 *    `audit_status`），没有任何改内容的入口。
 * ② **`version` 只允许 semver core**（禁 prerelease / build metadata，D‑5）。DB 有 CHECK
 *    `plugin_versions_semver_core_only` 兜底，这里在写之前先用同一套正则拒一次：
 *    让 `1.0.0-beta.1` 拿到 **422 `version_invalid`**（可操作）而不是一条 500（CHECK 违反
 *    23514 在仓储层没有映射）。
 * ③ **`audit_status` 建档即 `draft`**：作者显式 submit 才进审核队列（M‑c）。本函数**不接**
 *    `auditStatus` 入参 —— 一个能自己造 `approved` 版本的仓储等于把审核闸门拆了。
 *
 * ## 关于 `plugin_id` 不存在
 *
 * FK 会拒（23503），但那在仓储层是 500。`createVersion()` 先查一次插件行 ⇒ `404 not_found`，
 * 让「插件不存在」与「版本撞号」在调用方眼里是两件不同的事。Step 4 的路由层已经按名字取过
 * 一次插件（M‑a），那一次查询同样可以复用（本函数接受 `pluginId`，不重复按名字查）。
 *
 * @module src/domains/market/versions
 */

/** 本域新增的错误码（与 `MARKET_ERROR_CODES` 同一张表的口径：域码在域内登记一处）。 */
export const VERSION_ERROR_CODES = {
  /** `(plugin_id, version)` 已被占用（版本不可重传）。 */
  versionTaken: 'version_taken',
  /** 版本号不是 semver core（D‑5）。 */
  versionInvalid: 'version_invalid',
} as const

/** semver **core** 的唯一口径（与 `schema.ts` 的 `plugin_versions_semver_core_only` CHECK 逐字同义）。 */
export const SEMVER_CORE_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/

/** 一行 `plugin_versions`。 */
export type PluginVersionRow = typeof pluginVersions.$inferSelect

/**
 * 建版本的入参。
 *
 * tarball 三件套（`sha256` / `integrity` / `shasum`）是**服务端复算后**的值（F‑7，不信客户端），
 * 由 Step 4 的上传路径算好传进来 —— 仓储层只负责落库，不做哈希、不读对象存储。
 */
export interface CreateVersionInput {
  readonly pluginId: string
  /** semver core（`1.2.3`）；prerelease / build metadata / `v` 前缀一律 422。 */
  readonly version: string
  /** `plugins/<pluginId>/<version>/<name>-<version>.tgz`（§6.6；不可变，yank 不删对象）。 */
  readonly tarballKey: string
  readonly tarballSha256: string
  /** npm `dist.integrity`（sha512‑base64）。 */
  readonly tarballIntegrity: string
  /** npm `dist.shasum`（sha1 hex）。 */
  readonly tarballShasum: string
  readonly sizeBytes: number
  /** 审计追溯关键字段：`{ dsh.client, dsh.bundle.patch, corum.plugin }`。 */
  readonly manifest: Record<string, unknown>
  readonly readmeKey?: string | null | undefined
  readonly iconKey?: string | null | undefined
  readonly dshEngineRange?: string | null | undefined
  /** 门禁报告（M‑a 的 `gate`）；`errors` 非空的版本不该走到这里（Step 4 先拒）。 */
  readonly gateReport?: Record<string, unknown> | null | undefined
}

/** `version_taken`（409）的唯一构造点（预查与 23505 兜底共用）。 */
function versionTakenError(pluginId: string, version: string): Error {
  return createApiError(
    409,
    VERSION_ERROR_CODES.versionTaken,
    '该版本号已存在（版本不可变，不能重传；要换内容请发新版本号）',
    { field: 'version', pluginId, version },
  )
}

/** 判据②：semver core 前置校验（写库前拒，给出 422 而不是 CHECK 违反的 500）。 */
export function assertSemverCore(version: string): void {
  if (SEMVER_CORE_PATTERN.test(version)) return
  throw createApiError(
    422,
    VERSION_ERROR_CODES.versionInvalid,
    '版本号必须是 semver core（形如 1.2.3；不允许 prerelease / build metadata / v 前缀）',
    { field: 'version', version },
  )
}

/**
 * 建一个版本行（判据①②③）。
 *
 * 顺序：semver core（422）⇒ 插件存在（404）⇒ 撞号预查（409）⇒ 插入（23505 再兜一次）。
 * 全部闸门在写之前 ⇒ 失败时一行都没落库。
 */
export async function createVersion(
  db: CorumCloudDb,
  input: CreateVersionInput,
): Promise<PluginVersionRow> {
  assertSemverCore(input.version)

  const owner = await db
    .select({ id: plugins.id })
    .from(plugins)
    .where(eq(plugins.id, input.pluginId))
    .limit(1)
  if (owner.length === 0) throw apiErrors.notFound('插件不存在')

  // 复合唯一键的两列同时等值匹配（写前预查 ⇒ 正常路径是干净的 409，不靠异常）
  const existing = await db
    .select({ id: pluginVersions.id })
    .from(pluginVersions)
    .where(and(eq(pluginVersions.pluginId, input.pluginId), eq(pluginVersions.version, input.version)))
    .limit(1)
  if (existing.length > 0) throw versionTakenError(input.pluginId, input.version)

  try {
    const rows = await db
      .insert(pluginVersions)
      .values({
        pluginId: input.pluginId,
        version: input.version,
        tarballKey: input.tarballKey,
        tarballSha256: input.tarballSha256,
        tarballIntegrity: input.tarballIntegrity,
        tarballShasum: input.tarballShasum,
        sizeBytes: input.sizeBytes,
        manifest: input.manifest,
        readmeKey: input.readmeKey ?? null,
        iconKey: input.iconKey ?? null,
        dshEngineRange: input.dshEngineRange ?? null,
        gateReport: input.gateReport ?? null,
        // 判据③：建档即 draft（不接外部入参 —— 见文件头）
        auditStatus: 'draft',
        submittedAt: null,
      })
      .returning()
    const row = rows[0]
    if (row === undefined) throw new Error('createVersion: insert 未返回行')
    return row
  } catch (error) {
    if (isUniqueViolation(error)) throw versionTakenError(input.pluginId, input.version)
    throw error
  }
}

/**
 * 取一个版本（`(plugin_id, version)` 复合键）。
 *
 * 返回 `null` 而不抛 404（与 `getPluginByName` 同一口径：状态码归 Step 4 的路由层）。
 */
export async function getVersion(
  db: CorumCloudDb,
  pluginId: string,
  version: string,
): Promise<PluginVersionRow | null> {
  const rows = await db
    .select()
    .from(pluginVersions)
    .where(and(eq(pluginVersions.pluginId, pluginId), eq(pluginVersions.version, version)))
    .limit(1)
  return rows[0] ?? null
}

/**
 * 某插件的全部版本（新版本在前）。
 *
 * 排序按 `created_at DESC` 而不是按 semver：时间序是「发布历史」的真实顺序，semver 排序在
 * M‑g 的 `versions[]` 里另有口径（Step 4）。同日多次发布的 `created_at` 可能相同，再按
 * `version ASC` 兜一层稳定序。
 */
export async function listVersionsByPlugin(
  db: CorumCloudDb,
  pluginId: string,
): Promise<PluginVersionRow[]> {
  return db
    .select()
    .from(pluginVersions)
    .where(eq(pluginVersions.pluginId, pluginId))
    .orderBy(desc(pluginVersions.createdAt), asc(pluginVersions.version))
}
