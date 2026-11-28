import {
  CLOUD_API_PREFIX,
  packumentSchema,
  type Packument,
  type PackumentVersion,
} from '@corum/corum-cloud-contract'
import { and, asc, eq } from 'drizzle-orm'

import type { CorumCloudDb } from '../../db/client.js'
import { pluginVersions, plugins } from '../../db/schema.js'
import { isVersionPubliclyVisible, VERSION_VISIBLE_AUDIT_STATUS } from './visibility.js'

/**
 * 市场域 · npm 兼容 registry 的**域逻辑**（MK‑5：packument 构造 + tarball 定位）。
 *
 * 事实源：`reference/api.md` §5.4 的 **M‑h**（`GET /registry/:name`）与 **M‑i**
 * （`GET /registry/:name/-/:filename.tgz`）、`steps/step-04-market-core.md` MK‑5 ①–⑦、
 * `reference/data-model.md` §6.6（对象键与 tarball 四列）。
 *
 * 分工线（与 `domains/market/categories.ts` / `upload.ts` 一致）：**本文件只做判据与形状**，
 * 不装路由、不读 `request`、不碰 HTTP 头与 `Range`（那是 `src/http/registry.ts` 的事）。
 * 于是「packument 里到底放什么」这件事只有一处事实源，wire 层换皮不动判据。
 *
 * ## ① 只列 approved 版本（MK‑5②）
 *
 * 每个版本都要过 `isVersionPubliclyVisible()`（F‑6 的唯一实现，与 M‑e/M‑g/M‑i 共用）。
 * 插件行 `status !== 'active'` ⇒ **整个 packument 视为不存在**（返回 `null`，wire 层折 404）。
 * 这里不「返回一个空 versions 的 packument」：空对象在 npm 客户端眼里是「包存在但没版本」，
 * 会让 `pnpm add <name>@1.0.0` 报一个误导性的版本错误，而真因是**包已下架**。
 *
 * ## ② `dist.tarball` 是**绝对 URL**（MK‑5①）
 *
 * npm/pnpm 拿到 packument 后会**直接**去 GET `dist.tarball` 里的地址 —— 它不会把相对路径
 * 拼到 `--registry` 上（`--registry` 只用于取 packument 与 `/:name/-/*.tgz` 之外的元数据）。
 * 所以这里必须给出 `webBaseUrl + <registry 前缀> + /<name>/-/<filename>.tgz` 的绝对地址，
 * 且**不能**按请求的 `Host` 头现拼（反代后面 `Host` 是外网域名、服务只认识自己）——
 * 与 `avatarUrl()` 同一个口径：对外基址是**装配期注入**的一个值（`BuildAppOptions.webBaseUrl`）。
 *
 * ## ③ `dist.integrity` / `dist.shasum` **原样透出库里的列**（MK‑5③ / F‑7）
 *
 * 两列的权威来源是**上传时服务端对 tarball 字节的复算**（`upload.ts` 的 `hashTarball()`，
 * `tarball_integrity = 'sha512-<base64>'`、`tarball_shasum = <sha1 hex>`），MK‑2 已落库。
 * 读面**不在每次请求时重算**：
 *   · 重算要把整个对象读进内存，而 packument 每次安装至少要取一次 ⇒ 一次安装变成「下载两遍」；
 *   · 也不会更真 —— 对象存储的内容只由上传路径写、且版本不可变（不可重传）。
 * 所以「读了对象存储就能对上」这条判据由**测试**来证（`test/domains/registry.spec.ts` 从
 * 存储字节重算并逐字比较，改一个字节即红），而不是靠读面重复劳动。
 *
 * ## ④ 同名大小写（`citext`）与 canonical 名
 *
 * `plugins.name` 是 `citext` ⇒ 请求 `@Scope/Pkg` 能命中库里叫 `@scope/pkg` 的行。
 * packument 的 `name` 与 `dist.tarball` 里的名字一律用**库里的那一份**（canonical），
 * 不用请求里的大小写 —— 否则同一个包会产出两个不同的 `dist.tarball` 字符串，
 * 客户端按 URL 做的缓存就会分裂成两份。
 *
 * @module src/domains/market/registry
 */

/**
 * registry 读面的**挂载前缀**（唯一定义点）。
 *
 * `src/app.ts` 用它做 `app.register(…, { prefix: REGISTRY_BASE_PATH })`，本文件用它拼
 * `dist.tarball` —— 两者必须是同一个字符串，否则「服务挂在 A、packument 指向 B」，
 * 而 A/B 都「看起来正常」（直到客户端去下载时 404）。所以它是一个常量，不是两处各写一份。
 *
 * 值 `'/api/v1/registry'` 就是桌面侧 `pnpm --registry=<base>/api/v1/registry` 的那一段
 * （`corum-cloud-contract` 的 `CLOUD_API_PREFIX` + `/registry`）。
 */
export const REGISTRY_BASE_PATH = `${CLOUD_API_PREFIX}/registry` as const

/*
 * packument 的形状**只来自契约**（`@corum/corum-cloud-contract` 的 `packumentSchema` /
 * `PackumentVersion` / `Packument`），本文件不再自带一份。
 *
 * 历史（Step 10 遗留缺口②，2026‑12 收口）：这里原本有 `PackumentDist` / `PackumentVersion` /
 * `Packument` 三个本地 interface —— 契约当时**漏了 `time` 段**，于是表达出 M‑h 的完整形状
 * 只能在域里再写一套（X‑3 的「同形漂移」：两处同名同义的字段声明，改一边不会红）。
 * 契约补上 `time` 之后，本地那三个 interface 已全部删除，形状与 `time` 段一起由契约单一事实源
 * 提供；出参在 `buildPackument()` 末尾过一次 `packumentSchema.parse()`（出参边界收窄，
 * 未知键被 strip 掉而不是静默上线）。
 *
 * `time` 是 npm 客户端的常用字段（`npm view` / `npm outdated` 用），`pnpm add` 不读，
 * 但发出去是免费的（数据本来就在 `plugin_versions.created_at` 上）。
 */

/** packument 构造所需的装配期参数。 */
export interface PackumentOptions {
  /**
   * 对外基址（`BuildAppOptions.webBaseUrl`）。`dist.tarball` 由它拼出，**不读请求头**。
   * 末尾的 `/` 会被吃掉（避免 `//api/v1/...`）。
   */
  readonly webBaseUrl: string
}

/** 一个**公开可下载**的 tarball（M‑i 定位结果）。 */
export interface PublicTarball {
  /** 库里的 canonical 包名（`citext` 命中后原样返回）。 */
  readonly name: string
  readonly version: string
  /** 对象键（`plugins/<pluginId>/<version>/<name>-<version>.tgz`；不在读面推导，直接用列）。 */
  readonly tarballKey: string
  readonly sizeBytes: number
  readonly integrity: string
  readonly shasum: string
  readonly createdAt: Date
}

/** semver **core** 的解析（与 `versions.ts` 的 `SEMVER_CORE_PATTERN` 同义；这里只要数字）。 */
const SEMVER_CORE_PARTS = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/

/**
 * semver core 的字典序比较（`a<b` ⇒ 负数）。
 *
 * **不引 semver 包**：`plugin_versions.version` 被 DB CHECK 限制成 core（禁 prerelease /
 * build metadata），core 的比较就是三段数字比较。引一个包只为比较三个整数，不如 5 行。
 * 非法版本号一律排在最后（`Infinity`）：它不该出现在 approved 集合里，但如果出现了，
 * 让它**不**成为 `dist-tags.latest` 比让它静默当最新安全。
 */
export function compareSemverCore(a: string, b: string): number {
  const left = SEMVER_CORE_PARTS.exec(a)
  const right = SEMVER_CORE_PARTS.exec(b)
  if (left === null && right === null) return 0
  if (left === null) return 1
  if (right === null) return -1
  for (let index = 1; index <= 3; index += 1) {
    const diff = Number(left[index]) - Number(right[index])
    if (diff !== 0) return diff
  }
  return 0
}

/** 包名的「尾段」= tarball 文件名里的那个 basename（npm 的惯例：`@scope/pkg` ⇒ `pkg`）。 */
export function packageBasename(name: string): string {
  const parts = name.split('/')
  return parts[parts.length - 1] ?? name
}

/**
 * tarball 的**规范文件名**（`<basename>-<version>.tgz`）。
 *
 * 选这个形态的理由：npm 官方 registry 对 `@scope/pkg` 用的是 `pkg-1.2.3.tgz`（不带 scope、
 * 不带 `@`），而 `pnpm`/`npm` 只是照 `dist.tarball` 里的 URL 原样 GET —— 文件名本身不参与解析。
 * 但**服务端**要能从中认出「这是哪个版本的包」，所以文件名必须是**可逆**的：
 * `<basename>-<version>.tgz` ⇒ 去掉后缀与 basename 就剩版本号（`parseTarballFileName`）。
 */
export function tarballFileName(name: string, version: string): string {
  return `${packageBasename(name)}-${version}.tgz`
}

/**
 * 从请求的文件名反解出版本号；不是规范形态 ⇒ `null`（wire 层折 404）。
 *
 * 判据是**逐字相等**而不是「宽松匹配」：我们只在 `dist.tarball` 里发出规范文件名，
 * 客户端按 URL 原样取（npm/pnpm 都如此）。宽松匹配（例如允许 `pkg-1.0.0-beta.tgz`）等于
 * 给「用任意文件名取任意版本」开一个口子，而这口子没有任何收益。
 */
export function parseTarballFileName(name: string, fileName: string): string | null {
  const prefix = `${packageBasename(name)}-`
  if (!fileName.startsWith(prefix) || !fileName.endsWith('.tgz')) return null
  const version = fileName.slice(prefix.length, -'.tgz'.length)
  return SEMVER_CORE_PARTS.test(version) ? version : null
}

/** `dist.tarball` 的绝对 URL（唯一构造点；packument 与测试共用）。 */
export function tarballUrl(webBaseUrl: string, name: string, version: string): string {
  const base = webBaseUrl.replace(/\/+$/, '')
  return `${base}${REGISTRY_BASE_PATH}/${name}/-/${tarballFileName(name, version)}`
}

/** `manifest` 里某个段如果是普通对象就原样透出（否则省略该项）。 */
function manifestSection(
  manifest: Record<string, unknown>,
  key: 'dsh' | 'corum',
): Record<string, unknown> | undefined {
  const value = manifest[key]
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/** packument 里要透出的三张依赖表（pnpm 的**传递依赖解析只读 packument**）。 */
const DEPENDENCY_SECTIONS = ['dependencies', 'optionalDependencies', 'peerDependencies'] as const

type DependencySection = (typeof DEPENDENCY_SECTIONS)[number]

/**
 * `manifest` 里的一张依赖表 ⇒ `Record<string, string>`（非字符串项丢弃；空表/缺失 ⇒ `undefined`）。
 *
 * 为什么必须透出：pnpm 装 tarball 时**不会**读包内 `package.json` 的依赖段来解析传递依赖，
 * 只认 packument 的 `versions[*].dependencies`。不透出的后果是第三方插件的运行时依赖
 * （如模板里的 `@corum/plugin-sdk`）被**静默丢掉** —— 装「成功」，一加载就缺模块
 * （实测 P0，2026-11）。契约侧的说明见 `corum-cloud-contract` 的 `packumentVersionSchema`。
 */
function dependencyTable(
  manifest: Record<string, unknown>,
  key: DependencySection,
): Record<string, string> | undefined {
  const value = manifest[key]
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  for (const [name, spec] of Object.entries(value as Record<string, unknown>)) {
    if (typeof spec === 'string' && spec !== '') out[name] = spec
  }
  return Object.keys(out).length === 0 ? undefined : out
}

/** 一行 `plugin_versions` 的投影（packument 只需要这几列）。 */
const PACKUMENT_COLUMNS = {
  version: pluginVersions.version,
  auditStatus: pluginVersions.auditStatus,
  tarballIntegrity: pluginVersions.tarballIntegrity,
  tarballShasum: pluginVersions.tarballShasum,
  manifest: pluginVersions.manifest,
  createdAt: pluginVersions.createdAt,
} as const

/**
 * 造一个 packument（M‑h）。包不存在 / 未上架 / 没有任何 approved 版本 ⇒ `null`。
 *
 * 「没有任何 approved 版本」也折成 `null`：npm 客户端拿到 `versions: {}` 只会报「版本不存在」，
 * 而 404 更准确（这个包此刻在 registry 上**不存在**，因为 packument 的全部内容就是版本列表）。
 *
 * **出参过一次契约 parse**（Step 10 遗留缺口② 收口）：`packumentSchema.parse()` 是本函数的
 * 最后一步，于是 wire 上的形状**就是**契约那一个（先例：`market/search.ts:324` 的
 * `marketSearchResponseSchema.parse()`）。两个后果都是想要的：
 *   · 契约加了/改了字段 ⇒ 这里立刻红（而不是发一个契约里不存在的形状出去）；
 *   · 未来若有人往出参里多塞一个内部字段（对象键、`tarball_key` 之类），`z.object` 默认
 *     **strip** 会自动把它挡在 wire 之外，而不是静默上线。
 * 形状非法（本文件构造逻辑的 bug）时抛 `ZodError` ⇒ 统一错误层的 500；空结果分支
 * （`null` ⇒ 404 / 上游代理）**不经过** parse，故状态码语义一个没变。
 *
 * @param db 业务 DB 句柄（`buildApp` 的同一个实例）
 * @param name npm 包名（可带 scope；`citext` ⇒ 大小写不敏感）
 */
export async function buildPackument(
  db: CorumCloudDb,
  name: string,
  options: PackumentOptions,
): Promise<Packument | null> {
  const rows = await db
    .select({ id: plugins.id, name: plugins.name, status: plugins.status })
    .from(plugins)
    .where(eq(plugins.name, name))
    .limit(1)
  const plugin = rows[0]
  if (plugin === undefined) return null

  const versionRows = await db
    .select(PACKUMENT_COLUMNS)
    .from(pluginVersions)
    .where(
      and(
        eq(pluginVersions.pluginId, plugin.id),
        eq(pluginVersions.auditStatus, VERSION_VISIBLE_AUDIT_STATUS),
      ),
    )
    .orderBy(asc(pluginVersions.createdAt), asc(pluginVersions.version))

  const versions: Record<string, PackumentVersion> = {}
  const time: Record<string, string> = {}
  let created: Date | null = null
  let modified: Date | null = null

  for (const row of versionRows) {
    // 可见性判据（F‑6）：WHERE 已经把 approved 过滤掉了，这里仍走**同一个**函数 ——
    // 于是插件级 `status` 的判定与检索/详情/下载四处同源（SQL 过滤只是性能手段，不是判据）。
    if (!isVersionPubliclyVisible(plugin.status, row.auditStatus)) {
      continue
    }
    const dsh = manifestSection(row.manifest, 'dsh')
    const corum = manifestSection(row.manifest, 'corum')
    const dependencies = dependencyTable(row.manifest, 'dependencies')
    const optionalDependencies = dependencyTable(row.manifest, 'optionalDependencies')
    const peerDependencies = dependencyTable(row.manifest, 'peerDependencies')
    versions[row.version] = {
      name: plugin.name,
      version: row.version,
      dist: {
        tarball: tarballUrl(options.webBaseUrl, plugin.name, row.version),
        shasum: row.tarballShasum,
        integrity: row.tarballIntegrity,
      },
      ...(dsh === undefined ? {} : { dsh }),
      ...(corum === undefined ? {} : { corum }),
      // 依赖表原样透出（pnpm 的传递依赖解析只读这里，见 `dependencyTable()` 的注释）
      ...(dependencies === undefined ? {} : { dependencies }),
      ...(optionalDependencies === undefined ? {} : { optionalDependencies }),
      ...(peerDependencies === undefined ? {} : { peerDependencies }),
    }
    const stamp = row.createdAt.toISOString()
    time[row.version] = stamp
    if (created === null || row.createdAt < created) created = row.createdAt
    if (modified === null || row.createdAt > modified) modified = row.createdAt
  }

  const published = Object.keys(versions)
  if (published.length === 0) return null

  const latest = published.reduce((best, current) =>
    compareSemverCore(current, best) > 0 ? current : best,
  )

  return packumentSchema.parse({
    name: plugin.name,
    'dist-tags': { latest },
    versions,
    time: {
      ...(created === null ? {} : { created: created.toISOString() }),
      ...(modified === null ? {} : { modified: modified.toISOString() }),
      ...time,
    },
  })
}

/**
 * 按「包名 + 规范文件名」定位一个**公开可下载**的 tarball（M‑i）。找不到 ⇒ `null`。
 *
 * 五种找不到的情形都走同一个 `null`（wire 层统一折 `404 {"error":"not_found"}`）：
 *   ① 包名不存在；② 插件不是 `active`；③ 文件名不是规范形态；
 *   ④ 该版本不存在；⑤ 该版本不是 `approved`（draft / submitted / reviewing / rejected /
 *      yanked —— F‑6：非 approved 一律不可下载）。
 *
 * ②④⑤ 都经 `isVersionPubliclyVisible()`；`tarball_key` 直接取库里的列，**不在读面推导**
 * （键里含 `%2F` 转义后的包名，另写一份拼接逻辑就是第二套事实源）。
 */
export async function findPublicTarball(
  db: CorumCloudDb,
  name: string,
  fileName: string,
): Promise<PublicTarball | null> {
  const rows = await db
    .select({ id: plugins.id, name: plugins.name, status: plugins.status })
    .from(plugins)
    .where(eq(plugins.name, name))
    .limit(1)
  const plugin = rows[0]
  if (plugin === undefined) return null

  const version = parseTarballFileName(plugin.name, fileName)
  if (version === null) return null

  const versionRows = await db
    .select({
      version: pluginVersions.version,
      auditStatus: pluginVersions.auditStatus,
      tarballKey: pluginVersions.tarballKey,
      sizeBytes: pluginVersions.sizeBytes,
      tarballIntegrity: pluginVersions.tarballIntegrity,
      tarballShasum: pluginVersions.tarballShasum,
      createdAt: pluginVersions.createdAt,
    })
    .from(pluginVersions)
    .where(and(eq(pluginVersions.pluginId, plugin.id), eq(pluginVersions.version, version)))
    .limit(1)
  const row = versionRows[0]
  if (row === undefined) return null
  if (!isVersionPubliclyVisible(plugin.status, row.auditStatus)) {
    return null
  }

  return {
    name: plugin.name,
    version: row.version,
    tarballKey: row.tarballKey,
    sizeBytes: row.sizeBytes,
    integrity: row.tarballIntegrity,
    shasum: row.tarballShasum,
    createdAt: row.createdAt,
  }
}