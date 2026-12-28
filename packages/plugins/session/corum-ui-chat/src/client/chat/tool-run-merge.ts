/**
 * 连续 read 工具行合并（`AI 会话.pen` → `ndYun` → T3 `KbNB5`「同类连续 · 合并计数」）。
 *
 * 合并条件（节点 `l7IC8` 原文）：
 * 「同类型、连续、且都成功 → 合并一行并计数；中间夹了别的类型就断开重开一组。」
 *
 * 本片只合并 `FoldPart === 'read'`（工具名归类见 `toolCategoryOf` 的 `'read'` 分支：
 * `read` / `read_*` / `glob` / `grep` / `list_files`）：
 * - 在 `order` 中相邻连续；中间夹 `isTransparent` 的透明节点（已被折叠隐藏、DOM 中不占高度）
 *   不打断连续，透明节点也不进被合并集合（继续原位 `hidden="until-found"`，保留 find-in-page 揭示）。
 * - 可见工具中任一 read 失败（`isError`）⇒ 打断连续且不合并该段（`T6gd1` R1：失败步骤永不折叠，
 *   留在流里原样可见）。
 * - 可见 read 数 ≥ 2 才合并；孤立 1 个不合并。不同 `FoldPart` 或非工具节点（非透明）打断连续。
 * - 被合并的成员不再逐个渲染座位，在原位置渲染合并行（`T6gd1` R5），合并行 key 恒定为
 *   `tool-merge:<首个被合并节点 key>`（组内首成员不变时 key 稳定）。
 *
 * 本模块为纯函数、不感知 React / cordis，文件名由调用方解析后经 `ToolMergeEntry.fileName` 传入。
 *
 * @module @corum/corum-ui-chat/client/chat/tool-run-merge
 */
import type { FoldPart } from './standard-fold.ts'

/** 合并判定所需的单个节点输入（由调用方从节点数据窄化后喂入）。 */
export interface ToolMergeEntry {
  readonly key: string
  /** 折叠分项类别（`memberPartOf` 口径）；非工具或无法归类时为 `undefined`。 */
  readonly part: FoldPart | undefined
  /** 是否为 `tool-call` 节点。 */
  readonly isTool: boolean
  /** 工具是否失败（`toolFailed`：`kind === 'tool-result' && isError === true`）。 */
  readonly failed: boolean
  /** 从参数解析出的文件名；解析失败传 `undefined`（如实降级，不进副文案）。 */
  readonly fileName: string | undefined
}

/** 一组合并行描述（仅返回满足合并条件的组）。 */
export interface ToolMergeGroup {
  /** 稳定 React key：`tool-merge:<首个被合并成员 key>`。 */
  readonly key: string
  /** 合并行插入锚点（组内首个被合并成员在 `order` 中的下标）。 */
  readonly anchorIndex: number
  /** 被合并、不再逐个渲染座位的成员 key（顺序与输入一致）。 */
  readonly memberKeys: readonly string[]
  /** 合并条数（= `memberKeys.length`，≥ 2）。 */
  readonly count: number
  /** 成功解析出的文件名列表（供副文案拼接；可能少于 `count`，为空时省略副文案）。 */
  readonly fileNames: readonly string[]
}

/** 把一段连续 read 候选缓冲收成一个合并组（可见 read 数 ≥ 2 才产出）。 */
function flushReadBuffer(
  buffer: readonly ToolMergeEntry[],
  indexByKey: ReadonlyMap<string, number>,
  groups: ToolMergeGroup[],
): void {
  const first = buffer[0]
  if (buffer.length < 2 || first === undefined) return
  groups.push({
    key: `tool-merge:${first.key}`,
    anchorIndex: indexByKey.get(first.key) ?? -1,
    memberKeys: buffer.map(item => item.key),
    count: buffer.length,
    fileNames: buffer.flatMap(item => (item.fileName !== undefined && item.fileName !== '' ? [item.fileName] : [])),
  })
}

/**
 * 判定「哪些连续 read 成员合成一个合并行」。
 *
 * @param order - 顶层节点 key 顺序。
 * @param entryOf - 按 key 取节点合并输入；返回 `undefined` 视为非工具打断节点（除非透明）。
 * @param isTransparent - 该节点是否是透明节点（已被折叠隐藏或不渲染、不占 flex 高度），
 *   与 `groupToolRuns` 的 `isTransparent` 同口径。透明节点不打断连续、自身也不被合并。
 * @returns 合并组列表（按原顺序输出，组间 `memberKeys` 不相交）。
 */
export function mergeReadToolRuns(
  order: readonly string[],
  entryOf: (key: string) => ToolMergeEntry | undefined,
  isTransparent: (key: string) => boolean = () => false,
): ToolMergeGroup[] {
  const indexByKey = new Map<string, number>()
  order.forEach((key, index) => {
    if (!indexByKey.has(key)) indexByKey.set(key, index)
  })

  const groups: ToolMergeGroup[] = []
  let buffer: ToolMergeEntry[] = []
  const flush = (): void => {
    flushReadBuffer(buffer, indexByKey, groups)
    buffer = []
  }

  for (const key of order) {
    const entry = entryOf(key)
    if (entry !== undefined && entry.isTool && entry.part === 'read' && !entry.failed) {
      buffer.push(entry)
      continue
    }
    if (isTransparent(key)) continue
    flush()
  }
  flush()
  return groups
}
