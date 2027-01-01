/**
 * `HeroPermissionSelect`（空态 S2 权限胶囊，两种入口共用）的拍板规则：
 * 1. 菜单固定 4 行（只读 → 工作区读写 → 自动审批 → 完全访问），即使宿主只有 3 档 preset；
 * 2. 「自动审批」点击后关闭浮层、不改权限、调 `onNotify('当前功能还未接入')`（未传 onNotify 时渲染内置 toast）；
 * 3. 「完全访问」点击后不直接 `onChange`，弹 `RiskConfirmation`，必须勾选确认后再确认才 `onChange('danger-full-access')`；
 *    取消则不改权限；普通档位直接生效。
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
      React.createElement('div', null, props.title),
      React.createElement('div', null, props.description),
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

import { HeroPermissionSelect, orderPermissionOptions } from '../src/client/skeleton/EmptySelectPopups.tsx'

const store = resolve(import.meta.dirname, '../../../../../node_modules/.pnpm')
const domino = readdirSync(store).find(name => name.startsWith('@mixmark-io+domino@'))!
const { createWindow } = createRequire(import.meta.url)(join(store, domino, 'node_modules/@mixmark-io/domino'))

const THREE_PRESETS = [
  { id: 'read-only', name: '只读' },
  { id: 'workspace-write', name: '工作区读写' },
  { id: 'danger-full-access', name: '完全访问' },
]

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
})

async function renderHero(props: Partial<Parameters<typeof HeroPermissionSelect>[0]> = {}) {
  const onChange = vi.fn()
  const onNotify = vi.fn()
  await act(async () => {
    root.render(<HeroPermissionSelect options={THREE_PRESETS} value="workspace-write" onChange={onChange} onNotify={onNotify} {...props} />)
  })
  return { onChange, onNotify }
}

async function openMenu() {
  const trigger = container.querySelector<HTMLButtonElement>('[aria-label="选择访问权限"]')!
  await act(async () => trigger.click())
  return document.body.querySelector('[data-empty-perm-popup]')!
}

async function clickOption(text: string) {
  const btn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-empty-perm-popup] button'))
    .find(b => b.textContent?.includes(text))!
  expect(btn, text).toBeDefined()
  await act(async () => btn.click())
}

describe('HeroPermissionSelect（空态权限规则）', () => {
  it('orderPermissionOptions 固定 4 档顺序，已含自动审批时不重复添加', () => {
    const ids = orderPermissionOptions(THREE_PRESETS).map(o => o.id)
    expect(ids).toEqual(['read-only', 'workspace-write', 'auto-approve', 'danger-full-access'])
    const withAuto = orderPermissionOptions([...THREE_PRESETS, { id: 'auto-approve', name: '自动审批' }]).map(o => o.id)
    expect(withAuto).toEqual(ids)
  })

  it('菜单固定 4 行顺序（含自动审批的图标/名称/描述，不加未接入标签）', async () => {
    await renderHero()
    const popup = await openMenu()
    const names = Array.from(popup.querySelectorAll('[class*="optName"]')).map(el => el.textContent)
    expect(names).toEqual(['只读', '工作区读写', '自动审批', '完全访问'])
    const rows = Array.from(popup.querySelectorAll('button'))
    const autoRow = rows.find(b => b.getAttribute('data-permission-id') === 'auto-approve')!
    expect(autoRow.textContent).toContain('工作区内工具调用免逐次确认，越界仍会询问')
    expect(autoRow.textContent).not.toContain('未接入')
    expect(autoRow.getAttribute('data-active')).toBeNull()
  })

  it('点「自动审批」：关闭浮层、onNotify 收到提示、不触发 onChange；未传 onNotify 时渲染本地 toast', async () => {
    const { onChange, onNotify } = await renderHero()
    await openMenu()
    await clickOption('自动审批')
    expect(document.body.querySelector('[data-empty-perm-popup]')).toBeFalsy()
    expect(onNotify).toHaveBeenCalledWith('当前功能还未接入')
    expect(onChange).not.toHaveBeenCalled()

    // 未传 onNotify → 组件内置 toast
    await act(async () => root.render(<HeroPermissionSelect options={THREE_PRESETS} value="workspace-write" onChange={onChange} />))
    await openMenu()
    await clickOption('自动审批')
    expect(onChange).not.toHaveBeenCalled()
    const toast = document.body.querySelector('[data-permission-unavailable-toast]')
    expect(toast?.textContent).toBe('当前功能还未接入')
  })

  it('点「完全访问」：不立即 onChange，弹 RiskConfirmation；未勾选不能确认；取消不改值', async () => {
    const { onChange } = await renderHero()
    await openMenu()
    await clickOption('完全访问')
    expect(onChange).not.toHaveBeenCalled()
    const dialog = document.body.querySelector('[role="dialog"]')!
    expect(dialog).not.toBeNull()
    expect(dialog.textContent).toContain('确认启用完全权限？')
    const confirmBtn = Array.from(dialog.querySelectorAll('button')).find(b => b.textContent === '启用完全权限')!
    expect(confirmBtn.disabled).toBe(true)
    await act(async () => confirmBtn.click())
    expect(onChange).not.toHaveBeenCalled()

    const cancelBtn = Array.from(dialog.querySelectorAll('button')).find(b => b.textContent === '取消')!
    await act(async () => cancelBtn.click())
    expect(document.body.querySelector('[role="dialog"]')).toBeFalsy()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('勾选「我已了解风险，并愿意继续」后再确认，才 onChange(danger-full-access)', async () => {
    const { onChange } = await renderHero()
    await openMenu()
    await clickOption('完全访问')
    const checkbox = document.body.querySelector<HTMLInputElement>('[role="dialog"] input[type="checkbox"]')!
    await act(async () => { checkbox.click() })
    const confirmBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(b => b.textContent === '启用完全权限')!
    expect(confirmBtn.disabled).toBe(false)
    await act(async () => confirmBtn.click())
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith('danger-full-access')
    expect(document.body.querySelector('[role="dialog"]')).toBeFalsy()
  })

  it('非完全访问档位（只读）直接生效、不弹确认窗、不调 onNotify', async () => {
    const { onChange, onNotify } = await renderHero()
    await openMenu()
    await clickOption('只读')
    expect(onChange).toHaveBeenCalledWith('read-only')
    expect(onNotify).not.toHaveBeenCalled()
    expect(document.body.querySelector('[role="dialog"]')).toBeFalsy()
  })
})
