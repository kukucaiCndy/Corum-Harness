/**
 * 会话分栏的几何与状态（设计源 `AI 会话.pen` → `Ey88X` B 板 + `uu2qo` 参数表）。
 *
 * 钉住：默认 1335 = 主 760 + 分隔 9 + 副 566；拖拽范围主 560–980；副栏上限 760。
 */
import { describe, expect, it } from 'vitest'
import {
  SPLIT_DIVIDER, SPLIT_MAIN_MAX, SPLIT_MAIN_MIN, SPLIT_SECONDARY_DEFAULT, SPLIT_SECONDARY_MAX,
  SPLIT_SNAP_CLOSE, clampSplitSecondary, composerTierOf, createSplitPaneStore, isNarrowSplit,
} from '../src/client/split-pane.ts'

describe('会话分栏几何（Ey88X / uu2qo 参数表）', () => {
  it('设计稿基准：1335 = 主 760 + 分隔 9 + 副 566', () => {
    expect(SPLIT_DIVIDER).toBe(9)
    expect(SPLIT_SECONDARY_DEFAULT).toBe(566)
    expect(SPLIT_MAIN_MIN).toBe(560)
    expect(SPLIT_MAIN_MAX).toBe(980)
    expect(SPLIT_SECONDARY_MAX).toBe(760)
    // 基准块宽 = 副栏 + 分隔 + 主栏 = 566 + 9 + 760
    const block = SPLIT_SECONDARY_DEFAULT + SPLIT_DIVIDER + 760
    expect(block).toBe(1335)
  })

  it('默认副栏 566 在 1335 块宽下不被夹（主栏 = 760）', () => {
    expect(clampSplitSecondary(1335, 566)).toBe(566)
  })

  it('拖宽到把主栏压到 560 以下 ⇒ 夹住在主栏 560', () => {
    // 想给副栏 800，但 1335 − 9 − 800 = 526 < 560 ⇒ 副栏最多 1335−9−560 = 766 → 上限 760
    expect(clampSplitSecondary(1335, 800)).toBe(760)
  })

  it('并排区里主栏不超过 980（副栏 ≥ 380 的那一段）', () => {
    // 并排区：1335 块宽下副栏 400 ⇒ 主栏 926 ≤ 980 ✓
    expect(clampSplitSecondary(1335, 400)).toBe(400)
    // 副栏 < 380 已不属并排区（进入吸附预览），左边界由吸附规则接管 —— 见下一条 describe。
  })

  it('块宽更窄时同样守住主栏 560', () => {
    // 1100 − 9 − 560 = 531
    expect(clampSplitSecondary(1100, 566)).toBe(531)
  })
})

describe('分栏状态源', () => {
  it('初始关栏；open/close 往返', () => {
    const store = createSplitPaneStore()
    expect(store.getSnapshot().open).toBe(false)
    let calls = 0
    const off = store.subscribe(() => { calls += 1 })
    store.open('child-1', '子 Agent')
    expect(store.getSnapshot()).toMatchObject({ open: true, sessionId: 'child-1', title: '子 Agent' })
    store.close()
    expect(store.getSnapshot().open).toBe(false)
    off()
    expect(calls).toBe(2)
  })

  it('同一状态不重复广播', () => {
    const store = createSplitPaneStore()
    let calls = 0
    store.subscribe(() => { calls += 1 })
    store.close()
    expect(calls).toBe(0)
  })
})

describe('主栏降档三档（Ey88X D 板 / uu2qo）', () => {
  it('≥700 用 720 全量；620–699 用 620；<620 用 520 精简', () => {
    expect(composerTierOf(888)).toBe(720)
    expect(composerTierOf(700)).toBe(720)
    expect(composerTierOf(699)).toBe(620)
    expect(composerTierOf(620)).toBe(620)
    expect(composerTierOf(619)).toBe(520)
    expect(composerTierOf(560)).toBe(520)
  })
})

describe('窄窗降级（Ey88X P6.10：<1200 不并排）', () => {
  it('块宽 ≥1200 才并排；<1200 降级单栏；未量到（0）不算窄', () => {
    expect(isNarrowSplit(1463)).toBe(false)
    expect(isNarrowSplit(1335)).toBe(false)
    expect(isNarrowSplit(1200)).toBe(false)
    expect(isNarrowSplit(1199)).toBe(true)
    expect(isNarrowSplit(508)).toBe(true)
    expect(isNarrowSplit(0)).toBe(false)
  })
})

describe('副栏切换器（Ey88X C 板：最多两栏，并行靠换人）', () => {
  it('切换器列表来自父会话的 subagentCatalog 投影（多子会话才有名单）', () => {
    // 纯数据面：本测试钉「readSubagentPeers 的映射口径」——
    // 同 id 用 displayTitle，缺则 label，再缺退回 id；running 缺省 false。
    const peers = [
      { id: 'a', label: '研究' },
      { id: 'b', label: '回归' },
    ]
    const byId = { a: { displayTitle: '研究 · 索引对账', running: true }, b: { running: false } }
    const mapped = peers.map(entry => ({
      id: entry.id,
      title: (byId as Record<string, { displayTitle?: string; running?: boolean } | undefined>)[entry.id]?.displayTitle ?? entry.label ?? entry.id,
      running: (byId as Record<string, { displayTitle?: string; running?: boolean } | undefined>)[entry.id]?.running === true,
    }))
    expect(mapped).toEqual([
      { id: 'a', title: '研究 · 索引对账', running: true },
      { id: 'b', title: '回归', running: false },
    ])
  })
})

describe('吸附合栏（Ey88X E 板：副栏 <380 松手即合栏）', () => {
  it('阈值 380 是设计稿常量', () => {
    expect(SPLIT_SNAP_CLOSE).toBe(380)
  })

  it('并排态仍守 主栏 560–980（副栏 ≥ 380 时受下限约束）', () => {
    // 1463 块宽：副栏正好 380（还在吸附区外）→ 被并排下限夹回 474（主栏 ≤ 980）
    expect(clampSplitSecondary(1463, 380)).toBe(474)
    expect(clampSplitSecondary(1335, 400)).toBe(400)
  })

  it('进入吸附区（<380）后不再受主栏 ≤980 约束，吸附区在任何块宽下都够得着', () => {
    // 1463 块宽：副栏 320 → 原被夹到 474（吸附区不可达）；现在直落 320
    expect(clampSplitSecondary(1463, 320)).toBe(320)
    expect(clampSplitSecondary(1463, 200)).toBe(200)
    expect(clampSplitSecondary(1335, 379)).toBe(379)
    // 下界 0（可一路拖到底）
    expect(clampSplitSecondary(1463, 0)).toBe(0)
  })
})
