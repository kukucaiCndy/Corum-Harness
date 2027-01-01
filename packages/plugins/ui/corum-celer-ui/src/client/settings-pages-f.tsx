/**
 * 设置中心 · **F 组 记忆**（`设置中心.pen` v4 `r922IT`：S1 全局设置 / S2 智能体记忆 /
 * S4 项目经验 + 2 个二级空间页）。
 *
 * **逐值取自 MCP `execute` 读到的叶子节点**：
 * - D 组密度（`data-density=d`）：header 15/700 · pad 0/16/0/24；
 * - 记忆页 body padding 12 · gap 10；卡片 **padding 8 · gap 4**；行 **padding 2/0**（无下边框）；
 *   标签 **13/600** · 说明 **11**；select 180 宽（`$k:Bf3cS` select-field，padding 7/10，fs 16 →
 *   我们按 D 组尺度取 180×32 fs14）；按钮 padding 4/11 · fs 11/600 `$label-dimmed`
 *
 * ## 数据面现状（2026-12 调研）
 * - **S1 全局设置**：`corum-memory-settings` ns 在册可读写；但 celer 下 `corum-memory`
 *   服务缺席 ⇒ 参数可存不生效，顶部常驻事实说明。
 * - **S2 智能体记忆**：2026-12-25 实测 `corumAgent/listProfiles`（40 preset，带
 *   `memoryEnabled`）与 `memory/listFacts` 在 celer 下**都可达** ⇒ 本页改列真数据
 *   （每行一个开了记忆的 Agent；条数那一列仍缺按 Agent 的汇总，留 `—` 不编数字）。
 * - **S4 项目经验**：与 2026-09-22「移除项目记忆」裁决冲突 ⇒ 页内事实陈述。
 *
 * ## `corum-memory-settings` 字段（schema 真源 `settings-registrar.ts:81-112`）
 * 设计稿「注入条数上限」schema 无此字段 ⇒ 不渲染假 select。
 *
 * @module @corum/corum-celer-ui/client/settings-pages-f
 */
import { useCallback, useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import { ChevronRight } from 'lucide-react'
import { Card, EmptyNote, ErrorLine, FootNote, Sec } from './settings-controls.tsx'
import { useAsyncAction, useNamespace } from './settings-hooks.ts'
import type { ProjectOption } from './settings-face.ts'
import type { SettingsPageProps } from './SettingsCenter.tsx'
import css from './SettingsCenter.module.css'

/** 记忆全局设置 ns（= 注册行 id）。 */
const MEMORY_NS = 'corum-memory-settings'

/** 存续期档位。 */
const RETENTION_OPTIONS = [
  { id: 'temporary', label: '临时（2 天）' },
  { id: 'short', label: '短期（3 个月）' },
  { id: 'long', label: '长期（1 年）' },
  { id: 'permanent', label: '永久' },
] as const

/** 读取升级阈值。 */
const READ_PROMOTE_OPTIONS = [3, 5, 10].map(n => ({ id: String(n), label: `${String(n)} 次` }))

/** 衰减强度。 */
const DECAY_OPTIONS = [
  { id: 'fast', label: '快（近的优先）' },
  { id: 'standard', label: '标准' },
  { id: 'slow', label: '慢（重要的优先）' },
] as const

/** 注入时机。 */
const INJECTION_MODE_OPTIONS = [
  { id: 'session-start', label: '每次会话开始' },
  { id: 'recall', label: '按相关性检索' },
  { id: 'never', label: '不注入' },
] as const

/** 注入预算。 */
const INJECTION_BUDGET_OPTIONS = [100, 500, 1000, 2000].map(n => ({ id: String(n), label: String(n) }))

/** 容量上限（`null` = 不限）。 */
const CAPACITY_OPTIONS = [
  { id: 'none', label: '不限' },
  { id: '100', label: '100 条' },
  { id: '500', label: '500 条' },
  { id: '1000', label: '1,000 条' },
]

/** 超限策略。 */
const OVERFLOW_OPTIONS = [
  { id: 'oldest', label: '最旧' },
  { id: 'least-used', label: '最少使用' },
  { id: 'stop', label: '停止沉淀' },
] as const

/** 恢复默认要清空覆盖的键。 */
const MANAGED_KEYS = [
  'enabled', 'defaultRetention', 'readPromoteThreshold', 'decayStrength',
  'capacity', 'overflowPolicy', 'autoCleanExpired', 'autoDistillOnCompress',
  'injectionMode', 'injectionBudget',
  'autoWriterEnabled', 'autoWriterNotify',
] as const

/** 一行记忆设置（标签 13/600 · 说明 11 · 右侧控件；设计稿 row-xxx：padding 2/0）。 */
function MemRow({
  label, desc, hint, children, readonly,
}: {
  label: string
  desc: string
  hint?: string
  children?: ReactElement | null
  readonly?: boolean
}): ReactElement {
  return (
    <div className={css.memRow}>
      <div className={css.memMeta}>
        <span className={css.memLabel} style={readonly === true ? { fontWeight: 400 } : undefined}>{label}</span>
        <span className={css.memDesc}>{desc}</span>
      </div>
      {children ?? (hint !== undefined ? <span className={css.memHint}>{hint}</span> : null)}
    </div>
  )
}

/** 记忆页的下拉（180 宽，设计稿 select-field）。 */
function MemSelect({
  ariaLabel, value, options, disabled, onChange,
}: {
  ariaLabel: string
  value: string
  options: readonly { id: string; label: string }[]
  disabled?: boolean
  onChange: (id: string) => void
}): ReactElement {
  return (
    <select
      className={css.memSelect}
      aria-label={ariaLabel}
      value={value}
      disabled={disabled === true}
      onChange={(e) => { onChange(e.target.value) }}
    >
      {options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
      {!options.some(o => o.id === value) && <option value={value}>{value}</option>}
    </select>
  )
}

/**
 * 记忆 · 全局设置（设计稿 `hibFe`，5 分类 13 行）。
 *
 * 写 `corum-memory-settings` ns；celer 下服务缺席 ⇒ 参数可存不生效，顶部常驻说明。
 * @param props.face - 数据面。
 * @returns 页面。
 */
export function MemorySettingsPage({ face }: SettingsPageProps): ReactElement {
  const ns = useNamespace(face, MEMORY_NS)
  const [error, setError] = useState<string | null>(null)
  const { running, message, run } = useAsyncAction()

  const v = ns.value
  const busy = running || !ns.ready
  /** 记忆底座是否在本次 boot 里挂着（undefined = 读不到 ⇒ 保守按「已加载」不说假话）。 */
  const memoryLoaded = face.hasPlugin === undefined ? true : face.hasPlugin('@corum/corum-memory')

  const write = useCallback(async (field: string, value: unknown) => {
    setError(null)
    if (face.mutate === undefined) { setError('设置写面不可用'); return }
    try {
      const ops = value === undefined
        ? [{ op: 'unset' as const, path: [field] }]
        : [{ op: 'set' as const, path: [field], value }]
      const res = await face.mutate(MEMORY_NS, ops, ns.revision)
      if (!res.ok) setError(res.error?.message ?? '写入失败')
      else if (res.value !== undefined) face.describe?.acceptView(res.value)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [face, ns.revision])

  const capacity = v.capacity === null || v.capacity === undefined ? 'none' : String(v.capacity)

  return (
    <>
      {error !== null && <ErrorLine>{error}</ErrorLine>}
      {message !== null && <FootNote>{message}</FootNote>}
      {/* 记忆底座是否加载按 boot 实况判（`hasPlugin`）：加载了就别再挂「参数不生效」的
          常驻说明（2026-12-25 实测 celer 下 `@corum/corum-memory` 在册、
          `memory/listFacts` 200 ⇒ 参数即时生效）。 */}
      <FootNote>
        {memoryLoaded
          ? '记忆底座（corum-memory）已在本组合加载：这些参数即时生效。'
          : '记忆服务在当前组合未加载：参数可保存，但保存后在本组合不生效；切回编码（IDE）组合后生效。'}
      </FootNote>
      <Sec title="记忆机制">
        <Card pad="memory">
          <MemRow label="启用记忆" desc="总开关。关闭后不写入、不注入，但已有记忆保留（可在「记忆库」页修剪）">
            <button
              type="button"
              role="switch"
              className={css.switch}
              aria-checked={v.enabled !== false}
              aria-label="启用记忆"
              data-on={v.enabled !== false ? 'true' : 'false'}
              disabled={busy}
              onClick={() => { void write('enabled', v.enabled === false) }}
            >
              <span className={css.switchKnob} />
            </button>
          </MemRow>
          <MemRow label="存储" desc="单域单表（facts），复用官方存储层；每条记忆都有归属（Agent / 项目）与两个正交时间（断言窗口 / 存续期）。" hint="事实级存储 · corum_memory" />
          <MemRow label="已到期记忆" desc="存续期耗尽 = 真正遗忘。开启下方「自动清理」后写入时顺手删；此处可手动立即清理。">
            <button
              type="button"
              className={css.memBtn}
              disabled={busy}
              onClick={() => {
                void run(async () => {
                  if (face.rpc === undefined) throw new Error('记忆服务在当前组合未加载')
                  const n = await face.rpc<number>('memory', 'cleanExpired', {})
                  return `已清理 ${String(n)} 条`
                })
              }}
            >
              立即清理
            </button>
          </MemRow>
        </Card>
      </Sec>
      <Sec title="沉淀与存续">
        <Card pad="memory">
          <MemRow label="存续期默认档" desc="新记忆未显式声明存续期时用哪一档（临时 2 天 / 短期 3 个月 / 长期 1 年 / 永久）">
            <MemSelect
              ariaLabel="存续期默认档"
              value={String(v.defaultRetention ?? 'temporary')}
              options={RETENTION_OPTIONS}
              disabled={busy}
              onChange={(id) => { void write('defaultRetention', id) }}
            />
          </MemRow>
          <MemRow label="读取升级阈值" desc="一条记忆被读取命中多少次后自动升级为长期（越小越容易记住，噪音也越多）">
            <MemSelect
              ariaLabel="读取升级阈值"
              value={String(v.readPromoteThreshold ?? 5)}
              options={READ_PROMOTE_OPTIONS}
              disabled={busy}
              onChange={(id) => { void write('readPromoteThreshold', Number(id)) }}
            />
          </MemRow>
          <MemRow label="衰减强度" desc="记忆强度随时间衰减的快慢，影响检索排序：偏「近的优先」或「重要的优先」">
            <MemSelect
              ariaLabel="衰减强度"
              value={String(v.decayStrength ?? 'standard')}
              options={DECAY_OPTIONS}
              disabled={busy}
              onChange={(id) => { void write('decayStrength', id) }}
            />
          </MemRow>
        </Card>
      </Sec>
      <Sec title="注入策略">
        <Card pad="memory">
          <MemRow label="记忆注入" desc="控制每次对话前将多少条相关记忆注入系统提示词的「工作经验」段。" readonly />
          <MemRow label="注入时机" desc="何时把记忆放进上下文：每次会话开始 / 按相关性检索 / 不注入">
            <MemSelect
              ariaLabel="注入时机"
              value={String(v.injectionMode ?? 'session-start')}
              options={INJECTION_MODE_OPTIONS}
              disabled={busy}
              onChange={(id) => { void write('injectionMode', id) }}
            />
          </MemRow>
          <MemRow label="注入预算" desc="注入内容的最大字符数（超出即截断）">
            <MemSelect
              ariaLabel="注入预算"
              value={String(v.injectionBudget ?? 500)}
              options={INJECTION_BUDGET_OPTIONS}
              disabled={busy}
              onChange={(id) => { void write('injectionBudget', Number(id)) }}
            />
          </MemRow>
          <MemRow label="注入位置" desc="落在系统提示词的「工作经验」段（Agent 记忆 + 当前项目经验）；当前为只读事实" readonly />
        </Card>
      </Sec>
      <Sec title="容量与清理">
        <Card pad="memory">
          <MemRow label="容量上限" desc="库里最多保留多少条事实。默认「不限」——不主动丢用户的记忆。">
            <MemSelect
              ariaLabel="容量上限"
              value={capacity}
              options={CAPACITY_OPTIONS}
              disabled={busy}
              onChange={(id) => { void write('capacity', id === 'none' ? null : Number(id)) }}
            />
          </MemRow>
          <MemRow label="超限策略" desc="库超过容量上限时淘汰谁：最旧 / 最少使用 / 停止沉淀">
            <MemSelect
              ariaLabel="超限策略"
              value={String(v.overflowPolicy ?? 'oldest')}
              options={OVERFLOW_OPTIONS}
              disabled={busy || capacity === 'none'}
              onChange={(id) => { void write('overflowPolicy', id) }}
            />
          </MemRow>
          <MemRow label="自动清理已到期" desc="写入时顺手清掉已过存续期（expiresAt）的记忆；删除记录保留在审计日志">
            <button
              type="button"
              role="switch"
              className={css.switch}
              aria-checked={v.autoCleanExpired === true}
              aria-label="自动清理已到期"
              data-on={v.autoCleanExpired === true ? 'true' : 'false'}
              disabled={busy}
              onClick={() => { void write('autoCleanExpired', v.autoCleanExpired !== true) }}
            >
              <span className={css.switchKnob} />
            </button>
          </MemRow>
        </Card>
      </Sec>
      <Sec title="维护">
        <Card pad="memory">
          <MemRow label="恢复默认参数" desc="清空本页全部覆盖值（临时 / 5 次 / 标准 / 不限 / 最少使用 / 不自动清理），不碰任何记忆数据。">
            <button
              type="button"
              className={css.memBtn}
              disabled={busy}
              onClick={() => {
                void run(async () => {
                  if (face.mutate === undefined) throw new Error('设置写面不可用')
                  const res = await face.mutate(
                    MEMORY_NS,
                    MANAGED_KEYS.map(k => ({ op: 'unset' as const, path: [k] })),
                    ns.revision,
                  )
                  if (!res.ok) throw new Error(res.error?.message ?? '恢复失败')
                  if (res.value !== undefined) face.describe?.acceptView(res.value)
                  return '已恢复默认参数'
                })
              }}
            >
              恢复默认
            </button>
          </MemRow>
          <MemRow label="发起做梦" desc="深度整理全部记忆：合并零散事实、临时→长期跃迁、确认无用则清扫">
            <button type="button" className={css.memBtn} disabled>发起做梦</button>
          </MemRow>
        </Card>
      </Sec>
    </>
  )
}

/* ── S2 智能体记忆 / S4 项目经验（真实列表 + 空间页入口）────────── */

/** 记忆列表行（S2/S4 共用；行尾带 chevron ⇒ 点进二级空间页）。 */
interface MemListRow {
  readonly key: string
  readonly initials: string
  readonly name: string
  readonly role: string
  readonly n: string
  readonly note: string
}

/** 名称首字母缩写（头像用的 1-2 个大写字母）。 */
function initialsOf(name: string): string {
  const latin = name.replace(/[^A-Za-z]/g, '')
  if (latin.length >= 2) return latin.slice(0, 2).toUpperCase()
  return name.slice(0, 2).toUpperCase()
}

/** 汇总卡（hint + 三个统计；拿不到的数字留 `—`）。 */
function MemSumCard({ hint, stats }: {
  hint: string
  stats: readonly { readonly v: string; readonly k: string }[]
}): ReactElement {
  return (
    <Card>
      <span className={css.memHint} style={{ lineHeight: 1.35 }}>{hint}</span>
      <div className={css.memSumRow}>
        {stats.map(s => (
          <span key={s.k} className={css.memStat}>
            <span className={css.memStatV}>{s.v}</span>
            <span className={css.memStatK}>{s.k}</span>
          </span>
        ))}
      </div>
    </Card>
  )
}

/** 列表卡（真实行；行尾 chevron 表示可进入二级空间页）。 */
function MemRowsCard({ rows, onOpen }: {
  rows: readonly MemListRow[]
  onOpen?: ((row: MemListRow) => void) | undefined
}): ReactElement {
  return (
    <Card>
      {rows.map(r => (
        <button
          key={r.key}
          type="button"
          className={css.memListRow}
          disabled={onOpen === undefined}
          onClick={() => { onOpen?.(r) }}
        >
          <span className={css.avatar} data-size="sm">{r.initials}</span>
          <span className={css.memListMeta}>
            <span className={css.memListNl}>
              <span className={css.memListName}>{r.name}</span>
            </span>
            <span className={css.memListRole}>{r.role}</span>
          </span>
          <span className={css.memListStat}>
            <span className={css.memListN}>{r.n}</span>
            <span className={css.memListNote}>{r.note}</span>
          </span>
          <ChevronRight size={16} strokeWidth={2} className={css.memListChev} aria-hidden />
        </button>
      ))}
    </Card>
  )
}

/**
 * 记忆 · 智能体记忆（设计稿 `uxcrL` / `K3x6l`）。
 *
 * 数据面：`corumAgent/listProfiles` 在 celer 下**可达**（2026-12-25 实测：返回 40 个
 * preset，每行带 `memoryEnabled`；`memory/listFacts` 也 200）。本页据此列出
 * 「开启了记忆的 Agent」——**每行都是真数据**（昵称 / 职责）。行尾 chevron 打开
 * S3「记忆空间」二级页（`onOpenMemorySpace`）。
 * 每 Agent 的记忆条数设计稿有（「42 条」），但 `listFacts` 不按 Agent 汇总 ⇒ 该列
 * 留 `—`，不编数字。
 *
 * @param props - 设置页外壳（用其 `rpc`）。
 * @returns 页面。
 */
export function MemoryAgentsPage({ face, onOpenMemorySpace }: SettingsPageProps): ReactElement {
  const [rows, setRows] = useState<readonly MemListRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    const load = async (): Promise<void> => {
      try {
        if (face.rpc === undefined) throw new Error('宿主 RPC 不可用')
        const res = await face.rpc<{ profiles?: readonly { id: string; nickname?: string; title?: string; memoryEnabled?: boolean }[] }>(
          'corumAgent', 'listProfiles', {},
        )
        if (!alive) return
        const enabled = (res?.profiles ?? []).filter(p => p.memoryEnabled === true)
        setRows(enabled.map((p) => {
          const name = p.nickname ?? p.id
          return {
            key: p.id,
            initials: initialsOf(name),
            name,
            role: p.title !== undefined && p.title !== '' ? p.title : '已开启记忆',
            n: '—',
            note: '记忆已开',
          }
        }))
        setError(null)
      } catch (cause) {
        if (!alive) return
        setError(cause instanceof Error ? cause.message : String(cause))
        setRows(null)
      }
    }
    void load()
    return () => { alive = false }
  }, [face])

  return (
    <>
      <Sec title="开启了记忆的 Agent">
        <MemSumCard
          hint="每个 Agent 有自己的记忆空间（跨会话、跨项目的方法论）。项目内的经验去「项目经验」看。"
          stats={[
            { v: rows === null ? '—' : String(rows.length), k: '已开记忆' },
            { v: '—', k: '有记忆的' },
            { v: '—', k: '记忆总条数' },
          ]}
        />
      </Sec>
      <Sec title="Agent 列表">
        {error !== null
          ? <Card><ErrorLine>{`记忆列表读取失败：${error}`}</ErrorLine></Card>
          : rows === null
            ? <Card><EmptyNote>加载中…</EmptyNote></Card>
            : rows.length === 0
              ? <Card><EmptyNote>没有开启记忆的 Agent——到「Agent 预设」里给某个 Agent 打开记忆。</EmptyNote></Card>
              : (
                <MemRowsCard
                  rows={rows}
                  onOpen={(row) => { onOpenMemorySpace?.({ agentId: row.key, agentName: row.name }) }}
                />
              )}
      </Sec>
      <FootNote>记忆维度只归属 Agent：在编码（IDE）组合中可查看每个 Agent 的已沉淀记忆。</FootNote>
    </>
  )
}

/**
 * 记忆 · 项目经验（设计稿 `IkDjp` / `eDzI4`）。
 *
 * 与 2026-09-22「移除项目记忆」裁决一致：项目维度已从记忆后端移除（经验归属
 * Agent）。本页的「有经验的项目」列表改用 `workspaces` 的真实工作区名（`face.projects`）
 * 作为项目来源；行尾 chevron 打开 S5「项目经验空间」二级页（空态表格 + 事实说明）。
 *
 * @param props - 设置页外壳（用其 `projects` 只读面）。
 * @returns 页面。
 */
export function MemoryProjectPage({ face, onOpenProjectExperience }: SettingsPageProps): ReactElement {
  const [projects, setProjects] = useState<readonly ProjectOption[] | null>(
    face.projects === undefined ? [] : null,
  )

  useEffect(() => {
    if (face.projects === undefined) {
      setProjects([])
      return
    }
    const read = (): void => { setProjects(face.projects?.list() ?? []) }
    read()
    const off = face.projects.subscribe(read)
    return off
  }, [face])

  const rows: readonly MemListRow[] = (projects ?? []).map(p => ({
    key: p.id,
    initials: initialsOf(p.name),
    name: p.name,
    role: p.path !== '' ? p.path : '工作区项目',
    n: '—',
    note: '暂无项目经验',
  }))

  return (
    <>
      <Sec title="有经验的项目">
        <MemSumCard
          hint="每个项目有自己的经验空间（项目内所有 Agent 共享、跨会话、跨成员）。点进去可以按来源 Agent 查看，并对单条做修剪或改档。"
          stats={[
            { v: projects === null ? '—' : String(projects.length), k: '项目数' },
            { v: '—', k: '有经验的' },
            { v: '—', k: '经验总条数' },
          ]}
        />
      </Sec>
      <Sec title="项目列表">
        {face.projects === undefined
          ? <Card><EmptyNote>工作区列表不可用：项目维度已移除，经验归属 Agent 记忆。</EmptyNote></Card>
          : projects === null
            ? <Card><EmptyNote>加载中…</EmptyNote></Card>
            : rows.length === 0
              ? <Card><EmptyNote>暂无项目（还没有工作区）。</EmptyNote></Card>
              : (
                <MemRowsCard
                  rows={rows}
                  onOpen={(row) => { onOpenProjectExperience?.({ projectName: row.name }) }}
                />
              )}
      </Sec>
      <FootNote>项目维度已移除：经验归属 Agent 记忆（到「智能体记忆」查看）。</FootNote>
    </>
  )
}
