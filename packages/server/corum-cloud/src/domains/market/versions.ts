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
 *    让 `1.0.0-beta.1` 拿到 **422**（可操作）而不是一条 500（CHECK 违反 23514 在仓储层
 *    没有映射）。**MK‑4 起这一道拆成两个码**：形态畸形（`v1.0.0` / `1.0` / `01.0.0`）⇒
 *    `422 version_invalid`，**合法 semver 但带 prerelease / build metadata**
 *    （`1.2.3-beta.1` / `1.2.3-rc.0` / `1.2.3+build.5`）⇒ `422 prerelease_not_allowed`。
 *    两个码给的是两条不同的操作指引（「写错了」vs「换个版本号形态」），合成一个码会让
 *    桌面侧无法分别提示。
 * ②′ **新版本必须严格大于该插件已有最大版本**（MK‑4②）：回退 / 重复旧号 ⇒
 *    `422 version_regression`。这条在 `createVersion()` 内做 ⇒ M‑b 上传路径自动覆盖，
 *    不需要路由层再写一遍。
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
  /** 版本号**形态畸形**（不是 semver：`v1.0.0` / `1.0` / `01.0.0` / 空串）。 */
  versionInvalid: 'version_invalid',
  /**
   * 版本号是**合法 semver**，但带 prerelease 或 build metadata（D‑5：市场不收预发布版）。
   *
   * 与 `version_invalid` **刻意分成两个码**：MK‑4⑥ 要求 `1.2.3-beta.1` / `1.2.3-rc.0` /
   * `1.2.3+build.5` 拿到 `422 prerelease_not_allowed`，而「写错格式」仍是 `version_invalid`。
   * 合成一个码等于让桌面侧把「换版本号形态」和「改格式」提示成同一句话。
   */
  prereleaseNotAllowed: 'prerelease_not_allowed',
  /** 新版本号没有严格大于该插件已有最大版本（MK‑4②，`422`）。 */
  versionRegression: 'version_regression',
} as const

/** semver **core** 的唯一口径（与 `schema.ts` 的 `plugin_versions_semver_core_only` CHECK 逐字同义）。 */
export const SEMVER_CORE_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/

/**
 * 一个**完整** semver 的解析结果（含 prerelease / build metadata）。
 *
 * `prerelease` / `build` 在 core 版本上是空数组 —— 于是「有没有后缀」这件事只有
 * `length > 0` 一个判据，不需要另存布尔位。
 */
export interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly string[]
  readonly build: readonly string[]
}

/** semver 标识符的字符集（[SemVer 2.0.0](https://semver.org) `identifiers`）。 */
const SEMVER_IDENTIFIER = /^[0-9A-Za-z-]+$/

/** 完整的 semver（core + 可选 `-prerelease` + 可选 `+build`）。 */
const SEMVER_FULL_PATTERN =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/

/** prerelease 标识符：字符集合法；**纯数字标识符不许有前导零**（`1.2.3-01` 是非法 semver）。 */
function isPrereleaseIdentifier(identifier: string): boolean {
  if (!SEMVER_IDENTIFIER.test(identifier)) return false
  if (/^[0-9]+$/.test(identifier) && identifier.length > 1 && identifier.startsWith('0')) return false
  return true
}

/** build metadata 标识符：字符集合法（**允许**前导零 —— SemVer 2.0.0 §9）。 */
function isBuildIdentifier(identifier: string): boolean {
  return SEMVER_IDENTIFIER.test(identifier)
}

/**
 * 解析一个**完整** semver；不是合法 semver ⇒ `null`（不抛异常：调用方决定码与状态码）。
 *
 * 严格按 SemVer 2.0.0 判：core 三段无前导零、prerelease 的纯数字标识符无前导零、
 * 点分段非空。**只接受 core 的调用方**（MK‑2 的 `assertSemverCore()`）用返回值里的
 * `prerelease` / `build` 是不是空来判断，而不是另写一条正则。
 */
export function parseSemver(value: string): ParsedSemver | null {
  const match = SEMVER_FULL_PATTERN.exec(value)
  if (match === null) return null
  const prerelease = match[4] === undefined ? [] : match[4].slice(1).split('.')
  const build = match[5] === undefined ? [] : match[5].slice(1).split('.')
  if (!prerelease.every(isPrereleaseIdentifier)) return null
  if (!build.every(isBuildIdentifier)) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
    build,
  }
}

/**
 * 比较两个 semver **core**（`a > b` ⇒ 正数，`a < b` ⇒ 负数，相等 ⇒ 0）。
 *
 * 为什么不用 SQL `max(version)`：`version` 是 `text`，字典序把 `1.10.0` 排在 `1.9.0`
 * 前面 —— 一个静默的「最大版本算错」。市场上每个插件的版本数是几十的量级，取回列在
 * JS 里比三段数字即可。参数**必须是**合法 core（调用前都过了 `assertSemverCore()`）；
 * 畸形值直接抛，避免「比较失败 ⇒ 误判成不回退」。
 */
export function compareSemverCore(a: string, b: string): number {
  for (const value of [a, b]) {
    if (!SEMVER_CORE_PATTERN.test(value)) {
      throw new Error(`compareSemverCore: 非法 semver core（${value}）`)
    }
  }
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let index = 0; index < 3; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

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

/**
 * 判据②：semver core 前置校验（写库前拒，给出 422 而不是 CHECK 违反的 500）。
 *
 * **两个码的分界线就在这里的两个分支**：
 *  · 解析不了 ⇒ `version_invalid`（形态错了：`v1.0.0` / `1.0` / `01.0.0` / 空串）；
 *  · 解析得了但 `prerelease` 或 `build` 非空 ⇒ `prerelease_not_allowed`（D‑5：市场不收预发布）。
 *
 * 后者的 `details` 带上 `prerelease` / `build` 两段原文，桌面侧能直接显示「哪一段不被接受」。
 */
export function assertSemverCore(version: string): void {
  if (SEMVER_CORE_PATTERN.test(version)) return
  const parsed = parseSemver(version)
  if (parsed === null) {
    throw createApiError(
      422,
      VERSION_ERROR_CODES.versionInvalid,
      '版本号必须是 semver core（形如 1.2.3；不允许 v 前缀 / 缺段 / 前导零）',
      { field: 'version', version },
    )
  }
  // 走到这里说明它是**合法 semver**（否则上面已抛）—— 只剩「带后缀」这一种可能
  throw createApiError(
    422,
    VERSION_ERROR_CODES.prereleaseNotAllowed,
    '市场不接受 prerelease / build metadata 版本号（D-5：请发 1.2.3 形态的正式版本）',
    {
      field: 'version',
      version,
      prerelease: parsed.prerelease.join('.'),
      build: parsed.build.join('.'),
    },
  )
}

/**
 * 读该插件**已有的最大版本**（semver 比较，不是字典序）；一个版本都没有 ⇒ `null`。
 *
 * 导出是为了让 M‑c 的 yank 重算与上传路径的回退判据共用同一条「最大版本」口径：
 * `plugins.latest_approved_version` 的重算（MK‑4 → `version-status.ts`）同样要在这里取数，
 * 只是它只看 `approved` 子集。
 */
export async function readLatestVersion(
  db: CorumCloudDb,
  pluginId: string,
): Promise<string | null> {
  const rows = await db
    .select({ version: pluginVersions.version })
    .from(pluginVersions)
    .where(eq(pluginVersions.pluginId, pluginId))
  let latest: string | null = null
  for (const row of rows) {
    if (latest === null || compareSemverCore(row.version, latest) > 0) latest = row.version
  }
  return latest
}

/**
 * 判据②′：新版本必须**严格大于**该插件已有最大版本（MK‑4②）。
 *
 * 回退发布（`1.2.0` 之后又想发 `1.1.9`）会让 `dist-tags.latest` 与「发布历史」的口径打架，
 * 也是「同一版本内容不可变」之外的另一类版本线污染 ⇒ `422 version_regression`。
 * `details.latestVersion` 给出当前最大版本，桌面侧能直接提示「应大于 X」。
 *
 * 同版本号走的是 `version_taken`（409，`createVersion()` 里先判），**不是**本判据 ——
 * 「版本不可重传」与「不许回退」是两条正交禁令。
 */
export async function assertVersionNotRegression(
  db: CorumCloudDb,
  pluginId: string,
  version: string,
): Promise<void> {
  const latest = await readLatestVersion(db, pluginId)
  if (latest === null) return
  if (compareSemverCore(version, latest) > 0) return
  throw createApiError(
    422,
    VERSION_ERROR_CODES.versionRegression,
    `新版本号必须严格大于当前最大版本 ${latest}（不允许回退发布）`,
    { field: 'version', version, latestVersion: latest },
  )
}

/**
 * 建一个版本行（判据①②③ + MK‑4 的②′）。
 *
 * 顺序：semver core（422）⇒ 插件存在（404）⇒ 撞号预查（409 ⇒ `version_taken`）⇒
 * 严格递增（422 ⇒ `version_regression`）⇒ 插入（23505 再兜一次）。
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

  // 判据②′：严格递增（同号已在上面折成 409 ⇒ 这里只剩「回退」与「跳过」两种）
  await assertVersionNotRegression(db, input.pluginId, input.version)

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
