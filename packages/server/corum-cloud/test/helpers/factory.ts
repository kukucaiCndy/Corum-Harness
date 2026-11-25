import { createHash, randomBytes } from 'node:crypto'

import { eq } from 'drizzle-orm'

import type { CorumCloudDb } from '../../src/db/client.js'
import {
  categories,
  devices,
  pluginReviews,
  pluginVersions,
  plugins,
  users,
} from '../../src/db/schema.js'
import { ARGON2ID_PARAMS, hashPassword } from '../../src/db/seed.js'

/**
 * 测试实体工厂（VF-1 ③）——**Step 2..8 一律复用这一份**，不许再造第二套夹具。
 *
 * 三条设计口径：
 *
 * ① **哈希不造假**：口令走 `src/db/seed.ts` 的 `hashPassword()`，参数就是 AUTH-1 定稿的
 *    `ARGON2ID_PARAMS`（argon2id / m=64MiB / t=3 / p=1）。同一明文在一个进程内只算一次
 *    （`cachedPasswordHash`，按明文缓存 Promise）——否则每个用户 ~100 ms 的 argon2 会把
 *    集成用例拖成分钟级。缓存的是**真哈希**，不是伪造串，`verifyPassword()` 照样通过。
 *
 * ② **字段满足 DB CHECK，不做「测试专用宽松值」**：
 *    · `plugin_versions.version` 只允许 semver **core**（`1.2.3`；`1.0.0-beta` 会被
 *      `plugin_versions_semver_core_only` 拒）⇒ 默认 `1.0.0`；
 *    · `plugin_reviews.rating` ∈ [1,5]；`device_codes.interval_s` 之类不在这里造；
 *    · `users` 的三态（`active` / `deleted_pending` / `banned` / `anonymized`）——
 *      造 `anonymized` 时**自动**把邮箱换成 `deleted-<rand>@invalid`，否则会撞
 *      `users_anonymized_email_reset`（这正是那条 CHECK 的用意）。
 *
 * ③ **返回安全实体**：`TestUser` **不含 `passwordHash`**，只带本轮用的明文 `password`
 *    （登录用例需要它）。任何用例都拿不到哈希去「顺手比对」——要验哈希就走
 *    `verifyPassword(hash, plain)` 且哈希从库里自己查。
 *
 * 唯一性：所有名字都带 `<seq>-<随机>` 后缀，并行/同文件多次调用都不会撞
 * `users_email_unique` / `plugins_name_unique` / `users_publisher_name_unique`
 * / `plugin_reviews_plugin_id_user_id_unique`。
 */

export type UserRow = typeof users.$inferSelect
export type DeviceRow = typeof devices.$inferSelect
export type PluginRow = typeof plugins.$inferSelect
export type PluginVersionRow = typeof pluginVersions.$inferSelect
export type ReviewRow = typeof pluginReviews.$inferSelect
export type CategoryRow = typeof categories.$inferSelect

/** 默认测试口令（明文；用例可覆盖）。 */
export const TEST_PASSWORD = 'corum-test-password-1'

/** 口令哈希参数（与 AUTH-1 / 种子同一份常量，测试断言也用它）。 */
export const PASSWORD_HASH_PARAMS = ARGON2ID_PARAMS

/** 安全用户实体：去掉 `passwordHash`，带上本轮明文口令。 */
export type TestUser = Omit<UserRow, 'passwordHash'> & { readonly password: string }
export type TestDevice = DeviceRow
export type TestPlugin = PluginRow
export type TestPluginVersion = PluginVersionRow
export type TestReview = ReviewRow

export type UserStatus = UserRow['status']
export type UserRoleName = UserRow['role']

let sequence = 0

/** `<prefix>-<seq>-<hex>`：进程内单调 + 随机，跨进程也不会撞（不同库本来就隔离）。 */
export function uniqueName(prefix: string): string {
  sequence += 1
  return `${prefix}-${sequence}-${randomBytes(3).toString('hex')}`
}

/** 测试邮箱域（E-8b 的 `test.corum-harness.com`，一眼看出是夹具造的）。 */
export const TEST_EMAIL_DOMAIN = 'test.corum-harness.com'

const hashCache = new Map<string, Promise<string>>()

/** 按明文缓存**真** argon2id 哈希（参数来自 `src/db/seed.ts`）。 */
export function cachedPasswordHash(plain: string = TEST_PASSWORD): Promise<string> {
  const cached = hashCache.get(plain)
  if (cached !== undefined) return cached
  const pending = hashPassword(plain)
  hashCache.set(plain, pending)
  // 失败必须**摘掉**缓存条目（2026-11-27）：缓存的是 Promise，而 rejected Promise 是
  // 粘滞的 —— 一旦保留，同一个明文后续每次调用都会拿到同一个已拒绝的 Promise，
  // 于是「偶发一次失败（如 argon2 瞬时资源不足）」被放大成「该明文永久不可用」，
  // 重跑也救不回来。失败后立刻删除，下一次调用重新算。
  void pending.catch(() => {
    if (hashCache.get(plain) === pending) hashCache.delete(plain)
  })
  return pending
}

export interface UserFactoryOptions {
  email?: string | undefined
  password?: string | undefined
  emailVerifiedAt?: Date | null | undefined
  displayName?: string | null | undefined
  role?: UserRoleName | undefined
  publisherName?: string | null | undefined
  status?: UserStatus | undefined
  bio?: string | null | undefined
  avatarKey?: string | null | undefined
  locale?: string | null | undefined
  deletionScheduledAt?: Date | null | undefined
  now?: Date | undefined
}

export interface DeviceFactoryOptions {
  /** 设备主人；省略 ⇒ 造一个新用户。 */
  userId?: string | undefined
  name?: string | undefined
  platform?: string | undefined
  firstSeenAt?: Date | undefined
  lastSeenAt?: Date | undefined
  revokedAt?: Date | null | undefined
  now?: Date | undefined
}

export interface PluginFactoryOptions {
  /** 发布者；省略 ⇒ 造一个新的 publisher（带 `publisherName`）。 */
  ownerUserId?: string | undefined
  name?: string | undefined
  displayName?: string | null | undefined
  description?: string | null | undefined
  categoryId?: string | null | undefined
  license?: string | null | undefined
  homepage?: string | null | undefined
  repositoryUrl?: string | null | undefined
  latestApprovedVersion?: string | null | undefined
  status?: PluginRow['status'] | undefined
}

export interface PluginVersionFactoryOptions {
  /** `1.2.3` 形态（**禁** prerelease / build metadata）。 */
  version?: string | undefined
  tarballKey?: string | undefined
  tarballSha256?: string | undefined
  tarballIntegrity?: string | undefined
  tarballShasum?: string | undefined
  sizeBytes?: number | undefined
  manifest?: Record<string, unknown> | undefined
  readmeKey?: string | null | undefined
  iconKey?: string | null | undefined
  dshEngineRange?: string | null | undefined
  gateReport?: Record<string, unknown> | null | undefined
  auditStatus?: PluginVersionRow['auditStatus'] | undefined
  submittedAt?: Date | null | undefined
  reviewedAt?: Date | null | undefined
  reviewerId?: string | null | undefined
  rejectReason?: string | null | undefined
  now?: Date | undefined
}

export interface ReviewFactoryOptions {
  pluginId?: string | undefined
  userId?: string | undefined
  rating?: number | undefined
  body?: string | null | undefined
  status?: ReviewRow['status'] | undefined
  now?: Date | undefined
}

export interface CategoryFactoryOptions {
  id?: string | undefined
  label?: string | undefined
  sortOrder?: number | undefined
}

export interface TestFactory {
  user(options?: UserFactoryOptions): Promise<TestUser>
  /** 带 `publisherName` 的用户（MK 域的上传/所有权用例用）。 */
  publisher(options?: UserFactoryOptions): Promise<TestUser>
  device(options?: DeviceFactoryOptions): Promise<TestDevice>
  category(options?: CategoryFactoryOptions): Promise<CategoryRow>
  plugin(options?: PluginFactoryOptions): Promise<TestPlugin>
  pluginVersion(
    plugin: TestPlugin | string,
    options?: PluginVersionFactoryOptions,
  ): Promise<TestPluginVersion>
  /** 已发布插件：plugin + 一个 approved 版本，并把 `latestApprovedVersion` 回填。 */
  publishedPlugin(options?: PluginFactoryOptions & { version?: string | undefined }): Promise<{
    plugin: TestPlugin
    version: TestPluginVersion
  }>
  review(options?: ReviewFactoryOptions): Promise<TestReview>
}

/** 造一个 `plugins/<id>/<version>/<name>-<version>.tgz` 形态的对象键（与 §6.6 一致）。 */
export function tarballKeyFor(pluginName: string, pluginId: string, version: string): string {
  const basename = pluginName.replace(/^@/, '').replaceAll('/', '-')
  return `plugins/${pluginId}/${version}/${basename}-${version}.tgz`
}

function toTestUser(row: UserRow, password: string): TestUser {
  const { passwordHash, ...safe } = row
  void passwordHash
  return { ...safe, password }
}

/**
 * 造工厂。`db` 用隔离测试库的 drizzle 句柄（`TestDatabase.db`）。
 *
 * 插入一律走 drizzle + `.returning()`：断言看到的是**库里的真行**，不是内存对象。
 */
export function createFactory(db: CorumCloudDb): TestFactory {
  const factory: TestFactory = {
    async user(options: UserFactoryOptions = {}): Promise<TestUser> {
      const now = options.now ?? new Date()
      const password = options.password ?? TEST_PASSWORD
      const status = options.status ?? 'active'
      const defaultEmail =
        status === 'anonymized'
          ? `deleted-${uniqueName('u')}@invalid`
          : `${uniqueName('user')}@${TEST_EMAIL_DOMAIN}`
      const rows = await db
        .insert(users)
        .values({
          email: options.email ?? defaultEmail,
          // 默认已验证：F-9 的「未验证」闸门要有专门的用例自己把这一列置空
          emailVerifiedAt: options.emailVerifiedAt === undefined ? now : options.emailVerifiedAt,
          passwordHash: await cachedPasswordHash(password),
          displayName: options.displayName === undefined ? uniqueName('Test User') : options.displayName,
          role: options.role ?? 'user',
          publisherName: options.publisherName ?? null,
          status,
          bio: options.bio ?? null,
          avatarKey: options.avatarKey ?? null,
          locale: options.locale ?? 'zh-CN',
          deletionScheduledAt: options.deletionScheduledAt ?? null,
          updatedAt: now,
        })
        .returning()
      const row = rows[0]
      if (row === undefined) throw new Error('factory.user: 未返回行')
      return toTestUser(row, password)
    },

    async publisher(options: UserFactoryOptions = {}): Promise<TestUser> {
      return factory.user({
        ...options,
        publisherName: options.publisherName ?? uniqueName('test-publisher'),
      })
    },

    async device(options: DeviceFactoryOptions = {}): Promise<TestDevice> {
      const now = options.now ?? new Date()
      const userId = options.userId ?? (await factory.user()).id
      const rows = await db
        .insert(devices)
        .values({
          userId,
          name: options.name ?? uniqueName('Test Device'),
          platform: options.platform ?? 'darwin',
          firstSeenAt: options.firstSeenAt ?? now,
          lastSeenAt: options.lastSeenAt ?? now,
          revokedAt: options.revokedAt ?? null,
        })
        .returning()
      const row = rows[0]
      if (row === undefined) throw new Error('factory.device: 未返回行')
      return row
    },

    async category(options: CategoryFactoryOptions = {}): Promise<CategoryRow> {
      const rows = await db
        .insert(categories)
        .values({
          id: options.id ?? uniqueName('cat'),
          label: options.label ?? uniqueName('类别'),
          sortOrder: options.sortOrder ?? 0,
        })
        .returning()
      const row = rows[0]
      if (row === undefined) throw new Error('factory.category: 未返回行')
      return row
    },

    async plugin(options: PluginFactoryOptions = {}): Promise<TestPlugin> {
      const ownerUserId = options.ownerUserId ?? (await factory.publisher()).id
      const rows = await db
        .insert(plugins)
        .values({
          ownerUserId,
          name: options.name ?? `@corum-test/${uniqueName('plugin')}`,
          displayName: options.displayName ?? uniqueName('测试插件'),
          description: options.description ?? 'factory 造的插件（VF-1 测试基座）',
          categoryId: options.categoryId ?? null,
          license: options.license ?? 'Apache-2.0',
          homepage: options.homepage ?? null,
          repositoryUrl: options.repositoryUrl ?? null,
          latestApprovedVersion: options.latestApprovedVersion ?? null,
          status: options.status ?? 'active',
        })
        .returning()
      const row = rows[0]
      if (row === undefined) throw new Error('factory.plugin: 未返回行')
      return row
    },

    async pluginVersion(
      plugin: TestPlugin | string,
      options: PluginVersionFactoryOptions = {},
    ): Promise<TestPluginVersion> {
      const pluginId = typeof plugin === 'string' ? plugin : plugin.id
      const pluginName = typeof plugin === 'string' ? plugin : plugin.name
      const version = options.version ?? '1.0.0'
      const now = options.now ?? new Date()
      // 真实的 sha256 / sha512 / sha1（不是占位串）：后续 MK-4/F-7 的复算校验才有意义
      const payload = Buffer.from(`${pluginName}@${version}:${randomBytes(8).toString('hex')}`)
      const auditStatus = options.auditStatus ?? 'approved'
      const rows = await db
        .insert(pluginVersions)
        .values({
          pluginId,
          version,
          tarballKey: options.tarballKey ?? tarballKeyFor(pluginName, pluginId, version),
          tarballSha256: options.tarballSha256 ?? createHash('sha256').update(payload).digest('hex'),
          tarballIntegrity:
            options.tarballIntegrity ??
            `sha512-${createHash('sha512').update(payload).digest('base64')}`,
          tarballShasum: options.tarballShasum ?? createHash('sha1').update(payload).digest('hex'),
          sizeBytes: options.sizeBytes ?? payload.byteLength,
          manifest: options.manifest ?? {
            'dsh.client': '0.1.0',
            'corum.plugin': { name: pluginName },
          },
          readmeKey: options.readmeKey ?? null,
          iconKey: options.iconKey ?? null,
          dshEngineRange: options.dshEngineRange ?? null,
          gateReport: options.gateReport ?? null,
          auditStatus,
          submittedAt:
            options.submittedAt === undefined
              ? auditStatus === 'submitted' || auditStatus === 'approved'
                ? now
                : null
              : options.submittedAt,
          reviewedAt:
            options.reviewedAt === undefined
              ? auditStatus === 'approved' || auditStatus === 'rejected'
                ? now
                : null
              : options.reviewedAt,
          reviewerId: options.reviewerId ?? null,
          rejectReason: options.rejectReason ?? null,
        })
        .returning()
      const row = rows[0]
      if (row === undefined) throw new Error('factory.pluginVersion: 未返回行')
      return row
    },

    async publishedPlugin(
      options: PluginFactoryOptions & { version?: string | undefined } = {},
    ): Promise<{ plugin: TestPlugin; version: TestPluginVersion }> {
      const { version: wantedVersion, ...pluginOptions } = options
      const plugin = await factory.plugin(pluginOptions)
      const version = await factory.pluginVersion(plugin, {
        version: wantedVersion ?? '1.0.0',
        auditStatus: 'approved',
      })
      // 反范式冗余列（检索排序依赖它）：与 §6.1 的口径保持一致
      const updated = await db
        .update(plugins)
        .set({ latestApprovedVersion: version.version })
        .where(eq(plugins.id, plugin.id))
        .returning()
      const row = updated[0] ?? plugin
      return { plugin: row, version }
    },

    async review(options: ReviewFactoryOptions = {}): Promise<TestReview> {
      const now = options.now ?? new Date()
      const pluginId = options.pluginId ?? (await factory.publishedPlugin()).plugin.id
      // 每个 review 默认一个新用户：`(plugin_id, user_id)` 唯一，复用同一个用户会撞 UNIQUE
      const userId = options.userId ?? (await factory.user()).id
      const rows = await db
        .insert(pluginReviews)
        .values({
          pluginId,
          userId,
          rating: options.rating ?? 5,
          body: options.body ?? 'factory 造的评论（VF-1 测试基座）',
          status: options.status ?? 'visible',
          updatedAt: now,
        })
        .returning()
      const row = rows[0]
      if (row === undefined) throw new Error('factory.review: 未返回行')
      return row
    },
  }
  return factory
}