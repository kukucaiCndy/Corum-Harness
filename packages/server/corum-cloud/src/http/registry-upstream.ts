import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'

import { REGISTRY_BASE_PATH, tarballFileName } from '../domains/market/registry.js'
import { checkUpstreamReadName } from '../domains/shared/reserved-names.js'
import type { UpstreamRegistryConfig } from '../config.js'

/**
 * registry 的 **npm 上游透传**（MK‑UP；Step 7/8 转来的缺口）。
 *
 * 事实源：`docs/user-management/steps/step-09-ops-and-docs.md` 的 MK‑UP 判据、
 * `steps/step-07-desktop-market.md:68,109`（「后端 registry 没有 npm uplink ⇒ profile 有
 * marketplace 依赖时 `pnpm remove/update` 失败」）、`steps/step-08:77`（转出到 Step 9）。
 *
 * 背景一句话：桌面侧的 `pnpm add` 指向本源 registry 后，**只有本源市场里有的包**能装；
 * profile 里带着 marketplace 依赖（如某个上游 npm 包）时，pnpm 去本源 registry 找不到它，
 * 整个 `pnpm remove/update` 直接失败。所以 registry 面必须能**代理上游**。
 *
 * ## ① 本地优先，且**本地命中绝不回源**（判据⑤，写死）
 *
 * 顺序由 wire 层保证（`src/http/registry.ts`）：先查本地（`buildPackument` /
 * `findPublicTarball`），本地命中就**直接返回，连上游缓存都不看**。于是
 * 「审核 approve 之后本源包立刻可见」不依赖任何缓存失效逻辑 —— 缓存里躺着同名上游
 * packument 也不影响，因为那条分支根本走不到。反过来写（先查缓存/先回源）就要维护
 * 「approve 时清缓存」的第二条事实源，漏一处就是「审核过了但装不到」。
 *
 * ## ② 准入：写面禁 / 读面放行 `@corum` scope，`NEVER_PUBLISH` 两面都禁（判据③）
 *
 * 「保留名」在写面（注册/上传，`domains/shared/reserved-names.ts` 的
 * `checkReservedName()`）与读面（本文件的 npm 上游透传）**结论不同**，这是一条刻意的二分：
 *
 *  · **写面**：`@corum/*` 与 `NEVER_PUBLISH` 全禁（`422 name_reserved`）—— 官方 scope
 *    归官方，第三方不得抢注。**本文件不参与写面判定**，那层不动。
 *  · **读面（本文件）**：只拦 `NEVER_PUBLISH`，`@corum/*` 其余名字**允许透传**
 *    （判据实现 = `checkUpstreamReadName()`）。理由：`@corum/plugin-sdk` 是**发布在 npm
 *    上的第三方运行时依赖**（`examples/hello-plugin`、`region-replacement-plugin` 都把它
 *    写在 `dependencies` 里），读面若整段拦 `@corum` scope，任何遵循模板的第三方插件在
 *    `pnpm add` 自己那一步就拿到 `ERR_PNPM_FETCH_404`（实测 P0：
 *    `GET /api/v1/registry/@corum%2Fplugin-sdk → 404`）——「第三方插件根本装不上」。
 *    读透传只代理一个公开包，不赋予任何写权限，写面的禁并没有被削弱。
 *  · `NEVER_PUBLISH`（本 fork 顶替官方 `@deepseek-ai/dsh-*` 名的 6 个包）**读面也拦**：
 *    上游同名包若穿透进来，「官方 scope 归官方」就在安装面失效、内容还是不可信的抢注件。
 *
 * 一句话：**写面禁 / 读面放行 `@corum` scope（`NEVER_PUBLISH` 除外），`NEVER_PUBLISH`
 * 两面都禁**。名单走 `reserved-names.ts` 那**一个**实现（MK‑1 的唯一事实源），本文件不另抄。
 *
 * 除读面保留名外还有一层**形状准入**：只有合法 npm 包名才拼进上游 URL。这不是洁癖 ——
 * 包名来自 URL 路径，`..`、`%2F`、`?`、`#` 任何一项漏进去就是一次 SSRF / 路径穿越
 * （例如 `/registry/..%2F..%2Fapi` 之类的构造）。准入判据用**白名单正则**而不是过滤：
 * 宁可多拒一个畸形名（本地也 404），也不让一个可疑字符串流到 `fetch()`。
 *
 * ## ③ `dist.tarball` 必须重写指回本源（判据①）—— 否则缓存与审计形同虚设
 *
 * npm/pnpm 拿到 packument 后**直接** GET `dist.tarball` 里的绝对地址，不会把它拼到
 * `--registry` 上。上游 packument 里那个地址指向上游 ⇒ 客户端下一跳直连 npmjs：
 * 本源既没服务这次下载（MK‑8 的计数、审计都看不到），也没机会做任何治理。
 * 所以每个版本的 `dist.tarball` 都重写成
 * `<webBaseUrl><REGISTRY_BASE_PATH>/<name>/-/<upstreamTarballFileName>`。
 *
 * **文件名沿用上游那一个**（`pkg-1.0.0-beta.1.tgz` 这种 prerelease 形态也在内），因为：
 *  · 本源的规范名 `tarballFileName()` 只吃 semver core（`plugin_versions.version` 有 DB CHECK），
 *    上游包名里 prerelease / build metadata 很常见，按本地规范名重算会得出一个**取不回来**
 *    的文件名；
 *  · 沿用上游文件名 ⇒ tarball 分支可以**纯函数式**反解回上游 URL
 *    （`{UPSTREAM}/<name>/-/<fileName>`），不需要把「重写时看到的原始地址」存进任何缓存
 *    （缓存是有 TTL 与容量上限的，存进去就会出现「packument 过期后 tarball 取不回来」）。
 *
 * ## ④ 上游 packument **原样透传**（判据⑥），不裁剪
 *
 * 只改动 `versions[*].dist.tarball` 一处；`time` / `dist-tags` / `maintainers` / 其它
 * 上游字段一概不动。年龄策略（SEC‑9 的 `minimumReleaseAge`）是**客户端 pnpm** 侧的判据，
 * 它读的正是 `time`；uplink 把它裁掉等于让那条策略在这条链路上静默失效。
 *
 * ## ⑤ 缓存：只缓存**上游** packument，TTL 来自配置（判据 ④ 的 env + 缓存 TTL 判据）
 *
 * 进程内 Map（不引 Redis：单实例部署，进程内足够），TTL 默认 300s，容量上限
 * `MAX_CACHE_ENTRIES`（FIFO 淘汰）。三条边界：
 *  · **404 不缓存**（上游之后发布了就该立刻能看到，负缓存只会制造「刚发布装不上」）；
 *  · **缓存里存的是未经重写的原文**，重写按请求现做 —— 于是 `webBaseUrl` 变了（换域名）
 *    不会让缓存里的 URL 变成旧域名的死链；
 *  · 缓存未命中才发上游请求；同一进程内并发未命中会各发一次（不做请求合并）—— 这是
 *    可接受的近似：pnpm 一次安装通常取一次 packument，而合并请求的复杂度（在途表 +
 *    错误分发）在这个规模下不值得。
 *
 * ## ⑥ 上游命中**不落** `download_events`（判据⑦）
 *
 * `download_events` 的语义是「**本源**的包被下载了多少次」（MK‑8 / S‑a）。上游 tarball
 * 只是透传，不是本源的供给 ⇒ 不计数。位置判据在 wire 层：只有本地分支会调
 * `recordTarballDownload()`。
 *
 * ## ⑦ 失败姿态
 *
 * 三种结论分开（调用方据此选状态码）：
 *  · `miss` —— 上游没有这个包 / 这个名字不许问上游 ⇒ 客户端拿到 npm 的 404（与本地未命中一致）；
 *  · `error` —— 网络错 / 超时 / 上游 5xx / 回包不是 JSON ⇒ wire 层回 **503**
 *    （`upstream_unavailable`）。**不能**折成 404：404 会被 pnpm 缓存成「这个包不存在」，
 *    而真实情况是「上游此刻不可达」，两者对客户端是**相反**的行动建议（换包 vs 重试）；
 *  · `range_not_satisfiable` —— 上游对 `Range` 回 416 ⇒ 原样透传 416。
 *
 * @module src/http/registry-upstream
 */

/** 缓存容量上限（条）。超出按插入顺序淘汰最旧的一条。 */
const MAX_CACHE_ENTRIES = 500

/** npm 包名的最大长度（npm 的既有口径；超长一律当畸形名，不问上游）。 */
const MAX_NAME_LENGTH = 214

/**
 * 单段包名的白名单字符（小写字母/数字起头，允许 `.` `_` `~` `-`）。
 *
 * 刻意**不收** `%` —— 出现过 `%2F` 的字符串到这里就已经被 `http/registry.ts` 解码过一次了，
 * 剩下的 `%` 只可能是二次编码，任何二次编码都该被拒绝。
 */
const NPM_NAME_SEGMENT = '[a-z0-9][a-z0-9._~-]*'

/** 合法包名：`pkg` 或 `@scope/pkg`（scope 只允许一段）。 */
const NPM_NAME_PATTERN = new RegExp(`^(?:@${NPM_NAME_SEGMENT}/)?${NPM_NAME_SEGMENT}$`, 'i')

/** 合法 tarball 文件名（上游形态：`pkg-1.2.3.tgz` / `pkg-1.0.0-beta.1.tgz`）。 */
const TARBALL_FILE_PATTERN = /^[a-z0-9][a-z0-9._+~-]*\.tgz$/i

/** 上游 packument 的形状（只保证「是对象」；其余字段原样透传，不建模）。 */
export type UpstreamPackument = Record<string, unknown>

/** 上游 fetch 的最小能力面（测试注入这一层就能完全离线验 uplink）。 */
export interface UpstreamFetchInit {
  readonly headers?: Record<string, string>
  readonly signal?: AbortSignal
}

export type UpstreamFetch = (url: string, init?: UpstreamFetchInit) => Promise<Response>

/** 上游 packument 的三种结论（见文件头⑦）。 */
export type UpstreamPackumentResult =
  | { readonly kind: 'ok'; readonly packument: UpstreamPackument }
  | { readonly kind: 'miss' }
  | { readonly kind: 'error'; readonly reason: string }

/** 上游 tarball 的四种结论（见文件头⑦）。 */
export type UpstreamTarballResult =
  | {
      readonly kind: 'ok'
      readonly status: 200 | 206
      readonly body: Readable
      readonly contentLength: string | null
      readonly contentRange: string | null
    }
  | { readonly kind: 'miss' }
  | { readonly kind: 'range_not_satisfiable' }
  | { readonly kind: 'error'; readonly reason: string }

/** 结构化日志的最小能力面（`app.log` 的结构兼容；测试可以直接给一个假 logger）。 */
export interface UpstreamLog {
  warn(obj: Record<string, unknown>, message: string): void
}

export interface UpstreamRegistryOptions {
  /** 生效配置（`AppConfig.upstream`，解析点唯一在 `src/config.ts`）。 */
  readonly config: UpstreamRegistryConfig
  /** 注入的时间源（测试用假时钟验 TTL；缺省 `Date.now`）。 */
  readonly now?: () => number
  /** 注入的 fetch（测试用 mock 上游；缺省全局 `fetch`）。 */
  readonly fetchImpl?: UpstreamFetch
  readonly log?: UpstreamLog
}

/** 上游透传客户端（wire 层只认这个接口，见 `RegistryRouteOptions.upstream`）。 */
export interface UpstreamRegistry {
  readonly enabled: boolean
  readonly baseUrl: string
  /** 该名字是否允许问上游（读面：`NEVER_PUBLISH` / 畸形名 false，见文件头②）。 */
  admits(name: string): boolean
  /** 取上游 packument（带 TTL 缓存；**不**重写 `dist.tarball`，重写由调用方做）。 */
  fetchPackument(name: string): Promise<UpstreamPackumentResult>
  /** 按「重写后的 URL 形态」把上游 tarball 取成流（`Range` 透传）。 */
  fetchTarball(
    name: string,
    fileName: string,
    range: string | undefined,
  ): Promise<UpstreamTarballResult>
}

/**
 * 名字准入（判据③）：`NEVER_PUBLISH` 与畸形名**一律不上游**；`@corum/*` 其余名字放行。
 *
 * **读面口径**，与写面（`checkReservedName()`，`@corum/*` 全禁 + `422 name_reserved`）
 * 故意不同 —— 二分与理由见文件头②。阈值/名单只在本文件引用，不另抄一份。
 *
 * 大小写口径与 `citext` 列对齐（`checkUpstreamReadName()` 内部已归一化），但拼进上游 URL 时
 * 用的是**原样**名字 —— npm 名字本来就应当是小写，扭曲客户端的拼写只会让上游 404。
 */
export function isUpstreamEligibleName(name: string): boolean {
  const trimmed = name.trim()
  if (trimmed === '' || trimmed.length > MAX_NAME_LENGTH) return false
  // 读面规则（只有 NEVER_PUBLISH）的唯一实现；本文件不另抄一份名单
  if (checkUpstreamReadName(trimmed).reserved) return false
  return NPM_NAME_PATTERN.test(trimmed)
}

/** tarball 文件名准入：只放行「单段、`.tgz` 结尾、无路径分隔/查询串」的名字。 */
export function isUpstreamEligibleTarballFileName(fileName: string): boolean {
  if (fileName.length === 0 || fileName.length > MAX_NAME_LENGTH) return false
  return TARBALL_FILE_PATTERN.test(fileName)
}

/** 上游 tarball 的绝对 URL（**唯一构造点**；与重写口径互逆，见文件头③）。 */
export function upstreamTarballUrl(baseUrl: string, name: string, fileName: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/${name}/-/${fileName}`
}

/** 本源 tarball 的绝对 URL（重写目标；与 `domains/market/registry.ts` 的本地口径同形）。 */
export function selfTarballUrl(webBaseUrl: string, name: string, fileName: string): string {
  const base = webBaseUrl.replace(/\/+$/, '')
  return `${base}${REGISTRY_BASE_PATH}/${name}/-/${fileName}`
}

/**
 * 从上游 `dist.tarball` 里取出文件名（取不到合规名字 ⇒ `null`）。
 *
 * 取 pathname 的**最后一段**并解码：上游可能把 scope 编成 `%2f`（`/@scope%2fpkg/-/…`），
 * 但文件名那一段永远是字面量。URL 解析失败（畸形值）也回 `null`。
 */
export function upstreamTarballFileNameOf(tarballUrl: unknown): string | null {
  if (typeof tarballUrl !== 'string' || tarballUrl === '') return null
  let pathname: string
  try {
    pathname = new URL(tarballUrl).pathname
  } catch {
    return null
  }
  const segments = pathname.split('/').filter((segment) => segment !== '')
  const last = segments[segments.length - 1]
  if (last === undefined) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(last)
  } catch {
    return null
  }
  return isUpstreamEligibleTarballFileName(decoded) ? decoded : null
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 把一个上游 packument 的 `versions[*].dist.tarball` 全部重写指回本源（判据①⑥）。
 *
 * 纯函数：**不改**入参（缓存里那份原文要留着给下一个请求），逐层浅拷贝出一条新对象。
 * 只动 `dist.tarball` 一个字段 —— 其它字段（含 `time`）原样透传是判据。
 *
 * `name` 用**请求里的名字**（不取 `packument.name`）：tarball 分支要能从 URL 反解出同一个
 * 名字去问上游，用上游回包里的名字会让「客户端请求的名字」与「我们发出去的名字」分叉。
 */
export function rewritePackumentForSelf(
  packument: UpstreamPackument,
  name: string,
  webBaseUrl: string,
): UpstreamPackument {
  const versions = packument.versions
  if (!isPlainObject(versions)) return { ...packument }

  const rewritten: Record<string, unknown> = {}
  for (const [version, value] of Object.entries(versions)) {
    if (!isPlainObject(value)) {
      rewritten[version] = value
      continue
    }
    const dist = value.dist
    const fileName =
      upstreamTarballFileNameOf(isPlainObject(dist) ? dist.tarball : undefined) ??
      tarballFileName(name, version)
    rewritten[version] = {
      ...value,
      dist: {
        ...(isPlainObject(dist) ? dist : {}),
        tarball: selfTarballUrl(webBaseUrl, name, fileName),
      },
    }
  }
  return { ...packument, versions: rewritten }
}

/** 造一个上游透传客户端。**每个进程一个**（缓存挂在实例上，不要每个请求造一个）。 */
export function createUpstreamRegistry(options: UpstreamRegistryOptions): UpstreamRegistry {
  const { config } = options
  const now = options.now ?? (() => Date.now())
  const fetchImpl: UpstreamFetch =
    options.fetchImpl ?? ((url, init) => fetch(url, init as RequestInit))
  const ttlMs = config.packumentTtlSeconds * 1000

  /** 顺序敏感的 Map 即 FIFO（超容量时删最早插入的那个键）。 */
  const cache = new Map<string, { readonly expiresAt: number; readonly packument: UpstreamPackument }>()

  /** 发一次上游请求；超时/网络错一律折成 `null`（调用方折成 `error`）。 */
  async function request(
    url: string,
    headers: Record<string, string>,
  ): Promise<Response | null> {
    try {
      return await fetchImpl(url, {
        headers,
        signal: AbortSignal.timeout(config.timeoutMs),
      })
    } catch (error) {
      options.log?.warn(
        {
          url,
          err: error instanceof Error ? error.message : String(error),
        },
        'registry uplink: 上游请求失败（网络错 / 超时）',
      )
      return null
    }
  }

  return {
    enabled: config.enabled,
    baseUrl: config.baseUrl,

    admits(name: string): boolean {
      return config.enabled && isUpstreamEligibleName(name)
    },

    async fetchPackument(name: string): Promise<UpstreamPackumentResult> {
      if (!config.enabled) return { kind: 'miss' }
      if (!isUpstreamEligibleName(name)) return { kind: 'miss' }

      const cached = cache.get(name)
      if (cached !== undefined && cached.expiresAt > now()) {
        return { kind: 'ok', packument: cached.packument }
      }
      if (cached !== undefined) cache.delete(name)

      const response = await request(`${config.baseUrl}/${name}`, {
        // 要**完整** packument（`time` 等字段都在完整文档里；corgi 缩写文档不含 `time`）
        accept: 'application/json',
      })
      if (response === null) return { kind: 'error', reason: 'network' }
      if (response.status === 404) return { kind: 'miss' }
      if (!response.ok) return { kind: 'error', reason: `http_${response.status}` }

      let body: unknown
      try {
        body = await response.json()
      } catch {
        return { kind: 'error', reason: 'invalid_json' }
      }
      if (!isPlainObject(body)) return { kind: 'error', reason: 'invalid_packument' }

      if (cache.size >= MAX_CACHE_ENTRIES) {
        const oldest = cache.keys().next()
        if (!oldest.done) cache.delete(oldest.value)
      }
      cache.set(name, { expiresAt: now() + ttlMs, packument: body })
      return { kind: 'ok', packument: body }
    },

    async fetchTarball(
      name: string,
      fileName: string,
      range: string | undefined,
    ): Promise<UpstreamTarballResult> {
      if (!config.enabled) return { kind: 'miss' }
      if (!isUpstreamEligibleName(name) || !isUpstreamEligibleTarballFileName(fileName)) {
        return { kind: 'miss' }
      }

      const headers: Record<string, string> = { accept: 'application/octet-stream' }
      if (range !== undefined) headers.range = range

      const response = await request(upstreamTarballUrl(config.baseUrl, name, fileName), headers)
      if (response === null) return { kind: 'error', reason: 'network' }
      if (response.status === 404) return { kind: 'miss' }
      if (response.status === 416) return { kind: 'range_not_satisfiable' }
      if (response.status !== 200 && response.status !== 206) {
        return { kind: 'error', reason: `http_${response.status}` }
      }
      if (response.body === null) return { kind: 'error', reason: 'empty_body' }

      return {
        kind: 'ok',
        status: response.status === 206 ? 206 : 200,
        // web ReadableStream ⇒ Node Readable（Fastify 认 Node 流；`fromWeb` 是官方桥）
        body: Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>),
        contentLength: response.headers.get('content-length'),
        contentRange: response.headers.get('content-range'),
      }
    },
  }
}