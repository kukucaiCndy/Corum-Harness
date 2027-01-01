/**
 * 角封展开态 · 卡 1 / 卡 2（设计源 `AI 会话.pen` → `uqkB6` 空态稿「布局不变」）。
 *
 * 钉住：
 * - 布局不变：空态也恒渲染环、压缩行、两格 metrics、子 Agent 区（及卡 2 右列全部骨架），
 *   字段缺席只换灰色「—」（#676257），无 tooltip / title；
 * - 卡 1 ↔ 卡 2 展开同高不变量：档 A 恒 380、档 B（点「查看全部」展开列表）恒 458；
 * - 「压缩」按钮是真手动压缩动作：点击触发 `onCompact`（`InputBar` 内接 `/compact`），
 *   置灰仍可点（不 disabled），pending 期间防抖；
 * - 子 Agent 链接规则保留：3 行收起 → 点开最多 6 行（>6 余量纯文本、≤6 无链接，无「收起」）。
 */
import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  BAR_OPACITIES, SealCard, SPEED_PLACEHOLDER_BARS, SUBS_COLLAPSED_ROWS, SUBS_MAX_ROWS,
  countSealCompressions, deriveSealSubagents,
} from '../src/client/skeleton/SealCard.tsx'
import { Seal } from '../src/client/skeleton/Seal.tsx'
import { isSealOutsideTarget, watchSealOutsideDismiss } from '../src/client/skeleton/seal-dismiss.ts'

const sealCssSource = readFileSync(resolve(import.meta.dirname, '../src/client/skeleton/SealCard.module.css'), 'utf8')

const SEGMENTS = [
  { key: 'dialog', label: '对话', percent: 52, color: '#A9ACFF' },
  { key: 'tools', label: '工具', percent: 18, color: '#5FD3A6' },
  { key: 'system', label: '系统', percent: 12, color: '#F0B25C' },
  { key: 'free', label: '其他', percent: 18, color: '#6E6960' },
]

// 复用仓库已有 domino 测真实点击（不新增测试依赖），仅下方交互用例使用。
const store = resolve(import.meta.dirname, '../../../../../node_modules/.pnpm')
const dominoPkg = readdirSync(store).find(name => name.startsWith('@mixmark-io+domino@'))!
const { createWindow } = createRequire(import.meta.url)(join(store, dominoPkg, 'node_modules/@mixmark-io/domino'))

let domWindow: { document: Document } | undefined
let root: Root | undefined

beforeEach(() => {
  const window = createWindow('<html><body><div id="root"></div></body></html>')
  domWindow = window as unknown as { document: Document }
  Object.assign(globalThis, {
    window, document: window.document, HTMLElement: window.HTMLElement,
    Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
  })
  root = createRoot(window.document.getElementById('root')!)
})

afterEach(async () => {
  if (root !== undefined) await act(async () => root!.unmount())
  root = undefined
  domWindow = undefined
  vi.unstubAllGlobals()
})

describe('卡 1（uqkB6 空态布局不变）', () => {
  it('有环数据 ⇒ 渲 6.72 细环 + 四段图例（第四段「其他」）+ 中心占用读数', () => {
    const html = renderToStaticMarkup(h(SealCard, { occupancyPercent: 19, segments: SEGMENTS }))
    expect(html).toContain('data-celer-seal-card="true"')
    expect(html).toContain('data-seal-occupancy="true"')
    expect(html).toContain('19%')
    for (const key of ['dialog', 'tools', 'system', 'free']) {
      expect(html).toContain(`data-seal-segment="${key}"`)
    }
    expect(html).toContain('stroke-width="6.72"')
    expect(html).not.toContain('stroke-width="12"')
    expect((html.match(/<path[^>]*stroke-width="6.72"/g) ?? []).length).toBe(4)
    expect(html).toContain('其他')
    expect(html).not.toContain('未用')
    expect(html).not.toContain('title=')
  })

  it('空态（无 segments / 0 子 Agent）⇒ 环、压缩行、两格 metrics、子 Agent 区全部恒渲染，灰色占位齐全', () => {
    const html = renderToStaticMarkup(h(SealCard, {}))
    expect(html).toContain('data-celer-seal-card="true"')
    // 环恒渲染：中心「—」+「占用」#676257，4 段 #3A3833 灰弧，图例圆点保留彩色、数值「—」
    expect(html).toContain('data-seal-occupancy="true"')
    expect(html).toContain('stroke="#3A3833"')
    expect((html.match(/data-seal-segment-placeholder=/g) ?? []).length).toBe(4)
    expect(html).toContain('#A9ACFF') // 图例圆点保留彩色
    expect(html).toContain('#676257')
    expect(html).toContain('占用')
    // 压缩行：「尚未压缩」+ 置灰但可点「压缩」按钮（无 disabled 属性）
    expect(html).toContain('data-seal-compress="true"')
    expect(html).toContain('尚未压缩')
    expect(html).toContain('data-seal-compress-btn="true"')
    expect(html).not.toContain('disabled=""')
    // 两格 metrics：缓存命中 —、费用预估 — 恒在
    expect(html).toContain('缓存命中')
    expect(html).toContain('费用预估')
    expect(html).toContain('data-seal-cache-hit="true"')
    expect(html).toContain('data-seal-cost="true"')
    // 左列固定 2 条 1px 分隔线（ctx→compress→metrics→subs 之间）
    expect((html.match(/class="[^"]*divider[^"]*"/g) ?? []).length).toBe(2)
    // 子 Agent 头 + 0 运行 · 共 0（#676257）+ 3 行占位 + 「暂无子 Agent」
    expect(html).toContain('子 AGENT')
    expect(html).toContain('data-seal-subs-summary="true">0 运行 · 共 0')
    expect((html.match(/data-seal-subs-placeholder=/g) ?? []).length).toBe(3)
    expect(html).toContain('data-seal-subs-hint="true">暂无子 Agent')
    expect(html).toContain('#676257')
    expect(html).not.toContain('title=')
    // 档 A 定高 380
    expect(html).toContain('data-height-tier="a"')
    expect(html).toContain('height:380px')
  })

  it('缓存命中与压缩计数有数据时写真实值，无压缩计数时按钮置灰有计数时高亮', () => {
    const withCache = renderToStaticMarkup(h(SealCard, { occupancyPercent: 19, segments: SEGMENTS, cacheHitPercent: 68, compressionsDone: 2, compressionsTotal: 5 }))
    expect(withCache).toContain('data-seal-cache-hit="true"')
    expect(withCache).toContain('68%')
    expect(withCache).toContain('已压缩 2/5 轮')
    expect(withCache).toContain('费用预估')

    const partial = renderToStaticMarkup(h(SealCard, { segments: SEGMENTS }))
    expect(partial).not.toContain('data-seal-segment="dialog"') // 无 occupancyPercent 视为环空态
    expect(partial).toContain('缓存命中')
  })

  it('非纯空态统一显示「已压缩 N/5 轮」（0 次显示「已压缩 0/5 轮」），纯空态才显示「尚未压缩」', () => {
    const one = renderToStaticMarkup(h(SealCard, { occupancyPercent: 32, segments: SEGMENTS, compressionsDone: 1 }))
    expect(one).toContain('已压缩 1/5 轮')
    expect(one).not.toContain('尚未压缩')
    expect(one.match(/<div[^>]*data-seal-compress="true"[^>]*>[\s\S]*?<\/button>/)![0]).toContain('stroke="#969188"')

    const zero = renderToStaticMarkup(h(SealCard, { occupancyPercent: 32, segments: SEGMENTS, compressionsDone: 0 }))
    expect(zero).toContain('已压缩 0/5 轮')
    expect(zero).not.toContain('尚未压缩')

    const undefinedCount = renderToStaticMarkup(h(SealCard, { occupancyPercent: 32, segments: SEGMENTS }))
    expect(undefinedCount).toContain('已压缩 0/5 轮')
    expect(undefinedCount).not.toContain('尚未压缩')

    const empty = renderToStaticMarkup(h(SealCard, {}))
    expect(empty).toContain('尚未压缩')
    expect(empty).not.toContain('/5 轮')
  })

  it('countSealCompressions：手动落盘(manual-compaction/compaction 非空)与自动压缩互斥相加，排除未落盘/失败命令', () => {
    const summary = { kind: 'compaction', shadowedItemCount: 5, shadowedTokenCount: 8418 }
    const nodes = [
      // 手动压缩落盘：commandDefinition 产出 kind='manual-compaction'
      { kind: 'manual-compaction', data: { command: { name: 'compact', outcome: { kind: 'success', text: 'Compacted 5 history items' } }, compaction: summary } },
      // 自动压缩（compaction.ts 已排除带 sourceCommandId 的，不会与上面重复）
      { kind: 'compaction', data: summary },
      // 「无可压缩历史」：command 成功但无 checkpoint（compaction === null）⇒ 不计
      { kind: 'manual-compaction', data: { command: { name: 'compact', outcome: { kind: 'success', text: 'Nothing to compact' } }, compaction: null } },
      // 失败 / 进行中 / 其它命令 ⇒ 不计
      { kind: 'manual-compaction', data: { command: { name: 'compact', outcome: { kind: 'error' } }, compaction: summary } },
      { kind: 'manual-compaction', data: { command: { name: 'compact', outcome: null }, compaction: null } },
      { kind: 'command', data: { name: 'compact', outcome: { kind: 'success' } } },
      { kind: 'command', data: { name: 'goal', outcome: { kind: 'success' } } },
    ]
    expect(countSealCompressions(nodes)).toBe(2)
    expect(countSealCompressions([])).toBe(0)
  })

  it('子 Agent 有数据时显示真实名字与状态行、真实圆点色（非占位骨架）', () => {
    const html = renderToStaticMarkup(h(SealCard, {
      subagents: [
        { id: 'c1', name: '研究 · 索引对账', status: 'running', statusText: '进行中 · 已用时 4m 12s' },
        { id: 'c2', name: 'UI Designer · 顶栏稿', status: 'done', statusText: '已完成 · 2m 04s' },
        { id: 'c3', name: '排队任务' },
      ],
    }))
    expect(html).toContain('1 运行 · 共 3')
    expect(html).not.toContain('0 运行 · 共 0')
    expect((html.match(/data-seal-sub-row="true"/g) ?? []).length).toBe(3)
    expect((html.match(/data-seal-sub-status="true"/g) ?? []).length).toBe(2)
    expect(html).toContain('研究 · 索引对账')
    expect(html).toContain('进行中 · 已用时 4m 12s')
    expect(html).toContain('已完成 · 2m 04s')
    expect(html).toContain('#5FD3A6')
    expect(html).toContain('#6E6960')
    expect(html).not.toContain('data-seal-subs-placeholder')
    expect(html).not.toContain('暂无子 Agent')
    expect(html).not.toContain('收起')
  })

  it('deriveSealSubagents：真实字段映射（label→title→id8；running→已用时 / done→总用时 / 无行→无状态行；不写 Step x/y）', () => {
    const catalog = [
      { id: 'abcdef123456', label: '有标签', createdAt: 1000 },
      { id: 'ghijkl789012', createdAt: 1000 },
      { id: 'mnopqr345678', createdAt: 1000 },
      { id: 'zzzzzz999999', label: '未入列表', createdAt: 1000 },
    ]
    const states = [
      { running: true, updatedAt: 2000 },
      { running: false, updatedAt: 129_000, title: '子会话标题' },
      { running: false, updatedAt: 500 },
      undefined,
    ]
    const rows = deriveSealSubagents(catalog, states, 253_000)!
    expect(rows[0]).toEqual({ id: 'abcdef123456', name: '有标签', status: 'running', statusText: '进行中 · 已用时 4m 12s' })
    expect(rows[1]).toEqual({ id: 'ghijkl789012', name: '子会话标题', status: 'done', statusText: '已完成 · 2m 8s' })
    expect(rows[2]).toEqual({ id: 'mnopqr345678', name: 'mnopqr34', status: 'done', statusText: '已完成' })
    expect(rows[3]).toEqual({ id: 'zzzzzz999999', name: '未入列表' })
    for (const row of rows) expect(row.statusText ?? '').not.toContain('Step')
  })
})

describe('「压缩」按钮交互（手动压缩 /compact）', () => {
  it('置灰也可点：点击触发 onCompact 且不冒泡到外层点击；执行期间防抖', async () => {
    let resolveCompact!: (ok: boolean) => void
    const onCompact = vi.fn(() => new Promise<boolean>((res) => { resolveCompact = res }))
    const outerClick = vi.fn()
    await act(async () => {
      root!.render(h('div', { onClick: outerClick }, h(SealCard, { onCompact })))
    })
    const doc = domWindow!.document
    const btn = doc.querySelector('[data-seal-compress-btn]') as HTMLButtonElement
    expect(btn.getAttribute('disabled')).toBeNull()
    await act(async () => { btn.click() })
    expect(onCompact).toHaveBeenCalledTimes(1)
    // 第一次点击立即完成前再点一次 ⇒ 被 pending 防抖拦下
    await act(async () => { btn.click() })
    expect(onCompact).toHaveBeenCalledTimes(1)
    expect(btn.getAttribute('data-pending')).toBe('true')
    await act(async () => { resolveCompact(true) })
    expect(btn.getAttribute('data-pending') ?? null).toBeNull()
    // 完成后再次点击可重新触发
    await act(async () => { btn.click() })
    expect(onCompact).toHaveBeenCalledTimes(2)
    await act(async () => { resolveCompact(true) })
    expect(outerClick).not.toHaveBeenCalled()
  })

  it('onCompact 返回 false 或 reject 不抛异常；command 缺席走 onCompactUnavailable', async () => {
    const failing = vi.fn(() => Promise.reject(new Error('boom')))
    await act(async () => { root!.render(h(SealCard, { onCompact: failing })) })
    const btn = domWindow!.document.querySelector('[data-seal-compress-btn]') as HTMLButtonElement
    await act(async () => { btn.click() })
    expect(failing).toHaveBeenCalledTimes(1)
    expect(btn.getAttribute('data-pending') ?? null).toBeNull()

    const unavailable = vi.fn()
    await act(async () => { root!.render(h(SealCard, { onCompactUnavailable: unavailable })) })
    await act(async () => { btn.click() })
    expect(unavailable).toHaveBeenCalledTimes(1)
  })
})

describe('卡 2（与输入框同宽 · 右列完整骨架恒渲染）', () => {
  it('展开 + 有读数 ⇒ 右列读数/速度横排 + 底部「后台任务」「并行工作区」骨架都在', () => {
    const readouts = { tokensIn: 86400, tokensOut: 12100, thinkMs: 252000, durationMs: 754000, turns: 7, steps: 5 }
    const wide = renderToStaticMarkup(h(SealCard, {
      occupancyPercent: 19, segments: SEGMENTS, expanded: true, readouts, speed: { avgTps: 42.4, firstTokenMs: 1200 },
    }))
    expect(wide).toContain('data-expanded="true"')
    expect(wide).toContain('data-seal-wide="true"')
    expect(wide).toContain('data-seal-readout-block="true"')
    expect(wide).toContain('data-seal-speed-block="true"')
    expect(wide.indexOf('data-seal-readout-block="true"')).toBeLessThan(wide.indexOf('data-seal-speed-block="true"'))
    expect(wide).toContain('86.4k')
    expect(wide).toContain('12.1k')
    expect(wide).toContain('4m 12s')
    expect(wide).toContain('7 轮 · 5 步')
    expect(wide).toContain('首词元 1.2s')
    expect(wide).toContain('data-seal-bg-tasks="true"')
    expect(wide).toContain('后台任务')
    expect(wide).toContain('并行工作区')
    expect(wide).toContain('data-seal-workspaces="true"')
    expect(wide).not.toContain('title=')

    const narrow = renderToStaticMarkup(h(SealCard, { occupancyPercent: 19, segments: SEGMENTS, readouts }))
    expect(narrow).not.toContain('data-seal-wide')
  })

  it('卡 2 空态 ⇒ 6 格读数（含工具调用 —）+ 20 根灰柱 + 后台任务 5 行占位 + 并行工作区 3 行占位', () => {
    const html = renderToStaticMarkup(h(SealCard, { expanded: true }))
    expect((html.match(/data-seal-readout="/g) ?? []).length).toBe(6)
    for (const key of ['tokensIn', 'tokensOut', 'toolCalls', 'think', 'duration', 'turns']) {
      expect(html).toContain(`data-seal-readout="${key}"`)
    }
    expect(html).toContain('工具调用')
    expect(html).toContain('LLM 思考')
    expect(html).toContain('费用预估')
    expect(html).toContain('峰值 — · 首词元 — · 近 60s')
    expect(html).toContain('−60s')
    expect(html).toContain('现在')
    expect((html.match(/data-seal-bar="placeholder"/g) ?? []).length).toBe(20)
    expect(html).not.toContain('data-seal-bar="live"')
    // 空态灰柱：barsEmpty（#2A2A33）+ 20 根全部带递增 opacity（首根 0.4、末根 1）
    const bars = Array.from(html.matchAll(/<span[^>]*data-seal-bar="placeholder"[^>]*>/g), m => m[0])
    expect(bars).toHaveLength(20)
    for (let i = 0; i < 20; i += 1) {
      expect(bars[i]).toContain('opacity:' + String(BAR_OPACITIES[i]))
    }
    expect(bars[0]).toContain('style="height:10.2px;opacity:0.4"')
    expect(bars[19]).toContain('style="height:57.1px;opacity:1"')
    expect(sealCssSource).toMatch(/\.barsEmpty\s*\{[^}]*background:\s*#2A2A33/)
    expect((html.match(/data-seal-task-placeholder=/g) ?? []).length).toBe(5)
    expect(html).toContain('暂无后台任务')
    expect((html.match(/data-seal-ws-placeholder=/g) ?? []).length).toBe(3)
    expect(html).toContain('0 个 · 0 已合入')
    expect(html).not.toContain('title=')
  })

  it('卡 2 有 speed ⇒ 20 根正常态柱为 accent 色类且带 0.40→1 递增 opacity', () => {
    const html = renderToStaticMarkup(h(SealCard, { expanded: true, speed: { avgTps: 85 } }))
    const bars = Array.from(html.matchAll(/<span[^>]*data-seal-bar="live"[^>]*>/g), m => m[0])
    expect(bars).toHaveLength(20)
    expect(html).not.toContain('data-seal-bar="placeholder"')
    for (let i = 0; i < 20; i += 1) {
      expect(bars[i]).toContain('opacity:' + String(BAR_OPACITIES[i]))
      expect(bars[i]).toContain('height:' + String(SPEED_PLACEHOLDER_BARS[i]) + 'px')
    }
    expect(bars[0]).toContain('opacity:0.4')
    expect(bars[19]).toContain('opacity:1')
    // 正常态 accent 变量（#A9ACFF）定义在 barsNormal 规则中
    expect(sealCssSource).toMatch(/\.barsNormal\s*\{[^}]*background:\s*var\(--celer-brand-accent,\s*var\(--dsw-alias-brand-primary,\s*#A9ACFF\)\)/)
  })

  it('卡 2 展开宽度与输入框对齐：calc(100% + 2px) 补偿 1px padding box 偏移，带宽度过渡', () => {
    expect(sealCssSource).toMatch(/\.card\[data-expanded='true'\]\s*\{[^}]*width:\s*calc\(100% \+ 2px\)/)
    expect(sealCssSource).toMatch(/\.card\s*\{[^}]*left:\s*-1px/)
    expect(sealCssSource).toMatch(/\.card\s*\{[^}]*transition:\s*width 180ms/)
  })
})

describe('卡 1 ↔ 卡 2 高度一致性不变量 + 子 Agent 链接规则', () => {
  const makeSubs = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `c${String(i + 1)}`, name: `子 ${String(i + 1)}`, status: 'running' as const, statusText: '进行中 · 已用时 12s' }))

  it('上限常量：默认 3 条、封顶 6 条；灰柱 20 根', () => {
    expect(SUBS_COLLAPSED_ROWS).toBe(3)
    expect(SUBS_MAX_ROWS).toBe(6)
    expect(SPEED_PLACEHOLDER_BARS.length).toBe(20)
  })

  it('≤3 条：全列且不出链接；>3 条：默认只列前 3 条 + 链接写「查看全部 N 个 ›」', () => {
    const three = renderToStaticMarkup(h(SealCard, { subagents: makeSubs(3) }))
    expect(three).toContain('子 3')
    expect(three).not.toContain('data-seal-subs-toggle')
    expect(three).toContain('height:380px')

    const five = renderToStaticMarkup(h(SealCard, { subagents: makeSubs(5) }))
    expect(five).toContain('子 3')
    expect(five).not.toContain('子 4')
    expect(five).toContain('查看全部 5 个 ›')
    expect(five).toContain('aria-expanded="false"')
  })

  it('卡 1 ↔ 卡 2 档 A（默认 380）与档 B（点「查看全部」后 458）展开后高度完全一致', async () => {
    await act(async () => {
      root!.render(h(SealCard, { subagents: makeSubs(5), expanded: false }))
    })
    const doc = domWindow!.document
    const card = doc.querySelector('[data-celer-seal-card]') as HTMLElement
    expect(card.getAttribute('data-card-height')).toBe('380')
    expect(card.getAttribute('data-height-tier')).toBe('a')

    const toggle = doc.querySelector('[data-seal-subs-toggle]') as HTMLButtonElement
    await act(async () => { toggle.click() })
    // 点开后进入档 B：卡 1 高 458
    expect(card.getAttribute('data-card-height')).toBe('458')
    expect(card.getAttribute('data-height-tier')).toBe('b')
    expect(doc.querySelectorAll('[data-seal-sub-row="true"]').length).toBe(5)
    expect(doc.querySelector('[data-seal-subs-toggle]') ?? null).toBeNull()
    expect(doc.body.textContent).not.toContain('收起')

    // 同一档位展开成卡 2：卡 2 也是 458（绝不卡 1 高卡 2 矮）
    await act(async () => { root!.render(h(SealCard, { subagents: makeSubs(5), expanded: true })) })
    expect(card.getAttribute('data-card-height')).toBe('458')
    expect(card.getAttribute('style')).toContain('height: 458px')
    expect(card.getAttribute('data-expanded')).toBe('true')
  })

  it('N=8 真实点击后：只渲染 6 行 + 纯文本「其余 2 个在卡 2「后台任务」›」（非 button）', async () => {
    await act(async () => { root!.render(h(SealCard, { subagents: makeSubs(8) })) })
    const doc = domWindow!.document
    const toggle = doc.querySelector('[data-seal-subs-toggle]') as HTMLButtonElement
    await act(async () => { toggle.click() })
    expect(doc.querySelectorAll('[data-seal-sub-row="true"]').length).toBe(6)
    expect(doc.querySelector('[data-seal-subs-toggle]') ?? null).toBeNull()
    const rest = doc.querySelector('[data-seal-subs-rest]')
    expect(rest).not.toBeNull()
    expect(rest!.tagName.toLowerCase()).toBe('span')
    expect(rest!.textContent).toBe('其余 2 个在卡 2「后台任务」›')
    expect(doc.body.textContent).not.toContain('收起')
  })

  it('展开条 16×64：给了回调才渲；aria-expanded 跟着态走且无 title', () => {
    const collapsed = renderToStaticMarkup(h(SealCard, { onToggleExpanded: () => {} }))
    expect(collapsed).toContain('data-seal-expand-strip="true"')
    expect(collapsed).toContain('aria-expanded="false"')
    expect(collapsed).not.toContain('title=')
    const expanded = renderToStaticMarkup(h(SealCard, { expanded: true, readouts: { turns: 3 }, onToggleExpanded: () => {} }))
    expect(expanded).toContain('aria-expanded="true"')
    expect(renderToStaticMarkup(h(SealCard, {}))).not.toContain('data-seal-expand-strip')
  })
})

describe('压缩按钮配色与外部点击收起', () => {
  it('会话态（有 occupancy/segments、压缩 0 次）压缩按钮为 accent 紫，读数 #969188；纯空态才置灰', () => {
    const sessionHtml = renderToStaticMarkup(h(SealCard, { occupancyPercent: 32, segments: SEGMENTS, compressionsDone: 0 }))
    expect(sessionHtml).toContain('已压缩 0/5 轮')
    expect(sessionHtml).not.toContain('尚未压缩')
    expect(sessionHtml).toContain('data-seal-compact-btn="true"')
    // active class 挂在 compressBtn 上（形如 compressBtn compressBtnActive）
    const activeMatch = sessionHtml.match(/class="[^"]*compressBtn[^"]*compressBtnActive[^"]*"/)
    expect(activeMatch).not.toBeNull()
    const compressRow = sessionHtml.match(/<div[^>]*data-seal-compress="true"[^>]*>[\s\S]*?<\/button>/)![0]
    expect(compressRow).toContain('stroke="#969188"')
    expect(compressRow).not.toContain('stroke="#676257"')

    const countHtml = renderToStaticMarkup(h(SealCard, { occupancyPercent: 32, segments: SEGMENTS, compressionsDone: 2, compressionsTotal: 5 }))
    expect(countHtml).toContain('已压缩 2/5 轮')
    expect(countHtml.match(/class="[^"]*compressBtn[^"]*compressBtnActive[^"]*"/)).not.toBeNull()

    const emptyHtml = renderToStaticMarkup(h(SealCard, {}))
    expect(emptyHtml).toContain('尚未压缩')
    expect(emptyHtml.match(/class="[^"]*compressBtnActive[^"]*"/)).toBeNull()
    const emptyRow = emptyHtml.match(/<div[^>]*data-seal-compress="true"[^>]*>[\s\S]*?<\/button>/)![0]
    expect(emptyRow).toContain('stroke="#676257"')

    // CSS 规则本身：active 态描边 #F2EFE552、文字 accent，hover 轻微底色
    expect(sealCssSource).toContain('.compressBtnActive {')
    expect(sealCssSource).toMatch(/\.compressBtnActive\s*\{[^}]*border-color:\s*#F2EFE552;[^}]*color:\s*var\(--celer-brand-accent,\s*#A9ACFF\)/)
    expect(sealCssSource).toMatch(/\.compressBtnActive:hover\s*\{[^}]*rgba\(169,\s*172,\s*255,\s*0\.12\)/)
  })

  it('外部 pointerdown / Esc 关闭卡片；点 card 内、strip、anchor 不关；cleanup 移除监听', async () => {
    const doc = domWindow!.document
    const onDismiss = vi.fn()
    const onToggleExpanded = vi.fn()
    const onAnchorClick = vi.fn()
    const anchorHtml = renderToStaticMarkup(h(Seal, { onToggle: onAnchorClick }))
    expect(anchorHtml).toContain('data-seal-anchor="true"')

    await act(async () => {
      root!.render(
        h('div', null,
          h('div', { dangerouslySetInnerHTML: { __html: anchorHtml } }),
          h(SealCard, { occupancyPercent: 32, segments: SEGMENTS, expanded: true, onToggleExpanded }),
          h('button', { type: 'button', id: 'outside-btn' }, '外部'),
        ),
      )
    })

    const stop = watchSealOutsideDismiss(doc, onDismiss)
    const firePointer = (el: Element): void => {
      const ev = new (domWindow as unknown as { Event: new (t: string, init?: { bubbles?: boolean }) => Event }).Event('pointerdown', { bubbles: true })
      el.dispatchEvent(ev)
    }
    const fireKey = (key: string): void => {
      const ev = new (domWindow as unknown as { Event: new (t: string, init?: { bubbles?: boolean }) => Event }).Event('keydown', { bubbles: true })
      Object.defineProperty(ev, 'key', { value: key })
      doc.dispatchEvent(ev)
    }

    const card = doc.querySelector('[data-seal-card-root]')!
    const strip = doc.querySelector('[data-seal-expand-strip]')!
    const anchor = doc.querySelector('[data-seal-anchor]')!
    const coin = doc.querySelector('[data-seal-anchor] button')!
    const cacheHit = doc.querySelector('[data-seal-cache-hit]')!

    // 卡内点击、展开条、角封锚点都不算外部 ⇒ 不触发关闭回调
    firePointer(card)
    firePointer(cacheHit)
    firePointer(strip)
    firePointer(anchor)
    firePointer(coin)
    expect(isSealOutsideTarget(card)).toBe(false)
    expect(isSealOutsideTarget(strip)).toBe(false)
    expect(isSealOutsideTarget(coin)).toBe(false)
    expect(onDismiss).not.toHaveBeenCalled()

    // 点 strip 自身 onClick 只切 onToggleExpanded（正常收卡 2 → 卡 1），不触发外部关闭
    await act(async () => { (strip as HTMLButtonElement).click() })
    expect(onToggleExpanded).toHaveBeenCalledTimes(1)
    expect(onDismiss).not.toHaveBeenCalled()

    // 外部元素 / body 触发关闭
    firePointer(doc.getElementById('outside-btn')!)
    expect(onDismiss).toHaveBeenCalledTimes(1)
    firePointer(doc.body)
    expect(onDismiss).toHaveBeenCalledTimes(2)

    // Esc 触发关闭，其它键不触发
    fireKey('Enter')
    expect(onDismiss).toHaveBeenCalledTimes(2)
    fireKey('Escape')
    expect(onDismiss).toHaveBeenCalledTimes(3)

    // cleanup 后不再触发
    stop()
    firePointer(doc.body)
    fireKey('Escape')
    expect(onDismiss).toHaveBeenCalledTimes(3)
  })
})
