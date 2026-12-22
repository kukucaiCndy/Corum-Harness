/**
 * 可拖宽度状态机的守卫（`design.lib.pen` ⑨-⑤「右区（编辑器，余宽）」+ `ufMLA`「可拖 160–360」）。
 *
 * @module @corum/corum-celer-ui/tests/layout-resize
 */
import { describe, expect, it } from 'vitest'
import {
  INITIAL_LAYOUT_SIZES, RESIZE_LIMITS, conversationMax, maxAllowed, resizeBy,
  restoreLayoutSizes, setSize, sidebarMax,
} from '../src/client/layout-resize.ts'

const VIEWPORT = 1728

describe('初始值 = 设计稿像素账', () => {
  it('264 / 508 / 210 / 150', () => {
    expect(INITIAL_LAYOUT_SIZES).toEqual({ sidebar: 264, conversation: 508, explorer: 210, bottomPanel: 150 })
  })
})

describe('区间（用户 2026-12-19 裁决）', () => {
  it('侧栏 200–400', () => expect(RESIZE_LIMITS.sidebar).toEqual([200, 400]))
  it('会话栏 360–760', () => expect(RESIZE_LIMITS.conversation).toEqual([360, 760]))
  it('资源管理器 160–360（设计稿 ufMLA）', () => expect(RESIZE_LIMITS.explorer).toEqual([160, 360]))
  it('底部面板 96–520', () => expect(RESIZE_LIMITS.bottomPanel).toEqual([96, 520]))
})

describe('setSize 区间夹取', () => {
  it('侧栏超上限被夹到 392（1728 窗：受右区≥826 保护，不是区间上限 400）', () => {
    const s = setSize(INITIAL_LAYOUT_SIZES, 'sidebar', 9999, VIEWPORT, true)
    expect(s.sidebar).toBe(392)
  })
  it('侧栏在够宽的窗口里能到区间上限 400（2400 窗）', () => {
    const s = setSize(INITIAL_LAYOUT_SIZES, 'sidebar', 9999, 2400, true)
    expect(s.sidebar).toBe(400)
  })
  it('侧栏低于下限被夹到 200', () => {
    const s = setSize(INITIAL_LAYOUT_SIZES, 'sidebar', 10, VIEWPORT, true)
    expect(s.sidebar).toBe(200)
  })
  it('会话栏超上限被夹', () => {
    // 1728 宽、sidebar=264：会话栏预算 = 1728-826-2-264 = 636（< 760）
    const s = setSize(INITIAL_LAYOUT_SIZES, 'conversation', 9999, VIEWPORT, true)
    expect(s.conversation).toBe(636)
  })
  it('资源管理器 160–360 独立于窗口宽', () => {
    expect(setSize(INITIAL_LAYOUT_SIZES, 'explorer', 9999, VIEWPORT, true).explorer).toBe(360)
    expect(setSize(INITIAL_LAYOUT_SIZES, 'explorer', 0, VIEWPORT, true).explorer).toBe(160)
  })
  it('底部面板 96–520', () => {
    expect(setSize(INITIAL_LAYOUT_SIZES, 'bottomPanel', 9999, VIEWPORT, true).bottomPanel).toBe(520)
    expect(setSize(INITIAL_LAYOUT_SIZES, 'bottomPanel', 0, VIEWPORT, true).bottomPanel).toBe(96)
  })
  it('非有限数回落下限', () => {
    expect(setSize(INITIAL_LAYOUT_SIZES, 'sidebar', Number.NaN, VIEWPORT, true).sidebar).toBe(200)
    expect(setSize(INITIAL_LAYOUT_SIZES, 'bottomPanel', Number.POSITIVE_INFINITY, VIEWPORT, true).bottomPanel).toBe(96)
  })
  it('值未变返回同一引用', () => {
    expect(setSize(INITIAL_LAYOUT_SIZES, 'sidebar', 264, VIEWPORT, true)).toBe(INITIAL_LAYOUT_SIZES)
  })
})

describe('右区 826 下限保护（⑨-⑤：右区 = 余宽）', () => {
  it('maxAllowed = 窗口宽 - 826 - 2*1', () => {
    expect(maxAllowed(INITIAL_LAYOUT_SIZES, 1728, true)).toBe(1728 - 826 - 2)
  })
  it('1728 窗：会话栏最多 636（不是上限 760）', () => {
    expect(conversationMax(INITIAL_LAYOUT_SIZES, 1728, true)).toBe(636)
  })
  it('1728 窗：侧栏最多 min(400, 636-508=128→200 下限)', () => {
    // 预算 = 900 - 508 = 392；夹到区间 [200,400] ⇒ 392
    expect(sidebarMax(INITIAL_LAYOUT_SIZES, 1728, true)).toBe(392)
  })
  it('右区关闭时无余宽约束（只受区间上限）', () => {
    expect(conversationMax(INITIAL_LAYOUT_SIZES, 1728, false)).toBe(760)
    expect(sidebarMax(INITIAL_LAYOUT_SIZES, 1728, false)).toBe(400)
  })
  it('窗口 1600 时（minWidth）：会话栏预算 = 1600-826-2-264 = 508', () => {
    expect(conversationMax(INITIAL_LAYOUT_SIZES, 1600, true)).toBe(508)
  })
})

describe('未钉住（抽屉悬浮）时不扣侧栏宽（sidebarOccupies = false）', () => {
  it('1728 窗未钉住：会话栏可到区间上限 760（钉住时只能 636）', () => {
    expect(conversationMax(INITIAL_LAYOUT_SIZES, 1728, true, true)).toBe(636)
    expect(conversationMax(INITIAL_LAYOUT_SIZES, 1728, true, false)).toBe(760)
  })
  it('1600 窗未钉住：会话栏 508 → 760（不再被 264 白扣）', () => {
    const s = setSize(INITIAL_LAYOUT_SIZES, 'conversation', 760, 1600, true, false)
    expect(s.conversation).toBe(760)
  })
  it('未钉住时侧栏只受区间上限约束（不跟右区抢宽）', () => {
    expect(sidebarMax(INITIAL_LAYOUT_SIZES, 1728, true, false)).toBe(400)
  })
  it('restoreLayoutSizes 传 sidebarOccupies=false 时不多压会话栏', () => {
    const s = restoreLayoutSizes({ conversation: 760 }, 1600, true, false)
    expect(s.conversation).toBe(760)
  })
  it('缩窗后重夹（restore 传当前宽）：2400→1600 时先收会话栏、右区仍 ≥ 826', () => {
    const wide = restoreLayoutSizes({ sidebar: 400, conversation: 508 }, 2400, true)
    expect(wide.sidebar).toBe(400)
    expect(wide.conversation).toBe(508)
    // 1600 窗预算 = 1600-826-2 = 772；侧栏 400 占着 ⇒ 会话栏被收到 372（先收会话栏）
    const narrow = restoreLayoutSizes(wide, 1600, true)
    expect(narrow.sidebar).toBe(400)
    expect(narrow.conversation).toBe(372)
    expect(narrow.sidebar + narrow.conversation).toBe(1600 - 826 - 2)
  })
})

describe('resizeBy（拖拽位移）', () => {
  it('向右拖 +50：会话栏 508 → 558', () => {
    expect(resizeBy(INITIAL_LAYOUT_SIZES, 'conversation', 50, VIEWPORT, true).conversation).toBe(558)
  })
  it('向左拖 -999：夹到下限 360', () => {
    expect(resizeBy(INITIAL_LAYOUT_SIZES, 'conversation', -999, VIEWPORT, true).conversation).toBe(360)
  })
  it('向下拖 +20：底部面板 170', () => {
    expect(resizeBy(INITIAL_LAYOUT_SIZES, 'bottomPanel', 20, VIEWPORT, true).bottomPanel).toBe(170)
  })
  it('其它维度不受影响', () => {
    const s = resizeBy(INITIAL_LAYOUT_SIZES, 'explorer', 30, VIEWPORT, true)
    expect(s.explorer).toBe(240)
    expect(s.sidebar).toBe(264)
    expect(s.conversation).toBe(508)
    expect(s.bottomPanel).toBe(150)
  })
})

describe('restoreLayoutSizes（持久化回流）', () => {
  it('非法输入回落初始值', () => {
    expect(restoreLayoutSizes(null, VIEWPORT, true)).toEqual(INITIAL_LAYOUT_SIZES)
    expect(restoreLayoutSizes('x', VIEWPORT, true)).toEqual(INITIAL_LAYOUT_SIZES)
  })
  it('逐字段回落 + 夹取（sidebar 400 后，conversation 被余宽压到 500）', () => {
    const s = restoreLayoutSizes({ sidebar: 9999, conversation: 'bad', explorer: 500, bottomPanel: 10 }, VIEWPORT, true)
    expect(s.sidebar).toBe(400)
    expect(s.conversation).toBe(500)
    expect(s.explorer).toBe(360)
    expect(s.bottomPanel).toBe(96)
  })
  it('老窗口宽里存的会话栏 760：按当前窗宽再收（1600 窗 → 508）', () => {
    const s = restoreLayoutSizes({ conversation: 760 }, 1600, true)
    expect(s.conversation).toBe(508)
  })
})
