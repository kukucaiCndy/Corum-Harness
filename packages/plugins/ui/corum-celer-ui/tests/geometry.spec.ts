/**
 * Celer 壳几何常数的守卫（`design.lib.pen` → `C · 框架 区域` ⑩ 空间账）。
 *
 * 设计稿把整窗写成像素账；这些数字被 CSS 布局、Electron minWidth、抽屉悬浮态三处消费，
 * 任何漂移都会让 ⑨-⑤「块的边界与 body 的分隔线同一个 x」失效。故逐条钉住。
 *
 * @module @corum/corum-celer-ui/tests/geometry
 */
import { describe, expect, it } from 'vitest'
import {
  BODY_HEIGHT, BOTTOM_PANEL_HEIGHT, CONVERSATION_BLOCK_WIDTH_UNPINNED, CONVERSATION_FULL_WIDTH,
  CONVERSATION_WIDTH, PANEL_TOGGLE, RIGHT_WIDTH, SEPARATOR_WIDTH, SIDEBAR_HOTZONE_WIDTH,
  SIDEBAR_WIDTH, TAB_STRIP_OFFSET, TITLEBAR_BLOCKS_PINNED, TITLEBAR_BLOCKS_UNPINNED,
  TITLEBAR_HEIGHT, WINDOW_HEIGHT, WINDOW_MIN_HEIGHT, WINDOW_MIN_WIDTH, WINDOW_WIDTH,
  checkGeometryInvariants,
} from '../src/client/geometry.ts'

describe('设计稿像素账', () => {
  it('整窗 1600×1000', () => {
    expect(WINDOW_WIDTH).toBe(1600)
    expect(WINDOW_HEIGHT).toBe(1000)
  })

  it('标题栏 40 / body 960', () => {
    expect(TITLEBAR_HEIGHT).toBe(40)
    expect(BODY_HEIGHT).toBe(960)
  })

  it('侧栏 264（钉住）', () => {
    expect(SIDEBAR_WIDTH).toBe(264)
  })

  it('抽屉热区 8（设计稿 ④）', () => {
    expect(SIDEBAR_HOTZONE_WIDTH).toBe(8)
  })

  it('会话栏 508', () => {
    expect(CONVERSATION_WIDTH).toBe(508)
  })

  it('右区 826', () => {
    expect(RIGHT_WIDTH).toBe(826)
  })

  it('底部面板 150（设计稿 ⑧）', () => {
    expect(BOTTOM_PANEL_HEIGHT).toBe(150)
  })

  it('只有 1px 分隔线、无 gutter', () => {
    expect(SEPARATOR_WIDTH).toBe(1)
  })

  it('面板开关：右内边距 8 · 28×28 · 图标 15（设计稿 ⑨-⑥）', () => {
    expect(PANEL_TOGGLE).toEqual({ inset: 8, size: 28, icon: 15 })
  })

  it('TAB 条从右区左缘 +8 起（设计稿 ⑨-⑤）', () => {
    expect(TAB_STRIP_OFFSET).toBe(8)
  })
})

describe('⑩ 空间账派生值', () => {
  it('未钉住会话块 = 8 + 1 + 508 = 517（设计稿 ⑨-⑤ 明写）', () => {
    expect(CONVERSATION_BLOCK_WIDTH_UNPINNED).toBe(517)
  })

  it('右区关闭 → 会话栏吃满 1335（设计稿 ② / ⑩）', () => {
    expect(CONVERSATION_FULL_WIDTH).toBe(1335)
  })

  it('钉住态标题栏三块 = 264 ｜ 508 ｜ 826', () => {
    expect(TITLEBAR_BLOCKS_PINNED).toEqual({ sidebar: 264, conversation: 508, right: 826 })
  })

  it('未钉住态标题栏：侧栏不占宽、会话块 517、右区 826', () => {
    expect(TITLEBAR_BLOCKS_UNPINNED).toEqual({ sidebar: 0, conversation: 517, right: 826 })
  })
})

describe('窗口最小尺寸（固定块的硬下限）', () => {
  it('minWidth = 264 + 1 + 508 + 1 + 826 = 1600', () => {
    expect(WINDOW_MIN_WIDTH).toBe(1600)
  })

  it('minWidth 与整窗宽一致（固定块没有压缩余量）', () => {
    expect(WINDOW_MIN_WIDTH).toBe(WINDOW_WIDTH)
  })

  it('minHeight = 标题栏 40 + 427', () => {
    expect(WINDOW_MIN_HEIGHT).toBe(467)
  })
})

describe('自洽性自检', () => {
  it('checkGeometryInvariants() 报 0 个问题', () => {
    expect(checkGeometryInvariants()).toEqual([])
  })

  it('body 块宽之和等于整窗宽', () => {
    const sum = SIDEBAR_WIDTH + SEPARATOR_WIDTH + CONVERSATION_WIDTH + SEPARATOR_WIDTH + RIGHT_WIDTH
    expect(sum).toBe(WINDOW_WIDTH)
  })

  it('标题栏 + body 等于整窗高', () => {
    expect(TITLEBAR_HEIGHT + BODY_HEIGHT).toBe(WINDOW_HEIGHT)
  })

  it('右区内部 = 面板内容 809 + 1 + 底部面板 150（设计稿 body 结构）', () => {
    const panelContent = RIGHT_WIDTH
    expect(panelContent).toBe(826)
    // 826 是右区总宽；高度方向：body 960 = 面板内容 809 + 1 + 底部 150
    expect(BODY_HEIGHT - BOTTOM_PANEL_HEIGHT - SEPARATOR_WIDTH).toBe(809)
  })
})
