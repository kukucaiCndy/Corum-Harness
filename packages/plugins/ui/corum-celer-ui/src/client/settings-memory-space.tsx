/**
 * 设置中心 · **记忆二级空间页**（S3 / S5：`设置中心.pen` v4 `s8pr2V` / `f2ftDH`）。
 *
 * 两页都是**设置中心 content 区内的二级下钻页**（不是左 nav 第 20/21 项；左 nav 保持
 * 19 项）。结构照设计稿：header 56（标题 `记忆 · <主体> · <空间名>`）+ 3 张卡
 * （工具条 / 搜索筛选 / 表格），body pad 14 gap 12，卡片 pad `[6,16,10,16]`。
 *
 * ## 数据面口径（如实降级）
 * - **S3 智能体记忆空间**：走 `memory/listFacts`（`SettingsFace.memory.listFacts`，只读），
 *   按当前 Agent 的 `agentId` 过滤，渲染真实事实条目；服务缺席 / 接口失败 ⇒ 表头照设计 +
 *   一行「暂无记忆条目」占位（不编造假数据）。
 * - **S5 项目经验空间**：后端已移除项目维度（`projectId` 字段删除，经验归属 Agent），
 *   无项目级记忆数据源 ⇒ 空态表格 + 事实说明；仍保留完整工具条 / 搜索 / 筛选 UI。
 *
 * 搜索与筛选都在**前端对已拉取列表**生效（不发额外 RPC）。
 *
 * @module @corum/corum-celer-ui/client/settings-memory-space
 */
import { useEffect, useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import { ChevronLeft, Search } from 'lucide-react'
import type { MemoryFactView, MemoryRetention, SettingsFace } from './settings-face.ts'
import css from './SettingsCenter.module.css'

/** 存续期档位 → 设计稿「层」列文案。 */
const LAYER_LABEL: Record<MemoryRetention, string> = {
  temporary: '临时',
  short: '短期',
  long: '长期',
  permanent: '永久',
}

/** 档位 → 「层」列色调（设计稿：临时=tertiary、短期=warn、长期=success）。 */
function layerTone(layer: MemoryRetention): 'warn' | 'success' | 'dim' {
  if (layer === 'short') return 'warn'
  if (layer === 'long' || layer === 'permanent') return 'success'
  return 'dim'
}

/** 读记忆条目（优先 `face.memory`；退路走 `face.rpc` 同一 RPC）。 */
async function readFacts(face: SettingsFace, filter: { agentId?: string; source?: string }): Promise<readonly MemoryFactView[]> {
  if (face.memory !== undefined) return await face.memory.listFacts(filter)
  if (face.rpc !== undefined) {
    const rows = await face.rpc<readonly MemoryFactView[]>('memory', 'listFacts', { input: { ...filter } })
    return Array.isArray(rows) ? rows : []
  }
  throw new Error('记忆服务不可用')
}

/** 名称首字母缩写（头像 1-2 个大写字母）。 */
function initialsOf(name: string): string {
  const latin = name.replace(/[^A-Za-z]/g, '')
  if (latin.length >= 2) return latin.slice(0, 2).toUpperCase()
  const trimmed = name.trim()
  return trimmed === '' ? '—' : trimmed.slice(0, 2).toUpperCase()
}

/** 相对时间（设计稿「38 分钟前 / 1 天后 / 3 个月前」口径）。 */
function relativeTime(target: number, now: number): string {
  const diff = target - now
  const future = diff >= 0
  const abs = Math.abs(diff)
  const minute = 60_000
  const hour = 60 * minute
  const day = 24 * hour
  const month = 30 * day
  const year = 365 * day
  if (abs < minute) return future ? '即将' : '刚刚'
  if (abs < hour) return `${String(Math.round(abs / minute))} 分钟${future ? '后' : '前'}`
  if (abs < day) return `${String(Math.round(abs / hour))} 小时${future ? '后' : '前'}`
  if (abs < month) return `${String(Math.round(abs / day))} 天${future ? '后' : '前'}`
  if (abs < year) return `${String(Math.round(abs / month))} 个月${future ? '后' : '前'}`
  return `${String(Math.round(abs / year))} 年${future ? '后' : '前'}`
}

/** 到期列文案：permanent / expiresAt 缺失 → 「永久」。 */
function expiresText(row: MemoryFactView, now: number): string {
  if (row.expiresAt === null || row.expiresAt === undefined) return '永久'
  return relativeTime(row.expiresAt, now)
}

/** 工具条（back + 头像 + 名称/副标题 + spacer）。 */
function SpaceToolbar({
  backLabel, name, meta, onBack,
}: {
  backLabel: string
  name: string
  meta: string
  onBack: () => void
}): ReactElement {
  return (
    <div className={css.spaceCard}>
      <div className={css.spaceBar}>
        <button type="button" className={css.spaceBack} data-space-back="true" onClick={onBack}>
          <ChevronLeft size={13} strokeWidth={2} aria-hidden />
          <span>{backLabel}</span>
        </button>
        <span className={css.spaceAvatar} aria-hidden>{initialsOf(name)}</span>
        <span className={css.spaceTitleWrap}>
          <span className={css.spaceName}>{name}</span>
          <span className={css.spaceMeta}>{meta}</span>
        </span>
        <span className={css.spaceSpacer} />
      </div>
    </div>
  )
}

/** 搜索筛选行（搜索框 + 层筛选 + 第二维筛选）。 */
function SpaceFilterCard({
  placeholder, query, onQuery, layer, onLayer, second,
}: {
  placeholder: string
  query: string
  onQuery: (value: string) => void
  layer: 'all' | MemoryRetention
  onLayer: (value: 'all' | MemoryRetention) => void
  second: { value: string; options: readonly { id: string; label: string }[]; onChange: (value: string) => void }
}): ReactElement {
  return (
    <div className={css.spaceCard}>
      <div className={css.spaceSearchRow}>
        <label className={css.spaceSearchBox}>
          <Search size={13} strokeWidth={2} aria-hidden className={css.spaceSearchIcon} />
          <input
            className={css.spaceSearchInput}
            type="search"
            value={query}
            placeholder={placeholder}
            aria-label={placeholder}
            onChange={(e) => { onQuery(e.target.value) }}
          />
        </label>
        <select
          className={css.spaceSelect}
          data-width="96"
          aria-label="层筛选"
          value={layer}
          onChange={(e) => { onLayer(e.target.value as 'all' | MemoryRetention) }}
        >
          <option value="all">全部层</option>
          <option value="temporary">临时</option>
          <option value="short">短期</option>
          <option value="long">长期</option>
          <option value="permanent">永久</option>
        </select>
        <select
          className={css.spaceSelect}
          data-width="118"
          aria-label={second.options[0]?.label ?? '筛选'}
          value={second.value}
          onChange={(e) => { second.onChange(e.target.value) }}
        >
          {second.options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
        </select>
      </div>
    </div>
  )
}

/** 记忆表格行（S3 / S5 共用；最后一列由 kind 决定：使用 or 来源）。 */
function SpaceRow({
  row, kind, now,
}: {
  row: MemoryFactView
  kind: 'memory' | 'project'
  now: number
}): ReactElement {
  const layer = row.retention ?? 'temporary'
  const created = row.createdAt !== undefined ? relativeTime(row.createdAt, now) : '—'
  const sourceText = kind === 'memory'
    ? String(row.readCount ?? 0)
    : initialsOf(row.agentId !== undefined && row.agentId !== '' ? row.agentId : '—')
  return (
    <div className={css.spaceRow} data-space-row="true">
      <span className={css.spaceTdMem}>{row.fact}</span>
      <span className={css.spaceTd} data-col="layer">
        <span className={css.spaceLayer} data-tone={layerTone(layer)}>{LAYER_LABEL[layer]}</span>
      </span>
      <span className={css.spaceTd} data-col="importance" data-mono="true">{String(row.importance ?? 0)}</span>
      <span className={css.spaceTd} data-col={kind === 'memory' ? 'usage' : 'source'} data-mono={kind === 'memory' ? 'true' : undefined}>
        {sourceText}
      </span>
      <span className={css.spaceTd} data-col="created">{created}</span>
      <span className={css.spaceTd} data-col="expires">{expiresText(row, now)}</span>
    </div>
  )
}

/**
 * S3 智能体记忆空间（设计稿 `s8pr2V`）。
 * @param props.face - 设置数据面（只读 `memory/listFacts`）。
 * @param props.agentId - 当前 Agent 的 profile id（过滤记忆）。
 * @param props.agentName - 当前 Agent 展示名（标题「记忆 · <name> · 记忆空间」）。
 * @param props.onBack - 返回 S2 列表。
 * @returns 页面。
 */
export function MemorySpacePage({
  face, agentId, agentName, onBack,
}: {
  face: SettingsFace
  agentId: string
  agentName: string
  onBack: () => void
}): ReactElement {
  const [facts, setFacts] = useState<readonly MemoryFactView[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [layer, setLayer] = useState<'all' | MemoryRetention>('all')
  const [importance, setImportance] = useState<string>('all')
  const now = Date.now()

  useEffect(() => {
    let alive = true
    const load = async (): Promise<void> => {
      try {
        const rows = await readFacts(face, { agentId })
        if (!alive) return
        setFacts(rows)
        setError(null)
      } catch (cause) {
        if (!alive) return
        setError(cause instanceof Error ? cause.message : String(cause))
        setFacts([])
      }
    }
    void load()
    return () => { alive = false }
  }, [face, agentId])

  const layerCount = useMemo(() => {
    const set = new Set<MemoryRetention>()
    for (const row of facts ?? []) set.add(row.retention ?? 'temporary')
    return set.size
  }, [facts])

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase()
    return (facts ?? []).filter((row) => {
      if (layer !== 'all' && (row.retention ?? 'temporary') !== layer) return false
      const imp = row.importance ?? 0
      if (importance === 'high' && imp < 80) return false
      if (importance === 'mid' && (imp < 50 || imp >= 80)) return false
      if (importance === 'low' && imp >= 50) return false
      if (q !== '') {
        const hay = [row.fact, row.source ?? '', row.entity ?? '', row.relation ?? '', row.agentId ?? ''].join(' ').toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [facts, query, layer, importance])

  const meta = facts === null
    ? '加载中…'
    : error !== null
      ? '记忆列表读取失败'
      : `${String(facts.length)} 条记忆 · ${String(layerCount)} 层有内容`

  return (
    <div className={css.spaceRoot} data-memory-space="s3">
      <SpaceToolbar backLabel="智能体记忆" name={agentName} meta={meta} onBack={onBack} />
      <SpaceFilterCard
        placeholder="搜索记忆：事实文本 / 实体 / 来源…"
        query={query}
        onQuery={setQuery}
        layer={layer}
        onLayer={setLayer}
        second={{
          value: importance,
          options: [
            { id: 'all', label: '全部重要性' },
            { id: 'high', label: '高（≥ 80）' },
            { id: 'mid', label: '中（50–79）' },
            { id: 'low', label: '低（< 50）' },
          ],
          onChange: setImportance,
        }}
      />
      <div className={css.spaceCard}>
        <div className={css.spaceTableHead}>
          <span className={`${css.spaceTh} ${css.spaceThMem}`}>记忆</span>
          <span className={`${css.spaceTh} ${css.spaceColLayer}`}>层</span>
          <span className={`${css.spaceTh} ${css.spaceColImportance}`}>重要性</span>
          <span className={`${css.spaceTh} ${css.spaceColUsage}`}>使用</span>
          <span className={`${css.spaceTh} ${css.spaceColCreated}`}>创建</span>
          <span className={`${css.spaceTh} ${css.spaceColExpires}`}>到期</span>
        </div>
        <div className={css.spaceHeadDiv} />
        {rows.length === 0
          ? <div className={css.spaceEmptyRow}>暂无记忆条目</div>
          : rows.map((row, index) => (
            <FragmentRow key={row.id} row={row} kind="memory" now={now} last={index === rows.length - 1} />
          ))}
        {error !== null && <div className={css.spaceFoot}>{`记忆服务不可用：${error}`}</div>}
      </div>
    </div>
  )
}

/** 表格行 + 行间分隔线（除最后一行）。 */
function FragmentRow({
  row, kind, now, last,
}: {
  row: MemoryFactView
  kind: 'memory' | 'project'
  now: number
  last: boolean
}): ReactElement {
  return (
    <>
      <SpaceRow row={row} kind={kind} now={now} />
      {!last && <div className={css.spaceRowDiv} />}
    </>
  )
}

/**
 * S5 项目经验空间（设计稿 `f2ftDH`）。
 *
 * 项目维度已从记忆后端移除（经验归属 Agent）⇒ 无项目级数据源，按设计稿表头 +
 * 「暂无记忆条目」空态渲染；搜索 / 筛选 UI 完整保留（对已拉取列表为空）。
 * @param props.face - 设置数据面（本页当前无可用项目级读面）。
 * @param props.projectName - 当前项目名（标题「记忆 · <projectName> · 项目经验」）。
 * @param props.onBack - 返回 S4 列表。
 * @returns 页面。
 */
export function ProjectExperiencePage({
  projectName, onBack,
}: {
  face: SettingsFace
  projectName: string
  onBack: () => void
}): ReactElement {
  const [query, setQuery] = useState('')
  const [layer, setLayer] = useState<'all' | MemoryRetention>('all')
  const [source, setSource] = useState('all')
  const now = Date.now()
  const facts: readonly MemoryFactView[] = []
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase()
    return facts.filter((row) => {
      if (layer !== 'all' && (row.retention ?? 'temporary') !== layer) return false
      if (source !== 'all' && (row.agentId ?? '') !== source) return false
      if (q !== '' && !row.fact.toLowerCase().includes(q)) return false
      return true
    })
  }, [facts, query, layer, source])

  return (
    <div className={css.spaceRoot} data-memory-space="s5">
      <SpaceToolbar backLabel="项目经验" name={projectName} meta="0 条经验 · 0 层有内容" onBack={onBack} />
      <SpaceFilterCard
        placeholder="搜索项目经验：经验文本 / 来源 Agent / 证据…"
        query={query}
        onQuery={setQuery}
        layer={layer}
        onLayer={setLayer}
        second={{
          value: source,
          options: [{ id: 'all', label: '全部来源 Agent' }],
          onChange: setSource,
        }}
      />
      <div className={css.spaceCard}>
        <div className={css.spaceTableHead}>
          <span className={`${css.spaceTh} ${css.spaceThMem}`}>记忆</span>
          <span className={`${css.spaceTh} ${css.spaceColLayer}`}>层</span>
          <span className={`${css.spaceTh} ${css.spaceColImportance}`}>重要性</span>
          <span className={`${css.spaceTh} ${css.spaceColSource}`}>来源</span>
          <span className={`${css.spaceTh} ${css.spaceColCreated}`}>创建</span>
          <span className={`${css.spaceTh} ${css.spaceColExpires}`}>到期</span>
        </div>
        <div className={css.spaceHeadDiv} />
        {rows.length === 0
          ? <div className={css.spaceEmptyRow}>暂无记忆条目</div>
          : rows.map((row, index) => (
            <FragmentRow key={row.id} row={row} kind="project" now={now} last={index === rows.length - 1} />
          ))}
        <div className={css.spaceFoot}>项目维度已移除：经验归属 Agent 记忆，本空间暂无项目级数据源。</div>
      </div>
    </div>
  )
}
