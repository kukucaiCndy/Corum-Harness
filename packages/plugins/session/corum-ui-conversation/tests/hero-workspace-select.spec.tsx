/**
 * 空态工作区胶囊三态（`AI 会话.pen` → `pg00474` `devtQ` S1b / S1c / S1d）：
 * 1. 无焦点 ⇒ S1c 可选胶囊「无工作区」+ chevron，不传 cwd 也能发；
 * 2. 有焦点 ⇒ S1b 锁定胶囊显示工作区名 + lock、无 chevron、点击不弹浮层，`createTask` 带该工作区 `cwd`；
 * 3. S1d 点胶囊弹出 330 宽浮层（含「无工作区」+ divider + 工作区列表 + 底部说明），选中后 `createTask` 收到对应 `cwd`；
 * 4. 缺面 fail-soft（`getWorkspaceFocus` 缺席）时按无焦点 S1c 处理。
 */
import { readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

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
          type: 'checkbox', checked: props.acknowledged, readOnly: true,
          onClick: () => props.onAcknowledgedChange(!props.acknowledged),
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

const heroWorkspaceSelectSpy = vi.fn()
vi.mock('../src/client/skeleton/EmptySelectPopups.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/client/skeleton/EmptySelectPopups.tsx')>()
  const React = await import('react')
  return {
    ...actual,
    HeroWorkspaceSelect: (props: React.ComponentProps<typeof actual.HeroWorkspaceSelect>) => {
      heroWorkspaceSelectSpy(props)
      return React.createElement(actual.HeroWorkspaceSelect, props)
    },
  }
})

import { EmptyStateHero } from '../src/client/skeleton/EmptyStateHero.tsx'
import { ConversationRoot } from '../src/client/skeleton/ConversationRoot.tsx'
import type { ConversationSlotProps, WorkspaceFocusSource } from '../src/client/contract/slots.ts'

const store = resolve(import.meta.dirname, '../../../../../node_modules/.pnpm')
const domino = readdirSync(store).find(name => name.startsWith('@mixmark-io+domino@'))!
const { createWindow } = createRequire(import.meta.url)(join(store, domino, 'node_modules/@mixmark-io/domino'))

const WORKSPACES = [
  { id: 'ws-a', title: '矩道布局设计', path: '/Users/dev/matrix' },
  { id: 'ws-b', title: 'celer 站点', path: '/Users/dev/celer-web' },
]

let root: Root
let container: HTMLElement

beforeEach(() => {
  heroWorkspaceSelectSpy.mockClear()
  const window = createWindow('<html><body><div id="root"></div></body></html>')
  window.innerHeight = 1013
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement,
    Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } })
  container = document.getElementById('root')!
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
})

function makeFocusSource(initial?: string) {
  let cur = initial
  const listeners = new Set<() => void>()
  const source: WorkspaceFocusSource = {
    getSnapshot: () => cur,
    subscribe: (fn) => { listeners.add(fn); return () => { listeners.delete(fn) } },
  }
  return {
    source,
    set: (id: string | undefined) => { cur = id; for (const fn of [...listeners]) fn() },
  }
}

async function renderHero(opts: { focusId?: string; withFocusService?: boolean } = {}) {
  const createTask = vi.fn(async () => ({ sessionId: 'corum-task-new' }))
  const sendFirstMessage = vi.fn(async () => {})
  const focus = makeFocusSource(opts.focusId)
  const actions = {
    listAgents: async () => [],
    listModelCatalog: async () => ({ default: undefined, groups: [] }),
    listPermissions: async () => ({ defaultPreset: 'workspace-write', presets: [{ id: 'workspace-write', name: '工作区读写' }] }),
    listWorkspaces: async () => WORKSPACES,
    createTask,
    sendFirstMessage,
    ...(opts.withFocusService === false ? {} : { getWorkspaceFocus: () => focus.source }),
  }
  await act(async () => {
    root.render(
      <EmptyStateHero
        emptyActions={actions as never}
        newTaskForm={{ consumePending: () => false, onOpen: () => () => {} }}
      />,
    )
  })
  return { createTask, sendFirstMessage, focus }
}

function trigger(): HTMLButtonElement {
  const btn = container.querySelector<HTMLButtonElement>('[aria-label="选择工作区"]')
  expect(btn, '工作区胶囊存在').not.toBeNull()
  return btn!
}

async function clickByText(text: string) {
  const btn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-empty-workspace-popup] button'))
    .find(b => b.textContent === text || b.textContent?.startsWith(text))!
  expect(btn, text).toBeDefined()
  await act(async () => btn.click())
}

async function clickSuggestion(label: string) {
  const btn = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-quick-card]')).find(b => b.textContent?.includes(label))!
  expect(btn, label).toBeDefined()
  await act(async () => btn.click())
}

describe('空态工作区胶囊三态（S1b / S1c / S1d）', () => {
  it('① 无焦点 ⇒ S1c 可选态胶囊显示「无工作区」，默认发送不传 cwd', async () => {
    const { createTask } = await renderHero()
    expect(trigger().textContent).toBe('无工作区')
    expect(trigger().getAttribute('data-locked')).toBe('false')
    expect(trigger().querySelector('svg.lucide-lock') ?? null).toBeNull()
    expect(trigger().querySelector('svg.lucide-chevron-down') ?? null).not.toBeNull()

    await clickSuggestion('整理代码')
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click())
    expect(createTask).toHaveBeenCalledWith({ permission: 'workspace-write' })
  })

  it('缺 `getWorkspaceFocus` 能力面时 fail-soft 为无焦点 S1c 可选态', async () => {
    await renderHero({ withFocusService: false })
    expect(trigger().textContent).toBe('无工作区')
    expect(trigger().getAttribute('data-locked')).toBe('false')
  })

  it('② 有焦点 ⇒ S1b 锁定态显示工作区名 + lock、无 chevron，点击不弹浮层且发送带 cwd', async () => {
    const { createTask } = await renderHero({ focusId: 'ws-a' })
    expect(trigger().textContent).toBe('矩道布局设计')
    expect(trigger().getAttribute('data-locked')).toBe('true')
    expect(trigger().disabled).toBe(true)
    expect(trigger().querySelector('svg.lucide-lock')).not.toBeNull()
    expect(trigger().querySelector('svg.lucide-chevron-down') ?? null).toBeNull()

    await act(async () => trigger().click())
    expect(document.body.querySelector('[data-empty-workspace-popup]') ?? null).toBeNull()

    await clickSuggestion('帮我探索项目')
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click())
    expect(createTask).toHaveBeenCalledWith({ permission: 'workspace-write', cwd: '/Users/dev/matrix' })
  })

  it('焦点动态变化时胶囊在 S1c 与 S1b 之间切换', async () => {
    const { focus } = await renderHero()
    expect(trigger().textContent).toBe('无工作区')
    await act(async () => focus.set('ws-b'))
    expect(trigger().textContent).toBe('celer 站点')
    expect(trigger().getAttribute('data-locked')).toBe('true')
    await act(async () => focus.set(undefined))
    expect(trigger().textContent).toBe('无工作区')
    expect(trigger().getAttribute('data-locked')).toBe('false')
  })

  it('③ 点胶囊弹出 330 宽浮层（无圆角）：含「无工作区」+ 工作区列表 + 底部说明', async () => {
    await renderHero()
    await act(async () => trigger().click())
    const popup = document.body.querySelector<HTMLElement>('[data-empty-workspace-popup]')!
    expect(popup).not.toBeNull()
    expect(popup.getAttribute('role')).toBe('menu')
    expect(popup.style.left === '0px' || popup.style.left === '0').toBe(true)
    const cls = String(popup.className)
    expect(cls).toContain('wsPopup')
    // 直接读 CSS 模块文件核对设计稿逐值（宽 330 / gap 2 / padding 6 / r0）
    const cssText = await import('node:fs').then(fs => fs.readFileSync(resolve(import.meta.dirname, '../src/client/skeleton/EmptySelectPopups.module.css'), 'utf8'))
    expect(cssText).toMatch(/\.wsPopup\s*\{[^}]*width:\s*330px;[^}]*gap:\s*2px;[^}]*padding:\s*6px;[^}]*border-radius:\s*0;/s)
    expect(cssText).toMatch(/\.wsOpt\s*\{[^}]*gap:\s*9px;[^}]*height:\s*34px;/s)
    expect(cssText).toMatch(/\.wsOptActive,\s*\.wsOptActive:hover\s*\{\s*background:\s*#A9ACFF1F;/)

    const labels = Array.from(popup.querySelectorAll('.wsOptLabel, [class*="wsOptLabel"]')).map(el => el.textContent)
    expect(labels).toEqual(['无工作区', '矩道布局设计', 'celer 站点'])
    expect(popup.textContent).toContain('只列已加进侧栏的工作区 · 选「无工作区」= 散会话')
  })

  it('④ 浮层选中工作区后胶囊更新，发送时 `createTask` 收到对应 `cwd`；再选回「无工作区」恢复省略 cwd', async () => {
    const { createTask } = await renderHero()
    await act(async () => trigger().click())
    await clickByText('celer 站点')
    expect(document.body.querySelector('[data-empty-workspace-popup]') ?? null).toBeNull()
    expect(trigger().textContent).toBe('celer 站点')

    await clickSuggestion('整理代码')
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click())
    expect(createTask).toHaveBeenCalledWith({ permission: 'workspace-write', cwd: '/Users/dev/celer-web' })

    // 再选回「无工作区」
    await act(async () => trigger().click())
    await clickByText('无工作区')
    expect(trigger().textContent).toBe('无工作区')
    await clickSuggestion('整理代码')
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="发送"]')!.click())
    expect(createTask).toHaveBeenLastCalledWith({ permission: 'workspace-write' })
  })
})

describe('HeroWorkspaceSelect 选中高亮（selectedPath 语义）', () => {
  async function openPopup() {
    await act(async () => trigger().click())
    return document.body.querySelector<HTMLElement>('[data-empty-workspace-popup]')!
  }

  function rowByCwd(popup: HTMLElement, cwd: string): HTMLElement {
    const rows = Array.from(popup.querySelectorAll<HTMLElement>('[role="menuitemradio"]'))
    const hit = rows.find(r => (r.getAttribute('data-workspace-cwd') ?? '') === cwd)
    expect(hit, `工作区行 ${cwd || '无工作区'} 存在`).toBeDefined()
    return hit!
  }

  function expectActiveWithCheck(row: HTMLElement) {
    expect(String(row.className)).toContain('wsOptActive')
    expect(row.getAttribute('aria-checked')).toBe('true')
    expect(row.querySelector('svg.lucide-check')).not.toBeNull()
  }

  function expectInactiveWithoutCheck(row: HTMLElement) {
    expect(String(row.className)).not.toContain('wsOptActive')
    expect(row.getAttribute('aria-checked')).not.toBe('true')
    expect(row.querySelector('svg.lucide-check') ?? null).toBeNull()
  }

  it('selectedPath="" + lockedWorkspace=null ⇒ 「无工作区」行高亮 + aria-checked="true" + Check 图标', async () => {
    const { HeroWorkspaceSelect } = await import('../src/client/skeleton/EmptySelectPopups.tsx')
    await act(async () => {
      root.render(
        <HeroWorkspaceSelect workspaces={WORKSPACES} selectedPath="" lockedWorkspace={null} onChange={() => {}} />,
      )
    })
    const popup = await openPopup()
    const noneRow = rowByCwd(popup, '')
    expectActiveWithCheck(noneRow)
    for (const w of WORKSPACES) expectInactiveWithoutCheck(rowByCwd(popup, w.path))
  })

  it('selectedPath=<某个 workspaces 条目的 path> ⇒ 该行高亮、「无工作区」行不高亮', async () => {
    const { HeroWorkspaceSelect } = await import('../src/client/skeleton/EmptySelectPopups.tsx')
    await act(async () => {
      root.render(
        <HeroWorkspaceSelect workspaces={WORKSPACES} selectedPath="/Users/dev/celer-web" lockedWorkspace={null} onChange={() => {}} />,
      )
    })
    const popup = await openPopup()
    expectActiveWithCheck(rowByCwd(popup, '/Users/dev/celer-web'))
    expectInactiveWithoutCheck(rowByCwd(popup, ''))
    expectInactiveWithoutCheck(rowByCwd(popup, '/Users/dev/matrix'))
  })

  it('防御层：selectedPath 不匹配任何条目时视同无工作区（「无工作区」行高亮）', async () => {
    const { HeroWorkspaceSelect } = await import('../src/client/skeleton/EmptySelectPopups.tsx')
    await act(async () => {
      root.render(
        <HeroWorkspaceSelect
          workspaces={WORKSPACES}
          selectedPath="/Users/kukucai/work/kkc-desktop/packages/desktop"
          lockedWorkspace={null}
          onChange={() => {}}
        />,
      )
    })
    expect(trigger().textContent).toBe('无工作区')
    const popup = await openPopup()
    expectActiveWithCheck(rowByCwd(popup, ''))
    for (const w of WORKSPACES) expectInactiveWithoutCheck(rowByCwd(popup, w.path))
  })
})

describe('ConversationRoot 传入 HeroWorkspaceSelect 的 selectedPath（回归缺陷 1）', () => {
  function makeConvProps(cwd: string | undefined) {
    const sessionId = 'session-blank-test'
    const summary = { cwd, blank: true }
    const byId = { [sessionId]: summary }
    const baseActions = {
      openTask: async () => {},
      createTask: async () => ({ sessionId: 'new' }),
      newTask: async () => {},
      sendFirstMessage: async () => {},
      listAgents: async () => [{ id: 'task', name: 'Task' }],
      defaultAgentPreset: async () => undefined,
      listModels: async () => [],
      listModelCatalog: async () => ({ default: undefined, groups: [] }),
      listPermissions: async () => ({ defaultPreset: 'workspace-write', presets: [] }),
      pickDirectory: async () => null,
      getTaskAgentName: async () => undefined,
      getTaskAgentInfo: async () => undefined,
      getTaskAgentProfileId: async () => undefined,
      selectTaskAgent: async () => {},
      listWorkspaces: async () => WORKSPACES,
      getWorkspaceFocus: () => null,
      selectSessionWorkspace: async () => {},
    }
    const props = {
      sessionId,
      useSession: (sel: (s: unknown) => unknown) => sel(undefined),
      useSessions: (sel: (s: unknown) => unknown) => sel({ byId }),
      useSessionStatus: (sel: (s: unknown) => unknown) => sel(new Map()),
      useWorkspaces: undefined,
      useConversation: (sel: (s: unknown) => unknown) => sel(undefined),
      useInput: (sel: (s: unknown) => unknown) => sel({ draft: '' }),
      useComposerBlock: (sel: (s: unknown) => unknown) => sel(undefined),
      inputActions: undefined,
      renderSlot: (_name: string, owner?: Record<string, unknown>) => (
        owner !== undefined && 'toolbarLeading' in owner
          ? <div data-composer-card="">{owner.toolbarLeading as never}</div>
          : null
      ),
      renderSlotChain: (_name: string, _owner: unknown, opts?: { fallback?: unknown }) => (opts?.fallback ?? null),
      selectWorkspace: async () => {},
      emptyActions: baseActions,
      newTaskForm: { consumePending: () => false, onOpen: () => () => {} },
      t: (key: string) => key,
    } as unknown as ConversationSlotProps
    return props
  }

  async function renderRootAndOpen(cwd: string | undefined) {
    await act(async () => {
      root.render(<ConversationRoot {...makeConvProps(cwd)} />)
    })
    // 等 listWorkspaces 微任务落地
    await act(async () => { await Promise.resolve() })
    await act(async () => trigger().click())
    const popup = document.body.querySelector<HTMLElement>('[data-empty-workspace-popup]')!
    expect(popup, '工作区浮层打开').not.toBeNull()
    return popup
  }

  it('会话目录 cwd 不命中任何工作区且用户未选过 ⇒ HeroWorkspaceSelect 收到 selectedPath=""，「无工作区」行高亮带 Check', async () => {
    const popup = await renderRootAndOpen('/Users/kukucai/work/kkc-desktop/packages/desktop')
    const lastProps = heroWorkspaceSelectSpy.mock.lastCall![0] as { selectedPath: string; lockedWorkspace: unknown }
    expect(lastProps.selectedPath).toBe('')
    expect(lastProps.lockedWorkspace).toBeNull()

    const noneRow = popup.querySelector<HTMLElement>('[data-workspace-cwd=""]')!
    expect(String(noneRow.className)).toContain('wsOptActive')
    expect(noneRow.getAttribute('aria-checked')).toBe('true')
    expect(noneRow.querySelector('svg.lucide-check')).not.toBeNull()
  })

  it('cwd 命中已注册工作区 ⇒ 走 lockedWorkspace 锁定态，而不是塞进 selectedPath', async () => {
    await act(async () => {
      root.render(<ConversationRoot {...makeConvProps('/Users/dev/matrix')} />)
    })
    await act(async () => { await Promise.resolve() })
    const lastProps = heroWorkspaceSelectSpy.mock.lastCall![0] as { selectedPath: string; lockedWorkspace: { path: string } | null }
    expect(lastProps.selectedPath).toBe('')
    expect(lastProps.lockedWorkspace?.path).toBe('/Users/dev/matrix')
  })
})
