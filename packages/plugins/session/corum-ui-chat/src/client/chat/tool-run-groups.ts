/**
 * 顶层信息流连续工具行成组（`tool-run`，设计源 `AI 会话.pen` 00:11 卡片调整）。
 *
 * 规则：
 * - 只有 `isGroupable(key) === true` 的节点参与分组（顶层 `tool-call`、未被 Turn 过程
 *   折叠隐藏、未被快照去重滤掉）；相邻连续 ≥ 2 个工具节点合成一个 `tool-run` 组。
 * - 非工具节点（assistant 正文、user、turn-process、turn-tail…）与被隐藏的工具节点
 *   **打断连续段**（不进组，留在流里原位；被隐藏节点自身 `hidden="until-found"` 不占高度，
 *   也不会在 `.toolRun` 里留下空壳 wrapper 产生幽灵 `gap: 4px`）。
 * - 孤立 1 个工具节点不包 wrapper（`run` 段 key 取组内首节点 key，组内各节点 key 不变，
 *   因此 React 复用 `ChatNodeSeat` 组件实例与本地展开状态不受影响）。
 *
 * @module @corum/corum-ui-chat/client/chat/tool-run-groups
 */

export interface ToolRunSegment {
  /** 段标识（组内首个 nodeKey），作为外层 React key。 */
  readonly key: string
  /** 该段包含的 nodeKey（`type === 'run'` 时长度 ≥ 2，`single` 时长度 = 1）。 */
  readonly keys: readonly string[]
  /** `run` = 包 `.toolRun` wrapper；`single` = 平铺不包 wrapper。 */
  readonly type: 'run' | 'single'
}

/**
 * 把 `order` 中相邻连续的可分组工具节点收成 `run` 段，其余按 `single` 原序输出。
 * @param order - 顶层节点 key 顺序。
 * @param isGroupable - 该 key 是否是「可见的顶层工具行节点」。
 * @param isTransparent - 可选：该非工具 key 是否是「已被折叠隐藏（DOM 中 display:none）的透明节点」。
 *   它夹在两个可见工具之间时**不打断**连续段，自身按原顺序留在段内（`display:none` 不产生
 *   flex gap 也不留可见空隙）；若段内可见工具不足 2 个则整段退化为 `single` 平铺。
 */
export function groupToolRuns(
  order: readonly string[],
  isGroupable: (key: string) => boolean,
  isTransparent: (key: string) => boolean = () => false,
): ToolRunSegment[] {
  const segments: ToolRunSegment[] = []
  let buffer: { key: string; tool: boolean }[] = []

  const flush = (): void => {
    const toolKeys = buffer.filter(item => item.tool).map(item => item.key)
    if (toolKeys.length >= 2) {
      segments.push({ type: 'run', key: `tool-run:${toolKeys[0]}`, keys: buffer.map(item => item.key) })
    } else {
      for (const item of buffer) segments.push({ type: 'single', key: item.key, keys: [item.key] })
    }
    buffer = []
  }

  for (const key of order) {
    if (isGroupable(key)) {
      buffer.push({ key, tool: true })
      continue
    }
    if (isTransparent(key)) {
      // 仅附着到进行中的 buffer；段首的透明节点独立输出，避免产生前置空隙或多余包组。
      if (buffer.length > 0) buffer.push({ key, tool: false })
      else segments.push({ type: 'single', key, keys: [key] })
      continue
    }
    flush()
    segments.push({ type: 'single', key, keys: [key] })
  }
  flush()
  return segments
}
