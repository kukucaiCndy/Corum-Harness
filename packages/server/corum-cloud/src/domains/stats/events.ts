import { and, eq, gte, lt, sql } from 'drizzle-orm'

import type { CorumCloudDb } from '../../db/client.js'
import { downloadEvents, pluginVersions, plugins } from '../../db/schema.js'
import { apiErrors } from '../../http/errors.js'
import { hashIp } from '../auth/tokens.js'
import { getPluginByName } from '../market/plugins.js'
import { getVersion } from '../market/versions.js'

/**
 * 统计域的**写入面**（MK‑8 ①②④）：`download_events` 的两档明细事件。
 *
 * 事实源：`docs/user-management/steps/step-04-market-core.md` MK‑8 ①–④、
 * `reference/api.md` §5.4 M‑i / M‑j、`reference/data-model.md` §6.1 + §6.6。
 *
 * ## 两档 kind 的语义**不可互换**
 *
 * · `kind='tarball'`：真的把一个 tarball 字节流出去了（M‑i 的 GET 成功路径）。S‑a 的
 *   `downloads`、S‑b 的 `weeklyDownloads`、按版本聚合**全部**只数这一档；
 * · `kind='install'`：客户端 self-report 的安装事件（M‑j）。只进 S‑a 的 `installs`，
 *   **绝不**进 `weeklyDownloads`（否则一次安装会同时算一份下载 + 一份安装，把排序刷两遍）。
 *
 * 两档共用一张表（data-model §6.1 的定案），`kind` 是**唯一**区分维度 —— 因此本文件是
 * 「写哪一档」的唯一决定点，路由层不许多写一个 `insert`。
 *
 * ## `ip_hash` 只存 HMAC（F‑12c / MK‑8 ④）
 *
 * `ip_hash = HMAC-SHA256(key=IP_HASH_SALT, msg=ip)`，与审计表同一实现（`hashIp()`，唯一一份）。
 * **原始 IP 绝不落库、也不进日志/证据**：无盐的裸 SHA256 对 IPv4 空间可离线穷举
 * （约 40 亿，GPU 分钟级）⇒ 等于没哈希。
 *
 * ## 去重口径（MK‑8 ②）
 *
 * `installId + plugin + version` 同一事件只记一条，靠 `download_events_install_dedupe_unique`
 * 这个**部分唯一索引**（`kind='install' and install_id is not null`，见 `db/schema.ts`）+
 * `onConflictDoNothing()`。刻意**不**在应用层 `select` 一次再 `insert`：那有 TOCTOU 窗口，
 * 而「重复上报」是**正常**的（桌面重试、同一 installId 重连后补报），不该报错。
 *
 * ## 为什么 tarball 那条用 `insert … select`（一条语句）
 *
 * M‑i 的读路径已经查过 `plugins` / `plugin_versions`（`findPublicTarball()`），但它的出参
 * 不含主键；再补两次 `select` 只为了拿两个 id，等于每次下载多两个往返。`insert … select` 把
 * 「按 (name, version) 定位版本行 + 落事件」压成**一条**语句，且天然处理「这一对不存在」——
 * 命中 0 行即不落事件（读路径此时已经 404，事件不落正是想要的）。
 *
 * @module src/domains/stats/events
 */

/** tarball 下载事件的写入入参（M‑i 成功路径）。 */
export interface TarballDownloadInput {
  /** 库里的 canonical 包名（`citext` 命中后的原值，M‑i 的 `found.name`）。 */
  readonly name: string
  readonly version: string
  /** 来源地址；**只用来算 HMAC**，绝不落库/落日志。缺省 ⇒ `ip_hash` 为 NULL。 */
  readonly ip?: string | undefined
  /** `IP_HASH_SALT`（F‑12c；`config.ipHashSalt` 是唯一来源）。 */
  readonly ipHashSalt: string
}

/** 安装事件的写入入参（M‑j）。 */
export interface InstallEventInput {
  readonly name: string
  readonly version: string
  /** 客户端生成的一次性 id，去重键的一半（MK‑8 ②）。 */
  readonly installId: string
  /**
   * 客户端自报的安装结果（api.md **没有**枚举它，故本阶段**只接受不落库**）。
   *
   * 落库需要新列 + 新的聚合口径（「失败也计数吗」是产品问题，不属 MK‑8）；契约里保留它
   * 是为了 Step 7 的桌面侧先发出真值、服务端后续收紧时不改协议。
   */
  readonly outcome?: string | undefined
  readonly ip?: string | undefined
  readonly ipHashSalt: string
}

/** 安装事件的写入结论（路由层据此仍回 `202`，只是 `recorded` 不同）。 */
export interface InstallEventResult {
  /** `false` = 命中去重键（重复上报），**没有**新增行 —— 不是错误。 */
  readonly recorded: boolean
  readonly pluginId: string
  readonly versionId: string
}

/**
 * 落一条 `kind='tarball'` 事件（MK‑8 ①）。
 *
 * **本函数会抛**（连不上库 / 约束炸了都原样抛出）——「遥测失败不许把一次合法下载变成 500」
 * 这条纪律由**调用方**负责：`http/registry.ts` 在它外面包了 try/catch + warn。这样分工的
 * 理由：把「吞异常」写在域层，等于让所有调用方都失去「写失败」这个信号；而在 wire 层吞，
 * 只影响「下载不许被遥测连坐」这一条已声明的语义。
 *
 * `ip` 缺省 ⇒ `ip_hash` 为 NULL（列可空，data-model §6.1）。
 *
 * @returns 真的插了一行 ⇒ `true`；包名/版本对不上（读路径已 404）⇒ `false`
 */
export async function recordTarballDownload(
  db: CorumCloudDb,
  input: TarballDownloadInput,
): Promise<boolean> {
  const ipHash = input.ip === undefined ? null : hashIp(input.ipHashSalt, input.ip)

  // 两步而不是一条 `insert … select`：INSERT 的**列清单**里不能出现限定名
  // （`insert into t ("t"."col")` 是语法错），而 drizzle 的 SQL 模板把 `${table.column}`
  // 渲染成限定名 —— 一条 raw `insert … select` 在这里是**不可靠的捷径**。多一次往返换来
  // 「列名由查询构建器渲染」，不会在列改名时静默炸。
  const targets = await db
    .select({ pluginId: plugins.id, versionId: pluginVersions.id })
    .from(plugins)
    .innerJoin(
      pluginVersions,
      and(eq(pluginVersions.pluginId, plugins.id), eq(pluginVersions.version, input.version)),
    )
    .where(eq(plugins.name, input.name))
    .limit(1)

  const target = targets[0]
  // 这一对 (name, version) 不存在 ⇒ 不落事件。读路径此刻已经 404，这**不是**错误路径。
  if (target === undefined) return false

  await db.insert(downloadEvents).values({
    pluginId: target.pluginId,
    versionId: target.versionId,
    kind: 'tarball',
    ipHash,
    // **显式落应用侧的 now**（不用列上的 `default now()`）：统计域的所有窗口边界
    // （`queryPluginStats()` 的 `[from, to)`、job 的 `[now-7d, now)`）都由**应用时钟**算出，
    // 而 `default now()` 是**库时钟**。两者哪怕差几十毫秒，「刚发生的事件」也会落在窗口右端点
    // 之外 ⇒ S‑a 上表现为少计（实测：容器时钟比宿主快 ~18ms，刚记完立刻读能读到 0，且随
    // 查询时刻抖动 —— 同一个用例三次跑出 0/1/2）。写入钉在应用时钟上，时间比较就只有一个时钟域。
    createdAt: new Date(),
  })
  return true
}

/**
 * 落一条 `kind='install'` 事件（MK‑8 ②）。
 *
 * 与 tarball 那条不同，这里**要**区分 404：M‑j 是公开写面，客户端上报一个不存在的
 * 包名/版本应当被明确告知（`404`），而不是静默吞掉（那会让「桌面装完却统计不到」变成
 * 一条查不出的黑洞）。
 *
 * 去重：命中 `download_events_install_dedupe_unique` ⇒ `onConflictDoNothing()` 不新增行，
 * 返回 `recorded: false`。重复上报**仍是 202**（幂等语义，不是冲突）。
 */
export async function recordInstallEvent(
  db: CorumCloudDb,
  input: InstallEventInput,
): Promise<InstallEventResult> {
  const plugin = await getPluginByName(db, input.name)
  if (plugin === null) throw apiErrors.notFound('插件不存在')

  const versionRow = await getVersion(db, plugin.id, input.version)
  if (versionRow === null) throw apiErrors.notFound('版本不存在')

  const ipHash = input.ip === undefined ? null : hashIp(input.ipHashSalt, input.ip)
  const inserted = await db
    .insert(downloadEvents)
    .values({
      pluginId: plugin.id,
      versionId: versionRow.id,
      kind: 'install',
      installId: input.installId,
      ipHash,
      // 与 `recordTarballDownload()` 同一条理由：时间戳钉在**应用时钟**上，否则刚上报的
      // 安装会落在 `queryPluginStats()` 的右端点（应用时钟的 `now`）之外 ⇒ `installs` 少计。
      createdAt: new Date(),
    })
    // 无目标的 DO NOTHING：命中任何唯一约束都静默（当前只有去重键这一条，
    // 将来加第二条唯一约束时也不会突然变成 500）
    .onConflictDoNothing()
    .returning({ id: downloadEvents.id })

  return { recorded: inserted.length > 0, pluginId: plugin.id, versionId: versionRow.id }
}

/**
 * 按 `(plugin_id, kind)` 数事件（S‑a 的 `downloads` / `installs`）。
 *
 * 抽在这里而不是让 `query.ts` 自己写 SQL：`kind` 的两档语义是本文件的定义，
 * 「哪个数字数哪一档」不该在第二个文件里再解释一遍。
 */
export async function countEventsByKind(
  db: CorumCloudDb,
  input: { pluginId: string; from: Date; to: Date },
): Promise<{ downloads: number; installs: number }> {
  const rows = await db
    .select({
      kind: downloadEvents.kind,
      count: sql<number>`count(*)::int`.mapWith(Number),
    })
    .from(downloadEvents)
    .where(
      and(
        eq(downloadEvents.pluginId, input.pluginId),
        gteCreatedAt(input.from),
        ltCreatedAt(input.to),
      ),
    )
    .groupBy(downloadEvents.kind)

  let downloads = 0
  let installs = 0
  for (const row of rows) {
    if (row.kind === 'tarball') downloads = row.count
    else if (row.kind === 'install') installs = row.count
  }
  return { downloads, installs }
}

// `gte`/`lt` 的薄封装：把「窗口是左闭右开」这一条口径写在**一个**地方（S‑a 与 job 同一语义）。
// 直接写 `gte(col, from)` / `lt(col, to)` 会让右端点容易被写成 `lte`，那会多算边界那一毫秒。
function gteCreatedAt(from: Date) {
  return gte(downloadEvents.createdAt, from)
}

function ltCreatedAt(to: Date) {
  return lt(downloadEvents.createdAt, to)
}