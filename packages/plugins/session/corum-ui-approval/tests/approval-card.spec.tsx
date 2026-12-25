/**
 * 审批卡（设计源 `AI 会话.pen` → `pg00400` 定稿 vP9D1）的渲染回归网。
 *
 * 钉住三件事（2026-12-25 P3.4 重写后的形态）：
 *  1. **三选项平铺**：允许一次 / 允许这类 / 拒绝 —— 不再是旧的「拆分按钮 + 允许方式浮层」；
 *  2. **head 是工具名 + 越权原因 + 等待审批 chip**（不是「avatar + 名 + 等待审批」）；
 *  3. 卡底有「Agent 在这里暂停，等你决定（不超时、不自动放行）」提示行。
 *
 * 用 React SSR：验结构/文案，不验像素（像素在 :9333 实机走查）。
 */
import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { ApprovalPanel } from '../src/client/ApprovalPanel.tsx'
import { PendingApproval } from '../src/client/contract/slots.ts'
import { en, zh } from '../src/client/locales.ts'

const dict = (english: boolean): Record<string, string> =>
  english ? en : (zh as unknown as Record<string, string>)

function render(overrides: { english?: boolean; reason?: string | null; always?: boolean } = {}): string {
  const dictionary = dict(overrides.english === true)
  const pending = new PendingApproval(
    'session-approval-spec' as SessionId,
    {
      toolName: 'bash',
      reason: overrides.reason === null
        ? undefined
        : (overrides.reason ?? '这一步会写入工作区之外的 shell 配置，按当前「Workspace Write」档位需要你点头。'),
    } as never,
    { allowsAlwaysAllow: overrides.always !== false, alwaysAllowScope: 'escalation' },
  )
  const t = ((key: string, params?: Record<string, unknown>) => {
    const text = dictionary[key] ?? key
    return params === undefined
      ? text
      : Object.entries(params).reduce((acc, [k, v]) => acc.replace(`{${k}}`, String(v)), text)
  }) as never
  const props = {
    matched: pending,
    renderSlot: () => null,
    t,
  } as unknown as Parameters<typeof ApprovalPanel>[0]
  return renderToStaticMarkup(<ApprovalPanel {...props} />).replace(/<!--.*?-->/g, '')
}

describe('approval card (pg00400 定稿 vP9D1)', () => {
  it('head shows the tool name, the escalation reason and the waiting chip', () => {
    const html = render()
    expect(html).toContain('bash')
    expect(html).toContain('· 请求授权（越权写入工作区之外）')
    expect(html).toContain('等待审批')
  })

  it('shows the requester reason sentence', () => {
    const html = render()
    expect(html).toContain('这一步会写入工作区之外的 shell 配置，按当前「Workspace Write」档位需要你点头。')
  })

  it('offers the three flat options (allow once / allow this kind / reject)', () => {
    const html = render()
    expect(html).toContain('允许一次')
    expect(html).toContain('允许这类')
    expect(html).toContain('拒绝')
  })

  it('no longer renders the split "allow options" popover (old v1 shape)', () => {
    const html = render()
    expect(html).not.toContain('允许方式')
    expect(html).not.toContain('本会话始终允许')
  })

  it('carries the bottom note that the Agent is paused waiting for the decision', () => {
    const html = render()
    expect(html).toContain('Agent 在这里暂停，等你决定（不超时、不自动放行）')
  })

  it('disables the second option when the requester does not allow "always allow"', () => {
    const html = render({ always: false })
    // 允许这类按钮存在但带 disabled
    expect(html).toMatch(/<button[^>]*disabled[^>]*>[\s\S]*?允许这类/)
  })

  it('renders an English dictionary too', () => {
    const html = render({ english: true })
    expect(html).toContain('Waiting for approval')
    expect(html).toContain('Allow once')
    expect(html).toContain('Allow this kind')
    expect(html).toContain('Reject')
  })

  it('omits the reason paragraph when the requester supplies none', () => {
    const html = render({ reason: null })
    expect(html).not.toContain('这一步会写入')
    expect(html).toContain('bash')
  })
})
