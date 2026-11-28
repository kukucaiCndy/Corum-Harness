import Fastify, { LogController, type FastifyInstance } from 'fastify'

import { CLOUD_API_PREFIX } from '@corum/corum-cloud-contract'

import type { AppConfig } from './config.js'
import { createAppDb, type CorumCloudDb } from './db/client.js'
import { registerAdminRoutes } from './domains/admin/routes.js'
import { createClock, type Clock } from './domains/auth/clock.js'
import type { AuthLimits } from './domains/auth/limits.js'
import type { Mailer } from './domains/auth/mailer.js'
import { registerAuthRoutes } from './domains/auth/routes.js'
import { createAuthServices, defaultWebBaseUrl, type AuthServices } from './domains/auth/services.js'
import { registerMarketRoutes } from './domains/market/routes.js'
import { REGISTRY_BASE_PATH } from './domains/market/registry.js'
import { registerMarketUploadRoutes } from './domains/market/upload.js'
import { registerMarketVersionStatusRoutes } from './domains/market/version-status.js'
import { registerAvatarStaticRoutes } from './domains/profile/avatar-static.js'
import { registerProfileRoutes } from './domains/profile/me.js'
import { registerReviewRoutes } from './domains/review/service.js'
import { installRequestContext, normalizeRequestId, REQUEST_ID_HEADER } from './http/context.js'
import { installCsrf } from './http/csrf.js'
import { installErrorHandling } from './http/errors.js'
import { buildHttpLoggerOptions } from './http/logger.js'
import { installErrorRateAlerting } from './http/error-rate.js'
import { registerReadyRoute } from './http/ready.js'
import { registerRegistryRoutes } from './http/registry.js'
import { createUpstreamRegistry, type UpstreamRegistry } from './http/registry-upstream.js'
import { installSecurityHeaders } from './http/security-headers.js'
import { installResponseSerializationGuard } from './http/serialize.js'
import { installWebSession } from './http/web-session.js'
import { createStorage, type ObjectStorage } from './storage/index.js'
import { registerAdminWebRoutes } from './web/admin/routes.js'
import { registerWebRoutes } from './web/routes.js'

/**
 * Fastify 实例装配（**HTTP 层接线点**）。
 *
 * 归属：本文件由 **HTTP worker**（BE-4 公共层 + 各域路由）继续填充；
 *      `src/index.ts` 由 **jobs worker**（BE-7）接线。
 *      两人改不同文件 —— 这是刻意的边界，避免并行 worker 抢同一个文件。
 *
 * 已接线：
 *   `GET /healthz` → `{ ok: true, version, service, uptimeSeconds }`（形状与状态码冻结）
 *   请求上下文：`requestId`（响应头 `x-request-id`）+ `actor` + 请求级 logger（`src/http/context.ts`）
 *   统一错误层：4xx/5xx **一律** `{ error: { code, message, details? } }`，404 也是信封
 *     （`src/http/errors.ts`）；入参校验 `src/http/validate.ts`（zod）。
 *   传输与浏览器面安全头（SEC‑3）：http→https 308 + HSTS + CORS 白名单 + 页面 CSP，
 *     由 `src/http/security-headers.ts` 装根实例（见下方「传输与浏览器面安全头」段）。
 *   **认证域（Step 2）**：`/api/v1/auth/**` + `/api/v1/me/password`
 *     （`registerAuthRoutes`，挂 `CLOUD_API_PREFIX` 前缀）。
 *   **资料域（Step 2）**：`/api/v1/me`（GET/PATCH）+ `/api/v1/me/avatar`（POST，
 *     multipart）+ 头像静态读面 `/avatars/**`（`registerProfileRoutes` /
 *     `registerAvatarStaticRoutes`）。
 *   **市场域（Step 4 MK‑7）**：`/api/v1/market/categories`（`registerMarketRoutes`，
 *     公开读面、`search` 桶）。
 *   **市场域检索面（Step 4 MK‑6）**：`/api/v1/market/search`（M‑e）+
 *     `/api/v1/market/plugins/*`（M‑g 详情；`/*` 装 scope 包名）+ `/api/v1/market/icons/:pluginId`（M‑g 的
 *     `iconUrl` 读面）—— 与 M‑f 同一个插件、同一个 `search` 桶
 *     （`domains/market/search.ts` 是判定与形状的唯一实现）。
 *   **市场域上传（Step 4 MK‑2）**：`/api/v1/plugins`（M‑a）+ `/api/v1/plugins/:name/versions`
 *     （M‑b）（`registerMarketUploadRoutes`；门禁适配层在 `src/gate/verify-plugin.ts`）。
 *   **市场域版本状态（Step 4 MK‑4）**：`PATCH /api/v1/plugins/:name/versions/:version/status`
 *     （M‑c，`registerMarketVersionStatusRoutes`；状态迁移走 `domains/market/state-machine.ts`，
 *     可见性判据的唯一实现在 `domains/market/visibility.ts`）。
 *   **npm 兼容 registry（Step 4 MK‑5）**：`/api/v1/registry/**`（M‑h packument + M‑i tarball，
 *     `registerRegistryRoutes`，前缀 = `REGISTRY_BASE_PATH`）。见下方装配段。
 *   **最小管理后台（Step 4 MK‑13③）**：`/admin/reviews/:id/hide`（AD‑g，`registerAdminRoutes`，
 *     前缀 `/admin`，`requireAdmin` + 两档凭证；Bearer 不要 CSRF，WebSession 必须过 CSRF）。
 *     评论域另外挂了一个 `POST /api/v1/market/reviews/:id/report`（MK‑13⑤ 举报，只落审计）。
 *   **审核后台网页面（Step 5 ADM‑2 / ADM‑3）**：`GET /admin`（首页 + 当前操作者）、
 *     `GET /admin/review/queue`（AD‑a）、`GET /admin/review/:pluginId/:version`（AD‑b）、
 *     `POST /admin/review/:pluginId/:version/decision`（AD‑c；通过/驳回），
 *     `registerAdminWebRoutes`（**独立封装上下文**：表单解析 + HTML 错误页），鉴权 =
 *     `src/http/admin-guard.ts`（与 AD‑g 同一份 `requireAdmin` + WebSession 才 CSRF）。
 *     端点总表见 `packages/server/corum-cloud/README.md` 的「审核后台」一节。
 *
 * ## DB 句柄的生命周期（Step 2 定稿）
 *
 * 认证路由需要 DB，而 Fastify 实例是**进程级**的 ⇒ 连接池必须挂在实例上，**绝不能**在
 * handler 里 `createAppDb()`（那等于每个请求新建一个池，几秒内打满 PostgreSQL 的连接上限）。
 * 因此：
 *  - `buildApp` 只在**调用方没给** `options.db` 时才自己建池，并在 `onClose` 里关掉它
 *    （谁建谁关）；
 *  - 测试/上层注入了 `db`（`test/helpers/app.ts` 就是这么做的）⇒ 本文件**不重复建池、
 *    不 decorate `db`**，生命周期留在调用方手里；
 *  - 认证域服务（时钟 / 令牌 / 邮件队列）装配后 `decorate('auth', …)`，
 *    测试通过 `app.auth` 取那组接缝（`overrideClock` / `mailQueue` / `mailer`）。
 */

export interface HealthPayload {
  ok: true
  version: string
  service: string
  uptimeSeconds: number
}

/**
 * 框架请求日志里 requestId 的字段名（**单一定义**，测试与 `buildApp` 共用）。
 *
 * 默认值 `reqId` 会让同一行日志同时出现 `reqId`（Fastify 写）与 `requestId`
 * （`src/http/context.ts` 的 child 绑定）两个恒等的 id。设成同名后两者合并成一个字段。
 */
export const REQUEST_ID_LOG_LABEL = 'requestId'

export interface BuildAppOptions {
  config: AppConfig
  /** 供测试注入的时钟（毫秒）；缺省 `Date.now`。健康检查与认证域共用这一个时间源。 */
  now?: () => number
  /** 注入的时钟对象（优先级高于 `now`；认证域的一切时间判定走它）。 */
  clock?: Clock
  /**
   * 业务 DB 句柄。缺省 ⇒ `buildApp` 用 `createAppDb(config)` 自建并在 `onClose` 关闭；
   * 注入 ⇒ 生命周期归调用方（测试库）。
   */
  db?: CorumCloudDb
  /** 邮件驱动（测试传 `createMemoryMailer()`）。缺省按 `config.mail.driver` 装配。 */
  mailer?: Mailer
  /** 认证域参数覆盖（宽限期等；见 `domains/auth/limits.ts`）。 */
  authLimits?: Partial<AuthLimits>
  /** 邮件里链接的 base URL（缺省 `http://HOST:PORT`，与 HTTP 服务同源）。 */
  webBaseUrl?: string
  /**
   * **对外**基址（device-code 的 `verificationUri` 用它，AUTH‑7⑦）。
   *
   * 缺省 = `webBaseUrl`。生产部署（nginx 终止 TLS）必须传 https 值：`webBaseUrl` 由
   * `HOST:PORT` 推出、协议恒为 `http`，而 `verificationUriComplete` 上带着 `user_code`
   * —— 明文链路等于把 F‑3 的唯一门槛交出去。取值不符合要求时 `createAuthServices()`
   * 在**装配期**抛 `ConfigError`（不是等第一个用户点链接才发现）。
   *
   * 为什么是注入而不是这里读 env：`src/config.ts` 是运行期唯一的 env 读点，本文件只拿
   * 已经解析好的值（`src/index.ts` 是接线点）。
   */
  publicBaseUrl?: string
  /**
   * 对象存储（PROF‑2 头像）。缺省 ⇒ 按 `config.storage` 装（`local` / `s3`）；
   * 注入 ⇒ 生命周期归调用方（测试用临时目录的 `LocalStorage`，不写进包的 `var/storage`）。
   */
  storage?: ObjectStorage
  /**
   * registry 的 npm 上游透传客户端（MK‑UP；`src/http/registry-upstream.ts`）。
   *
   * 缺省 ⇒ 按 `config.upstream` 装（默认启用、指向公网 npmjs）；显式 `null` ⇒ **关掉**
   * uplink（registry 面退回纯本地读）。测试注入 ⇒ 用 mock 上游离线验判据，
   * 不必让单测出网。
   */
  upstream?: UpstreamRegistry | null
}

export function buildApp(options: BuildAppOptions): FastifyInstance {
  const { config } = options
  const now = options.now ?? (() => Date.now())
  const startedAt = now()

  const app = Fastify({
    // 脱敏名单 + `err` 序列化（带 stack）+ 请求/响应精简序列化：见 src/http/logger.ts
    logger: buildHttpLoggerOptions({
      level: config.logLevel,
      service: config.service,
      version: config.version,
    }),
    // requestId 的唯一来源：合法的入站 `x-request-id` 沿用（跨服务串联），否则新 UUID。
    // 于是 `request.id === requestId`，logger 的 reqId / 响应头 / 上下文三处恒等。
    genReqId: (raw) => normalizeRequestId(raw.headers[REQUEST_ID_HEADER]),
    // 让框架自己的请求日志用 **`requestId`** 作字段名（默认是 `reqId`）。否则同一行日志里
    // 会同时出现 `reqId`（Fastify 写）与 `requestId`（`context.ts` 的 child 绑定）两个
    // 恒等的 id —— 域日志看起来「重复」，聚合侧还要猜哪个是权威。设成同名后 child 绑定
    // 与框架标签合并成**一个**字段（同名覆盖、值恒等），见 `http/context.ts`。
    //
    // 形态用 `logController`（Fastify 5.12 起顶层 `requestIdLogLabel` 已标 deprecated，
    // 且会在 boot 时每次打一条 FSTDEP024 警告；`fastify@6` 将移除该顶层键）。
    logController: new LogController({ requestIdLogLabel: REQUEST_ID_LOG_LABEL }),
    // 反代在最外层（OPS-1：nginx 终止 TLS）之后再打开；dev 直连时保持 false，
    // 否则任何客户端都能伪造 X-Forwarded-For 绕过限流（SEC-1）。
    trustProxy: false,
    bodyLimit: 1024 * 1024,
  })

  // ── HTTP 公共层（BE-4）：必须早于业务路由注册 ──────────────────────────────
  // onRequest 建上下文（响应头 x-request-id + 请求级 logger 绑定 requestId）；
  // 错误钩子把 404 / 未捕获异常折成统一信封。钩子挂在根实例上 ⇒ 后续所有
  // `app.register(routes, { prefix })` 的子上下文自动继承。
  installRequestContext(app)
  installErrorHandling(app)

  // ── 5xx 错误率告警（OPS‑2②）────────────────────────────────────────────────
  // 挂在 `onResponse` 上看**最终状态码**：未捕获异常（错误处理器折成 500）与显式 503
  // （如 `/readyz`、上游不可达）两种来源都能记到 —— 挂在错误处理器里只能看到前者。
  // 计数/窗口/阈值/env 与「一次故障一次告警」的判据见 `src/http/error-rate.ts` 文件头。
  // 触达通道 = 结构化 `ALERT` 日志（必选，`event: "alert.error_rate"`）+ 可选 webhook。
  installErrorRateAlerting(app, {
    config: config.monitoring.errorRate,
    service: config.service,
    now,
  })

  // ── 传输与浏览器面安全头（SEC‑3）───────────────────────────────────────────
  // 装**根实例** ⇒ 之后注册的所有封装上下文（`/api/v1/**`、`/admin/**`、网页面、
  // `/avatars/**`、registry）都继承同一份钩子。钩子内容与逐条理由见
  // `src/http/security-headers.ts` 的文件头，要点：
  //  · `onRequest`：`x-forwarded-proto: http|ws` ⇒ 308 到 https（反代口径写在 README）；
  //  · `onSend`：https 有效的响应带 HSTS；所有响应带 nosniff/referrer-policy；
  //    `text/html` 的响应**额外**带 CSP（`default-src 'self'` 起头）——
  //    判据是响应的 content-type，所以页面之外没有第二条需要维护的清单；
  //  · CORS：默认一枚头都不发（= 全拒；桌面出网在 host 进程，不需要浏览器 CORS），
  //    白名单由 `CORS_ALLOWED_ORIGINS` 显式列出，`*` 在配置解析期就被拒。
  //
  // **顺序要求**：必须在所有 `app.register(…, { prefix })` / `app.get(...)` **之前**
  // （根实例钩子只继承给之后注册的上下文，与下面两枚 cookie 插件同理）；
  // 也刻意放在 `installRequestContext` 之后 —— 308 那条日志要带 requestId。
  installSecurityHeaders(app, config.security)

  // 出参序列化兜底（SEC‑5④）：`password_hash` / `token_hash` / `inner` 键永不出站。
  // 逐端点的正向白名单在契约层（zod `.parse()`）与 `GET /me` 的投影里，这一层只是
  // **反向兜底**（`return row` 之类的手滑），细节与「为什么只动 JSON」见
  // `src/http/serialize.ts` 的文件头。同样必须早于所有 `register`。
  installResponseSerializationGuard(app)

  app.get('/healthz', async (): Promise<HealthPayload> => ({
    ok: true,
    version: config.version,
    service: config.service,
    uptimeSeconds: Math.max(0, Math.round((now() - startedAt) / 1000)),
  }))

  // ── 业务 DB 句柄（进程级，绝不 per-request）────────────────────────────────
  // **decorate 只在这里做一次**（唯一的 `db` 装饰点）。此前测试 helper 在 `buildApp`
  // 之后又 `app.decorate('db', …)` 一次，于是同一个实例上活着**两个连接池**：`buildApp`
  // 自建的那个没人用、也没人关（请求走的是 helper 注入的那个）。现在调用方注入 ⇒ 本文件
  // 不建池、只装饰 + 不关；调用方不注入 ⇒ 本文件建池并在 `onClose` 关（谁建谁关）。
  const ownDb = options.db === undefined ? createAppDb(config) : null
  const db: CorumCloudDb = ownDb === null ? (options.db as CorumCloudDb) : ownDb.db
  app.decorate('db', db)
  if (ownDb !== null) {
    app.addHook('onClose', async () => {
      await ownDb.close()
    })
  }

  // ── 认证域（Step 2）────────────────────────────────────────────────────────
  const clock = options.clock ?? createClock(now)
  // **webBaseUrl 只算一次**：邮件里的链接（认证域）与 `avatarUrl`（资料域）必须指向
  // 同一个对外基址。两处各自 `?? defaultWebBaseUrl(config)` 会在一处传了 override、
  // 另一处没传时静默分叉（邮件指向 A、头像 URL 指向 B），而两边都「看起来正常」。
  const webBaseUrl = options.webBaseUrl ?? defaultWebBaseUrl(config)
  const auth: AuthServices = createAuthServices({
    config,
    db,
    clock,
    mailer: options.mailer,
    limits: options.authLimits,
    webBaseUrl,
    // `verificationUri` 的基址：**单独一路**，缺省回落到 `webBaseUrl`。
    // 生产必须 https（`resolveDeviceVerificationBaseUrl()` 装配期判死），所以它不能被
    // 静默等同于 `webBaseUrl`（后者协议恒为 http，见 `BuildAppOptions.publicBaseUrl`）。
    ...(options.publicBaseUrl === undefined
      ? {}
      : { deviceVerificationBaseUrl: options.publicBaseUrl }),
    logger: app.log,
  })
  app.decorate('auth', auth)
  app.addHook('onClose', async () => {
    await auth.close()
  })

  // ── 对象存储（PROF‑2 头像；BE‑5 的同一份驱动）──────────────────────────────
  const storage = options.storage ?? createStorage(config)
  // `onReady` 而不是同步调用：`ensureReady()` 是 async（local 建根目录 / s3 建桶），
  // 而 `buildApp` 是同步的。挂在实例上 ⇒ 真实 `listen()` 与测试的 `app.ready()` 都会先跑到它。
  app.addHook('onReady', async () => {
    await storage.ensureReady()
  })
  if (options.storage === undefined) {
    app.addHook('onClose', async () => {
      await storage.close()
    })
  }

  // ── 就绪探针 `/readyz`（OPS‑2①）─────────────────────────────────────────────
  // 与 `/healthz` 分开的理由见 `src/http/ready.ts` 文件头①：liveness 失败会**重启进程**，
  // 所以它绝不能受 DB 影响；readiness 失败只该把本实例**摘出流量**。判据：
  // 停 DB ⇒ `/readyz` 503 而 `/healthz` 仍 200。- `/readyz` 的形状**不**纳入 `/healthz` 的
  // 冻结契约（那一条只冻结 healthz 自己的四字段）。挂根实例、路径不带 `/api/v1`。
  registerReadyRoute(app, {
    db,
    storage,
    service: config.service,
    version: config.version,
    uptimeSeconds: () => Math.max(0, Math.round((now() - startedAt) / 1000)),
    // 存储探针是**真往返**（put 一个小对象再删掉，见 ready.ts 文件头②），而 `/readyz`
    // 可能被反代/监控每几秒打一次 ⇒ 成功结果按 TTL 缓存（只缓存成功，失败立刻可见）。
    // 时间源与 `/healthz` 同一个 `now`（缓存的时间基准不该有第二份真值）。
    probeCacheMs: config.readiness.probeCacheMs,
    now,
  })

  // ── registry 的 npm 上游透传（MK‑UP）────────────────────────────────────────
  // 装配口径：`config.upstream`（`src/config.ts` 的唯一解析点）→ 一个**进程级**客户端
  // （packument 缓存挂在它身上，绝不能每个请求造一个）。`dist.tarball` 的重写发生在
  // wire 层（`http/registry.ts` 用与本地 packument **同一个** `webBaseUrl`），因此
  // 上游包的下载地址也指回本源（判据①）—— 客户端不会直连 npmjs。
  // 注入（测试）优先于配置：`upstream: null` = 显式关掉 uplink。
  const upstream: UpstreamRegistry | null =
    options.upstream !== undefined
      ? options.upstream
      : config.upstream.enabled
        ? createUpstreamRegistry({
            config: config.upstream,
            log: app.log,
          })
        : null

  // ── 网页面的两枚 cookie 插件（AUTH‑10 的接线点；WEB‑1 起用）─────────────────
  // 两者都装**根实例**（不经 `app.register`）：`/api/v1/**`（auth/profile）、网页面
  // （`src/web/**`）、以及后续 Step 3/5 的 `/device/**` 与 `/admin/**` 分属不同封装上下文，
  // 用 `register()` 装只会覆盖一个域（症状：网页登录后 `requireActor` 仍 401，见
  // `installWebSession()` 的文件头）。
  //
  // **顺序是判据的一部分**：根实例的 `onRequest` 钩子只继承给**之后**注册的上下文，
  // 所以这两行必须早于下面的 `registerAuthRoutes` / `registerProfileRoutes`。
  //
  // 副作用（写清楚，别当成 bug）：此后**每个**响应都会带一枚 `corum_csrf` cookie
  // （匿名请求也要先拿到令牌才能提交表单）；`corum_session` 只在登录/续期/登出时出现。
  installCsrf(app)
  installWebSession(app, { db, clock, log: app.log })

  // 路由挂在 `/api/v1` 前缀下；`register()` 是排队注册，`ready()` 时完成。
  void app.register(registerAuthRoutes, { prefix: CLOUD_API_PREFIX, services: auth })

  // ── 资料域（Step 2 PROF‑1/2）──────────────────────────────────────────────
  // `/api/v1/me` + `/api/v1/me/avatar`（Bearer 面）
  //
  // **限流器是 `auth.rateLimiter` 那一个实例**（不新建）：`upload`（上传）与 `search`
  // （头像静态读面）两个桶必须与认证路由共享同一份计数，否则「同 IP 打满登录桶」与
  // 「上传桶」各算一份，SEC‑1① 的「桶之间独立、端点之间共享」就无从断言。
  void app.register(registerProfileRoutes, {
    prefix: CLOUD_API_PREFIX,
    db,
    config,
    tokens: auth.tokens,
    storage,
    rateLimiter: auth.rateLimiter,
    webBaseUrl,
    clock,
  })
  // 头像的静态读面（`<webBaseUrl>/avatars/...`；**不带** `/api/v1` 前缀 —— 它要能直接
  // 进 `<img src>` 被页面缓存）。与 `avatarUrlForKey()` 共用同一个前缀常量。
  // 匿名可达 ⇒ 按 IP 走 `search` 桶（理由见 `avatar-static.ts` 的选项注释）。
  void app.register(registerAvatarStaticRoutes, { storage, rateLimiter: auth.rateLimiter })

  // ── 市场域（Step 4 MK‑6 / MK‑7：M‑e `GET /market/search`、M‑f `GET /market/categories`、
  //    M‑g `GET /market/plugins/*` + 图标读面 `GET /market/icons/:pluginId`）────────
  // 公开读面、无鉴权 ⇒ 按 IP 走 `search` 桶（与 `/avatars/*` 同一个桶，
  // 理由见 `domains/market/routes.ts` 的文件头）。限流器是 `auth.rateLimiter` 那**一个**
  // 实例（SEC‑1①：桶之间独立、端点之间共享），不新建。
  // `storage` / `webBaseUrl`：M‑g 的 `readme` 要从对象存储读、`iconUrl` 要拼绝对地址
  // （与 `avatarUrl` / packument 的 `dist.tarball` 同一口径 —— 对外基址是装配期注入的值，
  // 不按请求头现拼）。
  // M‑a/M‑b/M‑d 等写面由 MK‑2 落地（集成后为**独立插件** `domains/market/upload.ts`，
  // 见下段；两条线对「追加进同一个插件」的记忆不同，以「各自 register、互不覆盖」为准）。
  void app.register(registerMarketRoutes, {
    prefix: CLOUD_API_PREFIX,
    db,
    storage,
    webBaseUrl,
    rateLimiter: auth.rateLimiter,
    // MK‑8 M‑j / MK‑10 S‑a（同一插件里的后两条端点）：
    //  · `tokens` ⇒ S‑a 自己挂 bearer（auth 的 preHandler 不继承到这个封装上下文）；
    //  · `ipHashSalt` ⇒ M‑j 的 `download_events.ip_hash` 走 HMAC（F‑12c，库里无明文 IP）。
    tokens: auth.tokens,
    ipHashSalt: config.ipHashSalt,
  })

  // ── 市场域上传（Step 4 MK‑2 / MK‑3）────────────────────────────────────────
  // `/api/v1/plugins`（M‑a 首次上传建插件）+ `/api/v1/plugins/:name/versions`
  // （M‑b 已有插件加版本）。与资料域同一套装配口径：
  //  · `tokens` ⇒ 本插件自己挂 `createBearerGuard()`（auth 的 preHandler 不继承到这里）；
  //  · `rateLimiter` ⇒ **同一个实例**（`upload` 桶与头像/认证共享计数，SEC‑1①）；
  //  · `config` ⇒ 只用 `gate` 段：判据档位（默认 `third-party`）+ 宿主版本基准
  //    （`PLUGIN_HOST_VERSION`，未配 ⇒ `null` ⇒ 该判据降级跳过）。
  // 装配期会 `assertVerifierScriptPresent()`：门禁脚本缺失 ⇒ **启动即炸**
  // （漏带 `scripts/verify-plugin-spec.mjs` 的部署不该跑起来）。
  void app.register(registerMarketUploadRoutes, {
    prefix: CLOUD_API_PREFIX,
    db,
    config,
    tokens: auth.tokens,
    storage,
    rateLimiter: auth.rateLimiter,
  })

  // ── 市场域版本状态（Step 4 MK‑4：M‑c `PATCH /plugins/:name/versions/:version/status`）
  // 作者面 `submit`（draft→submitted）/ `yank`（approved→yanked），走 ADM‑1a 状态机的
  // `actor='author'` 那一格。装配口径与上传段一致：`tokens` 自己挂 bearer、
  // `rateLimiter` 用**同一个实例**（`upload` 桶与 M‑a/M‑b 共享计数）、`clock` 供
  // `submitted_at`、`ipHashSalt` 供审计 `ip_hash`（F‑12c）。
  void app.register(registerMarketVersionStatusRoutes, {
    prefix: CLOUD_API_PREFIX,
    db,
    tokens: auth.tokens,
    rateLimiter: auth.rateLimiter,
    clock,
    ipHashSalt: config.ipHashSalt,
  })

  // ── 评分评论（Step 4 MK‑11）────────────────────────────────────────────────
  // `/api/v1/market/plugins/:name/reviews`（GET 公开 / POST Bearer）
  // `/api/v1/market/reviews/:id`（PATCH / DELETE，仅本人）
  //
  // 四件装配物都是**认证域那几个实例**，不新建：
  //  · `tokens` ⇒ 本插件自己挂 `createBearerGuard()`（不继承 auth 那个封装上下文的 preHandler）；
  //  · `rateLimiter` ⇒ `review` 桶与其它端点在同一个计数表里（SEC‑1①「端点之间共享」）；
  //  · `clock` ⇒ `updated_at` 与审计时间来自同一个时间源（测试可注入，别处不要现取 Date.now）；
  //  · `ipHashSalt` ⇒ 审计 `ip_hash` 走 HMAC（F‑12c，库里没有 IP 明文）。
  void app.register(registerReviewRoutes, {
    prefix: CLOUD_API_PREFIX,
    db,
    tokens: auth.tokens,
    rateLimiter: auth.rateLimiter,
    clock,
    ipHashSalt: config.ipHashSalt,
  })

  // ── 最小管理后台（Step 4 MK‑13③：AD‑g `POST /admin/reviews/:id/hide`）─────────
  // **前缀 `/admin`（不带 `/api/v1`）**：AD 组是网页/运维面，api.md §5.5 的路径就是
  // `/admin/...`；桌面客户端面（`/api/v1/**`）不挂它。
  //
  // 鉴权是**两档共存**（`domains/admin/routes.ts` 的文件头写了完整理由）：
  //  · Bearer（桌面/运维脚本）⇒ 验签与错误码与 `/api/v1/**` 同一份 `createBearerGuard()`；
  //  · WebSession（浏览器）⇒ 靠上面 `installWebSession()` 装在**根实例**的钩子解析 cookie，
  //    并要求 CSRF 双提交校验（`assertCsrf`）—— 这就是为什么本段必须在
  //    `installCsrf` / `installWebSession` **之后**注册（根钩子只继承给之后注册的上下文）。
  // 两档之后统一过 `requireAdmin()`：401（未认证）/ 403（非 admin）在同一处定死。
  //
  // `rateLimiter` 用**同一个实例**、桶选 `review`（ip+account）：本端点改的是评论状态，
  // 与 R‑b/R‑c/R‑d 写面同域；桶清单是 12 个固定名字，不新开 `admin` 桶（见该文件注释）。
  void app.register(registerAdminRoutes, {
    prefix: '/admin',
    db,
    tokens: auth.tokens,
    rateLimiter: auth.rateLimiter,
    clock,
    ipHashSalt: config.ipHashSalt,
  })

  // ── 网页面（Step 2 WEB‑1 / Step 3 AUTH‑7，服务端模板）──────────────────────
  // `/login`、`/register`、`/verify-email`、`/forgot`、`/reset-password`（别名 `/reset`）、
  // `/error/:code`、`/terms`、`/privacy`、`/account`、`/logout`，
  // 以及 device 批准页 `/device`、`/device/approve`、`/device/done`。
  // 表单 POST 一律 `preHandler: csrfGuard`；业务动作调用的是**认证域同一批函数**
  // （`login()` / `registerUser()` / `passwordReset()` / `verifyEmailToken()` /
  // `decideDeviceCode()`）。
  //
  // device 批准页**注册在这个封装上下文内部**（由 `registerWebRoutes` 末尾调
  // `registerDeviceWebRoutes`）：表单体解析器与 HTML 错误出口都只在这个上下文里。
  // `/admin/**` 不在这里（Step 5 的审核后台是下面独立的一段 `registerAdminWebRoutes`）。
  void app.register(registerWebRoutes, {
    services: auth,
    db,
    clock,
    webBaseUrl,
    log: app.log,
  })

  // ── 审核后台网页（Step 5 ADM‑2 / ADM‑3）────────────────────────────────────
  // `GET /admin`（首页 + 当前操作者）、`GET /admin/review/queue`（AD‑a）、
  // `GET /admin/review/:pluginId/:version`（AD‑b）、`POST …/decision`（AD‑c）。
  //
  // **按绝对路径注册，不带 `prefix`**：api.md §5.5 的路径就是 `/admin/...`，而路由表里
  // 同时存在 `/admin`（首页）本身 —— 用 `prefix: '/admin'` 时「首页」要写成 `'/'`，
  // 依赖 Fastify 的前缀归一化（`/admin` vs `/admin/`）才能匹配，多一层不必要的坑。
  //
  // **独立封装上下文**（不复用上面两段），理由写在 `web/admin/routes.ts` 文件头：
  // 它需要 `application/x-www-form-urlencoded` 解析器（表单面）与 HTML 错误出口
  // （审核员不该看到 JSON 信封），同时保留 JSON 请求（AD‑c 的脚本形态）。
  //
  // 鉴权 = `src/http/admin-guard.ts`（与 AD‑g 同一份实现）：`requireAdmin`（非 admin ⇒
  // 403 HTML 错误页）+ WebSession 才 CSRF。`mailQueue` 是**认证域那一个实例**
  // （MK‑14 只入队，请求路径不进 SMTP）。
  void app.register(registerAdminWebRoutes, {
    db,
    storage,
    clock,
    mailQueue: auth.mailQueue,
    ipHashSalt: config.ipHashSalt,
  })

  // ── npm 兼容 registry（Step 4 MK‑5：M‑h / M‑i）──────────────────────────────
  // `/api/v1/registry/<name>`（packument）+ `/api/v1/registry/<name>/-/<file>.tgz`（tarball）。
  //
  // **前缀是 `REGISTRY_BASE_PATH` 这一个常量**（`domains/market/registry.ts`）：packument 里
  // `dist.tarball` 的绝对 URL 也用它拼，所以「服务挂在哪」与「packument 指向哪」不可能分叉。
  // 桌面侧的 `pnpm add --registry=<webBaseUrl>/api/v1/registry` 里的那一段就是它。
  //
  // 三条装配口径与其它域一致：
  //  · `db` / `storage` ⇒ **同一个实例**（不新建池、不新建存储驱动）；
  //  · `rateLimiter` ⇒ `auth.rateLimiter` 那**一个**（packument 记 `search`、tarball 记
  //    `download`，SEC‑1①）；
  //  · `webBaseUrl` ⇒ 与邮件链接 / `avatarUrl` **同一个**对外基址（不读请求头，理由见
  //    `http/registry.ts` 文件头）。
  // 错误形状**故意**不是 BE‑4 信封，而是 npm 的 `{"error":"not_found"}` —— 逐条理由写在
  // `http/registry.ts` 的文件头②（第三方客户端协议优先，不构成其它端点的先例）。
  void app.register(registerRegistryRoutes, {
    prefix: REGISTRY_BASE_PATH,
    db,
    storage,
    rateLimiter: auth.rateLimiter,
    webBaseUrl,
    // MK‑8 ①：tarball 成功路径落 `download_events(kind='tarball')`，`ip_hash` 走
    // HMAC-SHA256(key=IP_HASH_SALT, msg=ip)（F‑12c：库里绝不出现明文 IP）。
    ipHashSalt: config.ipHashSalt,
    // MK‑UP：本地未命中时透传上游（读面 NEVER_PUBLISH/畸形名绝不上游、本地命中绝不回源、
    // 上游命中不落 download_events —— 判据见 `http/registry-upstream.ts` 文件头）。
    upstream,
  })

  // ───────────────────────────────────────────────────────────────────────────
  // 后续 worker 的扩展点（**不要**在 src/index.ts 里注册路由）
  //
  // 域内预期失败：`throw apiErrors.notFound(...)` / `createApiError(status, 'domain_code', msg)`
  // 入参校验：`const body = validateBody(request, xxxRequestSchema)`（契约 schema）
  // 当前登录者：`requireActor(request)`；admin 闸门 `requireAdmin`
  // DB：`app.auth.db`（或注入的 `options.db`）—— **不要**再建连接池
  //
  // 待接线（各域 worker 在此追加一行）：
  //   （市场域 `registerMarketRoutes`、上传 `registerMarketUploadRoutes`、评分评论
  //      `registerReviewRoutes`、registry `registerRegistryRoutes`、最小管理后台
  //      `registerAdminRoutes`（MK‑13 的 AD‑g）均已接线，见上面五段；
  //      这里只剩统计读面一段待接）
  //   await app.register(registerStatsRoutes,   { prefix: '/api/v1', config })
  //   （AD‑a/AD‑b/AD‑c 已由 Step 5 的 `registerAdminWebRoutes` 落地，见上面那一段；
  //     AD‑d/AD‑e（封禁/下架）与 AD‑f（审计查询）由各自 worker 在
  //     `domains/admin/routes.ts`（JSON 面）里追加端点 —— 审核**网页**面不复用它，
  //     原因是那一段没有表单解析器与 HTML 错误出口，理由见 `web/admin/routes.ts` 文件头。）
  //
  // **AUTH‑10 的两枚 cookie 插件已挂**（`installCsrf` / `installWebSession`，见上面的
  // 认证域段）：装的是**根实例**钩子，因此后续 Step 3 的 `/device/**` 与 Step 5 的
  // `/admin/**` 只要在**这些钩子之后**注册，就自动拿到同一份 cookie 解析与 actor。
  // 它们**不要**再装一次 `installCsrf` / `installWebSession`（同一请求上装两遍会各造一枚
  // 令牌并各发一条 `Set-Cookie`，见证据文档 docs/user-management/server/EVIDENCE/step2-web.md）。
  //
  // readiness（带上 DB ping 的 /readyz）属 OPS-1，届时在 OPS 的 compose 健康检查里用。
  //   ↑ 已落地（OPS‑2①）：本文件上面的 `registerReadyRoute()` 就是它，路径 `/readyz`
  //     （DB ping + 存储 head；停 DB ⇒ 503 而 `/healthz` 仍 200）。compose 的 server
  //     healthcheck 用它，`/healthz` 继续留给 liveness。
  // ───────────────────────────────────────────────────────────────────────────

  return app
}

/** 认证路由的装配点（测试可直接 `app.register(registerAuthRoutes, { prefix, services })`）。 */
export { registerAuthRoutes }