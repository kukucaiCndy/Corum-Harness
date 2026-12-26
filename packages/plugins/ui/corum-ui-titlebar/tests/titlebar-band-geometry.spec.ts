/**
 * 标题栏带子的横向几何（2026-12-18 用户报障）：
 * 「Windows 的最小化/最大化/关闭按钮在编辑器出现后并不是放在右上角的」。
 *
 * 根因 = 带子只铺到对话区右缘（bandWidth），窗口按钮是带子最后一个元素 ⇒
 * 打开编辑器（对话区变窄）后按钮跟着落在对话区右缘（画面中间）。修法 = 壳把
 * bandWidth 铺到窗口右缘、另给 sessionRight（对话区右缘），会话段止于对话区
 * 右缘、右侧出 `.dragTail` 拖拽填充，按钮贴带子最右缘（窗口右上角）。
 * 本 spec 钉死 `titlebarBandGeometry` 的几条算例。
 */
import { describe, expect, it } from 'vitest'
import { titlebarBandGeometry, WINDOW_CONTROLS_WIDTH } from '../src/client/titlebar-band-geometry.ts'

const base = {
  bandWidth: 1728,
  controlsWidth: 320,
  leftColumnReserve: 76,
  showWindowControls: true,
  floating: false,
} as const

describe('titlebarBandGeometry — win32/linux（自绘窗口按钮贴窗口右上角）', () => {
  it('编辑器隐藏（对话区到窗口右缘）：会话段吃满到按钮前，尾部填充 0', () => {
    const g = titlebarBandGeometry({ ...base, sessionRight: 1728 })
    // 会话段 = 1728 − 320 − 138（按钮） = 1270；尾部 0
    expect(g.sessionWidth).toBe(1728 - 320 - WINDOW_CONTROLS_WIDTH)
    expect(g.tailWidth).toBe(0)
  })

  it('编辑器打开（对话区右缘 1177）：会话段止于对话区右缘，右侧是尾部拖拽填充', () => {
    const g = titlebarBandGeometry({ ...base, sessionRight: 1177 })
    // 会话段 = 1177 − 320 = 857（按钮在窗口最右，不占会话段——1177 < 1728−138）
    expect(g.sessionWidth).toBe(857)
    // 尾部 = 1728 − 138 − (320 + 857) = 413（编辑器上方那一段，纯拖拽）
    expect(g.tailWidth).toBe(1728 - WINDOW_CONTROLS_WIDTH - (320 + 857))
  })

  it('对话区右缘逼近窗口右缘时，会话段要给窗口按钮让路（不重叠）', () => {
    const g = titlebarBandGeometry({ ...base, sessionRight: 1720 })
    // min(1720, 1728) − 320 − 138 = 1270；sessionEnd = 320+1270 = 1590 = 1728−138
    expect(g.sessionWidth).toBe(1270)
    expect(g.tailWidth).toBe(0)
  })

  it('带宽取控件段宽（对话区极窄）：会话段 0、尾部不出现负值', () => {
    const g = titlebarBandGeometry({ ...base, bandWidth: 400, controlsWidth: 320, sessionRight: 400 })
    expect(g.sessionWidth).toBe(Math.max(0, 400 - 320 - WINDOW_CONTROLS_WIDTH))
    expect(g.tailWidth).toBeGreaterThanOrEqual(0)
  })

  it('窗口比控件段还窄：会话段与尾部都不会是负数', () => {
    const g = titlebarBandGeometry({ ...base, bandWidth: 200, controlsWidth: 320, sessionRight: 200 })
    expect(g.sessionWidth).toBe(0)
    expect(g.tailWidth).toBeGreaterThanOrEqual(0)
  })
})

describe('titlebarBandGeometry — macOS/浮窗（无自绘窗口按钮，行为不变）', () => {
  it('macOS：无窗口按钮，sessionRight 缺省 = bandWidth（旧语义），会话段吃满带子余宽', () => {
    const g = titlebarBandGeometry({
      bandWidth: 1177, controlsWidth: 320, leftColumnReserve: 76,
      showWindowControls: false, floating: false,
    })
    expect(g.sessionWidth).toBe(1177 - 320)
    expect(g.tailWidth).toBe(0)
  })

  it('macOS：即便传了 sessionRight 也不会挤出尾部填充（showWindowControls=false）', () => {
    const g = titlebarBandGeometry({
      bandWidth: 1728, sessionRight: 1177, controlsWidth: 320, leftColumnReserve: 76,
      showWindowControls: false, floating: false,
    })
    expect(g.sessionWidth).toBe(1177 - 320)
    expect(g.tailWidth).toBe(0)
  })

  it('浮窗：会话段自 leftColumnReserve 起（无窗口按钮）', () => {
    const g = titlebarBandGeometry({
      bandWidth: 900, controlsWidth: 0, leftColumnReserve: 66,
      showWindowControls: false, floating: true,
    })
    expect(g.sessionWidth).toBe(900 - 66)
    expect(g.tailWidth).toBe(0)
  })
})
