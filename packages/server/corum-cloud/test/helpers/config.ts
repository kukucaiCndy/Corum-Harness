import {
  DEFAULT_ERROR_RATE_THRESHOLD,
  DEFAULT_ERROR_RATE_WINDOW_SECONDS,
  DEFAULT_READYZ_PROBE_CACHE_MS,
  DEFAULT_UPSTREAM_BASE_URL,
  DEFAULT_UPSTREAM_PACKUMENT_TTL_SECONDS,
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  type MonitoringConfig,
  type ReadinessConfig,
  type UpstreamRegistryConfig,
} from '../../src/config.js'

/**
 * `AppConfig` 里 **MK‑UP / OPS‑2 新增的两段**的测试缺省值（一处维护）。
 *
 * 为什么单独抽一个文件：`AppConfig` 是**必填字段全给**的接口（Step 8 的 `security` /
 * `jwt.verifyKeys` 已经让 4 个 spec 的文件级字面量各自补过一次），每加一段就要在
 * 每个字面量里再抄一遍默认值 —— 抄 4 份的下场是「某一份忘了改」时那一个文件变成
 * 半旧配置，而报错现场（类型不匹配）离「我要的是哪个默认值」很远。
 *
 * 两段的语义：
 *  · `upstream`：**默认关闭**（`enabled: false`）—— 单测绝不出网。uplink 的用例用
 *    `useTestApp({ upstream })` 注入一个 mock 客户端（`createUpstreamRegistry({fetchImpl})`）；
 *    反过来「缺省开着」会让既有的 `registry`/封禁/可见性用例在**本地未命中**时真的去
 *    裸打 npmjs（实测会：那些用例断言的正是「404」，而网络请求会让它变成 503 或挂住）。
 *    「缺省启用」这个**生产**口径由 `loadConfig` 的默认值负责，并有专门的配置用例断言；
 *  · `monitoring`：`webhookUrl: null` ⇒ 只记结构化日志，任何用例都不会向外部推送。
 */
export const TEST_UPSTREAM_CONFIG: UpstreamRegistryConfig = {
  enabled: false,
  baseUrl: DEFAULT_UPSTREAM_BASE_URL,
  packumentTtlSeconds: DEFAULT_UPSTREAM_PACKUMENT_TTL_SECONDS,
  timeoutMs: DEFAULT_UPSTREAM_TIMEOUT_MS,
}

/** OPS‑2 的测试缺省值（阈值/窗口取生产缺省；**不配 webhook**）。 */
export const TEST_MONITORING_CONFIG: MonitoringConfig = {
  errorRate: {
    threshold: DEFAULT_ERROR_RATE_THRESHOLD,
    windowSeconds: DEFAULT_ERROR_RATE_WINDOW_SECONDS,
    webhookUrl: null,
  },
}

/**
 * `/readyz` 探针的测试缺省值（OPS‑2①）。
 *
 * **`probeCacheMs: 0`（关闭缓存）是刻意的**：探针是**真往返**（写一个小对象再删掉），
 * 而缓存只缓存成功 —— 开着它，同一进程里「上一个用例存储是好的」会把「这个用例存储
 * 只读」掩盖成 200，那正是本组用例要验的判据。缓存本身的行为在
 * `test/http/ready.spec.ts` 里用注入的时钟单独验，不靠 `buildApp` 的缺省值。
 */
export const TEST_READINESS_CONFIG: ReadinessConfig = {
  probeCacheMs: 0,
}

/** 「缓存缺省值是生产值」的那一份（只给验证缓存行为的用例用）。 */
export const TEST_READINESS_CONFIG_WITH_CACHE: ReadinessConfig = {
  probeCacheMs: DEFAULT_READYZ_PROBE_CACHE_MS,
}
