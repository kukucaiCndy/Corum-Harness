import { sql } from 'drizzle-orm'
import {
  bigint,
  bigserial,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'

/**
 * corum-cloud 数据模型（15 张表）。
 *
 * 事实源：`docs/user-management/reference/data-model.md` §6.1（表清单）/ §6.5（审计只增不改）
 *        / §6.6（存储与索引要点）。**列名与表名逐字对齐该文档**，改这里必须同步改文档。
 *
 * 三条落地约定（后续 worker 必须知道）：
 *
 * ① **哈希列一律 `bytea`，存 SHA-256 原始 32 字节，绝不存明文**：
 *    `refresh_tokens.token_hash` / `web_sessions.session_hash` / `email_verifications.token_hash`
 *    / `password_resets.token_hash` / `oauth_states.state_hash` / `device_codes.device_code_hash`
 *    / `download_events.ip_hash` / `audit_logs.ip_hash`。查询时把明文哈希后按 bytea 比较。
 *
 * ② **drizzle-kit 生成不出来的三件事在 `drizzle/0001_init.sql` 里**（文件底部有
 *    `-- >>> BEGIN hand-written` 标记块，**不要**被 generate 覆盖）：
 *      · `citext` / `pg_trgm` 扩展（`0001_init.sql` 顶部）
 *      · `audit_logs` 的 BEFORE UPDATE/DELETE 触发器（§6.5 第二腿：任何角色都改不了审计）
 *      · §6.6 的表达式/部分索引：`plugins(name)` 与 `plugins(description)` 的 `pg_trgm`
 *        GIN（`citext` 上必须写 `name::text gin_trgm_ops`）、`plugin_reviews(plugin_id)
 *        WHERE status='visible'` 部分索引。
 *    普通 UNIQUE / 复合 / 外键索引都在本文件里声明，由 generate 产出。
 *
 * ③ **不做 Drizzle `relations()`**：本阶段只定 schema + 迁移，查询写法由各域 worker 决定
 *    （需要 `db.query.*` 时再补 relations，补的时候只加不删，避免未上线的查询面漂移）。
 */

// ── 自定义类型：citext（大小写不敏感的 email / publisher_name / 插件名）与 bytea ──

const citext = customType<{ data: string; driverData: string }>({
  dataType() {
    return 'citext'
  },
})

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea'
  },
})

/** 全部表都带 `created_at timestamptz NOT NULL DEFAULT now()`（data-model §6.1 开头）。 */
const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow()

// ── 枚举（9 个）─────────────────────────────────────────────────────────────

export const userRole = pgEnum('user_role', ['user', 'admin'])
/** `anonymized` = 注销到期后的匿名化态（F-4 / AUTH-9；不删行，见 data-model §6.3）。 */
export const userStatus = pgEnum('user_status', ['active', 'deleted_pending', 'banned', 'anonymized'])
/** P0 只有邮箱密码；OAuth 属 P1-16，枚举先留位（B-d/B-e）。 */
export const identityProvider = pgEnum('identity_provider', ['github', 'google'])
export const refreshTokenRevokedReason = pgEnum('refresh_token_revoked_reason', [
  'logout',
  'rotated',
  'reuse_detected',
  'admin',
  'password_reset',
])
export const deviceCodeStatus = pgEnum('device_code_status', [
  'pending',
  'approved',
  'denied',
  'expired',
  'redeemed',
])
export const pluginStatus = pgEnum('plugin_status', ['active', 'yanked'])
export const pluginVersionAuditStatus = pgEnum('plugin_version_audit_status', [
  'draft',
  'submitted',
  'reviewing',
  'approved',
  'rejected',
  'yanked',
])
export const pluginReviewStatus = pgEnum('plugin_review_status', ['visible', 'hidden'])
export const downloadEventKind = pgEnum('download_event_kind', ['tarball', 'install'])

// ── 1. users ────────────────────────────────────────────────────────────────

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: citext('email').notNull(),
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true, mode: 'date' }),
    /** argon2id 哈希；OAuth-only 账户为 NULL（AUTH-1：参数 m=64MiB,t=3,p=1）。 */
    passwordHash: text('password_hash'),
    displayName: text('display_name'),
    avatarKey: text('avatar_key'),
    bio: text('bio'),
    locale: text('locale'),
    /** rbac 用 `role` 列而非独立 admins 表（T-8）。 */
    role: userRole('role').notNull().default('user'),
    publisherName: citext('publisher_name'),
    status: userStatus('status').notNull().default('active'),
    deletionScheduledAt: timestamp('deletion_scheduled_at', { withTimezone: true, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('users_email_unique').on(t.email),
    uniqueIndex('users_publisher_name_unique').on(t.publisherName),
    index('users_status_idx').on(t.status),
    index('users_deletion_scheduled_at_idx').on(t.deletionScheduledAt),
    // 匿名化口径（§6.3）：status='anonymized' 时 email 必须已重置
    check(
      'users_anonymized_email_reset',
      sql`${t.status} <> 'anonymized' OR ${t.email} LIKE 'deleted-%@invalid'`,
    ),
  ],
)

// ── 2. user_identities ─────────────────────────────────────────────────────

export const userIdentities = pgTable(
  'user_identities',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: identityProvider('provider').notNull(),
    providerUserId: text('provider_user_id').notNull(),
    providerEmail: citext('provider_email'),
    linkedAt: timestamp('linked_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('user_identities_provider_provider_user_id_unique').on(t.provider, t.providerUserId),
    index('user_identities_user_id_idx').on(t.userId),
  ],
)

// ── 3. devices ─────────────────────────────────────────────────────────────

export const devices = pgTable(
  'devices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    platform: text('platform').notNull(),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
  },
  (t) => [index('devices_user_id_idx').on(t.userId), index('devices_revoked_at_idx').on(t.revokedAt)],
)

// ── 4. refresh_tokens ──────────────────────────────────────────────────────

export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    deviceId: uuid('device_id')
      .notNull()
      .references(() => devices.id, { onDelete: 'cascade' }),
    /** 明文绝不落库：只存 32B 随机 token 的 SHA-256。 */
    tokenHash: bytea('token_hash').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    /** 轮换链（AUTH-4①）。 */
    rotatedFromId: uuid('rotated_from_id').references((): AnyPgColumn => refreshTokens.id, {
      onDelete: 'set null',
    }),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    /** 宽限期（F-2）：`now() > grace_until` 才算重用检测；窗内复现是网络重试。 */
    graceUntil: timestamp('grace_until', { withTimezone: true, mode: 'date' }),
    revokedReason: refreshTokenRevokedReason('revoked_reason'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('refresh_tokens_token_hash_unique').on(t.tokenHash),
    index('refresh_tokens_user_id_idx').on(t.userId),
    index('refresh_tokens_device_id_idx').on(t.deviceId),
    index('refresh_tokens_expires_at_idx').on(t.expiresAt),
    check(
      'refresh_tokens_grace_requires_rotation',
      sql`${t.graceUntil} IS NULL OR ${t.revokedReason} = 'rotated'`,
    ),
  ],
)

// ── 5. web_sessions（AUTH-10：网页面 / device 批准页 / admin 的浏览器会话）────

export const webSessions = pgTable(
  'web_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sessionHash: bytea('session_hash').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('web_sessions_session_hash_unique').on(t.sessionHash),
    index('web_sessions_user_id_idx').on(t.userId),
    index('web_sessions_expires_at_idx').on(t.expiresAt),
  ],
)

// ── 6. email_verifications ─────────────────────────────────────────────────

export const emailVerifications = pgTable(
  'email_verifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: bytea('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('email_verifications_token_hash_unique').on(t.tokenHash),
    index('email_verifications_user_id_idx').on(t.userId),
  ],
)

// ── 7. password_resets ─────────────────────────────────────────────────────

export const passwordResets = pgTable(
  'password_resets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: bytea('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('password_resets_token_hash_unique').on(t.tokenHash),
    index('password_resets_user_id_idx').on(t.userId),
  ],
)

// ── 8. oauth_states（A-k/A-l 的 CSRF 防线；P0 不建 OAuth 路由，表先就位）────────

export const oauthStates = pgTable(
  'oauth_states',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    stateHash: bytea('state_hash').notNull(),
    provider: identityProvider('provider').notNull(),
    nextPath: text('next_path'),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('oauth_states_state_hash_unique').on(t.stateHash),
    index('oauth_states_expires_at_idx').on(t.expiresAt),
  ],
)

// ── 9. device_codes（RFC 8628 形态；user_code 人读、≥8 字符高熵）────────────────

export const deviceCodes = pgTable(
  'device_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    deviceCodeHash: bytea('device_code_hash').notNull(),
    /** 人读码 `XXXX-XXXX`（Crocksford base32 去混淆字符）；一次性、10 分钟过期。 */
    userCode: text('user_code').notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    clientId: text('client_id').notNull(),
    deviceName: text('device_name'),
    platform: text('platform'),
    status: deviceCodeStatus('status').notNull().default('pending'),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    intervalS: smallint('interval_s').notNull().default(5),
    lastPolledAt: timestamp('last_polled_at', { withTimezone: true, mode: 'date' }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('device_codes_device_code_hash_unique').on(t.deviceCodeHash),
    uniqueIndex('device_codes_user_code_unique').on(t.userCode),
    index('device_codes_status_expires_at_idx').on(t.status, t.expiresAt),
    index('device_codes_user_id_idx').on(t.userId),
    check('device_codes_interval_s_range', sql`${t.intervalS} BETWEEN 1 AND 60`),
  ],
)

// ── 10. categories（取代 UI 里写死的 chips，DT-8）─────────────────────────────

export const categories = pgTable('categories', {
  id: text('id').primaryKey(),
  label: text('label').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: createdAt(),
})

// ── 11. plugins ────────────────────────────────────────────────────────────

export const plugins = pgTable(
  'plugins',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerUserId: uuid('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    /** npm 包名，与 tarball 内 package.json.name 逐字相等；全局唯一且占用后不可改（U-5①）。 */
    name: citext('name').notNull(),
    displayName: text('display_name'),
    description: text('description'),
    categoryId: text('category_id').references(() => categories.id, { onDelete: 'set null' }),
    license: text('license'),
    homepage: text('homepage'),
    repositoryUrl: text('repository_url'),
    iconKey: text('icon_key'),
    /** 反范式冗余（检索排序用）：approved 版本里的最高 semver。 */
    latestApprovedVersion: text('latest_approved_version'),
    /**
* **7 日滚动下载量**（migration `0003_weekly_downloads`；MK‑6 读 + MK‑8 ③ 回灌，api.md S‑b）。
     *
     * 反范式冗余**是刻意的**：M‑e 每次检索要对整页结果给 `weeklyDownloads` 与 `score` 的
     * 下载分量，直接对 `download_events` 做 7 日窗口聚合会把「一次检索」变成「一次全表范围聚合」；
     * 而统计的时效要求是「小时级」而不是「请求级」⇒ 由 BE‑7 的 `stats/refresh-weekly` job
     * 定时回灌本列，读面只读这一列。
     *
     * 只由 `stats/refresh-weekly` job 写（`src/jobs/stats-refresh-weekly.ts`），别的写入面
     * 一律不许碰它 —— 它是**聚合缓存**，不是事实源；事实源永远是 `download_events` 明细。
     * 口径 = `[now-7d, now)` 内 `kind='tarball'` 的事件数（`install` 是另一档，不进本列）。
     *
     * `NOT NULL DEFAULT 0`：**没有下载 ≠ 数据缺失**，0 是真实的聚合值（也被 search 的口径当整数用）。
     * MK‑8 回灌前恒为 0 —— 检索用例可以据此断言「整数形态 + 回灌前为 0」。
     */
    weeklyDownloads: integer('weekly_downloads').notNull().default(0),
    status: pluginStatus('status').notNull().default('active'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('plugins_name_unique').on(t.name),
    index('plugins_owner_user_id_idx').on(t.ownerUserId),
    index('plugins_category_id_idx').on(t.categoryId),
    index('plugins_status_idx').on(t.status),
  ],
)

// ── 12. plugin_versions（版本不可变：只能 yank，不能重传）──────────────────────

export const pluginVersions = pgTable(
  'plugin_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    pluginId: uuid('plugin_id')
      .notNull()
      .references(() => plugins.id, { onDelete: 'cascade' }),
    /** semver 规范化，**禁 prerelease / build metadata**（D-5），由下方 CHECK 兜底。 */
    version: text('version').notNull(),
    /** 对象键：`plugins/<pluginId>/<version>/<name>-<version>.tgz`（不可变；yank 不删对象）。 */
    tarballKey: text('tarball_key').notNull(),
    tarballSha256: text('tarball_sha256').notNull(),
    /** npm `dist.integrity` 口径（sha512-base64）；服务端复算，不信客户端（F-7）。 */
    tarballIntegrity: text('tarball_integrity').notNull(),
    /** npm `dist.shasum` 口径（sha1 hex）。 */
    tarballShasum: text('tarball_shasum').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    /** 审计追溯关键：`{ dsh.client, dsh.bundle.patch, corum.plugin }`。 */
    manifest: jsonb('manifest').$type<Record<string, unknown>>().notNull(),
    readmeKey: text('readme_key'),
    iconKey: text('icon_key'),
    dshEngineRange: text('dsh_engine_range'),
    gateReport: jsonb('gate_report').$type<Record<string, unknown>>(),
    auditStatus: pluginVersionAuditStatus('audit_status').notNull().default('draft'),
    submittedAt: timestamp('submitted_at', { withTimezone: true, mode: 'date' }),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true, mode: 'date' }),
    reviewerId: uuid('reviewer_id').references(() => users.id, { onDelete: 'set null' }),
    rejectReason: text('reject_reason'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('plugin_versions_plugin_id_version_unique').on(t.pluginId, t.version),
    // approved 过滤是每查必经路径（§6.6）
    index('plugin_versions_plugin_id_audit_status_idx').on(t.pluginId, t.auditStatus),
    index('plugin_versions_audit_status_submitted_at_idx').on(t.auditStatus, t.submittedAt),
    check(
      'plugin_versions_semver_core_only',
      sql`${t.version} ~ '^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$'`,
    ),
  ],
)

// ── 13. plugin_reviews ─────────────────────────────────────────────────────

export const pluginReviews = pgTable(
  'plugin_reviews',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    pluginId: uuid('plugin_id')
      .notNull()
      .references(() => plugins.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    rating: smallint('rating').notNull(),
    body: text('body'),
    status: pluginReviewStatus('status').notNull().default('visible'),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('plugin_reviews_plugin_id_user_id_unique').on(t.pluginId, t.userId),
    index('plugin_reviews_user_id_idx').on(t.userId),
    check('plugin_reviews_rating_range', sql`${t.rating} BETWEEN 1 AND 5`),
  ],
)

// ── 14. download_events（明细 90 天后由 BE-7 的 stats/purge-events 清理）────────

export const downloadEvents = pgTable(
  'download_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    pluginId: uuid('plugin_id')
      .notNull()
      .references(() => plugins.id, { onDelete: 'cascade' }),
    versionId: uuid('version_id').references(() => pluginVersions.id, { onDelete: 'set null' }),
    kind: downloadEventKind('kind').notNull(),
    installId: text('install_id'),
    /** HMAC-SHA256(key=IP_HASH_SALT, msg=ip) —— 无盐裸 SHA256 可离线穷举（F-12c）。 */
    ipHash: bytea('ip_hash'),
    createdAt: createdAt(),
  },
  (t) => [
    index('download_events_plugin_id_kind_created_at_idx').on(t.pluginId, t.kind, t.createdAt),
    index('download_events_created_at_idx').on(t.createdAt),
    index('download_events_version_id_idx').on(t.versionId),
    /**
     * **M‑j 的去重键**（MK‑8 ②）：`installId + plugin + version` 同一事件只记一条。
     *
     * 必须是**部分**唯一索引（`kind='install'` 且 `install_id` 非空）：
     *   · tarball 事件没有 `install_id`，让它参与唯一键毫无意义；
     *   · `install_id IS NULL` 的行（历史 / 手工灌的数据）不该互相冲突 —— PostgreSQL 的
     *     UNIQUE 本来就把 NULL 视为互不相等，写进谓词是为了让**索引本身**变窄（省空间）
     *     并把「这条索引只管 install 事件」写在 schema 里，而不是靠读的人推断。
     * 端点侧配 `onConflictDoNothing()`：重复上报 = 重复的 202，不新增行（幂等）。
     */
    uniqueIndex('download_events_install_dedupe_unique')
      .on(t.pluginId, t.versionId, t.installId)
      .where(sql`${t.kind} = 'install' and ${t.installId} is not null`),
  ],
)

// ── 15. audit_logs（只增不改：DB 级三腿见 data-model §6.5 / BE-2④）──────────────

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    ipHash: bytea('ip_hash'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
    createdAt: createdAt(),
  },
  (t) => [
    index('audit_logs_action_created_at_idx').on(t.action, t.createdAt),
    index('audit_logs_target_type_target_id_idx').on(t.targetType, t.targetId),
    index('audit_logs_actor_user_id_idx').on(t.actorUserId),
  ],
)

/** 15 张表的表名清单（迁移/自测/文档对账用）。 */
export const TABLE_NAMES = [
  'users',
  'user_identities',
  'devices',
  'refresh_tokens',
  'web_sessions',
  'email_verifications',
  'password_resets',
  'oauth_states',
  'device_codes',
  'categories',
  'plugins',
  'plugin_versions',
  'plugin_reviews',
  'download_events',
  'audit_logs',
] as const

export type TableName = (typeof TABLE_NAMES)[number]