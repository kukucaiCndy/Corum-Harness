/**
 * 标题栏会话段防溢出守卫（2026-12-18 用户报障：打开编辑器后状态胶囊叠到编辑器标签行上）。
 *
 * 根因：会话段（统一标题栏本带）铺到对话区格右缘；打开编辑器后对话列只剩 ~500px，
 * 而状态胶囊（统计 + 子 Agent 胶囊）自然宽 >600px 且 `flex: none` 不收缩、祖先
 * 全都 `overflow: visible` ⇒ 直接画到相邻的编辑器标签行上、还抢走标签点击。
 *
 * 修法（A 线：裁切 + 渐省略）：
 *   ① 带子自己的 `.session` / `.sessionContent` 裁在列内（overflow: hidden）；
 *   ② 会话顶栏行 `.titleRow` / `.headerActions` 允许收缩（overflow: hidden + min-width: 0）；
 *   ③ 状态胶囊 `.agentStatusWrap` / `.agentStatusPill` 可收缩（flex: 0 1 auto），
 *      内部按「标签(1000) → 尾计数(100) → 统计(1)」的收缩权重分档省略。
 *
 * 这里只钉 CSS 契约（不渲染 DOM）；实机位置判据在 :9333 CDP 验证里。
 *
 * @module corum-ide-ui/tests/titlebar-session-band-overflow
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const CLIENT = join(import.meta.dirname, '../src/client')
const titlebarCss = readFileSync(
  join(import.meta.dirname, '../../corum-ui-titlebar/src/client/TitleBar.module.css'), 'utf8')
const conversationCss = readFileSync(
  join(import.meta.dirname, '../../../session/corum-ui-conversation/src/client/skeleton/ConversationRoot.module.css'), 'utf8')
const ideCss = readFileSync(join(CLIENT, 'AppFrame.module.css'), 'utf8')

/** 取一个 CSS 规则的块体（第一处匹配）。 */
function ruleOf(css: string, selector: string): string {
  const at = css.indexOf(`${selector} {`)
  if (at < 0) throw new Error(`rule not found: ${selector}`)
  const end = css.indexOf('}', at)
  // 去掉块内注释再断言（注释里会提到旧的 flex:none 写法，别让它误伤负向断言）。
  return css.slice(at, end).replace(/\/\*[\s\S]*?\*\//g, '')
}

describe('统一标题栏会话段不溢出到编辑器列', () => {
  it('TitleBar：.session 与 .sessionContent 都裁在列内', () => {
    expect(ruleOf(titlebarCss, '.session')).toMatch(/overflow:\s*hidden/)
    expect(ruleOf(titlebarCss, '.sessionContent')).toMatch(/overflow:\s*hidden/)
  })

  it('ConversationRoot：.titleRow 与 .headerActions 可收缩且裁切', () => {
    expect(ruleOf(conversationCss, '.titleRow')).toMatch(/overflow:\s*hidden/)
    const actions = ruleOf(conversationCss, '.headerActions')
    expect(actions).toMatch(/overflow:\s*hidden/)
    expect(actions).toMatch(/min-width:\s*0/)
    expect(actions).not.toMatch(/flex:\s*none/)
  })

  it('状态胶囊可收缩（不是 flex:none），且统计段本身允许 ellipsis 但优先级低于标签', () => {
    const wrap = ruleOf(ideCss, '.agentStatusWrap')
    const pill = ruleOf(ideCss, '.agentStatusPill')
    expect(wrap).toMatch(/flex:\s*0 1 auto/)
    expect(pill).toMatch(/flex:\s*0 1 auto/)
    expect(pill).not.toMatch(/flex:\s*none/)
    // 分档压缩权重：标签 shrink 1000 > 尾计数 shrink 100 > 统计 shrink 1。
    expect(ruleOf(ideCss, '.agentCapsuleLabel')).toMatch(/flex:\s*0 1000 auto/)
    expect(ruleOf(ideCss, '.agentStats')).toMatch(/flex:\s*0 1 auto/)
    expect(ideCss).toMatch(/\.agentCapsuleMore,\n\.agentCapsuleDone,\n\.agentCapsuleAborted \{\s*\n\s*flex:\s*0 100 auto/)
  })

  it('状态点/箭头不被压缩（flex:none 保留）', () => {
    expect(ruleOf(ideCss, '.agentStatusDot')).toMatch(/flex:\s*none/)
    expect(ruleOf(ideCss, '.agentChev')).toMatch(/flex:\s*none/)
  })
})
