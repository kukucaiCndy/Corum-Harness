import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { config as loadDotenv } from 'dotenv'

import { resolveRateLimits, type RateLimits } from './http/rate-limit.js'
import {
  resolveSecurityHeadersConfig,
  type SecurityHeadersConfig,
} from './http/security-headers.js'

/**
 * 配置加载（fail-loud，只报键名不打印值）。
 *
 * 设计约束（docs/user-management/steps/step-01-backend-foundation.md BE-1③）：
 *  - 缺失必需键 ⇒ **启动即失败**，错误信息里只有**变量名**，任何值（含密钥片段）都不出现；
 *  - `.env.local` 优先于 `.env`；文件缺失不报错（生产用真环境变量）；
 *  - 本模块是**运行期唯一的 process.env 读点**：服务进程（HTTP / jobs / 调度）里其它模块
 *    一律通过 `AppConfig` 拿值，这样后续 worker 加新键时不会散落出一堆裸 `process.env.X`。
 *    跑起来以后仍有 `env` 读点的地方，只允许是**一次性 CLI 操作**的键（不是运行期配置），
 *    当前合法例外共三处，新增必须在这里登记：
 *      · `DATABASE_APP_PASSWORD` —— `db:migrate` / `db:reset`（给 `corum_app` 角色轮换口令，
 *        属迁移期动作，不是服务的运行期配置）；
 *      · `SEED_PASSWORD` / `SEED_ADMIN_PASSWORD` —— `pnpm seed`（种子口令，`scripts/seed.ts`
 *        读；绝不进 `AppConfig`，因为 `describeConfigSafely()` 会把配置摘要打进日志）；
 *      · 命令行没有的运维开关同样走 CLI 参数（如 `pnpm seed --password`），不新增 env 键。
 */

const PKG_NAME = '@corum/corum-cloud'

/** 从当前模块位置向上找本包的 package.json（dev 在 `src/`、构建后在 `dist/src/`）。 */
function findPackageRoot(fromFile: string): string {
  let dir = dirname(fromFile)
  for (let i = 0; i < 8; i += 1) {
    const manifest = join(dir, 'package.json')
    if (existsSync(manifest)) {
      try {
        const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string }
        if (parsed.name === PKG_NAME) return dir
      } catch {
        /* 坏 JSON 继续向上找 */
      }
    }
    const parent = resolve(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  // 兜底：dev 态入口永远在 <pkg>/src/*.ts
  return resolve(dirname(fromFile), '..')
}

/** 本包根目录（`packages/server/corum-cloud`）。 */
export const PKG_ROOT = findPackageRoot(fileURLToPath(import.meta.url))

/** migrations 目录（drizzle-kit `out`）。 */
export const MIGRATIONS_DIR = join(PKG_ROOT, 'drizzle')

/** 从 package.json 读版本号（`/healthz` 回显用；不引入 JSON import assertion）。 */
export function readPackageVersion(): string {
  try {
    const parsed = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8')) as {
      version?: string
    }
    return parsed.version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/** 配置错误：消息里**只有键名与原因**，绝不含值。 */
export class ConfigError extends Error {
  readonly missingKeys: readonly string[]

  constructor(message: string, missingKeys: readonly string[] = []) {
    super(message)
    this.name = 'ConfigError'
    this.missingKeys = missingKeys
  }
}

/**
 * 必需键（缺失即启动失败）。值一律不打印。
 * `DATABASE_URL` 用 owner 迁移/seed；业务连接串 `DATABASE_URL_APP` 可选（缺则回落 owner，
 * 但生产必须给 —— 见 README「审计表只增不改」）。
 */
export const REQUIRED_ENV_KEYS = [
  'DATABASE_URL',
  'JWT_KEY_ID',
  'JWT_PRIVATE_KEY',
  'JWT_PUBLIC_KEY',
  'JWT_ISSUER',
  'JWT_AUDIENCE',
  'IP_HASH_SALT',
] as const

export type RequiredEnvKey = (typeof REQUIRED_ENV_KEYS)[number]

export type StorageDriver = 'local' | 's3'
export type MailDriver = 'mailhog' | 'smtp' | 'log'

/**
 * 门禁档位（MK‑3；**取值词表以脚本为准**）。
 *
 * `scripts/verify-plugin-spec.mjs` 的 `PROFILES = ['repo', 'third-party']` 是唯一事实源：
 * `repo` = 本仓发布门禁（额外判包名/目录名、发布清单、版本线等），`third-party` = 外部包
 * 验收器（只判安装成立的前提：exports / 构建链路 / lifecycle / 兼容声明）。
 *
 * **词表对齐记录（2026‑12）**：`steps/step-04-market-core.md` 与 `README` 里曾写作
 * `thirdparty`（无连字符），而脚本与 `PLUGIN-SPEC.md` 用 `third-party`。两处不一致会让
 * 「按文档配 `GATE_PROFILE=thirdparty` 的服务启动失败」——代码侧已对齐为**脚本的词表**；
 * 那几份文档在主树的未跟踪区（本单元改不到），待改点登记在
 * `docs/user-management/server/EVIDENCE/step4-upload-gate.md` §5/§9。
 */
export type GateProfile = 'repo' | 'third-party'

/** 合法档位（`readEnum` 的 allowed 列表；顺序即错误信息里的展示顺序）。 */
export const GATE_PROFILES: readonly GateProfile[] = ['repo', 'third-party']

/** 缺省档位：**第三方**（市场收的是外部作者的包，按仓内档判会把它们全拒掉）。 */
export const DEFAULT_GATE_PROFILE: GateProfile = 'third-party'

export interface S3Config {
  endpoint: string
  region: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  forcePathStyle: boolean
}

/**
 * npm 上游透传的配置（MK‑UP）。
 *
 * 默认**启用**且指向公网 npmjs：`pnpm add` 装一个不在本源市场里的包时必须能通，
 * 这正是 Step 7/8 转过来的缺口。关掉它是运维开关（`NPM_UPSTREAM_ENABLED=0`），
 * 关掉后 registry 面退回「纯本地读 + 未命中 404」，与加 uplink 之前逐字一致。
 *
 * 解析点唯一在本文件（`resolveUpstreamConfig()`）：运行期没有任何模块读
 * `NPM_UPSTREAM_*`，于是「谁是生效的上游」只有一处答案。
 */
export interface UpstreamRegistryConfig {
  /** 是否启用上游透传（`NPM_UPSTREAM_ENABLED`，默认 `true`）。 */
  enabled: boolean
  /** 上游基址（`NPM_UPSTREAM_URL`，默认 `https://registry.npmjs.org`，末尾 `/` 已归一化掉）。 */
  baseUrl: string
  /** 上游 packument 的进程内缓存 TTL（秒；`NPM_UPSTREAM_PACKUMENT_TTL_SECONDS`，默认 300）。 */
  packumentTtlSeconds: number
  /** 单个上游请求的超时（毫秒；`NPM_UPSTREAM_TIMEOUT_MS`，默认 10000）。 */
  timeoutMs: number
}

/**
 * 监控的生效值（OPS‑2）。
 *
 * 错误率告警的形状：**进程内固定窗口计数**，窗口内 5xx 条数**超过** `threshold`
 * 时告警**一次**（不刷屏），窗口过去后清零、可再次告警。阈值与窗口 env 可配；
 * `webhookUrl` 缺省 ⇒ 只打结构化 `ALERT` 日志（通道不强制，部署侧按需接）。
 */
export interface MonitoringConfig {
  errorRate: {
    /** 窗口内允许的最大 5xx 条数（超过即告警；`ALERT_ERROR_RATE_THRESHOLD`，默认 10）。 */
    threshold: number
    /** 计数窗口（秒；`ALERT_ERROR_RATE_WINDOW_SECONDS`，默认 300）。 */
    windowSeconds: number
    /**
     * 可选 webhook（`ALERT_WEBHOOK_URL`）；`null` ⇒ 不推送。
     *
     * **不进** `describeConfigSafely()`：webhook URL 里常带频道密钥（Slack/钉钉形态），
     * 摘要里只报「有没有配」。
     */
    webhookUrl: string | null
  }
}

export interface AppConfig {
  /** 服务标识（`/healthz` 与日志字段）。 */
  service: string
  version: string
  nodeEnv: 'development' | 'test' | 'production'
  host: string
  port: number
  logLevel: string
  /**
   * 对外基址（`PUBLIC_BASE_URL`，形如 `https://www.corum-harness.com`；**生产必须给**）。
   *
   * 三处同源，避免「邮件指向 A、头像指向 B」那种静默分叉：
   *   · device-code 的 `verificationUri`（`user_code` 在 URL 上 ⇒ 生产判死明文 http，
   *     见 `resolveDeviceVerificationBaseUrl()`；漏配的结果是**进程起不来**）；
   *   · 认证邮件里的链接；
   *   · `avatarUrl`。
   *
   * 未设 ⇒ 回落到 `defaultWebBaseUrl()`（`http://<HOST>:<PORT>`），只对 dev/test 成立。
   * 可选字段（不是必填）是刻意的：单测与本地 dev 不需要它，而 `exactOptionalPropertyTypes`
   * 下「absent」与「undefined」是两件事，parse 处用条件展开来保持 absent。
   */
  publicBaseUrl?: string
  /** owner 连接串：迁移 / seed / 运维。 */
  databaseUrl: string
  /** 业务连接串（corum_app 角色）；缺省回落到 owner。 */
  databaseUrlApp: string
  jwt: {
    algorithm: 'EdDSA'
    keyId: string
    issuer: string
    audience: string
    /** token 有效期（秒）；15min 是定稿值（reference/api.md §5.2）。 */
    accessTtlSeconds: number
    privateKey: string
    publicKey: string
    /**
     * **保留的旧验签钥**（`JWT_VERIFY_KEYS`；SEC‑7② 轮换用）。
     *
     * 语义：签发只认 `privateKey`（当前钥），验签认 `{当前 publicKey} ∪ 本集合`，
     * 于是轮换期间「旧 kid 的 token」与「新 kid 的 token」都验得过。
     * 集合里**不含**当前钥（由 `keyId` 那一条隐含）—— 两处都写等于给"同一个 kid 两个
     * 公钥"留了口子（谁赢取决于查表顺序），所以解析期就拒绝 `keyId` 重名。
     * 至少保留一个 access TTL（900s），建议 24h；删早了 = 所有未过期 access 全废。
     */
    verifyKeys: readonly JwtVerifyKey[]
  }
  /** 传输与浏览器面安全头（SEC‑3）：解析点唯一在 `http/security-headers.ts`。 */
  security: SecurityHeadersConfig
  /** HMAC-SHA256 的盐（F-12c）：`ip_hash = HMAC(key=IP_HASH_SALT, msg=ip)`。 */
  ipHashSalt: string
  storage: {
    driver: StorageDriver
    localRoot: string
    s3: S3Config | null
  }
  mail: {
    driver: MailDriver
    smtpHost: string
    smtpPort: number
    from: string
    uiUrl: string
  }
  jobs: {
    /**
     * job 调度 tick 间隔（**毫秒，唯一的最终值**）。
     *
     * 两个 env 键收敛到这里，只有一个结果值（不再有「秒 / 毫秒两份真值」）：
     *   · `JOB_TICK_INTERVAL_MS` —— 毫秒，优先（BE-7 的双进程压测需要 300ms 级间隔）；
     *   · `JOB_TICK_SECONDS` —— 秒，兼容键（步长 30s 是 BE-7 口径的默认值）。
     * 两个都没给 ⇒ 30000ms。
     */
    tickIntervalMs: number
  }
  /**
   * Q-7 定值，env 可调。
   *
   * ⚠️ `auditRetentionDays` **只是声明/归档建议窗口，没有任何 job 消费它** ——
   * 审计日志按 data-model §6.5 只增不改，实际保留期无限；要真清理需另立 job +
   * 合规评审（不推荐）。`deletionGraceDays` 与 `downloadEventsRetentionDays`
   * 才是真参与逻辑的值（见 auth-purge-due / stats-purge-events）。
   */
  retention: {
    deletionGraceDays: number
    auditRetentionDays: number
    downloadEventsRetentionDays: number
  }
  /**
   * 分桶限流阈值（SEC‑1）。**唯一来源是 `resolveRateLimits(env)`**
   * （`src/http/rate-limit.ts`）：这里只把它收进配置对象，于是
   *  · 运行期没有任何模块再读 `RATE_LIMIT_*` 环境变量（本文件是唯一 env 读点）；
   *  · 测试可以构造 env 字典验覆盖，不必污染进程环境；
   *  · 「阈值谁生效」只有一处答案（默认值 + 逐桶 `RATE_LIMIT_<BUCKET>_{LIMIT,WINDOW_SECONDS}`）。
   */
  rateLimits: RateLimits
  /**
   * 上传门禁（MK‑3）。`profile` 决定 `scripts/verify-plugin-spec.mjs` 的判据档位；
   * 默认 `third-party`（见 `DEFAULT_GATE_PROFILE`）。
   */
  gate: {
    profile: GateProfile
    /**
     * 市场服务的**目标宿主版本**（`PLUGIN_HOST_VERSION`；可选，未设 ⇒ `null`）。
     *
     * 它是门禁里那条「`corum.plugin.host` 必须覆盖宿主版本」判据的比对基准（规则码在
     * 脚本侧，正文见 `docs/PLUGIN-SPEC.md` §11）：覆盖不到 ⇒ 宿主启动时 `checkCompat()`
     * 判 incompatible ⇒ 该包进 `skipped[]`、**永不加载且零诊断**。
     *
     * **为什么必须由配置注入（缺陷 B/C 的同构漏洞）**：脚本自己的 `hostVersion()` 读的是
     * 本仓 `packages/desktop/package.json` —— 服务端容器里没有那个文件 ⇒ 返回 `null` ⇒
     * 该判据**恒跳过**。于是作者上传 `host: ">=0.6.0 <0.7.0"`（应用 0.8.3）仍能过门禁、
     * 被 approve，用户装上后永不加载 —— 上传门禁与真机装载判据脱节。
     * 配了这个键，服务端就按**市场目标宿主版本**判，判据在两边同时生效。
     *
     * **`null` 是刻意的降级而不是假红**：没有「目标宿主版本」这个概念时（单测 / 本地
     * dev / 还没定发版目标），拿未知量做 `satisfies()` 只会把正常包误判成不兼容。
     * 未设 ⇒ 行为与本键上线**完全一致**。
     *
     * **发版纪律**：每次发版必须把这个值抬到新宿主版本（`deploy/config.sh --gen` 从
     * `packages/desktop/package.json` 取值，见模板注释）。落后于真实宿主时，新宿主装不
     * 了的旧 range 包会在市场侧被放行。
     */
    hostVersion: string | null
  }
  /** npm 上游透传（MK‑UP；解析点唯一在 `resolveUpstreamConfig()`）。 */
  upstream: UpstreamRegistryConfig
  /** 监控与告警（OPS‑2；解析点唯一在 `resolveMonitoringConfig()`）。 */
  monitoring: MonitoringConfig
  /**
   * `/readyz` 的存储探针（OPS‑2①；解析点唯一在 `resolveReadinessConfig()`）。
   *
   * `probeCacheMs` 是**成功结果**的短 TTL：探针是**真往返**（写一个小对象再删掉），
   * 而反代/监控可能每几秒打一次 `/readyz` ⇒ 不设缓存就是「每秒若干次写库/写对象」。
   * 只缓存**成功**：失败必须立刻可见（否则恢复要等 TTL 才被发现）。
   */
  readiness: ReadinessConfig
}

/**
 * `/readyz` 探针的生效值（OPS‑2①）。
 *
 * `probeCacheMs = 0` ⇒ **关闭缓存**（每次请求都真往返）。测试用它绕开缓存，
 * 否则「停存储 ⇒ 503」那类用例会被上一次的成功结果掩盖。
 */
export interface ReadinessConfig {
  /** 成功结果的缓存 TTL（毫秒；`READYZ_PROBE_CACHE_MS`，默认 10000；0 = 关闭）。 */
  probeCacheMs: number
}

function isBlank(value: string | undefined): boolean {
  return value === undefined || value.trim() === ''
}

/** `isBlank` 的收窄版（`value is string`），供需要 `.trim()` 的读取器使用。 */
function isPresent(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== ''
}

/** 列出缺失的必需键（只返回键名；测试与 CLI 共用）。 */
export function missingRequiredKeys(env: NodeJS.ProcessEnv): RequiredEnvKey[] {
  return REQUIRED_ENV_KEYS.filter((key) => !isPresent(env[key]))
}

function readInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key]
  if (!isPresent(raw)) return fallback
  const parsed = Number(raw)
  if (!Number.isInteger(parsed)) {
    throw new ConfigError(`${key} 必须是整数（当前值的类型不合法；值不打印）`)
  }
  return parsed
}

function readBool(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = env[key]
  if (!isPresent(raw)) return fallback
  const normalized = raw.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false
  throw new ConfigError(`${key} 必须是布尔值（true/false；值不打印）`)
}

function readEnum<T extends string>(
  env: NodeJS.ProcessEnv,
  key: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const raw = env[key]
  if (!isPresent(raw)) return fallback
  const value = raw.trim() as T
  if (!allowed.includes(value)) {
    throw new ConfigError(
      `${key} 只能是 ${allowed.join(' | ')}（当前值不合法；值不打印）`,
    )
  }
  return value
}

function readString(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const raw = env[key]
  return isPresent(raw) ? raw.trim() : fallback
}

/**
 * 完整 semver 的形态判据（SemVer 2.0.0 官方正则：core + 可选 `-prerelease` + 可选 `+build`）。
 *
 * **只用于校验一个「版本号」配置值**（`PLUGIN_HOST_VERSION`），不解析、不比较 ——
 * 比较（`satisfies()`）仍然是门禁脚本里 `semver` 包的事，这里不造第二套语义。
 *
 * 为什么不复用 `domains/market/versions.ts` 的 `parseSemver()`：本文件是**底层**
 * （`domains/*` 反过来 `import` 它），跨层引用会绕出一条运行期循环依赖。故口径对齐、
 * 代码自持 —— 与市场域**接受 prerelease / build metadata**这一点也一致（那是合法 semver；
 * 「市场不收预发布版」是另一条判据，管的是**插件版本号**，不是宿主版本基准）。
 */
const SEMVER_PATTERN =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(?:(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

/**
 * 读一个**可选**的 semver 值（`PLUGIN_HOST_VERSION`）。
 *
 * 未设 / 空白 ⇒ `null`（**降级，不是报错**：没有目标宿主版本时该判据跳过，见
 * `AppConfig.gate.hostVersion`）。设了就必须合法 —— 与其它键同口径，非法值**启动即炸**：
 * 一个拼错的版本号会让 `satisfies()` 静默给出「不满足」，于是所有包都被判成不兼容，
 * 而报错现场（作者收到 422）离真因（运维把 env 写错了）很远。
 */
function readOptionalSemver(env: NodeJS.ProcessEnv, key: string): string | null {
  const raw = env[key]
  if (!isPresent(raw)) return null
  const value = raw.trim()
  if (!SEMVER_PATTERN.test(value)) {
    throw new ConfigError(`${key} 必须是合法 semver（形如 0.8.3；值不打印）`)
  }
  return value
}

function parsePrivateKey(pem: string): KeyObject {
  try {
    return createPrivateKey(pem)
  } catch {
    throw new ConfigError(
      'JWT_PRIVATE_KEY 不是合法的 PEM 私钥（本线定稿 EdDSA/Ed25519，PKCS#8 —— 值不打印）',
    )
  }
}

function parsePublicKey(pem: string): KeyObject {
  try {
    return createPublicKey(pem)
  } catch {
    throw new ConfigError(
      'JWT_PUBLIC_KEY 不是合法的 PEM 公钥（本线定稿 EdDSA/Ed25519，SPKI —— 值不打印）',
    )
  }
}

/**
 * JWT 密钥对硬校验：必须**双方都是 Ed25519**，且公钥能由私钥推导出来。
 * 定稿依据：reference/api.md §5.2「签名 EdDSA（Ed25519）」；Step 0 的临时 RS256 已放弃。
 * 提前到启动期炸，比签出第一枚 token 时才发现（或验签静默失败）便宜一个数量级。
 */
export function assertEd25519KeyPair(privatePem: string, publicPem: string): void {
  const privateKey = parsePrivateKey(privatePem)
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new ConfigError(
      `JWT_PRIVATE_KEY 的密钥类型是 ${privateKey.asymmetricKeyType ?? 'unknown'}，必须是 ed25519（本线定稿 EdDSA；Step 0 的临时 RS256 已放弃）`,
    )
  }
  const publicKey = parsePublicKey(publicPem)
  if (publicKey.asymmetricKeyType !== 'ed25519') {
    throw new ConfigError(
      `JWT_PUBLIC_KEY 的密钥类型是 ${publicKey.asymmetricKeyType ?? 'unknown'}，必须是 ed25519`,
    )
  }
  const derived = createPublicKey(privateKey).export({ type: 'spki', format: 'der' })
  const provided = publicKey.export({ type: 'spki', format: 'der' })
  if (!Buffer.from(derived).equals(Buffer.from(provided))) {
    throw new ConfigError('JWT_PUBLIC_KEY 与 JWT_PRIVATE_KEY 不是同一对（推导后不一致）')
  }
}

/**
 * 一枚**保留的旧验签钥**（SEC‑7② 轮换期用）。
 *
 * `publicKey` 在本模块里已被归一化成 **SPKI PEM**（无论 env 里给的是 base64‑DER 还是
 * PEM），于是 `domains/auth/jwt.ts` 只有一条导入路径（`importSPKI`），不必关心 env 形态。
 */
export interface JwtVerifyKey {
  readonly keyId: string
  readonly publicKey: string
}

/**
 * `JWT_VERIFY_KEYS` 的唯一解析点（**JSON 对象**：`{"<kid>": "<密钥>"}`）。
 *
 * 为什么是「JSON 对象 + base64‑DER」而不是「PEM 直接拼」：env 值要经 dotenv / shell /
 * systemd 三道路径，PEM 的多行与 `\n` 折行会在每一道路径上各有花样（双引号 vs 单引号、
 * 是否反转义），而 base64 里**没有**引号与反斜杠 —— 值原样搬来搬去都不会变。
 * 为了照顾"手上只有 PEM"的人，条目里出现 `BEGIN PUBLIC KEY` 时按 PEM 解析（真 env 注入
 * 时 PEM 完全可用）；两条路最终都归一化成同一个 PEM。
 *
 * 拒绝的四类（都是启动期炸，只报 kid 与原因，**不打印密钥值**）：
 *  · 不是 JSON 对象 / 值不是字符串；
 *  · kid 为空、或与本进程的 `JWT_KEY_ID` 重名（同一 kid 两个公钥 = 验签结果取决于查表，
 *    轮换期正是最容易撞上它的时刻）；
 *  · kid 重复；
 *  · 密钥不是 Ed25519 SPKI（RSA 塞进来会在这里就被指出来）。
 */
export function parseJwtVerifyKeys(raw: string | undefined, currentKeyId: string): JwtVerifyKey[] {
  if (raw === undefined || raw.trim() === '') return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new ConfigError(
      'JWT_VERIFY_KEYS 不是合法 JSON（形状 {"<kid>":"<base64 SPKI DER 或 PEM>"}；值不打印）',
    )
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ConfigError('JWT_VERIFY_KEYS 必须是 JSON **对象**（{"<kid>":"<密钥>"}；值不打印）')
  }

  const keys: JwtVerifyKey[] = []
  const seen = new Set<string>([currentKeyId])
  for (const [rawKid, value] of Object.entries(parsed as Record<string, unknown>)) {
    const keyId = rawKid.trim()
    if (keyId === '') throw new ConfigError('JWT_VERIFY_KEYS 里有空的 kid（值不打印）')
    if (seen.has(keyId)) {
      throw new ConfigError(
        `JWT_VERIFY_KEYS 的 kid=${keyId} 重复（或与 JWT_KEY_ID 相同）—— 同一个 kid 只能对应一个公钥`,
      )
    }
    if (typeof value !== 'string' || value.trim() === '') {
      throw new ConfigError(`JWT_VERIFY_KEYS 里 kid=${keyId} 的值不是非空字符串`)
    }
    seen.add(keyId)
    keys.push({ keyId, publicKey: normalizeVerifyKey(keyId, value.trim()) })
  }
  return keys
}

/** 把一枚旧验签钥归一化成 SPKI PEM，并断言它是 Ed25519。 */
function normalizeVerifyKey(keyId: string, raw: string): string {
  let key: KeyObject
  try {
    key = raw.includes('BEGIN PUBLIC KEY')
      ? createPublicKey(raw)
      : createPublicKey({ key: Buffer.from(raw, 'base64'), format: 'der', type: 'spki' })
  } catch {
    throw new ConfigError(
      `JWT_VERIFY_KEYS 里 kid=${keyId} 的密钥解析失败（Ed25519 SPKI：base64-DER 或 PEM；值不打印）`,
    )
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new ConfigError(
      `JWT_VERIFY_KEYS 里 kid=${keyId} 的密钥类型是 ${key.asymmetricKeyType ?? 'unknown'}，必须是 ed25519`,
    )
  }
  return key.export({ type: 'spki', format: 'pem' }).toString()
}

const envFilesLoaded = new Set<string>()

/**
 * 加载 `.env.local`（优先）与 `.env`。幂等：同一组文件只加载一次，且**不覆盖**
 * 已存在的真实环境变量（生产用真 env，本地才落文件）。
 */
export function loadEnvFiles(): void {
  const key = PKG_ROOT
  if (envFilesLoaded.has(key)) return
  envFilesLoaded.add(key)
  const paths = [join(PKG_ROOT, '.env.local'), join(PKG_ROOT, '.env')].filter((p) => existsSync(p))
  if (paths.length === 0) return
  loadDotenv({ path: paths, override: false, quiet: true })
}

/**
 * 读环境变量并校验。缺必需键 ⇒ 抛 `ConfigError`（**只含键名**）。
 * 纯函数：`env` 可注入，便于 BE-1③ 的「缺 DATABASE_URL fail-loud」用例与 VF-1 复用。
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const missing = missingRequiredKeys(env)
  if (missing.length > 0) {
    throw new ConfigError(
      [
        `缺少必需环境变量：${missing.join(', ')}`,
        '（只报键名，不打印值。）请按 .env.example 补齐 .env.local，或注入真实环境变量。',
      ].join('\n'),
      missing,
    )
  }

  const jwtKeyId = env.JWT_KEY_ID as string
  const privateKey = env.JWT_PRIVATE_KEY as string
  const publicKey = env.JWT_PUBLIC_KEY as string
  assertEd25519KeyPair(privateKey, publicKey)
  // SEC-7②：轮换期并存的旧验签钥（缺省空 ⇒ 行为与轮换前完全一致）
  const jwtVerifyKeys = parseJwtVerifyKeys(env.JWT_VERIFY_KEYS, jwtKeyId)

  const ipHashSalt = env.IP_HASH_SALT as string
  if (ipHashSalt.length < 32) {
    throw new ConfigError(
      'IP_HASH_SALT 至少 32 字符（无盐的裸 SHA256 对 IPv4 空间可离线穷举 ⇒ F-12c；值不打印）',
    )
  }

  const storageDriver = readEnum<StorageDriver>(env, 'STORAGE_DRIVER', ['local', 's3'], 'local')
  const s3: S3Config | null =
    storageDriver === 's3'
      ? {
          endpoint: readString(env, 'S3_ENDPOINT', 'http://127.0.0.1:9000'),
          region: readString(env, 'S3_REGION', 'us-east-1'),
          bucket: readString(env, 'S3_BUCKET', 'corum-plugins-local'),
          accessKeyId: env.S3_ACCESS_KEY_ID ?? '',
          secretAccessKey: env.S3_SECRET_ACCESS_KEY ?? '',
          forcePathStyle: readBool(env, 'S3_FORCE_PATH_STYLE', true),
        }
      : null
  if (s3 !== null && (isBlank(s3.accessKeyId) || isBlank(s3.secretAccessKey))) {
    throw new ConfigError(
      'STORAGE_DRIVER=s3 时必须提供 S3_ACCESS_KEY_ID 与 S3_SECRET_ACCESS_KEY（值不打印）',
    )
  }

  const databaseUrl = env.DATABASE_URL as string
  const databaseUrlApp = isBlank(env.DATABASE_URL_APP) ? databaseUrl : (env.DATABASE_URL_APP as string)

  return {
    service: 'corum-cloud',
    version: readPackageVersion(),
    nodeEnv: readEnum<'development' | 'test' | 'production'>(
      env,
      'NODE_ENV',
      ['development', 'test', 'production'],
      'development',
    ),
    host: readString(env, 'HOST', '127.0.0.1'),
    port: readInt(env, 'PORT', 8787),
    logLevel: readString(env, 'LOG_LEVEL', 'info'),
    // 只有**真的配了**才出现这个键（`exactOptionalPropertyTypes`：absent ≠ undefined）
    ...(isBlank(env.PUBLIC_BASE_URL) ? {} : { publicBaseUrl: (env.PUBLIC_BASE_URL as string).trim() }),
    databaseUrl,
    databaseUrlApp,
    jwt: {
      algorithm: 'EdDSA',
      keyId: jwtKeyId,
      issuer: env.JWT_ISSUER as string,
      audience: env.JWT_AUDIENCE as string,
      accessTtlSeconds: readInt(env, 'JWT_ACCESS_TTL_SECONDS', 900),
      privateKey,
      publicKey,
      verifyKeys: jwtVerifyKeys,
    },
    // SEC-3：传输与浏览器面安全头（解析点唯一在 `http/security-headers.ts`）
    security: resolveSecurityHeadersConfig(env),
    ipHashSalt,
    storage: {
      driver: storageDriver,
      localRoot: readString(env, 'STORAGE_LOCAL_ROOT', 'var/storage'),
      s3,
    },
    mail: {
      driver: readEnum<MailDriver>(env, 'MAIL_DRIVER', ['mailhog', 'smtp', 'log'], 'mailhog'),
      smtpHost: readString(env, 'SMTP_HOST', '127.0.0.1'),
      smtpPort: readInt(env, 'SMTP_PORT', 1025),
      from: readString(env, 'SMTP_FROM', 'noreply@corum-harness.local'),
      uiUrl: readString(env, 'MAILHOG_UI_URL', 'http://127.0.0.1:8025'),
    },
    jobs: {
      tickIntervalMs: resolveJobTickIntervalMs(env),
    },
    retention: {
      deletionGraceDays: readInt(env, 'DELETION_GRACE_DAYS', 14),
      auditRetentionDays: readInt(env, 'AUDIT_RETENTION_DAYS', 365),
      downloadEventsRetentionDays: readInt(env, 'DOWNLOAD_EVENTS_RETENTION_DAYS', 90),
    },
    // SEC-1：阈值不在本文件里逐个 readInt，而是交给 rate-limit 模块的单一解析点
    // （12 个桶 × 2 个字段 = 24 个键，逐条抄进来只会多出一份可能与默认值漂移的真值）。
    rateLimits: resolveRateLimits(env),
    // MK-3：档位词表来自门禁脚本（`repo` | `third-party`）。拼错**不静默兜底**
    // （`readEnum` 抛 ConfigError）—— 静默回落成默认档等于把门禁的判据集换掉而不留痕。
    gate: {
      profile: readEnum<GateProfile>(env, 'GATE_PROFILE', GATE_PROFILES, DEFAULT_GATE_PROFILE),
      // 「host range 必须覆盖宿主版本」那条判据的比对基准（可选；规则码在脚本侧）。
      // 未设 ⇒ null ⇒ 门禁脚本按「宿主版本未知」降级跳过该判据（服务端容器里没有
      // packages/desktop，读不到就是常态）。语义与降级理由见 AppConfig.gate.hostVersion。
      hostVersion: readOptionalSemver(env, 'PLUGIN_HOST_VERSION'),
    },
    // MK-UP：npm 上游透传（默认启用、指向公网 npmjs）。解析点唯一在 resolveUpstreamConfig()。
    upstream: resolveUpstreamConfig(env),
    // OPS-2：5xx 窗口计数告警（阈值 / 窗口 env 可配；webhook 可选）。
    monitoring: resolveMonitoringConfig(env),
    // OPS-2①：/readyz 存储探针的成功结果缓存（真实往返太贵，反代每几秒就打一次）。
    readiness: resolveReadinessConfig(env),
  }
}

/**
 * job tick 间隔的唯一解析点（`JOB_TICK_INTERVAL_MS` → `JOB_TICK_SECONDS` → 30s）。
 *
 * 只产出**一个**毫秒值：jobs 层不再自己读 env（此前 `src/jobs/index.ts` 就地读
 * `JOB_TICK_INTERVAL_MS`，形成第二份真值 —— 两个键同时存在时「谁生效」取决于调用路径）。
 * 值不打印。
 */
function resolveJobTickIntervalMs(env: NodeJS.ProcessEnv): number {
  const rawMs = env.JOB_TICK_INTERVAL_MS
  if (isPresent(rawMs)) {
    const parsed = Number(rawMs)
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new ConfigError('JOB_TICK_INTERVAL_MS 必须是正整数（毫秒；值不打印）')
    }
    return parsed
  }
  const seconds = readInt(env, 'JOB_TICK_SECONDS', 30)
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new ConfigError('JOB_TICK_SECONDS 必须是正数（秒；值不打印）')
  }
  return Math.round(seconds * 1000)
}

/** 上游基址的缺省值（MK‑UP；测试与文档引用同一个常量，不各写一份字面量）。 */
export const DEFAULT_UPSTREAM_BASE_URL = 'https://registry.npmjs.org' as const

/** 上游 packument 缓存 TTL 的缺省值（秒）。 */
export const DEFAULT_UPSTREAM_PACKUMENT_TTL_SECONDS = 300 as const

/** 上游请求超时的缺省值（毫秒）。 */
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 10_000 as const

/** 5xx 告警阈值的缺省值（窗口内条数，超过才告警）。 */
export const DEFAULT_ERROR_RATE_THRESHOLD = 10 as const

/** 5xx 计数窗口的缺省值（秒）。 */
export const DEFAULT_ERROR_RATE_WINDOW_SECONDS = 300 as const

/**
 * `/readyz` 存储探针**成功结果**的缓存 TTL 缺省值（毫秒，OPS‑2①）。
 *
 * 为什么要有它：探针必须**真往返**（`put` 一个小对象再 `delete`）才验得出「写不进去」，
 * 而反代/监控可能每几秒打一次 `/readyz` ⇒ 不缓存就是持续的写放大。10s 的取舍是
 * 「最坏情况下写存储的间隔 = 10s」而「故障发现延迟仍在一分钟内」。
 * 测试把它设成 `0`（或直接传 `probeCacheMs: 0`）关掉缓存。
 */
export const DEFAULT_READYZ_PROBE_CACHE_MS = 10_000 as const

/**
 * 上游透传配置的唯一解析点。
 *
 * 归一化两件事，都是**在装配期**做掉（而不是每个请求猜一次）：
 *  · `baseUrl` 去掉末尾 `/` —— 拼 URL 的地方就不用各自 `replace(/\/+$/, '')`，否则
 *    `https://r//pkg` 这种双斜杠会真的发到上游（有的 registry 直接 404）；
 *  · 非 `http(s)` 或不是绝对 URL ⇒ **启动即炸**（只报键名）。上游地址写错的后果是
 *    「所有不在本源市场里的包都装不上」，晚发现比早失败贵得多。
 */
export function resolveUpstreamConfig(env: NodeJS.ProcessEnv): UpstreamRegistryConfig {
  const rawBaseUrl = readString(env, 'NPM_UPSTREAM_URL', DEFAULT_UPSTREAM_BASE_URL)
  const baseUrl = rawBaseUrl.replace(/\/+$/, '')
  let parsed: URL
  try {
    parsed = new URL(baseUrl)
  } catch {
    throw new ConfigError('NPM_UPSTREAM_URL 不是合法的绝对 URL（值不打印）')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError('NPM_UPSTREAM_URL 必须是 http(s) 绝对 URL（值不打印）')
  }

  const packumentTtlSeconds = readInt(
    env,
    'NPM_UPSTREAM_PACKUMENT_TTL_SECONDS',
    DEFAULT_UPSTREAM_PACKUMENT_TTL_SECONDS,
  )
  if (packumentTtlSeconds < 0) {
    throw new ConfigError('NPM_UPSTREAM_PACKUMENT_TTL_SECONDS 不能为负（值不打印）')
  }
  const timeoutMs = readInt(env, 'NPM_UPSTREAM_TIMEOUT_MS', DEFAULT_UPSTREAM_TIMEOUT_MS)
  if (timeoutMs <= 0) {
    throw new ConfigError('NPM_UPSTREAM_TIMEOUT_MS 必须是正整数（毫秒；值不打印）')
  }

  return {
    enabled: readBool(env, 'NPM_UPSTREAM_ENABLED', true),
    baseUrl,
    packumentTtlSeconds,
    timeoutMs,
  }
}

/**
 * 监控配置的唯一解析点（OPS‑2）。
 *
 * `ALERT_WEBHOOK_URL` 只在**非空**时生效（空串 = 没配），且不校验可解析性：
 * webhook 是**尽力而为**的通道，配错了只该让告警退化成「只有结构化日志」，
 * 不该让整个服务起不来（告警通道不能成为单点故障）。空值/畸形值在首次推送时
 * 由 `fetch` 报错并打一条 warn —— 那比启动失败更符合「告警是旁路」的定位。
 */
export function resolveMonitoringConfig(env: NodeJS.ProcessEnv): MonitoringConfig {
  const threshold = readInt(env, 'ALERT_ERROR_RATE_THRESHOLD', DEFAULT_ERROR_RATE_THRESHOLD)
  if (threshold < 1) {
    throw new ConfigError('ALERT_ERROR_RATE_THRESHOLD 必须 ≥ 1（窗口内允许的 5xx 条数；值不打印）')
  }
  const windowSeconds = readInt(
    env,
    'ALERT_ERROR_RATE_WINDOW_SECONDS',
    DEFAULT_ERROR_RATE_WINDOW_SECONDS,
  )
  if (windowSeconds <= 0) {
    throw new ConfigError('ALERT_ERROR_RATE_WINDOW_SECONDS 必须是正整数（秒；值不打印）')
  }
  const webhookUrl = readString(env, 'ALERT_WEBHOOK_URL', '')
  return {
    errorRate: {
      threshold,
      windowSeconds,
      webhookUrl: webhookUrl === '' ? null : webhookUrl,
    },
  }
}

/**
 * `/readyz` 探针配置的唯一解析点（OPS‑2①）。
 *
 * `READYZ_PROBE_CACHE_MS` 只允许**非负**整数：负值会让缓存永不命中（等价于关闭），
 * 但那是有意的 `0`，不是一个能靠猜接受的负值 —— 拼错就是配置错误，启动即报键名。
 */
export function resolveReadinessConfig(env: NodeJS.ProcessEnv): ReadinessConfig {
  const probeCacheMs = readInt(env, 'READYZ_PROBE_CACHE_MS', DEFAULT_READYZ_PROBE_CACHE_MS)
  if (probeCacheMs < 0) {
    throw new ConfigError('READYZ_PROBE_CACHE_MS 不能为负（0 = 关闭缓存；值不打印）')
  }
  return { probeCacheMs }
}

/** `loadEnvFiles()` + `loadConfig()`（入口与脚本共用）。 */
export function bootstrapConfig(): AppConfig {
  loadEnvFiles()
  return loadConfig(process.env)
}

/** 打日志用的安全快照：**只含非敏感项**（键存在性用布尔表示）。 */
export function describeConfigSafely(config: AppConfig): Record<string, unknown> {
  return {
    service: config.service,
    version: config.version,
    nodeEnv: config.nodeEnv,
    host: config.host,
    port: config.port,
    logLevel: config.logLevel,
    jwtAlgorithm: config.jwt.algorithm,
    jwtKeyId: config.jwt.keyId,
    // SEC-7②：轮换期「还认哪些旧 kid」是排障第一问（kid 不是秘密，公钥也不是）
    jwtVerifyKeyIds: config.jwt.verifyKeys.map((key) => key.keyId),
    jwtIssuer: config.jwt.issuer,
    jwtAudience: config.jwt.audience,
    // SEC-3：308 / HSTS / CORS 白名单的生效值（都是非敏感项）
    securityEnforceHttps: config.security.enforceHttps,
    hstsMaxAgeSeconds: config.security.hstsMaxAgeSeconds,
    hstsIncludeSubDomains: config.security.hstsIncludeSubDomains,
    corsAllowedOrigins: [...config.security.corsAllowedOrigins],
    storageDriver: config.storage.driver,
    mailDriver: config.mail.driver,
    jobsTickIntervalMs: config.jobs.tickIntervalMs,
    // MK-3：档位影响「同一个包判不判得过」，排障时必须一眼看到
    gateProfile: config.gate.profile,
    // C.1：宿主版本基准决定「host range 必须覆盖宿主版本」那条判据判不判得了（null = 跳过）；
    // 版本号不是秘密，直接报值 —— 「市场按哪个宿主版本验收」正是排障第一问
    gateHostVersion: config.gate.hostVersion,
    // MK-UP：「上游是谁、开没开、缓存多久」是排障第二问（都不是秘密）
    upstreamEnabled: config.upstream.enabled,
    upstreamBaseUrl: config.upstream.baseUrl,
    upstreamPackumentTtlSeconds: config.upstream.packumentTtlSeconds,
    upstreamTimeoutMs: config.upstream.timeoutMs,
    // OPS-2：阈值与窗口不是秘密；webhook 地址可能内嵌频道密钥 ⇒ 只报「有没有配」
    alertErrorRateThreshold: config.monitoring.errorRate.threshold,
    alertErrorRateWindowSeconds: config.monitoring.errorRate.windowSeconds,
    hasAlertWebhook: config.monitoring.errorRate.webhookUrl !== null,
    // SEC-1：只报「生效后的阈值表」（不是秘密，且排障时最有用的就是这几个数）
    rateLimits: Object.fromEntries(
      Object.entries(config.rateLimits.buckets).map(([bucket, policy]) => [
        bucket,
        `${policy.limit}/${policy.windowSeconds}s`,
      ]),
    ),
    // Q-7 / 保留期：**这三个值只有一个参与逻辑，必须让运维一眼看出来是哪一个**。
    // 2026-11-28 复核时发现 `AUDIT_RETENTION_DAYS` 全仓无消费点：设成 90 天审计日志也**永不清理**
    // （data-model §6.5 审计表只增不改），而「设了 90 就 90 天后删」是会写进合规说明的承诺 ——
    // 这种「配置项存在但无效」的假象必须显式打破，不能只写在代码注释里（注释运维看不到）。
    retention: {
      deletionGraceDays: config.retention.deletionGraceDays,
      downloadEventsRetentionDays: config.retention.downloadEventsRetentionDays,
      auditRetentionDays: config.retention.auditRetentionDays,
      /** 明确标注：审计保留期**只是声明**，没有 job 消费它，审计行永不自动删除 */
      auditRetentionEnforced: false,
    },
    // 只报「有没有」，不报值
    hasDatabaseUrlApp: config.databaseUrlApp !== config.databaseUrl,
    hasS3Credentials: config.storage.s3 !== null,
  }
}