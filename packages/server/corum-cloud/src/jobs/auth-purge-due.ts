import { randomBytes } from 'node:crypto'

import { getTableName } from 'drizzle-orm'

import {
  auditLogs,
  devices,
  pluginVersions,
  plugins,
  refreshTokens,
  userIdentities,
  users,
  webSessions,
} from '../db/schema.js'
import { isUniqueViolation } from '../domains/auth/register.js'
import type { ObjectStorage } from '../storage/index.js'
import type { JobDefinition, JobLogger, JobResult } from './index.js'
import type { JobSql } from './lock.js'

/**
 * `auth/purge-due` —— 冷静期到期注销账户的**匿名化**（architecture.md §4.5 job №1 / AUTH‑9）。
 *
 * 事实源：`reference/data-model.md` §6.3（逐对象待遇）+ `steps/step-03-device-code-deletion.md`
 * AUTH‑9④⑥ + `src/domains/auth/deletion.ts`（排期的那一半）。
 *
 * ## 口径（§6.3 每一行都是这里的断言目标）
 *
 * | 对象 | 本 job 的动作 |
 * |---|---|
 * | `users` | **保留行**，`status='anonymized'`；`email` 重置为 `deleted-<uuid>@invalid`
 * （腾出真实邮箱供重新注册）、`display_name='已注销用户'`、`password_hash`/`avatar_key`/`bio`
 * 置 `NULL`、`publisher_name` 加 `-deleted-<6>` 后缀释放原名（原本 `NULL` 则保持 `NULL`） |
 * | `devices` / `refresh_tokens` / `web_sessions` / `user_identities` | **真删** |
 * | `plugins` | **保留行**（`owner_user_id` 仍指向匿名行），其**全部版本** `audit_status='yanked'` |
 * | `plugin_reviews` | **保留行**且不复制作者名 —— 读侧 join `users.display_name` 得到「已注销用户」 |
 * | `audit_logs` | **一行不删**，并新增一条 `account.anonymized` |
 * | 对象存储 `avatars/<userId>/<sha256>.<ext>` | **删掉对象**（best-effort，见下节） |
 *
 * ## 头像对象：为什么必须一起删（2026-12 补的隐私缺口）
 *
 * `users.avatar_key` 置 `NULL` 只是**断开指针**，文件还在对象存储里 —— 也就是说
 * 「已注销用户」的头像仍然可以用旧 URL 直接取到（静态读面 `GET /avatars/*` 不发请求头、
 * 不做归属校验），而且这个文件会一直占着盘/桶。断开指针而不删对象 = 匿名化只做了一半。
 *
 * 三条口径：
 *  ① **删在事务里、置 NULL 之前**：读 `avatar_key` 的那条 `for update` 顺便把它带出来
 *     （同一把行锁下读到的一定是被匿名化的那一份），先删对象再清列。反过来（先提交再删）
 *     等于把「删失败」变成一个**事后无人可重试**的残留：提交之后没有任何字段还记得那个键。
 *  ② **best-effort，绝不阻断匿名化**：`storage.delete` 抛错（S3 5xx / 键不合法 / 网络）时
 *     只 `warn` + 在审计 metadata 里记 `avatarObject: 'delete-failed'`，随后照常置 `NULL`
 *     并提交。**头像残留比注销失败好** —— 用户要求的是「别留我的数据」，让整笔注销
 *     因为一次存储抖动失败、于是头像和身份都继续留着，是最坏的结果。
 *  ③ **幂等**：`storage.delete` 对不存在的对象返回 `false`（不抛），所以重跑不会炸；
 *     `avatar_key` 为 `NULL` 的账户直接跳过（`avatarObject: 'none'`）。
 *
 * 回滚的代价（已知并接受）：本事务若在删除之后回滚（例如 `publisher_name` 撞名重试），
 * 对象已删而 `avatar_key` 仍指向它 ⇒ 该用户头像 404，下次上传即自愈。反方向的残留
 * （先提交、删失败、指针已断）**永远**修不了，所以选了这一边。
 *
 * ## 为什么绝不 `DELETE FROM users`
 *
 * `audit_logs.actor_user_id` 是 `ON DELETE SET NULL` + 只增不改三腿（data-model §6.5）：
 * 删 `users` 行会让 PG 对 `audit_logs` 发一条 `UPDATE`，被 `audit_logs_append_only`
 * 触发器当场拒绝。这是**刻意的不变式**（step-03 已登记），不是本 job 绕开的障碍 ——
 * 匿名化方案的全部收益就是「审计链不断」，所以这里连尝试都不尝试。
 *
 * ## 幂等与并发
 *
 *  - **游标就是状态本身**：候选 = `status='deleted_pending' AND deletion_scheduled_at <= now`，
 *    处理完立刻变 `anonymized` ⇒ 第二次跑候选为 0、`rows=0`；
 *  - **每个账户一个事务**（不是整批一个）：一个账户失败不能回滚掉其它已到期账户，
 *    也不会把一次大事务的锁窗口拉长到整批；
 *  - **`FOR UPDATE` 锁候选行**：同一账户被两个实例同时处理时，第二个事务在行锁上等第一个
 *    提交，随后看到 `status='anonymized'` ⇒ 候选条件不满足 ⇒ 记 `skipped`；
 *  - 跨实例互斥仍由 BE‑7 的 advisory lock 负责（`runJobOnce` 取锁失败即 `lock-skip`），
 *    行锁是第二道腿，专治「锁被释放后重入」与「手工 `job:run` 插队」。
 *
 * ## dry-run
 *
 * `rows` = **到期候选数**（「将处理 N 行」），且**零写入**：不写审计、不改状态。
 * 这是 AUTH‑9⑥ 的判据 —— 报 N 却偷偷写库是最难发现的一类破坏。
 */

const USERS = `"${getTableName(users)}"`
const ID = `"${users.id.name}"`
const STATUS = `"${users.status.name}"`
const SCHEDULED = `"${users.deletionScheduledAt.name}"`
const EMAIL = `"${users.email.name}"`
const DISPLAY_NAME = `"${users.displayName.name}"`
const PASSWORD_HASH = `"${users.passwordHash.name}"`
const AVATAR_KEY = `"${users.avatarKey.name}"`
const BIO = `"${users.bio.name}"`
const PUBLISHER_NAME = `"${users.publisherName.name}"`
const UPDATED_AT = `"${users.updatedAt.name}"`

const DEVICES = `"${getTableName(devices)}"`
const DEVICES_USER = `"${devices.userId.name}"`
const REFRESH = `"${getTableName(refreshTokens)}"`
const REFRESH_USER = `"${refreshTokens.userId.name}"`
const WEB_SESSIONS = `"${getTableName(webSessions)}"`
const WEB_SESSIONS_USER = `"${webSessions.userId.name}"`
const IDENTITIES = `"${getTableName(userIdentities)}"`
const IDENTITIES_USER = `"${userIdentities.userId.name}"`
const PLUGINS = `"${getTableName(plugins)}"`
const PLUGINS_OWNER = `"${plugins.ownerUserId.name}"`
const PLUGINS_ID = `"${plugins.id.name}"`
const VERSIONS = `"${getTableName(pluginVersions)}"`
const VERSIONS_PLUGIN = `"${pluginVersions.pluginId.name}"`
const VERSIONS_AUDIT = `"${pluginVersions.auditStatus.name}"`
const VERSIONS_ID = `"${pluginVersions.id.name}"`
const AUDIT_LOGS = `"${getTableName(auditLogs)}"`
const AUDIT_ACTOR = `"${auditLogs.actorUserId.name}"`
const AUDIT_ACTION = `"${auditLogs.action.name}"`
const AUDIT_TARGET_TYPE = `"${auditLogs.targetType.name}"`
const AUDIT_TARGET_ID = `"${auditLogs.targetId.name}"`
const AUDIT_METADATA = `"${auditLogs.metadata.name}"`

/** 候选口径（`deletion_scheduled_at` 由请求侧写入，本 job 只比对时间，不自己算天数）。 */
const CANDIDATE_WHERE = [
  `${STATUS} = 'deleted_pending'`,
  `and ${SCHEDULED} is not null`,
  `and ${SCHEDULED} <= $1::timestamptz`,
].join(' ')

const COUNT_DUE_SQL = `select count(*)::int as due from ${USERS} where ${CANDIDATE_WHERE}`

const LIST_DUE_SQL = [
  `select ${ID} as id, ${PUBLISHER_NAME} as publisher_name`,
  `from ${USERS}`,
  `where ${CANDIDATE_WHERE}`,
  `order by ${SCHEDULED} asc, ${ID} asc`,
].join(' ')

/** 行锁：**同一句里再判一次候选条件**（等锁期间别人可能已经把它处理掉了）。 */
const LOCK_DUE_SQL = [
  `select ${ID} as id, ${AVATAR_KEY} as avatar_key`,
  `from ${USERS}`,
  `where ${ID} = $1::uuid`,
  `and ${STATUS} = 'deleted_pending'`,
  `and ${SCHEDULED} is not null`,
  `and ${SCHEDULED} <= $2::timestamptz`,
  'for update',
].join(' ')

const COUNT_RELATED_SQL = [
  'select',
  `(select count(*)::int from ${DEVICES} where ${DEVICES_USER} = $1::uuid) as devices,`,
  `(select count(*)::int from ${REFRESH} where ${REFRESH_USER} = $1::uuid) as refresh_tokens,`,
  `(select count(*)::int from ${WEB_SESSIONS} where ${WEB_SESSIONS_USER} = $1::uuid) as web_sessions,`,
  `(select count(*)::int from ${IDENTITIES} where ${IDENTITIES_USER} = $1::uuid) as identities,`,
  `(select count(*)::int from ${PLUGINS} where ${PLUGINS_OWNER} = $1::uuid) as plugins`,
].join(' ')

const ANONYMIZE_USER_SQL = [
  `update ${USERS} set`,
  `${STATUS} = 'anonymized',`,
  `${EMAIL} = $2::citext,`,
  `${DISPLAY_NAME} = $3,`,
  `${PASSWORD_HASH} = null,`,
  `${AVATAR_KEY} = null,`,
  `${BIO} = null,`,
  `${PUBLISHER_NAME} = $4::citext,`,
  `${SCHEDULED} = null,`,
  `${UPDATED_AT} = $5::timestamptz`,
  `where ${ID} = $1::uuid`,
].join(' ')

const DELETE_REFRESH_SQL = `delete from ${REFRESH} where ${REFRESH_USER} = $1::uuid`
const DELETE_DEVICES_SQL = `delete from ${DEVICES} where ${DEVICES_USER} = $1::uuid`
const DELETE_WEB_SESSIONS_SQL = `delete from ${WEB_SESSIONS} where ${WEB_SESSIONS_USER} = $1::uuid`
const DELETE_IDENTITIES_SQL = `delete from ${IDENTITIES} where ${IDENTITIES_USER} = $1::uuid`

/**
 * 归档期到期后的**整体下架**：该用户名下全部插件版本一律 `yanked`（data-model §6.3）。
 *
 * ## ⚠️ `audit_status` 的第四处写点（ADM‑1b 显式登记的豁免，**不是绕行**）
 *
 * `src/domains/market/state-machine.ts` 是 `audit_status` 的唯一写入口，但本 job **不**
 * 走它，理由是语义与状态机管的那个东西不同：
 *
 *  · 状态机做的是**迁移**（`from → to` 的一次审核动作，连带 `submitted_at`/`reviewed_at`/
 *    `reviewer_id`/`reject_reason` 与一条逐版本审计），actor 是某个人；
 *  · 这里做的是**账户级整体归档**（匿名化的收尾动作，`actor_user_id` 是那个被匿名化的用户、
 *    动作名固定 `account.anonymized`），需要对**任意当前状态**的行批量置 `yanked`
 *    —— 包括 `draft`/`submitted`/`reviewing`/`rejected` 这些状态机里**没有到 `yanked` 的边**
 *    的状态。走状态机会要求为 `draft → yanked` 之类先发明六条没人审过的边，
 *    那比保留一条带显式豁免的裸 SQL 危险得多。
 *
 * 因此：**这里是豁免（exempt）**，并满足三个条件（`test/audit-status-write-surface.spec.ts`
 * 的豁免名单逐条钉住，含「豁免必须仍然命中写模式」的自证，防止名单烂成一句注释）：
 *  ① 写点集中在本常量（文件里只有这一处拼 `audit_status` 的 SET）；
 *  ② 语义与状态机的迁移**不重叠**（账户级归档 ≠ 某个人发起的一次审核动作）；
 *  ③ 逐行审计由同事务里的一条 `account.anonymized` 承载（`metadata.versionsYanked` 计数），
 *     不为每个版本伪造一条「某人审核过」的假记录。
 *
 * 判据（ADM‑1b①）要求 grep 输出**逐行分类**，本常量就是其中被登记为「写入 · 豁免」的那一行。
 */
const YANK_VERSIONS_SQL = [
  `update ${VERSIONS} set ${VERSIONS_AUDIT} = 'yanked'`,
  `where ${VERSIONS_AUDIT} <> 'yanked'`,
  `and ${VERSIONS_PLUGIN} in (select ${PLUGINS_ID} from ${PLUGINS} where ${PLUGINS_OWNER} = $1::uuid)`,
  `returning ${VERSIONS_ID}`,
].join(' ')

const INSERT_AUDIT_SQL = [
  `insert into ${AUDIT_LOGS}`,
  `(${AUDIT_ACTOR}, ${AUDIT_ACTION}, ${AUDIT_TARGET_TYPE}, ${AUDIT_TARGET_ID}, ${AUDIT_METADATA})`,
  `values ($1::uuid, $2, $3, $4, $5::jsonb)`,
].join(' ')

/** 匿名化后的显示名（data-model §6.3 的逐字措辞）。 */
export const ANONYMIZED_DISPLAY_NAME = '已注销用户'

/** 审计动作名。 */
export const PURGE_AUDIT_ACTION = 'account.anonymized'

/** `publisher_name` 后缀撞名时的重试次数（6 位十六进制，碰撞率极低但必须可恢复）。 */
const PUBLISHER_SUFFIX_ATTEMPTS = 3

/**
 * 行类型一律用**对象字面量类型**（`type X = {…}`）而不是 `interface`：
 * `JobSql` 的行泛型约束是 `Record<string, unknown>`，而只有对象字面量类型带隐式索引签名，
 * `interface` 不带 ⇒ 用 `interface` 会直接编译失败（TS2344）。
 */
type DueCandidate = {
  id: string
  publisher_name: string | null
}

type RelatedCounts = {
  devices: number
  refresh_tokens: number
  web_sessions: number
  identities: number
  plugins: number
}

/** `for update` 带出来的那一行（`avatar_key` 是「要删哪个对象」的唯一来源）。 */
type LockedUser = {
  id: string
  avatar_key: string | null
}

/**
 * 头像对象的下场（进审计 `metadata.avatarObject`，是**三态**不是布尔）：
 *  · `none` —— 该账户本来就没有头像（`avatar_key` 已为 NULL），没删任何东西；
 *  · `deleted` —— 键存在且对象已不在存储里（`storage.delete` 返回 `false` = 本来就没有，
 *    同样算「不残留」）；
 *  · `delete-failed` —— **尝试过但抛错**：匿名化照常完成，对象**可能残留**，需人工清理。
 * 三态而不是两个布尔：`none` 与 `delete-failed` 在布尔面上长得一样（都没删成），
 * 但一个是「无事发生」、另一个是「有残留要人看」。
 */
type AvatarObjectOutcome = 'none' | 'deleted' | 'delete-failed'

type AnonymizedRow = {
  devices: number
  refreshTokens: number
  webSessions: number
  identities: number
  plugins: number
  versionsYanked: number
  avatarObject: AvatarObjectOutcome
}

function toNumber(value: unknown): number {
  const parsed = Number(value ?? 0)
  return Number.isFinite(parsed) ? parsed : 0
}

/** 6 位十六进制后缀（`-deleted-<6>`，data-model §6.3）。 */
function publisherSuffix(): string {
  return randomBytes(3).toString('hex')
}

/** 匿名化后的 email：用**行自己**的 id ⇒ 稳定、唯一、且不含任何 PII 线索。 */
function anonymizedEmail(userId: string): string {
  return `deleted-${userId}@invalid`
}

/**
 * 单条 SQL 事务（`begin / commit / rollback` 都发在**持锁那同一条连接**上）。
 *
 * `JobSql` 就是 advisory lock 的专属连接（见 `lock.ts` 的硬约束）⇒ 在同一连接上开事务
 * 是安全的，也是唯一安全的做法：换连接就等于「事务里的语句不在同一个事务里」。
 */
async function inTransaction<T>(sql: JobSql, body: () => Promise<T>): Promise<T> {
  await sql('begin')
  let committed = false
  try {
    const result = await body()
    await sql('commit')
    committed = true
    return result
  } finally {
    if (!committed) {
      // rollback 自身失败不覆盖原始错误（连接可能已断，事务随会话结束自动回滚）
      try {
        await sql('rollback')
      } catch {
        /* 忽略：原始错误更重要 */
      }
    }
  }
}

/**
 * 删掉头像对象（**best-effort**：任何失败只 warn，不抛）。
 *
 * 不抛是本函数的全部意义：它的调用方在那个事务里还没清 `avatar_key`、没删四张会话表、
 * 没写审计 —— 一次 S3 抖动要是从这里冒出去，整笔匿名化回滚，用户的数据（含身份与头像）
 * 全部留下。宁可留一个孤儿对象 + 一条 `delete-failed` 审计（可人工清理），
 * 也不能让匿名化失败。`StorageKeyError`（历史脏键）同样被收敛成 `delete-failed`。
 */
async function deleteAvatarObject(
  storage: ObjectStorage,
  logger: JobLogger,
  avatarKey: string | null,
): Promise<AvatarObjectOutcome> {
  if (avatarKey === null) return 'none'
  try {
    // `delete` 对不存在的对象返回 `false`（幂等，不抛）—— 「已经不在」同样算不残留
    await storage.delete(avatarKey)
    return 'deleted'
  } catch (error) {
    logger.warn(
      {
        job: 'auth/purge-due',
        avatarKeyPrefix: avatarKey.split('/')[0] ?? null,
        err: error instanceof Error ? error.message : String(error),
      },
      '匿名化：头像对象删除失败（不阻断匿名化，avatar_key 仍置 NULL；对象可能残留，需人工清理）',
    )
    return 'delete-failed'
  }
}

/**
 * 匿名化一个账户（**一个事务**）。返回 `null` = 该行已不再满足候选条件（被别的实例处理）。
 */
async function anonymizeOne(
  sql: JobSql,
  storage: ObjectStorage,
  logger: JobLogger,
  candidate: DueCandidate,
  nowIso: string,
  suffix: string,
): Promise<AnonymizedRow | null> {
  return inTransaction(sql, async () => {
    const locked = await sql<LockedUser>(LOCK_DUE_SQL, [candidate.id, nowIso])
    if (locked.length === 0) return null

    const counts = await sql<RelatedCounts>(COUNT_RELATED_SQL, [candidate.id])
    const related = counts[0]
    const devices = toNumber(related?.devices)
    const refreshTokenCount = toNumber(related?.refresh_tokens)
    const webSessionCount = toNumber(related?.web_sessions)
    const identityCount = toNumber(related?.identities)
    const pluginCount = toNumber(related?.plugins)

    const publisherName =
      candidate.publisher_name === null ? null : `${candidate.publisher_name}-deleted-${suffix}`

    // 头像对象**先删、再清 avatar_key**（顺序与理由见文件头「头像对象」②③）：
    // 这条 UPDATE 一旦提交，`avatar_key` 就不存在了 ⇒ 事后没有任何东西记得该删哪个对象。
    const avatarObject = await deleteAvatarObject(storage, logger, locked[0]?.avatar_key ?? null)

    await sql(ANONYMIZE_USER_SQL, [
      candidate.id,
      anonymizedEmail(candidate.id),
      ANONYMIZED_DISPLAY_NAME,
      publisherName,
      nowIso,
    ])

    // 含 PII 的四张表**真删**（顺序：先 refresh（引用 devices），再 devices）
    await sql(DELETE_REFRESH_SQL, [candidate.id])
    await sql(DELETE_DEVICES_SQL, [candidate.id])
    await sql(DELETE_WEB_SESSIONS_SQL, [candidate.id])
    await sql(DELETE_IDENTITIES_SQL, [candidate.id])

    // 插件行保留（市场历史不断），其名下**全部版本** yank ⇒ 检索与 tarball 都不可见
    const yanked = await sql<{ id: string }>(YANK_VERSIONS_SQL, [candidate.id])

    await sql(INSERT_AUDIT_SQL, [
      candidate.id,
      PURGE_AUDIT_ACTION,
      'user',
      candidate.id,
      JSON.stringify({
        // 只放计数与口径，**不放**邮箱/口令/身份 id（PII 只进哈希，见 audit.ts）
        devicesDeleted: devices,
        refreshTokensDeleted: refreshTokenCount,
        webSessionsDeleted: webSessionCount,
        identitiesDeleted: identityCount,
        pluginsRetained: pluginCount,
        versionsYanked: yanked.length,
        publisherNameSuffixed: publisherName !== null,
        displayName: ANONYMIZED_DISPLAY_NAME,
        // 头像对象的三态（`none` / `deleted` / `delete-failed`；不含对象键本身）
        avatarObject,
      }),
    ])

    return {
      devices,
      refreshTokens: refreshTokenCount,
      webSessions: webSessionCount,
      identities: identityCount,
      plugins: pluginCount,
      versionsYanked: yanked.length,
      // 必须带上三态：调用方的聚合计数（avatarObjectsDeleted/DeleteFailures）靠它，
      // 漏掉这个字段 ⇒ details 的聚合恒 0（审计 metadata 里却有值，自相矛盾）。
      avatarObject,
    }
  })
}

export const authPurgeDueJob: JobDefinition = {
  name: 'auth/purge-due',
  description:
    '冷静期到期注销账户的匿名化（AUTH-9 / data-model §6.3）：不删 users 行，清 PII、真删四张会话表、删掉对象存储里的头像、全部版本 yank、写审计',
  idempotency:
    "候选 = status='deleted_pending' and deletion_scheduled_at <= now；处理完即 status='anonymized' ⇒ 第二次候选为 0、rows=0（dry-run 同样只读）",
  async run(context): Promise<JobResult> {
    const sql = context.sql
    const nowIso = context.now.toISOString()
    const graceDays = context.config.retention.deletionGraceDays

    if (context.dryRun) {
      const rows = await sql<{ due: number | string }>(COUNT_DUE_SQL, [nowIso])
      const due = toNumber(rows[0]?.due)
      return {
        // dry-run 的 rows 语义 = 「将处理 N 行」，且**零写入**（AUTH-9⑥）
        rows: due,
        details: {
          due,
          graceDays,
          dryRun: true,
          candidateRule: "status='deleted_pending' and deletion_scheduled_at <= now",
        },
      }
    }

    const candidates = await sql<DueCandidate>(LIST_DUE_SQL, [nowIso])
    // 逐账户计数（头像对象是**三态**，不能像别的字段那样按行相加 ⇒ 单独两个计数）
    const totals: Omit<AnonymizedRow, 'avatarObject'> = {
      devices: 0,
      refreshTokens: 0,
      webSessions: 0,
      identities: 0,
      plugins: 0,
      versionsYanked: 0,
    }
    let avatarObjectsDeleted = 0
    let avatarObjectDeleteFailures = 0
    let anonymized = 0
    let skipped = 0

    for (const candidate of candidates) {
      const id = String(candidate.id)
      const publisherName = candidate.publisher_name === null ? null : String(candidate.publisher_name)
      let result: AnonymizedRow | null = null
      // `publisher_name` 是 citext UNIQUE：后缀理论上有碰撞可能 ⇒ 换后缀重试整条事务
      // （撞了的那条事务已回滚，不会留下半吊子匿名化行）
      for (let attempt = 0; attempt < PUBLISHER_SUFFIX_ATTEMPTS; attempt += 1) {
        try {
          result = await anonymizeOne(
            sql,
            context.storage,
            context.logger,
            { id, publisher_name: publisherName },
            nowIso,
            publisherSuffix(),
          )
          break
        } catch (error) {
          if (isUniqueViolation(error) && attempt < PUBLISHER_SUFFIX_ATTEMPTS - 1) {
            context.logger.warn(
              { job: context.job, attempt: attempt + 1 },
              'auth/purge-due: publisher_name 后缀撞名，换后缀重试该账户',
            )
            continue
          }
          throw error
        }
      }

      if (result === null) {
        skipped += 1
        continue
      }
      anonymized += 1
      totals.devices += result.devices
      totals.refreshTokens += result.refreshTokens
      totals.webSessions += result.webSessions
      totals.identities += result.identities
      totals.plugins += result.plugins
      totals.versionsYanked += result.versionsYanked
      if (result.avatarObject === 'deleted') avatarObjectsDeleted += 1
      if (result.avatarObject === 'delete-failed') avatarObjectDeleteFailures += 1
    }

    return {
      rows: anonymized,
      details: {
        due: candidates.length,
        anonymized,
        skipped,
        graceDays,
        dryRun: false,
        ...totals,
        // 头像对象的口径（`avatarObjectDeleteFailures > 0` ⇒ 有残留对象待人工清理）
        avatarObjectsDeleted,
        avatarObjectDeleteFailures,
      },
    }
  },
}

/** 供用例/运维断言用（避免在测试里手拼表名）。 */
export const PURGE_JOB_TABLES = {
  users: USERS,
  devices: DEVICES,
  refresh_tokens: REFRESH,
  web_sessions: WEB_SESSIONS,
  user_identities: IDENTITIES,
  plugins: PLUGINS,
  plugin_versions: VERSIONS,
  audit_logs: AUDIT_LOGS,
} as const