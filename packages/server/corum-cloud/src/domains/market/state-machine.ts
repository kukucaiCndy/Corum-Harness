import { and, eq } from 'drizzle-orm'

import type { CorumCloudDb } from '../../db/client.js'
import { pluginVersionAuditStatus, pluginVersions } from '../../db/schema.js'
import { createApiError, apiErrors, ERROR_CODES } from '../../http/errors.js'
import { writeAudit } from '../auth/audit.js'

/**
 * 市场域 · 审核状态机内核（ADM‑1a，`steps/step-04-market-core.md` ADM‑1a 行）。
 *
 * 事实源：`reference/architecture.md`（T‑6 的状态图）、`reference/api.md` M‑c / AD‑c /
 * `reference/data-model.md` §6.1（`plugin_versions` 列语义）、`steps/step-05-review-admin.md`
 * ADM‑1b/ADM‑3/ADM‑4（后续消费面）。
 *
 * **本文件是 `plugin_versions.audit_status` 的唯一写入口**（ADM‑1b③）。任何模块——作者侧
 * `PATCH …/status`（M‑c）、审核面 `POST /admin/review/…/decision`（AD‑c）、管理面封禁下架级联
 * （AD‑d/AD‑e）、dev 脚本 `scripts/dev-approve.ts`——都调 `applyVersionTransition()`，
 * **不许**自己拼 `update plugin_versions set audit_status = …`。理由不是洁癖：
 * 每次迁移都要连带 `submitted_at` / `reviewed_at` / `reviewer_id` / `reject_reason` 四个列的
 * 一致更新 + 一条审计，散在各处的第二套写法必然有一处漏掉其中一项，而漏掉的那一项
 * 恰好是审核追溯链（谁在什么时候把哪个版本放出去）的唯一来源。
 *
 * ## 状态图（逐条对齐 T‑6，`AUDIT_STATUS_TRANSITIONS` 是它的可执行形式）
 *
 * ```
 * draft ─(作者 submit)─► submitted ─(审核员领单)─► reviewing ─(审核员)─► approved ─(yank)─► yanked
 *                            │                          │                                    │
 *                            └─(作者撤回 / 审核员拒)─────┴─(审核员驳回)─► rejected(终点)      │
 *                                                                                            │
 *              yanked ─(管理员/系统重开审核，ADM‑4 落地)─► submitted（重审：解封/恢复不自动回 approved）
 * ```
 *
 * 允许的迁移只有 7 条：
 *   · `draft → submitted`（作者显式提交，M‑c 的 `action:'submit'`）
 *   · `submitted → reviewing`（审核员领单，AD‑a 队列的 `status=reviewing`）
 *   · `submitted → rejected`（作者撤回 / 审核员直接拒，跳过领单）
 *   · `reviewing → approved`（AD‑c 的 `decision:'approve'`）
 *   · `reviewing → rejected`（AD‑c 的 `decision:'reject'`）
 *   · `approved → yanked`（作者自行下架 M‑c 的 `action:'yank'` / 管理员下架 AD‑e / 封禁级联 AD‑d）
 *   · `yanked → submitted`（**重审**：管理员/系统把已下架版本重新推进审核 —— ADM‑4 的落地，
 *     见下方歧义②的裁决记录）
 *
 * **`rejected` 仍是终态；`yanked` 不再是**（它多了一条出边 `→ submitted`）。
 *
 * ### 文档歧义处的取舍（按「最保守」办理，逐条留痕）
 *
 * ① **`rejected → submitted`（驳回后再提交）一律不允许。** `reference/api.md` 与
 *    `steps/step-05-review-admin.md` 都**没有**写这条边；而 `plugin_versions` 的
 *    **版本不可变**（data-model §6.1：同一 `version` 不可重传，只能 yank）意味着
 *    「再提交」若要有，只能是对同一版本号重开审核 —— 那等于允许「被驳回的内容原样重投」，
 *    把驳回闸门变成可重试的轮询。保守处理：**驳回即终点，作者改完发新版本号**。
 * ② **`yanked → submitted` 已补上（ADM‑4 裁决，2026‑11‑28 落地）。** 原先按 T‑6 字面把
 *    `yanked` 当终态、把义务登记为缺口；硬前置 1（`steps/step-05-review-admin.md` §执行记录）
 *    要求「因注销/封禁被 yank、随后解封或撤销注销的版本**必须能重新走一次审核**」，否则流程
 *    在「解封」之后就断了（插件恢复可见性却永远没有可上架的版本）。
 *    **裁决**：补一条边，且**只授予 `admin` / `system`** —— 作者拿不到它，因此
 *    「被驳回/被下架的内容原样重投」这条轮询通道仍然不存在（作者要上架只能发新版本号，
 *    或等管理员重开审核）。这与歧义①的处理一致：闸门变松必须换来一个**有人负责**的入口。
 * ③ **`draft` 不能直接 `approved` / `rejected`**，`reviewing` 不能回退 `submitted`
 *    （没有「取消领单」的需求，多一条边就多一个可被利用的状态）。
 *
 * ### 未来的扩展点（**故意留白，不是忘了**）
 *
 * · ~~`yanked → submitted`（重审）~~ —— **已落地**（见歧义②的裁决记录）：矩阵里
 *   `yanked.submitted = ['admin','system']`，消费面是 ADM‑4 的封禁/解封与 AD‑e 的下架/恢复
 *   （`src/domains/admin/{ban,yank}.ts` 只负责把插件/用户状态摆到位；真正「谁把版本推回审核队列」
 *   仍由 AD‑b/AD‑c 的审核面与 `scripts/dev-approve.ts` 这类 `system` 入口发起）。
 *   **不要**在路由层绕过本表。
 * · `plugins.latest_approved_version` 的回填（AD‑c 要求「通过后立刻出现在 `/market/search`」）
 *   与 MK‑14 的审核结果通知**不在本文件**：它们要 join `plugins` 并走 `mailer` 队列，
 *   属 ADM‑1b/ADM‑3 的职责。本文件只保证「状态列与审计列原子地一起变」，把这两件事
 *   各自留在自己的唯一入口里。
 *
 * ## `actor` 维度：编码的是「入口」而不是新的 DB 角色
 *
 * 系统里只有一个管理角色（`users.role='admin'`），但**同一个人从不同入口进来，能做的事不同**：
 *   · `author`   —— 作者本人（M‑c，Bearer 且必须是该插件的 owner）；
 *   · `reviewer` —— 从审核面（AD‑a/AD‑c）进来的管理员，只能推动审核链；
 *   · `admin`    —— 从管理面（AD‑d/AD‑e）进来的管理员，只能做封禁/下架类动作；
 *   · `system`   —— 内部脚本与定时作业（`scripts/dev-approve.ts`、未来的自动审核），
 *                  `audit_logs.actor_user_id` 为 `null`。
 * 区分 `reviewer` 与 `admin` 的实益：管理面的下架代码路径**拿不到**「通过审核」的能力，
 * 反过来审核面的通过代码路径**拿不到**「下架别人的版本」的能力 —— 两条路径各自只被授予
 * 自己那一格，任何一个入口写错都只会被表拒绝（`actor_not_allowed`），而不是静默放行。
 *
 * **「作者是不是真 owner」不在这张表里判**：表只知道「作者类动作」，owner 归属是 M‑c 路由层
 * 的一次查询（`plugins.owner_user_id = actor.userId`）。状态机不接 actor 的具体身份，
 * 只接**类别** + 可选的 `userId`（只用于写审计列）。
 *
 * ## 并发语义：条件更新即 compare‑and‑swap
 *
 * `applyVersionTransition()` 在事务内先读当前状态、校验迁移，再发一条
 * `UPDATE … WHERE id = $1 AND audit_status = <刚读到的 from>`：
 *   · 命中 1 行 ⇒ 成功，同事务内写审计；
 *   · 命中 **0 行** ⇒ 说明别的请求已经把状态改走了（并发 / 重复点击），抛
 *     **409 `status_conflict`**，**不写审计、不留部分写入**。
 * 这里**刻意不加 `SELECT … FOR UPDATE`**：加行锁会把并发请求串行化，于是第二个请求读到的是
 * 新状态、走「非法迁移」分支——两种拒绝的 409 看起来一样，却掩盖了「条件更新真的在兜并发」
 * 这件事。CAS 形态让「0 行」这条路径在测试里可被直接撞到（见并发用例）。
 *
 * @module src/domains/market/state-machine
 */

/**
 * 审核状态类型 —— **与 DB 枚举逐字一致**，且不是抄来的字面量：
 * 直接取 `src/db/schema.ts` 里 `pgEnum('plugin_version_audit_status', …)` 的值，
 * 于是「TS 类型」与「PG 枚举」只有一处事实源，改一处两边同时变（迁移漂移在编译期就炸）。
 */
export type AuditStatus = (typeof pluginVersionAuditStatus.enumValues)[number]

/** 六个状态（顺序即 `pg_enum` 的定义顺序；矩阵用例用它遍历全 36 格）。 */
export const AUDIT_STATUSES: readonly AuditStatus[] = pluginVersionAuditStatus.enumValues

/** 运行时闸门：路由层拿到的是 `string`，脏值必须先折成 `unknown_status` 再 400。 */
export function isAuditStatus(value: unknown): value is AuditStatus {
  return typeof value === 'string' && (AUDIT_STATUSES as readonly string[]).includes(value)
}

/** 迁移发起者的**入口类别**（见文件头「actor 维度」）。 */
export const AUDIT_ACTOR_KINDS = ['author', 'reviewer', 'admin', 'system'] as const

export type AuditActorKind = (typeof AUDIT_ACTOR_KINDS)[number]

export function isAuditActorKind(value: unknown): value is AuditActorKind {
  return typeof value === 'string' && (AUDIT_ACTOR_KINDS as readonly string[]).includes(value)
}

/**
 * 迁移发起者。
 *
 * `userId` 只用于写 `plugin_versions.reviewer_id` 与 `audit_logs.actor_user_id`；
 * 系统动作（`kind:'system'`）没有用户，恒为 `null`。
 */
export interface AuditActor {
  readonly kind: AuditActorKind
  readonly userId?: string | null
}

/** 系统动作的唯一构造点（`scripts/dev-approve.ts` 一类的内部脚本用它）。 */
export const SYSTEM_ACTOR: AuditActor = { kind: 'system', userId: null }

/** 每个 `(from, to)` 格子里允许的 actor 类别；**空数组 = 该迁移不允许**。 */
export type AuditTransitionMatrix = Readonly<
  Record<AuditStatus, Readonly<Record<AuditStatus, readonly AuditActorKind[]>>>
>

/**
 * 允许的迁移表（T‑6 的可执行形式）。
 *
 * 读法：`AUDIT_STATUS_TRANSITIONS[from][to]` = 允许发起这条迁移的 actor 类别。
 * 6×6 = 36 格**全部显式写出**（不省略键）：`Record<AuditStatus, …>` 的类型约束保证
 * 任何一格漏写都是编译错误，而不是运行时 `undefined.length` 崩。
 */
export const AUDIT_STATUS_TRANSITIONS: AuditTransitionMatrix = {
  // 建档即 draft（MK‑2）；作者显式 submit 才进审核队列（M‑c）。
  draft: {
    draft: [],
    submitted: ['author'],
    reviewing: [],
    approved: [],
    rejected: [],
    yanked: [],
  },
  // 待审：审核员领单（→reviewing），或作者撤回 / 审核员直接拒（→rejected）。
  submitted: {
    draft: [],
    submitted: [],
    reviewing: ['reviewer', 'system'],
    approved: [],
    rejected: ['author', 'reviewer'],
    yanked: [],
  },
  // 审核中：只能被审核员（AD‑c）判通过或驳回；不能退回 submitted（没有「取消领单」需求）。
  reviewing: {
    draft: [],
    submitted: [],
    reviewing: [],
    approved: ['reviewer', 'system'],
    rejected: ['reviewer'],
    yanked: [],
  },
  // 已上架：作者自行下架 / 管理员下架（AD‑e）/ 封禁级联（AD‑d）。
  approved: {
    draft: [],
    submitted: [],
    reviewing: [],
    approved: [],
    rejected: [],
    yanked: ['author', 'admin'],
  },
  // 已驳回：终点（见文件头歧义①：文档未写 rejected→submitted，不允许）。
  rejected: {
    draft: [],
    submitted: [],
    reviewing: [],
    approved: [],
    rejected: [],
    yanked: [],
  },
  // 已下架：**只有重审一条出边**（歧义②的裁决）—— 只授予管理面与系统脚本，
  // 作者拿不到（否则「被下架的内容原样重投」会变成一条轮询通道）。
  yanked: {
    draft: [],
    submitted: ['admin', 'system'],
    reviewing: [],
    approved: [],
    rejected: [],
    yanked: [],
  },
}

/** 一条迁移被拒的机器可读原因（路由层按它选状态码）。 */
export type AuditTransitionRejection =
  /** `from`/`to` 不是六个状态之一（脏值，例如未校验的 `string`）。 */
  | 'unknown_status'
  /** `actor.kind` 不是四个入口类别之一。 */
  | 'unknown_actor'
  /** `from === to`：不是迁移（同状态 UPDATE 会命中 1 行，必须显式拒掉）。 */
  | 'same_status'
  /** 该 `(from, to)` 在表里没有边（含终态的所有出边）。 */
  | 'not_allowed'
  /** 边存在，但这个入口类别没被授予（如作者想 `reviewing → approved`）。 */
  | 'actor_not_allowed'

/** 纯函数的返回值：**不抛异常**（校验与「怎么拒绝」分开，见 `applyVersionTransition`）。 */
export type AuditTransitionCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: AuditTransitionRejection }

/**
 * 纯函数：这条迁移允许吗？
 *
 * 收 `string` 而不是 `AuditStatus` 是刻意的 —— 它是唯一写入口的运行时闸门，JS 调用方
 * （`tsx` 脚本）与未校验的路由入参都会走到这里；类型收窄不该替代运行时判定。
 * 不碰 DB、不抛异常、无副作用 ⇒ 矩阵用例与 UI（AD‑a 的可用动作按钮）共用同一份判定。
 */
export function transitionAuditStatus(
  from: string,
  to: string,
  actor: AuditActor | null | undefined,
): AuditTransitionCheck {
  if (!isAuditStatus(from) || !isAuditStatus(to)) return { ok: false, reason: 'unknown_status' }
  const kind = actor?.kind
  if (!isAuditActorKind(kind)) return { ok: false, reason: 'unknown_actor' }
  if (from === to) return { ok: false, reason: 'same_status' }
  const allowed = AUDIT_STATUS_TRANSITIONS[from][to]
  if (allowed.length === 0) return { ok: false, reason: 'not_allowed' }
  return allowed.includes(kind) ? { ok: true } : { ok: false, reason: 'actor_not_allowed' }
}

/** 该状态是否终态（没有任何出边）—— 由表推导，不另写一份硬编码。 */
export function isTerminalAuditStatus(status: AuditStatus): boolean {
  return AUDIT_STATUSES.every((to) => AUDIT_STATUS_TRANSITIONS[status][to].length === 0)
}

/** 某个入口类别当前还能做哪些迁移（AD‑a 队列 / 详情页按钮组的唯一依据）。 */
export function allowedNextStatuses(from: AuditStatus, actor: AuditActor): AuditStatus[] {
  return AUDIT_STATUSES.filter((to) => transitionAuditStatus(from, to, actor).ok)
}

/** 本文件新增的错误码（与 `MARKET_ERROR_CODES` 同一口径：域码在域内登记一处）。 */
export const STATE_MACHINE_ERROR_CODES = {
  /** 版本行不存在（404）。 */
  versionNotFound: 'version_not_found',
  /** 表里没有这条边，或 `from === to`（409，api.md M‑c 的「非法迁移 ⇒ 409」）。 */
  invalidTransition: 'invalid_status_transition',
  /** 边存在但入口类别没被授予（403）。 */
  transitionForbidden: 'transition_forbidden',
  /** 条件更新 0 行：状态已被别的请求改走（409，并发 / 重复点击）。 */
  statusConflict: 'status_conflict',
  /** `to === 'rejected'` 但没给理由（422，api.md AD‑c「reject 时 reason 必填」）。 */
  rejectReasonRequired: 'reject_reason_required',
} as const

export type StateMachineErrorCode =
  (typeof STATE_MACHINE_ERROR_CODES)[keyof typeof STATE_MACHINE_ERROR_CODES]

/**
 * 迁移审计的动作名（`audit_logs.action`）。
 *
 * 这是**写审计的接缝**：本文件只经 `writeAudit()`（`domains/auth/audit.ts`，只增不改）落一行
 * `target_type='plugin_version'` 的审计，`metadata` 里带 `{from, to, actorKind, rejectReason?}`。
 * ADM‑5 建立 `domains/audit/index.ts` 后，审核面的两次决策可以传 `auditAction:'review.approve'`
 * 覆盖默认值（`options.auditAction`），**不需要**改本文件，更不允许在别处另写一条 UPDATE。
 */
export const VERSION_TRANSITION_AUDIT_ACTION = 'market.version_status_changed'

/** 本文件只要求「能读、能条件更新、能写审计」——`db` 与事务 `tx` 都满足。 */
export type TransitionWriter = Pick<CorumCloudDb, 'select' | 'update' | 'insert'>

/**
 * drizzle 的事务入口。
 *
 * 单独声明而不复用 `CorumCloudDb['transaction']`：`db.transaction()` 的入参类型是
 * `PgTransaction`，`tx.transaction()`（SAVEPOINT）的入参类型是 `PostgresJsTransaction`，
 * 两者名义类型不同但**结构上都能提供同一个 `TransitionWriter` 能力**。这里按能力声明，
 * 于是「传 db」与「传 tx」都是同一条代码路径。
 */
interface TransactionCapable {
  readonly transaction?: (
    run: (tx: TransitionWriter) => Promise<VersionTransitionResult>,
  ) => Promise<VersionTransitionResult>
}

/** 迁移的附加载荷（都是「写不写审计」「驳回写什么理由」这一类）。 */
export interface VersionTransitionOptions {
  /**
   * 驳回理由。`to === 'rejected'` 时**必填**（api.md AD‑c：「reject 时 `reason` 必填」），
   * 落 `plugin_versions.reject_reason`，并进审计 `metadata`；其余迁移忽略。
   */
  readonly rejectReason?: string | null | undefined
  /** 触发者 IP 的 HMAC（`audit_logs.ip_hash`）；本模块不碰明文 IP，路由层算好传进来。 */
  readonly ipHash?: Buffer | null | undefined
  /** 覆盖审计动作名（默认 `market.version_status_changed`，见上）。 */
  readonly auditAction?: string | undefined
}

/** 一次成功迁移的结果（调用方据此刷新响应体与插件级冗余列）。 */
export interface VersionTransitionResult {
  readonly versionId: string
  readonly pluginId: string
  readonly from: AuditStatus
  /** 迁移后的状态（与库里的值同源，不是回显入参）。 */
  readonly to: AuditStatus
}

/**
 * 唯一的审计状态写入口。
 *
 * 顺序（**每一道闸门都在写之前**，所以非法迁移一行都不落）：
 *   ① 读版本行（不存在 ⇒ `404 version_not_found`）；
 *   ② `transitionAuditStatus()`（表里没边 ⇒ `409`；入口类别没授予 ⇒ `403`）；
 *   ③ `to === 'rejected'` 且没给理由 ⇒ `422`（先于任何写入）；
 *   ④ 条件更新 `WHERE id AND audit_status = <读到的 from>`：0 行 ⇒ `409 status_conflict`；
 *   ⑤ 同事务写 `audit_logs`。
 *
 * `db` 与事务 `tx` 都能传：传 `db` 时本函数自己开事务；传 `tx`（调用方已在事务里，例如 AD‑c
 * 要同时回填 `plugins.latest_approved_version`）时走 drizzle 的 SAVEPOINT —— 两种情况
 * 「状态列 + 审计行」都是原子的。
 *
 * `now` 由调用方注入（不读系统时钟）：`submitted_at` / `reviewed_at` 的断言必须能钉死。
 */
export async function applyVersionTransition(
  db: TransitionWriter,
  versionId: string,
  to: AuditStatus,
  actor: AuditActor,
  now: Date = new Date(),
  options: VersionTransitionOptions = {},
): Promise<VersionTransitionResult> {
  const transactional = (db as TransactionCapable).transaction
  if (typeof transactional === 'function') {
    return transactional.call(db, (tx) =>
      runVersionTransition(tx, versionId, to, actor, now, options),
    )
  }
  return runVersionTransition(db, versionId, to, actor, now, options)
}

/** `applyVersionTransition` 的事务体（**不自己开事务**，见上）。 */
async function runVersionTransition(
  writer: TransitionWriter,
  versionId: string,
  to: AuditStatus,
  actor: AuditActor,
  now: Date,
  options: VersionTransitionOptions,
): Promise<VersionTransitionResult> {
  const rows = await writer
    .select({
      id: pluginVersions.id,
      pluginId: pluginVersions.pluginId,
      auditStatus: pluginVersions.auditStatus,
    })
    .from(pluginVersions)
    .where(eq(pluginVersions.id, versionId))
    .limit(1)
  const current = rows[0]
  if (current === undefined) {
    throw createApiError(404, STATE_MACHINE_ERROR_CODES.versionNotFound, '版本不存在', { versionId })
  }

  const from = current.auditStatus
  const check = transitionAuditStatus(from, to, actor)
  if (!check.ok) throw transitionRejection(check.reason, from, to, actor)

  // ③ 驳回理由先于任何写入校验（422 也是一条「零写入」的路径）
  const rejectReason = to === 'rejected' ? (options.rejectReason?.trim() ?? '') : ''
  if (to === 'rejected' && rejectReason === '') {
    throw createApiError(
      422,
      STATE_MACHINE_ERROR_CODES.rejectReasonRequired,
      '驳回必须给出理由（AD-c：reject 时 reason 必填）',
      { field: 'reason', from, to },
    )
  }

  // ④ CAS：`audit_status = from` 是并发判据（0 行 ⇒ 状态已被别人改走）
  const updated = await writer
    .update(pluginVersions)
    .set(transitionColumns(from, to, actor, now, rejectReason))
    .where(and(eq(pluginVersions.id, versionId), eq(pluginVersions.auditStatus, from)))
    .returning({ id: pluginVersions.id })
  if (updated.length === 0) {
    throw createApiError(
      409,
      STATE_MACHINE_ERROR_CODES.statusConflict,
      '版本状态已被其它请求修改，请刷新后重试',
      { versionId, from, to, reason: 'status_conflict' },
    )
  }

  // ⑤ 审计与状态同事务（`writeAudit` 只 insert，不改不删）
  const metadata: Record<string, unknown> = {
    from,
    to,
    actorKind: actor.kind,
    pluginId: current.pluginId,
  }
  if (to === 'rejected') metadata['rejectReason'] = rejectReason
  await writeAudit(writer, {
    action: options.auditAction ?? VERSION_TRANSITION_AUDIT_ACTION,
    actorUserId: actor.userId ?? null,
    targetType: 'plugin_version',
    targetId: versionId,
    ipHash: options.ipHash ?? null,
    metadata,
  })

  return { versionId, pluginId: current.pluginId, from, to }
}

/**
 * 每个目标状态要连带改哪些列。
 *
 * 只碰与该状态语义相关的列，其余保持原值（`submitted_at` 是提交历史、`reviewed_at` 是审核历史，
 * 迁移时不该被抹掉 —— 抹掉就没有「等了多久 / 谁审的」可查了）。
 */
function transitionColumns(
  from: AuditStatus,
  to: AuditStatus,
  actor: AuditActor,
  now: Date,
  rejectReason: string,
): {
  auditStatus: AuditStatus
  submittedAt?: Date | null
  reviewedAt?: Date
  reviewerId?: string | null
  rejectReason?: string | null
} {
  const set: {
    auditStatus: AuditStatus
    submittedAt?: Date | null
    reviewedAt?: Date
    reviewerId?: string | null
    rejectReason?: string | null
  } = { auditStatus: to }

  switch (to) {
    case 'submitted':
      // 进队列的时刻（AD‑a 的「等待时长」= now − submitted_at）
      set.submittedAt = now
      // 清掉可能残留的驳回理由（不是本状态的可信内容）
      set.rejectReason = null
      break
    case 'approved':
      set.reviewedAt = now
      set.reviewerId = actor.userId ?? null
      set.rejectReason = null
      break
    case 'rejected':
      set.reviewedAt = now
      set.reviewerId = actor.userId ?? null
      set.rejectReason = rejectReason
      break
    default:
      // `reviewing`（领单）/ `yanked`（下架）：只动状态，不伪造审核时间与审核人。
      // `from` 只用于注释里的语义说明，不参与列计算（审计里已记 from）。
      void from
      break
  }
  return set
}

/** 迁移被拒 ⇒ 抛 `ApiError`（状态码按拒绝原因分类，见 `STATE_MACHINE_ERROR_CODES`）。 */
function transitionRejection(
  reason: AuditTransitionRejection,
  from: string,
  to: string,
  actor: AuditActor,
): Error {
  const details = { from, to, actorKind: actor.kind, reason }
  switch (reason) {
    case 'unknown_status':
      return createApiError(
        400,
        ERROR_CODES.badRequest,
        `未知的审核状态：${from} → ${to}`,
        details,
      )
    case 'unknown_actor':
      return createApiError(
        400,
        ERROR_CODES.badRequest,
        `未知的迁移发起者类别：${String(actor.kind)}`,
        details,
      )
    case 'actor_not_allowed':
      return createApiError(
        403,
        STATE_MACHINE_ERROR_CODES.transitionForbidden,
        `当前入口（${actor.kind}）不允许执行该状态迁移：${from} → ${to}`,
        details,
      )
    case 'not_allowed':
    case 'same_status':
      return createApiError(
        409,
        STATE_MACHINE_ERROR_CODES.invalidTransition,
        `非法状态迁移：${from} → ${to}`,
        details,
      )
    default:
      return apiErrors.internal(new Error(`未处理的迁移拒绝原因：${String(reason)}`))
  }
}