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

beforeEach(() => {
  const window = createWindow('<html><body><div id="root"></div></body></html>')
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement,
    Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })
  container = document.getElementById('root')!
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
})
async function click(text: string) {
  const button = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.trim() === text)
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
async function render(workspaces = [{ id: 'ws', title: 'Workspace', path: 'C:/fixture' }]) {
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
    listPermissions: async () => ({ defaultPreset: 'workspace-write', presets: [{ id: 'read-only', name: '只读' }, { id: 'workspace-write', name: '工作区写入' }] }),
    createTask,
    sendFirstMessage,
  }
  await act(async () => root.render(<EmptyStateHero emptyActions={actions as never} newTaskForm={{ consumePending: () => false, onOpen: () => () => {} }} />))
  return { createTask, sendFirstMessage }
}

describe('空态直接对话（候选38）', () => {
  it('默认无工作区：不传 cwd 也能发，建会话后把第一条消息投进去', async () => {
    const { createTask, sendFirstMessage } = await render()
    expect(container.textContent).toContain('今天想做点什么？')
    expect(container.textContent).toContain('无工作区')
    expect(container.textContent).toContain('默认 Agent（跟随设置）')
    expect(container.textContent).toContain('Global A')
    await click('修一个 bug')
    await send()
    expect(createTask).toHaveBeenCalledWith({ permission: 'workspace-write' })
    expect(sendFirstMessage).toHaveBeenCalledWith('corum-task-new', promptOf('修一个 bug'))
  })

  it('没有任何工作区也允许提交（不再要求先选工作区）', async () => {
    const { createTask } = await render([])
    await click('读一份文档')
    expect(container.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.disabled).toBe(false)
    await send()
    expect(createTask).toHaveBeenCalledWith({ permission: 'workspace-write' })
  })

  it('在 chip 里选了工作区才带 cwd', async () => {
    const { createTask } = await render()
    await clickByLabel('选择会话归属的工作区')
    await clickStartsWith('Workspace')
    await click('读一份文档')
    await send()
    expect(createTask).toHaveBeenCalledWith({ cwd: 'C:/fixture', permission: 'workspace-write' })
  })

  it('手选 Agent 才提交 profileId，模型预览跟随它且不伪造 model', async () => {
    const { createTask } = await render()
    await clickByLabel('选择执行 Agent')
    await click('Custom Agent')
    expect(container.textContent).toContain('Profile B')
    expect(container.textContent).toContain('High')
    await click('写个落地页')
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
    await click('读一份文档')
    await send()
    expect(createTask).toHaveBeenCalledWith({ permission: 'workspace-write', profileId: 'custom', model: { ...globalModel, reasoningEffort: 'max' } })
  })

  it('空文本不发送；建议 chip 只填草稿', async () => {
    const { createTask, sendFirstMessage } = await render()
    expect(container.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.disabled).toBe(true)
    await send()
    expect(createTask).not.toHaveBeenCalled()
    await click('修一个 bug')
    expect(container.querySelector('textarea')!.value).toBe(promptOf('修一个 bug'))
    expect(createTask).not.toHaveBeenCalled()
    expect(sendFirstMessage).not.toHaveBeenCalled()
  })
})
