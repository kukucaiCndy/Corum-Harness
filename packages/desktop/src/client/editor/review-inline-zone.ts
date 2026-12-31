/**
 * S22 逐 hunk 审查块的 **Monaco view-zone 渲染器**（纯 DOM 构建 + 实例能力调用，不依赖 React）。
 *
 * 形态按 `doc/UXDesign/编辑器.pen` `QtzXu` / `aSmZB`：
 * - 块本身是 **Monaco view-zone**（文档流内嵌的空白区，把下方代码下推），绝不绝对定位盖在代码上；
 * - 该块对应的「改后」代码行用 `setHiddenAreas(range, source)` 从视图里折叠掉（稿面里被改的
 *   代码行不再以普通代码行出现，只以块内 `-`/`+` dline 呈现；`setHiddenAreas` 按 source 独立
 *   记录，不干扰 Monaco 折叠）；
 * - 块头 hunk-bar：h26 `$glass-2` · pad [0,10] · gap 8 · 标题 `改动 i / n · +a −r`（`$label-secondary` 11）
 *   + 弹性空隙 + 纯文本「拒绝 ⌥N」（`$state-error`）与「接受 ⌥Y」（`$state-success` 600）；
 * - dline：h22 · pad [0,12] · gap 10 · 符号 `+`/`-`（JetBrains Mono 12 600，`$add-text`/`$del-text`）
 *   + 正文（JetBrains Mono 12，`$label-primary`）；增行底 `#5FD3A61A` · 删行底 `#FF7B6E1A`。
 *
 * 独立成模块的原因：可在 vitest（jsdom）里用假实例直接验证 zone 的挂载 / 摘除 / 隐藏区 / 按钮回调，
 * 无需 mock 整个 monaco-editor。
 *
 * @module corum-desktop/client/editor/review-inline-zone
 */
import css from './EditorColumn.module.css'

/** 一个待审查块在「改后」文档里的位置与展示数据（由 `ReviewHunk` 投影而来）。 */
export interface ReviewZoneHunk {
  readonly id: string
  /** 改后侧首行（1 起，闭区间）。 */
  readonly afterStart: number
  /** 改后侧末行 + 1（1 起，开区间；纯删除时 `afterEnd === afterStart`）。 */
  readonly afterEnd: number
  /** 块头栏标题原文（`改动 {i} / {total} · +{a} −{r}`）。 */
  readonly title: string
  readonly lines: readonly { readonly kind: 'add' | 'del'; readonly text: string }[]
}

/** 逐块动作回调（接受 = 内存状态；拒绝 = 调用方二次确认后反向应用）。 */
export interface ReviewZoneActions {
  onAccept(id: string): void
  onReject(id: string): void
  /** 外部冲突横幅并存时禁用逐块拒绝（一键拒绝禁用规则同源）。 */
  rejectDisabled?: boolean
}

/** 每个编辑器实例持有的 zone / hidden-areas 记账（跨同步保留，摘除时需要）。 */
export interface ReviewZoneState {
  zoneIds: string[]
  hiddenSource: object | null
}

/** 新建一份空记账（MonacoEditor 用 ref 持有一份）。 */
export function createReviewZoneState(): ReviewZoneState {
  return { zoneIds: [], hiddenSource: null }
}

interface ViewZoneCapable {
  changeViewZones?: (callback: (accessor: ViewZoneAccessor) => void) => void
  setHiddenAreas?: (ranges: readonly { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }[], source?: unknown, forceUpdate?: boolean) => void
}

interface ViewZoneAccessor {
  addZone: (zone: {
    afterLineNumber: number
    heightInPx: number
    domNode: HTMLElement
    showInHiddenAreas?: boolean
    suppressMouseDown?: boolean
  }) => string
  removeZone: (id: string) => void
}

/** 块高：hunk-bar 26 + 每行 22。 */
function zoneHeight(lineCount: number): number {
  return 26 + lineCount * 22
}

/** 构建单个 hunk 块的 DOM（hunk-bar + 若干 dline）。 */
export function buildReviewHunkZone(hunk: ReviewZoneHunk, actions: ReviewZoneActions): HTMLElement {
  const domNode = document.createElement('div')
  domNode.className = css.reviewHunkZone
  domNode.setAttribute('data-review-hunk', hunk.id)
  domNode.setAttribute('data-review-hunk-zone', '')
  domNode.style.height = `${zoneHeight(hunk.lines.length)}px`

  const bar = document.createElement('div')
  bar.className = css.reviewHunkBar
  bar.setAttribute('data-review-hunk-bar', '')
  const title = document.createElement('span')
  title.className = css.reviewHunkTitle
  title.setAttribute('data-review-hunk-title', '')
  title.textContent = hunk.title
  const spacer = document.createElement('span')
  spacer.className = css.reviewHunkSpacer
  const reject = document.createElement('button')
  reject.type = 'button'
  reject.className = `${css.reviewHunkBtn} ${css.reviewHunkReject}`
  reject.setAttribute('data-review-hunk-reject', hunk.id)
  reject.textContent = '拒绝 ⌥N'
  if (actions.rejectDisabled === true) {
    reject.disabled = true
    reject.setAttribute('data-review-hunk-reject-disabled', '')
  }
  reject.addEventListener('mousedown', (event) => { event.preventDefault(); event.stopPropagation() })
  reject.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); actions.onReject(hunk.id) })
  const accept = document.createElement('button')
  accept.type = 'button'
  accept.className = `${css.reviewHunkBtn} ${css.reviewHunkAccept}`
  accept.setAttribute('data-review-hunk-accept', hunk.id)
  accept.textContent = '接受 ⌥Y'
  accept.addEventListener('mousedown', (event) => { event.preventDefault(); event.stopPropagation() })
  accept.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); actions.onAccept(hunk.id) })
  bar.append(title, spacer, reject, accept)
  domNode.appendChild(bar)

  for (const line of hunk.lines) {
    const dline = document.createElement('div')
    dline.className = `${css.reviewHunkLine} ${line.kind === 'add' ? css.reviewHunkLineAdd : css.reviewHunkLineDel}`
    dline.setAttribute('data-review-hunk-line', line.kind)
    const sign = document.createElement('span')
    sign.className = css.reviewHunkSign
    sign.textContent = line.kind === 'add' ? '+' : '-'
    const code = document.createElement('span')
    code.className = css.reviewHunkCode
    code.textContent = line.text
    dline.append(sign, code)
    domNode.appendChild(dline)
  }
  return domNode
}

/**
 * 把当前待审查块同步到编辑器：先隐藏改后侧被改代码行，再重挂 view-zone（幂等）。
 *
 * @param instance - Monaco 编辑器实例（只需 `changeViewZones` 与运行时 `setHiddenAreas`）。
 * @param hunks - 待审查块（空数组 = 清空所有块与隐藏区）。
 * @param actions - 逐块接受 / 拒绝回调。
 * @param state - 本编辑器的记账（被原地更新）。
 */
export function applyReviewZones(
  instance: unknown,
  hunks: readonly ReviewZoneHunk[],
  actions: ReviewZoneActions,
  state: ReviewZoneState,
): void {
  const editor = instance as unknown as ViewZoneCapable | null
  if (editor === null || typeof editor.changeViewZones !== 'function') return
  // 1) 隐藏区：改后侧被改的代码行折叠（纯删除块没有改后行，不隐藏）。
  if (typeof editor.setHiddenAreas === 'function') {
    if (state.hiddenSource === null) state.hiddenSource = {}
    const ranges = hunks
      .filter(hunk => hunk.afterEnd > hunk.afterStart)
      .map(hunk => ({
        startLineNumber: hunk.afterStart,
        startColumn: 1,
        endLineNumber: hunk.afterEnd - 1,
        endColumn: 1,
      }))
    editor.setHiddenAreas(ranges, state.hiddenSource)
  }
  // 2) view-zone：先摘上一批，再按新块挂载（每个块锚在 afterStart - 1 行下方，0 = 文档顶部）。
  editor.changeViewZones((accessor) => {
    for (const id of state.zoneIds) accessor.removeZone(id)
    state.zoneIds = []
    for (const hunk of hunks) {
      const domNode = buildReviewHunkZone(hunk, actions)
      const id = accessor.addZone({
        afterLineNumber: Math.max(0, hunk.afterStart - 1),
        heightInPx: zoneHeight(hunk.lines.length),
        domNode,
        showInHiddenAreas: true,
        suppressMouseDown: false,
      })
      state.zoneIds.push(id)
    }
  })
}

/** 清空所有审查块与隐藏区（卸载 / 离开审查态）。 */
export function clearReviewZones(instance: unknown, state: ReviewZoneState): void {
  const editor = instance as unknown as ViewZoneCapable | null
  if (editor === null) return
  if (typeof editor.changeViewZones === 'function') {
    editor.changeViewZones((accessor) => {
      for (const id of state.zoneIds) accessor.removeZone(id)
      state.zoneIds = []
    })
  }
  if (typeof editor.setHiddenAreas === 'function' && state.hiddenSource !== null) {
    editor.setHiddenAreas([], state.hiddenSource)
  }
}
