/**
 * S12「变更图谱」视图（`编辑器.pen` `Wxgy4` → `Frmwy`，2026-12-31 稿面）。
 *
 * ## 结构（不是自由画布，是表格 —— 「图谱」只是第一列 54px 宽）
 *
 * - 826 全宽独占覆盖层（与 S8/S13/S14 同一套 `.graphView` 口径）；外层 `$glass-1`、vertical、clip。
 * - 头 `head · 36（变更图谱）`（`TIqoF`）：h36 · bottom 1px `$glass-border` · gap 8 · pad[0,12]：
 *   `arrow-left` 返回源代码管理 26×26（14×14）；标题「变更图谱」Inter 12.5/600 `$label-primary`；
 *   分支 chip `wT2OW` h24 · 1px `$glass-border` · `$glass-2` · gap 5 · pad[0,8]
 *   （稿面 r999 → 本项目一律 r0）；`git-branch` 11 `$label-tertiary` + `main · N 条提交` Inter 11
 *   `$label-secondary`；右端刷新 / 更多 26×26（14×14）。
 * - filter-bar `C1KX9Z`：h32 · bottom 1px · gap 8 · pad[0,12]：搜索框（fill · h24 · 1px `$bg-deep`
 *   · gap 6 · pad[0,8] · `search` 11 + 占位 Inter 11 `$label-tertiary`）+ 三枚 chip（h24 · pad[0,8] ·
 *   Inter 10.5；当前项 `$accent-tint` / `$brand-accent` 600，其余 1px `$glass-border` / `$glass-2` /
 *   `$label-secondary`）+ 计数 `N / M` JetBrains Mono 10.5 `$label-tertiary`。
 * - table-head `KJk9r`：h36 · bottom 1px · `$glass-2` 底 · gap 8 · pad[0,12]；
 *   列宽：图谱 54 / 提交说明 fill / 时间 78 / 作者 78 / 提交 54 / act 22（Inter 11/600 `$label-tertiary`）。
 * - graph-body：每行 h40 · gap 8 · pad[0,12] · center；选中行 `$glass-3`（`WlmLH`）；
 *   提交说明 Inter 11.5 `$label-primary`；时间 / 作者 Inter 11 `$label-tertiary`；
 *   提交 JetBrains Mono 10.5 `$label-secondary`；合并提交前有 `chevron-right` 11；
 *   标签 chip h20 · pad[0,6] · JetBrains Mono 10（普通 `$glass-3` / `$label-tertiary`，警告档
 *   `#F0B25C1F` / `$state-warn`）。
 * - 图谱列 54px：节点普通 8×8（半径 4）、合并 9×9 描边 1.5（`#0E0E1C` 填充 + 泳道色描边）、
 *   线宽 2px；泳道色取稿面 `$file-img` / `$file-jsx` / `$file-violet`（+ 补充两色到 5 条）；
 *   **泳道间距按指挥口径 10px / 条（最多 5 条，超出压到最后一格）**；HEAD 节点用
 *   `$brand-accent` 强调（`.pen` 未画 HEAD 专用节点，取主题强调色）。
 * - detail `OGvwz`：h160 · top 1px `$glass-border` · `$glass-2` 底 · gap 10 · pad 12；
 *   标题 Inter 12.5/600 + 「引用到上下文」h28（1px `$brand-border-30` · `$accent-tint` · gap 6 ·
 *   pad[0,10] · `quote` 13 `$brand-accent` + Inter 11.5/600）；meta 两列（作者 / 时间 / 提交 / 父提交，
 *   键 Inter 10.5 `$label-tertiary` 宽 44，值 Inter 11.5 / Mono 11，copy 12）；文件列表（本阶段补的
 *   只读数据）；动作行 3 钮 h24（查看 diff / Cherry-pick / Revert，**本阶段禁用并说明缺口**）+
 *   文案「只读历史 · 操作会生成新提交」。
 *
 * ## 本阶段范围
 *
 * - 只读：`gitCore/commitGraph`（拓扑 + 引用）+ `gitCore/commitDetail`（详情 + 文件列表）。
 * - 「查看 diff」与文件列表行已接入 S18 提交 Diff 屏（`onOpenCommitDiff` 回调由
 *   `EditorColumn` 注入）；Cherry-pick / Revert / 引用到上下文仍不做 ⇒ disabled。
 * - 全部 CSS `border-radius: 0`（visual-tokens 守门只允许 2 处 999px，已用在别处）。
 *
 * @module corum-desktop/client/editor/GraphView
 */

import { useMemo, useState } from 'react'
import {
  ArrowLeft,
  ChevronRight,
  Copy,
  Ellipsis,
  FileDiff,
  GitBranch,
  MessageSquarePlus,
  Quote,
  RefreshCw,
  Search,
  Undo2,
} from 'lucide-react'
import css from './EditorColumn.module.css'
import {
  computeCommitLanes,
  filterGraphCommits,
  laneCenterX,
  orderedRefChips,
  truncateRefName,
  type CommitDetail,
  type CommitGraphData,
  type GraphCommit,
  type GraphFilterMode,
  type GraphLaneRow,
} from './commit-graph.ts'

/** 变更图谱屏的停用钮文案（与 S8 / S13 同一约定）。 */
export const GRAPH_DISABLED_TITLES = {
  more: '更多操作尚未接入（导出 / 布局自定义尚未实现）',
  quote: '引用提交到上下文尚未接入（后续阶段）',
  cherryPick: 'Cherry-pick 尚未接入（后续阶段）',
  revert: 'Revert 尚未接入（后续阶段）',
  rowCite: '引用提交到上下文尚未接入（后续阶段）',
} as const

/** 变更图谱的写/刷新回调（由 `EditorColumn` 注入，组件本身不直接发请求，便于单测）。 */
export interface GraphActions {
  /** 重新拉取拓扑与详情（只读）。 */
  onRefresh: () => void
}

export interface GraphViewProps {
  /** 工作区根（`null` = 没有打开的工作区）。 */
  projectRoot: string | null
  /** 图谱数据（`null` = 还在加载；`isRepo=false` 时给空态）。 */
  graph: CommitGraphData | null
  /** 当前分支名（头部 chip 文案与 `sortCurrentFirst`）。 */
  branch: string | null
  /** 当前选中的提交 hash（`null` = 还没选中）。 */
  selectedHash: string | null
  /** 点提交行 ⇒ 选中（由 `EditorColumn` 持状态并拉详情）。 */
  onSelect: (hash: string) => void
  /** 选中提交的详情（含文件列表；`null` = 尚未拉到/加载中）。 */
  detail: CommitDetail | null
  /** 详情是否正在加载。 */
  detailLoading?: boolean
  /** 刷新进行中（防重复点）。 */
  busy?: boolean
  actions: GraphActions
  /** 打开 S18 提交 Diff（`file` 给出时聚焦该文件；由 `EditorColumn` 注入）。 */
  onOpenCommitDiff: (hash: string, file?: string) => void
  /** 返回源代码管理（头部 `arrow-left`）。 */
  onBack: () => void
}

/** 泳道颜色档 class（5 档，对应稿面 $file-img / $file-jsx / $file-violet + teal / pink）。 */
const LANE_CLASSES = [
  css.graphLane0,
  css.graphLane1,
  css.graphLane2,
  css.graphLane3,
  css.graphLane4,
] as const

/** 取某条泳道的颜色 class（超 5 条时循环取色）。 */
function laneClass(lane: number): string {
  return LANE_CLASSES[((lane % LANE_CLASSES.length) + LANE_CLASSES.length) % LANE_CLASSES.length]!
}

/** 描边色 class：HEAD 用强调色 `$brand-accent`，其余用泳道色。 */
function strokeClass(row: GraphLaneRow, commit: GraphCommit): string {
  return commit.refs.isHead ? css.graphLaneHead : laneClass(row.lane)
}

/** 复制文本到剪贴板（navigator.clipboard → execCommand 兜底；失败静默不打扰）。 */
function copyText(text: string): void {
  if (text === '') return
  const write = globalThis.navigator?.clipboard?.writeText
  if (typeof write === 'function') {
    void write.call(globalThis.navigator.clipboard, text).catch(() => { tryExecCommandCopy(text) })
    return
  }
  tryExecCommandCopy(text)
}

/** `document.execCommand('copy')` 兜底（jsdom / 非安全上下文）。 */
function tryExecCommandCopy(text: string): void {
  try {
    if (typeof document === 'undefined') return
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    document.execCommand('copy')
    ta.remove()
  } catch {
    // 剪贴板不可用时什么都不做（只读展示不依赖它）。
  }
}

/**
 * 单行提交的 SVG 泳道绘制（54×40，节点 y=20；上半 0–20 入边、下半 20–40 出边）。
 * @param props - 该行布局 + 提交（取 isHead）。
 */
function GraphLaneCell({ row, commit }: { row: GraphLaneRow; commit: GraphCommit }): React.ReactElement {
  const nodeX = laneCenterX(row.lane)
  const stroke = strokeClass(row, commit)
  const isHead = commit.refs.isHead
  return (
    <svg
      className={css.graphCanvas}
      width={54}
      height={40}
      viewBox="0 0 54 40"
      data-graph-canvas=""
      data-graph-lane={String(row.lane)}
      data-graph-merge={row.isMerge ? 'true' : undefined}
      data-graph-head-commit={isHead ? 'true' : undefined}
      aria-hidden="true"
    >
      {/* 贯穿整行的其它泳道（本行顶部已被占用、不等待本提交） */}
      {row.throughLanes.map(lane => (
        <rect
          key={`through:${lane}`}
          x={laneCenterX(lane) - 1}
          y={0}
          width={2}
          height={40}
          rx={0}
          className={laneClass(lane)}
          fill="currentColor"
          data-graph-line="through"
          data-graph-line-lane={lane}
        />
      ))}
      {/* 入边：等待本提交的泳道 → 本节点（上半个） */}
      {row.inLanes.map(lane => {
        const srcX = laneCenterX(lane)
        if (lane === row.lane) {
          return (
            <rect
              key={`in:${lane}`}
              x={nodeX - 1}
              y={0}
              width={2}
              height={20}
              rx={0}
              className={laneClass(lane)}
              fill="currentColor"
              data-graph-line="in"
              data-graph-line-lane={lane}
            />
          )
        }
        return (
          <path
            key={`in:${lane}`}
            d={`M ${srcX} 0 C ${srcX} 12, ${nodeX} 8, ${nodeX} 20`}
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            className={laneClass(lane)}
            data-graph-line="in-curve"
            data-graph-line-lane={lane}
          />
        )
      })}
      {/* 出边：本节点 → 各 parent 泳道（下半个） */}
      {row.outLanes.map((lane, index) => {
        const dstX = laneCenterX(lane)
        if (lane === row.lane) {
          return (
            <rect
              key={`out:${index}:${lane}`}
              x={nodeX - 1}
              y={20}
              width={2}
              height={20}
              rx={0}
              className={laneClass(lane)}
              fill="currentColor"
              data-graph-line="out"
              data-graph-line-lane={lane}
            />
          )
        }
        return (
          <path
            key={`out:${index}:${lane}`}
            d={`M ${nodeX} 20 C ${nodeX} 32, ${dstX} 28, ${dstX} 40`}
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            className={laneClass(lane)}
            data-graph-line="out-curve"
            data-graph-line-lane={lane}
          />
        )
      })}
      {/* 节点：普通 = 8×8 实心圆；合并提交 = 9×9 描边圆（`#0E0E1C` 填充）；HEAD = 强调色 */}
      {row.isMerge ? (
        <circle
          cx={nodeX}
          cy={20}
          r={4.5}
          className={stroke}
          fill="#0E0E1C"
          stroke="currentColor"
          strokeWidth={1.5}
          data-graph-node=""
          data-graph-lane={String(row.lane)}
          data-graph-merge-node="true"
          data-graph-head-node={isHead ? 'true' : undefined}
        />
      ) : (
        <circle
          cx={nodeX}
          cy={20}
          r={4}
          className={stroke}
          fill="currentColor"
          data-graph-node=""
          data-graph-lane={String(row.lane)}
          data-graph-head-node={isHead ? 'true' : undefined}
        />
      )}
    </svg>
  )
}

/** 引用 chip 文案（HEAD 徽标单独渲染；分支/远程/标签都截断到 20 字符）。 */
function RefChips({ commit, currentBranch }: { commit: GraphCommit; currentBranch: string | null }): React.ReactElement | null {
  const chips = orderedRefChips(commit.refs, currentBranch)
  if (!commit.refs.isHead && chips.length === 0) return null
  return (
    <span className={css.graphRefs} data-graph-refs="">
      {commit.refs.isHead && (
        <span className={`${css.graphRefChip} ${css.graphRefHead}`} data-graph-head-badge="">HEAD</span>
      )}
      {chips.map(chip => {
        const cls = chip.kind === 'tag'
          ? `${css.graphRefChip} ${css.graphRefTag}`
          : chip.kind === 'branch'
            ? `${css.graphRefChip} ${chip.isCurrent ? css.graphRefBranchCurrent : css.graphRefBranch}`
            : `${css.graphRefChip} ${css.graphRefRemote}`
        return (
          <span
            key={`${chip.kind}:${chip.name}`}
            className={cls}
            data-graph-ref={chip.kind}
            data-graph-ref-name={chip.name}
            data-graph-ref-current={chip.isCurrent ? 'true' : undefined}
            title={chip.name}
          >
            {truncateRefName(chip.name)}
          </span>
        )
      })}
    </span>
  )
}

/**
 * S12「变更图谱」视图（826 全宽独占）。
 * @param props - 见 {@link GraphViewProps}。
 */
export function GraphView({
  projectRoot,
  graph,
  branch,
  selectedHash,
  onSelect,
  detail,
  detailLoading = false,
  busy = false,
  actions,
  onOpenCommitDiff,
  onBack,
}: GraphViewProps): React.ReactElement {
  const [query, setQuery] = useState('')
  const [filterMode, setFilterMode] = useState<GraphFilterMode>('all')
  const commits = graph?.commits ?? []
  const repoMissing = projectRoot === null || graph?.isRepo === false
  const pending = graph === null && projectRoot !== null

  // 泳道布局在全量提交上计算（过滤只隐藏行，不破坏拓扑）。
  const layout = useMemo(() => computeCommitLanes(commits), [commits])
  const layoutByHash = useMemo(() => new Map(layout.rows.map(row => [row.hash, row])), [layout.rows])
  const shown = useMemo(() => filterGraphCommits(commits, filterMode, query), [commits, filterMode, query])
  const commitByHash = useMemo(() => new Map(commits.map(c => [c.hash, c])), [commits])
  const selected = selectedHash === null ? null : (commitByHash.get(selectedHash) ?? null)
  const selectedDetail = detail !== null && detail.success ? detail : null
  const parentHashes = selectedDetail?.parents ?? selected?.parents ?? []
  const parentShort = parentHashes.map(h => commitByHash.get(h)?.shortHash ?? h.slice(0, 7))
  const title = selectedDetail?.subject ?? selected?.subject ?? ''
  const selectedShort = selectedDetail?.shortHash ?? selected?.shortHash ?? ''
  const selectedFullHash = selectedDetail?.hash !== undefined && selectedDetail.hash !== '' ? selectedDetail.hash : (selected?.hash ?? '')

  const refreshDisabled = busy || projectRoot === null || graph === null || graph.isRepo !== true

  const filterChips: { mode: GraphFilterMode; label: string }[] = [
    { mode: 'all', label: '全部' },
    { mode: 'current', label: '当前分支' },
    { mode: 'tagged', label: '含标签' },
  ]

  return (
    <div
      className={css.graphView}
      data-graph-view=""
      data-graph-repo={repoMissing ? 'no' : graph === null ? 'pending' : 'yes'}
    >
      {/* 头 `TIqoF`：h36 · bottom 1px `$glass-border` · gap 8 · pad[0,12]。 */}
      <div className={css.scmHead} data-graph-head="">
        <button
          type="button"
          className={css.scmHeadBtn}
          aria-label="返回源代码管理"
          title="返回源代码管理"
          data-graph-back=""
          onClick={onBack}
        >
          <ArrowLeft size={14} strokeWidth={1.8} />
        </button>
        <span className={css.scmHeadTitle}>变更图谱</span>
        <span className={css.graphHeadChip} data-graph-head-chip="" title="当前分支 · 提交数">
          <GitBranch size={11} strokeWidth={1.8} className={css.graphHeadChipIcon} />
          <span className={css.graphHeadChipText}>{branch ?? '未打开仓库'} · {commits.length} 条提交</span>
        </span>
        <div className={css.spacer} />
        <button
          type="button"
          className={css.scmHeadBtn}
          disabled={refreshDisabled}
          title="刷新变更图谱"
          aria-label="刷新"
          data-graph-action="refresh"
          onClick={() => { if (!refreshDisabled) actions.onRefresh() }}
        >
          <RefreshCw size={14} strokeWidth={1.8} />
        </button>
        <button
          type="button"
          className={css.scmHeadBtn}
          disabled
          title={GRAPH_DISABLED_TITLES.more}
          aria-label="更多操作"
          data-graph-action="more"
        >
          <Ellipsis size={14} strokeWidth={1.8} />
        </button>
      </div>

      {/* filter-bar `C1KX9Z`：h32 · bottom 1px · gap 8 · pad[0,12]。 */}
      <div className={css.graphFilterBar} data-graph-filter-bar="">
        <div className={css.graphSearch}>
          <Search size={11} strokeWidth={1.8} className={css.graphSearchIcon} />
          <input
            type="text"
            className={css.graphSearchInput}
            placeholder="筛选提交说明 / 作者 / hash…"
            aria-label="筛选提交"
            value={query}
            data-graph-search=""
            onChange={e => { setQuery(e.target.value) }}
          />
        </div>
        {filterChips.map(chip => (
          <button
            key={chip.mode}
            type="button"
            className={filterMode === chip.mode ? `${css.graphFilterChip} ${css.graphFilterChipActive}` : css.graphFilterChip}
            aria-pressed={filterMode === chip.mode}
            data-graph-filter={chip.mode}
            data-graph-filter-active={filterMode === chip.mode ? 'true' : undefined}
            onClick={() => { setFilterMode(chip.mode) }}
          >
            {chip.label}
          </button>
        ))}
        <span className={css.graphCount} data-graph-count="">{shown.length} / {commits.length}</span>
      </div>

      {repoMissing ? (
        <div className={css.scmEmpty} data-graph-empty="no-repo">
          {projectRoot === null ? '当前没有打开的工作区' : '当前工作区不是 git 仓库'}
        </div>
      ) : pending ? (
        <div className={css.scmEmpty} data-graph-empty="pending">正在读取变更图谱…</div>
      ) : (
        <>
          {/* table-head `KJk9r`：h36 · bottom 1px · `$glass-2` 底 · gap 8 · pad[0,12]。 */}
          <div className={css.graphTableHead} data-graph-table-head="">
            <span className={css.graphColGraph} data-graph-col="graph">图谱</span>
            <span className={css.graphColSubject} data-graph-col="subject">提交说明</span>
            <span className={css.graphColTime} data-graph-col="time">时间</span>
            <span className={css.graphColAuthor} data-graph-col="author">作者</span>
            <span className={css.graphColHash} data-graph-col="hash">提交</span>
            <span className={css.graphColAct} data-graph-col="act" />
          </div>

          {/* graph-body：每行 h40（选中行 `$glass-3`）。 */}
          <div className={css.graphBody} data-graph-body="">
            {shown.map((commit) => {
              const row = layoutByHash.get(commit.hash)
              if (row === undefined) return null
              const isSelected = selectedHash === commit.hash
              return (
                <div
                  key={commit.hash}
                  className={isSelected ? `${css.graphRow} ${css.graphRowSelected}` : css.graphRow}
                  data-graph-row={commit.hash}
                  data-graph-lane={String(row.lane)}
                  data-graph-selected={isSelected ? 'true' : undefined}
                  data-graph-merge={row.isMerge ? 'true' : undefined}
                  data-graph-merge-point={row.isMergePoint ? 'true' : undefined}
                  data-graph-head-row={commit.refs.isHead ? 'true' : undefined}
                  title={commit.subject}
                  onClick={() => { onSelect(commit.hash) }}
                >
                  <span className={css.graphGraphCell} data-graph-graph-cell="">
                    <GraphLaneCell row={row} commit={commit} />
                  </span>
                  <div className={css.graphMsgCell}>
                    <span className={css.graphChevSlot}>
                      {row.isMerge && <ChevronRight size={11} strokeWidth={1.8} className={css.graphChev} />}
                    </span>
                    <RefChips commit={commit} currentBranch={branch} />
                    <span className={css.graphMsg} data-graph-msg="">{commit.subject}</span>
                  </div>
                  <span className={css.graphTime} data-graph-time="">{commit.relativeDate}</span>
                  <span className={css.graphAuthor} data-graph-author="">{commit.author}</span>
                  <span className={css.graphHash} data-graph-hash="">{commit.shortHash}</span>
                  <span className={css.graphAct}>
                    {isSelected && (
                      <button
                        type="button"
                        className={css.graphActBtn}
                        disabled
                        title={GRAPH_DISABLED_TITLES.rowCite}
                        aria-label="引用到上下文"
                        data-graph-action="row-cite"
                        onClick={(e) => { e.stopPropagation() }}
                      >
                        <MessageSquarePlus size={13} strokeWidth={1.8} />
                      </button>
                    )}
                  </span>
                </div>
              )
            })}
            {shown.length === 0 && (
              <div className={css.graphBodyEmpty} data-graph-empty={commits.length === 0 ? 'no-commits' : 'no-match'}>
                {commits.length === 0 ? '还没有提交（空仓库）' : '没有匹配的提交'}
              </div>
            )}
          </div>

          {/* detail `OGvwz`：h160 · top 1px `$glass-border` · `$glass-2` 底 · gap 10 · pad 12。 */}
          <div className={css.graphDetail} data-graph-detail="">
            {selected === null ? (
              <div className={css.graphDetailEmpty} data-graph-detail-empty="">选择一条提交查看详情</div>
            ) : (
              <>
                <div className={css.graphDetailHead} data-graph-detail-head="">
                  <span className={css.graphDetailTitle} data-graph-detail-title="" title={title}>{title}</span>
                  <div className={css.spacer} />
                  <button
                    type="button"
                    className={css.graphQuoteBtn}
                    disabled
                    title={GRAPH_DISABLED_TITLES.quote}
                    data-graph-action="quote"
                  >
                    <Quote size={13} strokeWidth={1.8} />
                    <span>引用到上下文</span>
                  </button>
                </div>
                <div className={css.graphDetailMeta} data-graph-detail-meta="">
                  <div className={css.graphDetailMetaCol}>
                    <div className={css.graphDetailMetaRow}>
                      <span className={css.graphDetailKey}>作者</span>
                      <span className={css.graphDetailValue} data-graph-detail-author="">{selectedDetail?.author || selected.author}</span>
                    </div>
                    <div className={css.graphDetailMetaRow}>
                      <span className={css.graphDetailKey}>时间</span>
                      <span className={`${css.graphDetailValue} ${css.graphDetailValueSecondary}`} data-graph-detail-date="">
                        {selectedDetail?.date || selected.relativeDate}
                      </span>
                    </div>
                  </div>
                  <div className={css.graphDetailMetaCol}>
                    <div className={css.graphDetailMetaRow}>
                      <span className={css.graphDetailKey}>提交</span>
                      <span className={`${css.graphDetailValue} ${css.graphDetailValueMono}`} data-graph-detail-hash="">{selectedShort}</span>
                      <button
                        type="button"
                        className={css.graphCopyBtn}
                        title="复制提交 hash"
                        aria-label="复制提交 hash"
                        data-graph-copy="hash"
                        onClick={() => { copyText(selectedFullHash) }}
                      >
                        <Copy size={12} strokeWidth={1.8} />
                      </button>
                    </div>
                    <div className={css.graphDetailMetaRow}>
                      <span className={css.graphDetailKey}>父提交</span>
                      <span
                        className={`${css.graphDetailValue} ${css.graphDetailValueSecondary} ${css.graphDetailValueMono}`}
                        data-graph-detail-parents=""
                        title={parentHashes.join(' ')}
                      >
                        {parentShort.length === 0 ? '（根提交）' : parentShort.join(' · ')}
                      </span>
                      {parentHashes.length > 0 && (
                        <button
                          type="button"
                          className={css.graphCopyBtn}
                          title="复制父提交 hash"
                          aria-label="复制父提交 hash"
                          data-graph-copy="parent"
                          onClick={() => { copyText(parentHashes.join(' ')) }}
                        >
                          <Copy size={12} strokeWidth={1.8} />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
                {/* 文件列表（本阶段补的只读数据；detail 高度 160 内可滚动）。 */}
                <div className={css.graphDetailFiles} data-graph-detail-files="">
                  {detailLoading && (
                    <span className={css.graphDetailFileEmpty} data-graph-detail-files-loading="">正在读取文件列表…</span>
                  )}
                  {!detailLoading && detail !== null && !detail.success && (
                    <span className={css.graphDetailFileEmpty} data-graph-detail-files-error="">{detail.error ?? '读取提交详情失败'}</span>
                  )}
                  {!detailLoading && selectedDetail !== null && selectedDetail.files.length === 0 && (
                    <span className={css.graphDetailFileEmpty} data-graph-detail-files-empty="">（没有文件改动）</span>
                  )}
                  {!detailLoading && selectedDetail !== null && selectedDetail.files.map(file => (
                    <button
                      key={`${file.status}:${file.path}`}
                      type="button"
                      className={css.graphDetailFile}
                      data-graph-detail-file={file.path}
                      title={`查看 ${file.path} 的 diff`}
                      onClick={() => { onOpenCommitDiff(selectedFullHash, file.path) }}
                    >
                      <span className={css.graphDetailFileStatus} data-graph-detail-file-status={file.status}>{file.status}</span>
                      <span className={css.graphDetailFilePath}>{file.path}</span>
                    </button>
                  ))}
                </div>
                <div className={css.graphDetailActions}>
                  <button
                    type="button"
                    className={css.graphDetailBtn}
                    disabled={selectedFullHash === ''}
                    title="查看该提交的 diff"
                    data-graph-action="open-diff"
                    onClick={() => { onOpenCommitDiff(selectedFullHash) }}
                  >
                    <FileDiff size={12} strokeWidth={1.8} />
                    <span>查看 diff</span>
                  </button>
                  <button type="button" className={css.graphDetailBtn} disabled title={GRAPH_DISABLED_TITLES.cherryPick} data-graph-action="cherry-pick">
                    <GitBranch size={12} strokeWidth={1.8} />
                    <span>Cherry-pick</span>
                  </button>
                  <button type="button" className={css.graphDetailBtn} disabled title={GRAPH_DISABLED_TITLES.revert} data-graph-action="revert">
                    <Undo2 size={12} strokeWidth={1.8} />
                    <span>Revert</span>
                  </button>
                  <div className={css.spacer} />
                  <span className={css.graphDetailHint}>只读历史 · 操作会生成新提交</span>
                </div>
              </>
            )}
          </div>
        </>
      )}
    </div>
  )
}

/** 供测试/其他模块引用的过滤模式集合（避免 tree-shake 掉类型导出）。 */
export type { GraphFilterMode }
