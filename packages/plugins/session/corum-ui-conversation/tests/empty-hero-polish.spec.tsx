import { readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => {
  const React = await import('react')
  return {
    RiskConfirmation: () => null,
  }
})

import { EmptyStateHero } from '../src/client/skeleton/EmptyStateHero.tsx'
import { SUGGESTIONS } from '../src/client/skeleton/suggestions.ts'

const store = resolve(import.meta.dirname, '../../../../../node_modules/.pnpm')
const domino = readdirSync(store).find(name => name.startsWith('@mixmark-io+domino@'))!
const { createWindow } = createRequire(import.meta.url)(join(store, domino, 'node_modules/@mixmark-io/domino'))

let root: Root
let container: HTMLElement

beforeEach(() => {
  const window = createWindow('<html><body><div id="root"></div></body></html>')
  Object.assign(globalThis, {
    window, document: window.document, HTMLElement: window.HTMLElement,
    Node: window.Node, Event: window.Event, IS_REACT_ACT_ENVIRONMENT: true,
  })
  container = document.getElementById('root')!
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
})

function makeActions(polishPrompt?: (text: string) => Promise<string>) {
  return {
    listAgents: async () => [],
    listModelCatalog: async () => ({ default: null, groups: [] }),
    listWorkspaces: async () => [],
    listPermissions: async () => ({ defaultPreset: '', presets: [] }),
    createTask: vi.fn(),
    sendFirstMessage: vi.fn(),
    polishPrompt,
  }
}

async function mount(polishPrompt?: (text: string) => Promise<string>) {
  await act(async () => root.render(
    <EmptyStateHero
      emptyActions={makeActions(polishPrompt) as never}
      newTaskForm={{ consumePending: () => false, onOpen: () => () => {} }}
      polishPrompt={polishPrompt}
    />,
  ))
}

async function fillDraftFromQuickCard() {
  const card = Array.from(container.querySelectorAll('button'))
    .find(b => b.textContent?.includes('整理代码'))!
  await act(async () => { card.click() })
  return container.querySelector('textarea')!.value
}

describe('EmptyStateHero sparkle 提示词润色', () => {
  it('草稿非空即可点击，调用 polishPrompt 写回草稿，并在请求期间进入模糊态', async () => {
    let resolvePolish!: (v: string) => void
    const polishPrompt = vi.fn(() => new Promise<string>((res) => { resolvePolish = res }))
    await mount(polishPrompt)

    const button = container.querySelector<HTMLButtonElement>('button[aria-label="优化提示词"]')!
    expect(button).toBeTruthy()
    expect(button.disabled).toBe(true)
    expect(button.getAttribute('title')).not.toContain('发送首条消息后可用')

    const filled = await fillDraftFromQuickCard()
    expect(filled.length).toBeGreaterThan(0)
    expect(button.disabled).toBe(false)

    await act(async () => {
      button.click()
      await Promise.resolve()
    })
    expect(polishPrompt).toHaveBeenCalledWith(filled)
    expect(button.getAttribute('data-polishing')).toBe('true')
    expect(button.getAttribute('aria-busy')).toBe('true')
    const inputLine = container.querySelector('[data-polishing]')!
    expect(inputLine).toBeTruthy()

    await act(async () => {
      resolvePolish('清晰后的草稿需求')
      await new Promise(r => setTimeout(r, 80))
    })
    expect(container.querySelector('textarea')!.value).toBe('清晰后的草稿需求')
    expect(button.getAttribute('data-polishing')).toBeNull()
  })

  it('润色失败时用轻量 toast 提示原因并保留草稿', async () => {
    const polishPrompt = vi.fn(async () => { throw new Error('模型连接超时') })
    await mount(polishPrompt)
    const filled = await fillDraftFromQuickCard()
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="优化提示词"]')!
    await act(async () => {
      button.click()
      await new Promise(r => setTimeout(r, 20))
    })
    expect(container.querySelector('textarea')!.value).toBe(filled)
    expect(document.body.textContent).toContain('提示词优化失败：模型连接超时')
  })
})
