/**
 * Celer 壳的**几何常数**（`design.lib.pen` → `C · 框架 区域` ①–⑨）。
 *
 * ## 为什么单独一个文件
 *
 * 设计稿把整窗写成**像素账**（⑩ 空间账）：标题栏 40 ｜ 侧栏 264 ｜ 会话栏 508 ｜
 * 右区 826 ＝ 1600 整窗；右区内部 ＝ 面板内容 809 ＋ 1px ＋ 底部面板 150。
 * 这些数字在三处被消费——CSS 布局、Electron 窗口 minWidth、抽屉悬浮态的会话块宽度
 * —— 任何一处漂移都会让「块的边界与 body 的分隔线同一个 x」（⑨-⑤）失效。
 * 故收成单一事实源：CSS 侧通过自定义属性读同一组值，TS 侧直接 import。
 *
 * ## 与旧壳的关键差别（不要拿旧数字来比）
 *
 * 旧 `corum-ide-ui` 的几何是**网格权重**（root `w:[244,1408,509,905]`），窗口任意
 * 缩放都不塌陷；Celer 壳是**固定块**（设计稿 ⑩ 的像素账），故窗口 minWidth 必须
 * ≥ {@link WINDOW_MIN_WIDTH}。这是「废弃网格拖拽与浮窗」裁决的直接后果。
 *
 * @module @corum/corum-celer-ui/client/geometry
 */

/** 标题栏高度（px）。设计稿：标题栏 40。 */
export const TITLEBAR_HEIGHT = 40

/** 侧栏宽度（钉住态，px）。设计稿：侧栏 264。 */
export const SIDEBAR_WIDTH = 264

/**
 * 侧栏抽屉未钉住时的热区宽度（px）。设计稿 ④：热区 8。
 *
 * 抽屉收起后不占宽度，只在窗口左缘留这条 8px 悬停热区。
 */
export const SIDEBAR_HOTZONE_WIDTH = 8

/** 分隔线宽度（px）。设计稿：无 gutter，只有 1px 分隔线。 */
export const SEPARATOR_WIDTH = 1

/** 会话栏宽度（px）。设计稿：会话栏 508。 */
export const CONVERSATION_WIDTH = 508

/**
 * 未钉住时「会话块」的宽度（px）= 热区 8 + 分隔 1 + 会话栏 508。
 *
 * 设计稿 ⑨-⑤：「未钉住（悬浮抽屉，不占宽度）—— 会话块 517（= 左 hotzone 8 +
 * 分隔 1 + 会话栏 508，红绿灯按系统 76 inset 落在它左端）」。
 */
export const CONVERSATION_BLOCK_WIDTH_UNPINNED =
  SIDEBAR_HOTZONE_WIDTH + SEPARATOR_WIDTH + CONVERSATION_WIDTH

/** 右区宽度（px）。设计稿：右区 826。 */
export const RIGHT_WIDTH = 826

/** 底部面板高度（px）。设计稿 ⑧：底部面板 150。 */
export const BOTTOM_PANEL_HEIGHT = 150

/** body 高度（px）。设计稿：整窗 1000 − 标题栏 40 = 960。 */
export const BODY_HEIGHT = 960

/** 整窗宽（px）。设计稿 ①–⑨ 的整窗基准：1600。 */
export const WINDOW_WIDTH = 1600

/** 整窗高（px）。设计稿：1000。 */
export const WINDOW_HEIGHT = 1000

/**
 * 窗口最小宽度（px）—— **固定块的硬下限**。
 *
 * 264 + 1 + 508 + 1 + 826 = 1600。三平台一致：macOS 红绿灯落在 264 块内（无额外
 * 占位），Win/Linux 窗口三键落在 826 块内右侧（占 826 的一部分，不额外加宽）。
 *
 * ⚠️ 改了任何块宽都要重算这个值；`packages/desktop/src/electron/main.ts` 的
 * `minWidth` 必须与它一致（两处手工同步、无编译守卫 —— 旧壳的
 * `ACTIVITY_BAR_WIDTH` 与 CSS `.activityBar{width}` 就是这样漂移过）。
 */
export const WINDOW_MIN_WIDTH =
  SIDEBAR_WIDTH + SEPARATOR_WIDTH + CONVERSATION_WIDTH + SEPARATOR_WIDTH + RIGHT_WIDTH

/** 窗口最小高度（px）= 标题栏 40 + body 最小可用高度。 */
export const WINDOW_MIN_HEIGHT = TITLEBAR_HEIGHT + 427

/**
 * 右侧面板开关的尺寸（px）。设计稿 ⑨-⑥：右内边距 8 · 28×28 · 图标 15。
 */
export const PANEL_TOGGLE = { inset: 8, size: 28, icon: 15 } as const

/**
 * 面板 TAB 条的左偏移（px）。设计稿 ⑨-⑤：「TAB 条从右区左缘 +8 起，所以 tab 永远
 * 与编辑器左边缘对齐」。
 */
export const TAB_STRIP_OFFSET = 8

/**
 * 钉住态下标题栏三个块的宽度（px）。
 *
 * 设计稿 ⑨-⑤：「钉住时 —— 侧栏 264 ｜ 会话块（右区展开压到 508，右区关闭时吃满）｜
 * 右区；所有块的边界都与 body 的分隔线同一个 x」。
 */
export const TITLEBAR_BLOCKS_PINNED = {
  sidebar: SIDEBAR_WIDTH,
  conversation: CONVERSATION_WIDTH,
  right: RIGHT_WIDTH,
} as const

/**
 * 未钉住态下标题栏的块宽（px）：侧栏不占宽，会话块吃掉热区。
 */
export const TITLEBAR_BLOCKS_UNPINNED = {
  sidebar: 0,
  conversation: CONVERSATION_BLOCK_WIDTH_UNPINNED,
  right: RIGHT_WIDTH,
} as const

/**
 * 右区关闭时「会话栏吃满」的宽度（px）。
 *
 * 设计稿 ② / ⑩：「右区域关闭 → 会话栏吃满 1335」（= 508 + 1 + 826）。
 */
export const CONVERSATION_FULL_WIDTH = CONVERSATION_WIDTH + SEPARATOR_WIDTH + RIGHT_WIDTH

/**
 * 自检：几何常数自洽（开发期断言用，失败即说明哪条像素账被改坏）。
 * @returns 不自洽的项；全自洽返回空数组。
 */
export function checkGeometryInvariants(): string[] {
  const problems: string[] = []
  if (WINDOW_MIN_WIDTH !== WINDOW_WIDTH) {
    problems.push(`WINDOW_MIN_WIDTH(${WINDOW_MIN_WIDTH}) !== WINDOW_WIDTH(${WINDOW_WIDTH})`)
  }
  const bodySum =
    SIDEBAR_WIDTH + SEPARATOR_WIDTH + CONVERSATION_WIDTH + SEPARATOR_WIDTH + RIGHT_WIDTH
  if (bodySum !== WINDOW_WIDTH) {
    problems.push(`body 块宽之和 ${bodySum} !== 整窗 ${WINDOW_WIDTH}`)
  }
  if (CONVERSATION_BLOCK_WIDTH_UNPINNED !== 517) {
    problems.push(`未钉住会话块 ${CONVERSATION_BLOCK_WIDTH_UNPINNED} !== 设计稿 517`)
  }
  if (CONVERSATION_FULL_WIDTH !== 1335) {
    problems.push(`右区关闭时会话栏 ${CONVERSATION_FULL_WIDTH} !== 设计稿 1335`)
  }
  if (TITLEBAR_HEIGHT + BODY_HEIGHT !== WINDOW_HEIGHT) {
    problems.push(`标题栏 ${TITLEBAR_HEIGHT} + body ${BODY_HEIGHT} !== 整窗高 ${WINDOW_HEIGHT}`)
  }
  if (BOTTOM_PANEL_HEIGHT !== 150) {
    problems.push(`底部面板 ${BOTTOM_PANEL_HEIGHT} !== 设计稿 150`)
  }
  return problems
}
