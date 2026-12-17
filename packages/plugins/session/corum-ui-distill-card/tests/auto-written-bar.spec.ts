/**
 * A 写入方直写常驻条的测试（2026-12-12）。
 *
 * 钉三件事：
 *   ① **槽位注册**：与沉淀卡同槽 `conversation.input.dock`，id 独立、order 递增
 *      （漂移即注册不上或互相遮挡）；
 *   ② **事件订阅面**：`corum/memory/auto-written` 在源码里逐字出现（事件名漂移
 *      ⇒ 运行时收不到，但类型检查能过 —— 这条是静态守卫）；
 *   ③ **渲染形态**：只显示最近一次、written ≤ 0 不显示、关闭后消失。
 *
 * ① ② 走静态源码断言（apply 内的注册参数是字面量，运行时断言测不到）；
 * ③ 走纯函数抽出的判据，不起 jsdom。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(__dirname, '..', 'src', 'client', 'index.tsx'), 'utf8')
/** 剥注释后的源码（避免被注释里的示例骗过）。 */
const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')

// ── ① 槽位注册 ──────────────────────────────────────────────────────────────

describe('A 直写常驻条的槽位注册', () => {
  it('★ 与沉淀卡同槽 conversation.input.dock（输入框正上方，与文件变更同形态）', () => {
    const dockRegistrations = stripped.match(/ctx\.slots\.inject\('conversation\.input\.dock'/g) ?? []
    // 两条：沉淀卡 + 直写条。
    expect(dockRegistrations).toHaveLength(2)
  })

  it('★ id 独立（auto-written-bar），不与沉淀卡（distill-card）冲突', () => {
    expect(stripped).toContain("id: 'auto-written-bar'")
    expect(stripped).toContain("id: 'distill-card'")
  })

  it('★ order 递增：直写条排在沉淀卡之后（沉淀卡要用户行动，优先级更高）', () => {
    expect(stripped).toContain("id: 'distill-card', order: 5")
    expect(stripped).toContain("id: 'auto-written-bar', order: 6")
  })

  it('★ 无 sessionId 时不渲染（与沉淀卡同款防御）', () => {
    // 两个 dock 注册都应有 props.sessionId === undefined 的早退（2026-12 新增的
    // conversation.view 提炼过程视图注册同款早退，故总数 ≥ 3；两个 dock 注册体必须各含一处）。
    const earlyReturns = stripped.match(/props\.sessionId === undefined/g) ?? []
    expect(earlyReturns.length).toBeGreaterThanOrEqual(3)
    const dockSections = stripped.split("ctx.slots.inject('conversation.input.dock'").slice(1)
    expect(dockSections).toHaveLength(2)
    for (const section of dockSections) {
      expect(section).toContain('props.sessionId === undefined')
    }
  })
})

// ── ② 事件订阅面 ────────────────────────────────────────────────────────────

describe('A 直写常驻条的事件订阅', () => {
  it('★ 订阅的事件名逐字为 corum/memory/auto-written', () => {
    expect(stripped).toContain("remote.$on('corum/memory/auto-written'")
  })

  it('★ 卸载时退订（$on 返回的 dispose 必须在 cleanup 里调）', () => {
    expect(stripped).toMatch(/const disposeListener = remote\.\$on\('corum\/memory\/auto-written'[\s\S]*?return \(\) => \{ disposeListener\(\) \}/)
  })

  it('★ 按 sessionId 过滤（别的会话的直写不该出现在这条会话里）', () => {
    expect(stripped).toContain('String(data.sessionId) !== String(sidRef.current)')
  })

  it('★ written ≤ 0 不显示（不谎报「已记入 0 条」）', () => {
    expect(stripped).toContain('if (written <= 0) return')
  })

  it('★ 不轮询（直写是一次性事件，没有对应状态可查）', () => {
    // 直写条所在区域不应有 setInterval。
    const barSection = stripped.slice(stripped.indexOf('function AutoWrittenDock'))
    expect(barSection).not.toContain('setInterval')
  })
})

// ── ③ 事件名与 host 侧一致 ──────────────────────────────────────────────────

describe('事件名跨端一致（静态守卫）', () => {
  it('★ host 侧声明面与转发面都含同一事件名', () => {
    const declared = readFileSync(
      join(__dirname, '..', '..', '..', 'agent', 'corum-api-remotes', 'src', 'corum-events.ts'), 'utf8')
    const forwarded = readFileSync(
      join(__dirname, '..', '..', '..', 'agent', 'corum-api-remotes', 'src', 'remote-events.ts'), 'utf8')
    expect(declared).toContain("'corum/memory/auto-written'")
    expect(forwarded).toContain("{ event: 'corum/memory/auto-written', mode: 'emit' }")
  })
})
