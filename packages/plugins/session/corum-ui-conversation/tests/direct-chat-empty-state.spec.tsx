/**
 * 空态「直接对话」（候选38）：居中输入框的提交载荷与发送编排。
 *
 * 覆盖：默认无工作区（不传 cwd）也能发；选了工作区才带 cwd；手选 Agent 才带 profileId；
 * 显式模型与 effort 保留最高优先；空文本不发送；建议 chip 只填草稿不发送。
 *
 * 草稿文本经建议 chip 填入（走 React 自身的 setState）；不在 domino 里模拟键入
 * （它的 textarea `value` 不在原型上，React 的受控输入事件路径测不出来）。
 */
import { readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
// primitives 的运行时产物缺 `simple-icons`（官方把运行时依赖放进 devDependencies），
// 这里替身化 `RiskConfirmation`（保持 open / checkbox / cancel / confirm 契约）。
vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => {
  const React = await import('react')
  return {
    RiskConfirmation: (props: {
      open: boolean; title: string; description: string; acknowledgeLabel: string
      cancelLabel: string; confirmLabel: string; acknowledged: boolean; disabled?: boolean
      onAcknowledgedChange: (v: boolean) => void; onCancel: () => void; onConfirm: () => void
    }) => props.open ? React.createElement('div', { role: 'dialog', 'aria-label': props.title, 'data-risk-confirmation': '' },
      React.createElement('div', null, props.description),
      React.createElement('div', null, props.title),
      React.createElement('label', null,
        React.createElement('input', {
          type: 'checkbox', checked: props.acknowledged,
          onChange: (e: { currentTarget: { checked: boolean } }) => props.onAcknowledgedChange(e.currentTarget.checked),
        }),
        props.acknowledgeLabel,
      ),
      React.createElement('button', { type: 'button', onClick: props.onCancel }, props.cancelLabel),
      React.createElement('button', {
        type: 'button', disabled: props.disabled || !props.acknowledged, onClick: props.onConfirm,
      }, props.confirmLabel),
    ) : null,
  }
})

import { EmptyStateHero } from '../src/client/skeleton/EmptyStateHero.tsx'
import { SUGGESTIONS } from '../src/client/skeleton/suggestions.ts'

// 使用仓库已有 turndown 的 DOM 实现，不增加运行时或测试依赖。
const store = resolve(import.meta.dirname, '../../../../../node_modules/.pnpm')
const domino = readdirSync(store).find(name => name.startsWith('@mixmark-io+domino@'))!
const { createWindow } = createRequire(import.meta.url)(join(store, domino, 'node_modules/@mixmark-io/domino'))
const globalModel = { provider: 'local', model: 'global-a', reasoningEffort: 'medium' }
const profileModel = { provider: 'local', model: 'profile-b', reasoningEffort: 'high' }
const promptOf = (label: string): string => SUGGESTIONS.find(s => s.label === label)!.prompt
let root: Root
let container: HTMLElement
let testWindow: { CustomEvent: new (type: string, init?: { detail?: unknown }) => Event; getSelection?: () => unknown }

beforeEach(() => {
  const window = createWindow('<html><body><div id="root"></div></body></html>')
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement,
    Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })
  testWindow = window as unknown as typeof testWindow
  testWindow.getSelection = () => null
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
})
async function click(text: string) {
  // 浮层经 portal 挂到 document.body，快捷卡按钮含「标题 + 说明」：精确优先、再取包含该文案的最短按钮。
  const all = Array.from(document.body.querySelectorAll('button'))
  const exact = all.find(b => b.textContent?.trim() === text || b.getAttribute('title') === text)
  const button = exact ?? all.filter(b => b.textContent?.includes(text)).sort((a, b) => (a.textContent?.length ?? 0) - (b.textContent?.length ?? 0))[0]
  expect(button, text).toBeDefined()
  await act(async () => button!.click())
}
async function clickStartsWith(text: string) {
  const button = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.trim().startsWith(text))
  expect(button, text).toBeDefined()
  await act(async () => button!.click())
}
async function clickByLabel(label: string) {
  const button = container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)
  expect(button, label).not.toBeNull()
  await act(async () => button!.click())
}
async function send() {
  await clickByLabel('发送')
}
async function render(
  workspaces = [{ id: 'ws', title: 'Workspace', path: 'C:/fixture' }],
  presets = [{ id: 'read-only', name: '只读' }, { id: 'workspace-write', name: '工作区读写' }],
) {
  const createTask = vi.fn(async () => ({ sessionId: 'corum-task-new' }))
  const sendFirstMessage = vi.fn(async () => {})
  const actions = {
    listAgents: async () => [{ id: 'official', name: 'Official', source: 'official' },
      { id: 'custom', name: 'Custom Agent', source: 'corum', trust: 'system', defaultModel: profileModel }],
    listModelCatalog: async () => ({ default: globalModel, groups: [{ id: 'local', name: 'Local', models: [
      { id: 'global-a', name: 'Global A', reasoning: { efforts: [{ id: 'medium', name: 'Medium' }, { id: 'max', name: 'Maximum' }], defaultEffort: 'medium' } },
      { id: 'profile-b', name: 'Profile B', reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' } },
    ] }] }),
    listWorkspaces: async () => workspaces,
    listPermissions: async () => ({ defaultPreset: 'workspace-write', presets }),
    createTask,
    sendFirstMessage,
  }
  await act(async () => root.render(<EmptyStateHero emptyActions={actions as never} newTaskForm={{ consumePending: () => false, onOpen: () => () => {} }} />))
  return { createTask, sendFirstMessage }
}

/** S4 快捷指令提示词（与 NewChatPage QUICK_PROMPT_CARDS 对齐）。 */
const QUICK = {
  resume: '继续未完成的任务：从上次中断的地方接着推进当前工作区的工作。',
  tidy: '整理代码：清理结构、统一风格，让项目更易维护。',
  explore: '帮我探索项目：梳理项目结构，说明各模块职责与关联。',
} as const

describe('空态直接对话（`vqdIs` S1/S4）', () => {
  it('大铭牌 + 新标语 + 3 张快捷卡在输入框上方；无 Git 按钮；工具排顺序为 + → 权限 → Agent → 模型 → 麦克风 → 发送', async () => {
    await render()
    expect(container.textContent).toContain('输入指令，开始新的任务')
    expect(container.textContent).toContain('在当前工作区直接开始 · 首条消息前可换 Agent / 权限 / 模型')
    expect(container.textContent).not.toContain('今天想做点什么？')
    const titles = Array.from(container.querySelectorAll('[data-quick-card]')).map(el => el.querySelector('span span:nth-child(2)')?.textContent ?? el.textContent)
    expect(container.querySelectorAll('[data-quick-card]')).toHaveLength(3)
    expect(container.textContent).toContain('继续未完成的任务')
    expect(container.textContent).toContain('整理代码')
    expect(container.textContent).toContain('帮我探索项目')
    expect(container.querySelector('[aria-label="版本控制"]') ?? null).toBeNull()
    expect(titles.join()).toBeTruthy()

    // 工具排直接子元素顺序断言（跳过 spacer）
    const toolbar = container.querySelector('[data-empty-composer] .toolbar, [class*="toolbar"]')!
    const order = Array.from(toolbar.children)
      .filter(el => !String(el.className).includes('toolSpacer') && !el.className.toString().includes('Spacer'))
      .map((el) => {
        const btn = el.tagName === 'BUTTON' ? el : el.querySelector('button')
        return btn?.getAttribute('aria-label') ?? ''
      })
      .filter(Boolean)
    expect(order).toEqual(['添加上下文 / 命令 / 图片', '选择访问权限', '选择执行 Agent', '选择工作区', '选择模型与推理等级', '语音输入', '发送'])
    expect(container.querySelector('textarea')!.placeholder).toBe('描述一个开发任务，用 @ 添加上下文，/ 使用命令')
    // 角封纯视觉：无轮步字
    expect(container.querySelector('[data-seal-rounds]') ?? null).toBeNull()
    expect(container.querySelector('[data-celer-seal]')).not.toBeNull()
  })

  it('默认无工作区：不传 cwd 也能发，建会话后把第一条消息投进去', async () => {
    const { createTask, sendFirstMessage } = await render()
    expect(container.textContent).toContain('默认 Agent（跟随设置）')
    expect(container.textContent).toContain('Global A')
    await click('整理代码')
    await send()
    expect(createTask).toHaveBeenCalledWith({ permission: 'workspace-write' })
    expect(sendFirstMessage).toHaveBeenCalledWith('corum-task-new', QUICK.tidy)
  })

  it('没有任何工作区也允许提交（不再要求先选工作区）', async () => {
    const { createTask } = await render([])
    await click('继续未完成的任务')
    expect(container.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.disabled).toBe(false)
    await send()
    expect(createTask).toHaveBeenCalledWith({ permission: 'workspace-write' })
  })

  it('手选 Agent 才提交 profileId，模型预览跟随它且不伪造 model', async () => {
    const { createTask } = await render()
    await clickByLabel('选择执行 Agent')
    await click('Custom Agent')
    expect(container.textContent).toContain('Profile B')
    expect(container.textContent).toContain('High')
    await click('帮我探索项目')
    await send()
    expect(createTask).toHaveBeenCalledWith({ permission: 'workspace-write', profileId: 'custom' })
  })

  it('显式模型与 effort 保留最高优先，切换 Agent 不覆盖它', async () => {
    const { createTask } = await render()
    await clickByLabel('选择模型与推理等级')
    await click('模型Global A')
    await click('Global A')
    await clickByLabel('选择模型与推理等级')
    await click('推理等级Medium')
    await click('Maximum')
    await clickByLabel('选择执行 Agent')
    await click('Custom Agent')
    expect(container.textContent).toContain('Global A')
    expect(container.textContent).toContain('Maximum')
    await click('继续未完成的任务')
    await send()
    expect(createTask).toHaveBeenCalledWith({ permission: 'workspace-write', profileId: 'custom', model: { ...globalModel, reasoningEffort: 'max' } })
  })

  it('空文本不发送；3 张快捷卡只填草稿不发送，再点发送才建会话', async () => {
    const { createTask, sendFirstMessage } = await render()
    expect(container.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.disabled).toBe(true)
    await send()
    expect(createTask).not.toHaveBeenCalled()
    for (const [key, prompt] of Object.entries(QUICK)) {
      await click(key === 'resume' ? '继续未完成的任务' : key === 'tidy' ? '整理代码' : '帮我探索项目')
      expect(container.querySelector('textarea')!.value).toBe(prompt)
      expect(createTask).not.toHaveBeenCalled()
      expect(sendFirstMessage).not.toHaveBeenCalled()
    }
    await send()
    expect(createTask).toHaveBeenCalledTimes(1)
    expect(sendFirstMessage).toHaveBeenCalledWith('corum-task-new', QUICK.explore)
  })

  it('权限胶囊弹 S2 浮层（标题「访问权限」、中文标准名），选择后提交真实 preset id', async () => {
    const { createTask } = await render()
    await clickByLabel('选择访问权限')
    const popup = document.body.querySelector('[data-empty-perm-popup]')!
    expect(popup).not.toBeNull()
    expect(popup.textContent).toContain('访问权限')
    expect(popup.textContent).toContain('只读')
    expect(popup.textContent).toContain('工作区读写')
    const readOnly = Array.from(popup.querySelectorAll('button')).find(b => b.textContent?.includes('只能读取文件'))!
    await act(async () => readOnly.click())
    await click('整理代码')
    await send()
    expect(createTask).toHaveBeenCalledWith({ permission: 'read-only' })
  })

  it('宿主只有 3 档 preset 时固定画 4 行（含「自动审批」），点「自动审批」提示未接入且不改权限', async () => {
    const { createTask } = await render(
      [{ id: 'ws', title: 'Workspace', path: 'C:/fixture' }],
      [
        { id: 'read-only', name: '只读' },
        { id: 'workspace-write', name: '工作区读写' },
        { id: 'danger-full-access', name: '完全访问' },
      ],
    )
    const triggerBefore = container.querySelector<HTMLButtonElement>('[aria-label="选择访问权限"]')!.textContent
    await clickByLabel('选择访问权限')
    const popup = document.body.querySelector('[data-empty-perm-popup]')!
    const names = Array.from(popup.querySelectorAll('.optName, [class*="optName"]')).map(el => el.textContent)
    expect(names).toEqual(['只读', '工作区读写', '自动审批', '完全访问'])

    const autoBtn = Array.from(popup.querySelectorAll('button')).find(b => b.textContent?.includes('工作区内工具调用免逐次确认'))!
    await act(async () => autoBtn.click())
    expect(document.body.querySelector('[data-empty-perm-popup]')).toBeFalsy()
    const toast = document.body.querySelector('[data-permission-unavailable-toast]')
    expect(toast).not.toBeNull()
    expect(toast!.textContent).toBe('当前功能还未接入')
    expect(toast!.getAttribute('role')).toBe('status')
    expect(container.querySelector<HTMLButtonElement>('[aria-label="选择访问权限"]')!.textContent).toBe(triggerBefore)

    // 取消路径：完全访问 → 弹确认框 → 取消 → 不改权限
    await clickByLabel('选择访问权限')
    const fullBtn = Array.from(document.body.querySelectorAll('[data-empty-perm-popup] button')).find(b => b.textContent?.includes('不受限制'))!
    await act(async () => fullBtn.click())
    const dialog = document.body.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog!.textContent).toContain('确认启用完全权限？')
    const cancelBtn = Array.from(dialog!.querySelectorAll('button')).find(b => b.textContent === '取消')!
    await act(async () => cancelBtn.click())
    expect(document.body.querySelector('[role="dialog"]')).toBeFalsy()
    expect(container.querySelector<HTMLButtonElement>('[aria-label="选择访问权限"]')!.textContent).toBe(triggerBefore)
    expect(createTask).not.toHaveBeenCalled()
  })
})
