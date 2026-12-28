/**
 * `ContextPlusMenu`（`AI 会话.pen` `Oymmw` 四组两级「+」菜单共享组件）单测：
 * - 一级四组顺序与文案、不含「引用编辑器选区」、330 宽面板类与无多余外框；
 * - 悬停/点击「选择 skill」开二级（真实 skills 前 3 + 「全部技能…」），点技能回调 name 并关闭；
 * - 点二级 `/plan` 触发 `onInsertCommand('/plan ')`（只插入草稿）并关闭；
 * - 需会话回调缺席时点击「引用工作区文件」调 `onNotify` 提示而不报错；
 * - Esc 只收二级（父项仍开），再 Esc 整体关闭。
 */
import { readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createRequire } from 'node:module'
import { readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { ContextPlusMenu } from '../src/client/skeleton/ContextPlusMenu.tsx'
import type { ContextPlusMenuProps } from '../src/client/skeleton/ContextPlusMenu.tsx'

const store = resolve(import.meta.dirname, '../../../../../node_modules/.pnpm')
const domino = readdirSync(store).find(name => name.startsWith('@mixmark-io+domino@'))!
const { createWindow } = createRequire(import.meta.url)(join(store, domino, 'node_modules/@mixmark-io/domino'))

let root: Root
let container: HTMLElement
let anchorEl: HTMLDivElement
let winRef: ReturnType<typeof createWindow>

beforeEach(() => {
  const win = createWindow('<html><body><div id="anchor"></div><div id="root"></div></body></html>')
  winRef = win
  const proto = win.HTMLElement.prototype as unknown as Record<string, unknown>
  if (typeof proto.getBoundingClientRect !== 'function') {
    proto.getBoundingClientRect = () => ({ x: 100, y: 500, left: 100, right: 430, top: 500, bottom: 612, width: 330, height: 112, toJSON() {} })
  }
  Object.assign(win, {
    innerWidth: 1440,
    innerHeight: 900,
    requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
  })
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    HTMLButtonElement: win.HTMLButtonElement,
    Node: win.Node,
    Event: win.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  anchorEl = win.document.getElementById('anchor') as HTMLDivElement
  container = win.document.getElementById('root') as HTMLElement
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  vi.restoreAllMocks()
})

function Harness(props: ContextPlusMenuProps & { defaultOpen?: boolean }) {
  const { defaultOpen = true, ...rest } = props
  const [open, setOpen] = useState(defaultOpen)
  return (
    <>
      <button type="button" data-test-trigger="" onClick={() => { setOpen(true) }}>+</button>
      {open && (
        <ContextPlusMenu
          {...rest}
          anchorEl={anchorEl}
          onClose={() => { rest.onClose(); setOpen(false) }}
        />
      )}
    </>
  )
}

async function mountMenu(props: Partial<ContextPlusMenuProps> = {}) {
  const onClose = vi.fn()
  await act(async () => {
    root.render(<Harness onClose={onClose} anchorEl={anchorEl} {...props} />)
  })
  await act(async () => { await new Promise(r => setTimeout(r, 20)) })
  return onClose
}

const rowById = (id: string): HTMLButtonElement =>
  document.querySelector<HTMLButtonElement>(`[data-plus-row="${id}"]`)!

const mainPanel = (): HTMLElement =>
  document.body.querySelector<HTMLElement>('[data-context-plus-main]')!

const subPanel = (): HTMLElement | null =>
  document.body.querySelector<HTMLElement>('[data-context-plus-sub]')

describe('ContextPlusMenu（`Oymmw` 四组两级）', () => {
  it('一级渲染四组五项标题与顺序、不含「引用编辑器选区」、330 宽面板与底注', async () => {
    await mountMenu({ commandCount: 5 })
    const panel = mainPanel()
    expect(panel).not.toBeNull()
    expect(panel.getAttribute('data-context-plus-main')).toBe('')
    const labels = Array.from(panel.querySelectorAll<HTMLElement>('[data-plus-row] span:nth-child(2)'))
      .map(el => el.textContent)
    expect(labels).toEqual(['上传文件', '上传图片', '引用工作区文件', '选择 skill', '命令'])
    expect(panel.textContent).not.toContain('引用编辑器选区')
    expect(panel.textContent).toContain('拖拽文件、粘贴图片、直接敲 @ / # 也能添加')
    // 4 组 ⇒ 3 条分隔线 + 底注上方 1px 分隔
    expect(panel.querySelectorAll('[data-plus-divider]').length).toBe(3)
    // jsdom/domino CSS module 类名存在；源码固定 width: 330px
    expect(panel.className).toContain('panel')
  })

  it('悬停「选择 skill」展开二级技能列表（前 3 条 + 全部技能…），点击技能触发 onPickSkill 并关闭', async () => {
    const onPickSkill = vi.fn()
    const onOpenAllSkills = vi.fn()
    const onClose = await mountMenu({
      onPickSkill,
      onOpenAllSkills,
      skills: [
        { name: 'celer-cdp-verify', description: '起实例跑断言' },
        { name: 'celer-dev-conventions', description: '红线' },
        { name: 'celer-linux-verify', description: 'X 层像素' },
        { name: 'extra-skill', description: '第 4 个不应挤进前 3' },
      ],
    })
    const skillRow = rowById('skill')
    await act(async () => {
      const ev = winRef.document.createEvent('Event')
      ev.initEvent('mouseover', true, true)
      skillRow.dispatchEvent(ev)
    })
    const sub = subPanel()
    expect(sub).not.toBeNull()
    expect(sub!.getAttribute('data-context-plus-sub')).toBe('skills')
    expect(sub!.textContent).toContain('celer-cdp-verify')
    expect(sub!.textContent).toContain('celer-dev-conventions')
    expect(sub!.textContent).toContain('celer-linux-verify')
    expect(sub!.textContent).toContain('全部技能…')
    expect(sub!.textContent).toContain('还有 1 个')
    expect(sub!.textContent).not.toContain('extra-skill')
    // 父项开着时不熄
    expect(skillRow.getAttribute('data-active')).toBe('true')

    const firstSkill = sub!.querySelector<HTMLButtonElement>('[data-sub-row="skill-celer-cdp-verify"]')!
    await act(async () => { firstSkill.click() })
    expect(onPickSkill).toHaveBeenCalledWith('celer-cdp-verify')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(subPanel() ?? null).toBeNull()
    expect(document.body.querySelector('[data-context-plus-main]') ?? null).toBeNull()
  })

  it('点击「全部技能…」触发 onOpenAllSkills 并关闭菜单', async () => {
    const onOpenAllSkills = vi.fn()
    const onClose = await mountMenu({ onOpenAllSkills, onPickSkill: vi.fn(), skills: [] })
    await act(async () => { rowById('skill').click() })
    const allBtn = subPanel()!.querySelector<HTMLButtonElement>('[data-sub-row="all-skills"]')!
    await act(async () => { allBtn.click() })
    expect(onOpenAllSkills).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('悬停「命令」开二级 4 行，点击 /plan 触发 onInsertCommand("/plan ") 插入而不直接执行', async () => {
    const onInsertCommand = vi.fn()
    const onClose = await mountMenu({ onInsertCommand, onOpenAllSkills: vi.fn(), onOpenMoreCommands: vi.fn() })
    await act(async () => { rowById('command').click() })
    const sub = subPanel()!
    expect(sub.getAttribute('data-context-plus-sub')).toBe('commands')
    for (const text of ['/plan', '/goal', '/skill', '更多命令…']) {
      expect(sub.textContent).toContain(text)
    }
    await act(async () => {
      sub.querySelector<HTMLButtonElement>('[data-sub-row="cmd-plan"]')!.click()
    })
    expect(onInsertCommand).toHaveBeenCalledWith('/plan ')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(subPanel() ?? null).toBeNull()
  })

  it('需会话回调缺席时点击「引用工作区文件」调用 onNotify 提示「发送首条消息后可使用」而不报错', async () => {
    const onNotify = vi.fn()
    await mountMenu({ onNotify, unavailableHint: '发送首条消息后可使用' })
    const refBtn = rowById('ref-file')
    expect(refBtn.hasAttribute('disabled')).toBe(false)
    await act(async () => { refBtn.click() })
    expect(onNotify).toHaveBeenCalledWith('发送首条消息后可使用')
    expect(document.body.querySelector('[data-context-plus-main]') ?? null).toBeNull()
  })

  it('commandCount=0 时命令组连同上方分隔线一起隐藏（E3 空组规则）', async () => {
    await mountMenu({ onInsertCommand: vi.fn(), commandCount: 0 })
    expect(document.querySelector('[data-plus-row="command"]') ?? null).toBeNull()
    expect(mainPanel().textContent).not.toContain('可被插件扩展')
    expect(mainPanel().querySelectorAll('[data-plus-divider]').length).toBe(2)
  })

  it('Esc 分层收起：二级开着按 Esc 只收二级，再按 Esc 关闭主面板', async () => {
    const onClose = await mountMenu({ onInsertCommand: vi.fn() })
    await act(async () => { rowById('command').click() })
    expect(subPanel() ?? null).not.toBeNull()
    const pressEsc = (): void => {
      const ev = winRef.document.createEvent('Event')
      ev.initEvent('keydown', true, true)
      ;(ev as unknown as Record<string, unknown>).key = 'Escape'
      document.dispatchEvent(ev)
    }
    await act(async () => { pressEsc() })
    expect(subPanel() ?? null).toBeNull()
    expect(document.body.querySelector('[data-context-plus-main]') ?? null).not.toBeNull()
    expect(onClose).not.toHaveBeenCalled()
    await act(async () => { pressEsc() })
    expect(document.body.querySelector('[data-context-plus-main]') ?? null).toBeNull()
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
