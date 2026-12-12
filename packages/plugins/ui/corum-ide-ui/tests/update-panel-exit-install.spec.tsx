/**
 * UpdatePanel —— Windows「退出时安装」的渲染判据。
 *
 * ## 缺陷形态（改前）
 *
 * Windows 锁运行中的 `.exe`，安装器只能「先退出再装」。面板却给了一个
 * **「重启安装」按钮**：点了应用立刻消失、装完不重启（`--restart` 根本不是
 * electron-builder 的有效参数，`runAfterFinish` 在静默模式下也不重启）——
 * 用户看到的就是「应用闪退」。而启动期还有第二条路径会在**建窗之前**直接
 * `app.quit()`，双击图标什么都没出来就退了。
 *
 * ## 本文件钉住什么
 *
 *   ① **Windows 不出现「重启安装」按钮**（`getPlatform() === 'win32'`），
 *      也不出现「稍后重启」——那个措辞同样暗示「点了会重启」；
 *   ② **Windows 的说明文案**明确「关闭应用时自动安装」；
 *   ③ macOS / Linux **保留**「重启安装」（那是它们真实可用的路径）；
 *   ④ 拿不到平台（老 preload / 非桌面壳）时**沿用旧行为**，不猜；
 *   ⑤ 上次「退出时安装」失败时，面板给出**可见提示**（失败必须看得见）；
 *   ⑥ 不能应用内安装的形态（`.deb`）行为不变。
 *
 * 判据用 `createRoot` + `act` **真实挂载**（面板走 `createPortal`，服务端渲染器
 * 不支持 portal）。DOM 用仓库已装的 domino，不引新依赖。
 *
 * @module corum-ide-ui/tests/update-panel-exit-install
 */

import { readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { UpdatePanel } from '../src/client/update/UpdatePanel.tsx'
import type { UpdateApi, UpdateState } from '../src/client/update/update-api.ts'

/** DOM globals from the workspace-installed domino (no new dependency). */
const pnpm = resolve(import.meta.dirname, '../../../../../node_modules/.pnpm')
const domino = readdirSync(pnpm).find(name => name.startsWith('@mixmark-io+domino@'))!
const { createWindow } = createRequire(import.meta.url)(join(pnpm, domino, 'node_modules/@mixmark-io/domino'))

const HERO = 'corumapp://app/assets/brand-update-dark.png'

/** 「已下载待安装」态（`downloaded-ready`）。 */
function readyState(overrides: Partial<UpdateState> = {}): UpdateState {
  return {
    phase: 'downloaded-ready',
    currentVersion: '0.8.4',
    latestVersion: '0.8.5',
    releaseUrl: null,
    releaseNotes: null,
    downloadAsset: { platform: 'win32', arch: 'x64', filename: 'Corum-0.8.5-win-x64.exe', downloadUrl: 'https://x/y', size: 1024 },
    downloadProgress: null,
    downloadedFile: { path: 'C:\\Users\\u\\.corum\\updates\\Corum-0.8.5-win-x64.exe', filename: 'Corum-0.8.5-win-x64.exe', size: 1024 },
    checkedAt: 1,
    error: null,
    ...overrides,
  }
}

/** 永远返回给定状态的 api（面板轮询它）。 */
function apiOf(state: UpdateState): UpdateApi {
  return {
    getState: async () => state,
    check: async () => state,
    download: async () => state,
  }
}

/** 桥的默认实现：`getExitInstallOutcome` 返回 none（无失败）。 */
function bridgeOf(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    installUpdate: async () => ({ ok: true }),
    showItemInFolder: async () => ({ ok: true }),
    getExitInstallOutcome: async () => ({ kind: 'none' as const }),
    ...overrides,
  }
}

let root: Root | null = null
let container: HTMLElement | null = null

/** 真实挂载面板并等 effects 跑完，返回 document.body 的文本。 */
async function render(state: UpdateState, bridge: Record<string, unknown> | null): Promise<string> {
  const win = createWindow('<html><body></body></html>')
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  ;(win as unknown as { corumDesktop?: unknown }).corumDesktop = bridge ?? undefined
  const host = win.document.createElement('div')
  win.document.body.appendChild(host)
  container = host
  root = createRoot(host)
  await act(async () => {
    root!.render(<UpdatePanel api={apiOf(state)} onClose={() => {}} heroImageSrc={HERO} editor={null} />)
  })
  return win.document.body.textContent ?? ''
}

beforeEach(() => {
  root = null
  container = null
})

afterEach(() => {
  if (root !== null) { act(() => { root!.unmount() }); root = null }
})

describe('UpdatePanel · Windows 退出时安装', () => {
  it('★ Windows 不出现「重启安装」按钮（点了应用会凭空消失）', async () => {
    const text = await render(readyState(), bridgeOf({ getPlatform: () => 'win32' }))
    expect(text).not.toContain('重启安装')
    expect(text).not.toContain('稍后重启')
  })

  it('★ Windows 说明文案明确「关闭应用时自动安装」', async () => {
    const text = await render(readyState(), bridgeOf({ getPlatform: () => 'win32' }))
    expect(text).toContain('关闭应用时自动完成安装')
    expect(text).toContain('下次启动即为新版')
    // 旧文案（重启后才装）在 Windows 上必须消失。
    expect(text).not.toContain('重启应用后自动完成安装')
  })

  it('★ Windows 仍显示「已下载」态与版本信息（不是把整个面板藏掉）', async () => {
    const text = await render(readyState(), bridgeOf({ getPlatform: () => 'win32' }))
    expect(text).toContain('更新已就绪')
    expect(text).toContain('已下载')
  })

  it('macOS 保留「重启安装」与原文案（那是它真实可用的路径）', async () => {
    const text = await render(readyState(), bridgeOf({ getPlatform: () => 'darwin' }))
    expect(text).toContain('重启安装')
    expect(text).toContain('稍后重启')
    expect(text).toContain('重启应用后自动完成安装')
    expect(text).not.toContain('关闭应用时自动完成安装')
  })

  it('Linux 保留「重启安装」（AppImage 可原地替换）', async () => {
    const text = await render(
      readyState({
        downloadAsset: { platform: 'linux', arch: 'x64', filename: 'Corum-0.8.5.AppImage', downloadUrl: 'https://x/y', size: 1024 },
        downloadedFile: { path: '/home/u/.corum/updates/Corum-0.8.5.AppImage', filename: 'Corum-0.8.5.AppImage', size: 1024 },
      }),
      bridgeOf({ getPlatform: () => 'linux' }),
    )
    expect(text).toContain('重启安装')
  })

  it('拿不到平台（老 preload）⇒ 沿用旧行为，不猜', async () => {
    const text = await render(readyState(), bridgeOf())
    expect(text).toContain('重启安装')
  })

  it('完全没有 corumDesktop 桥 ⇒ 不崩，仍是旧行为', async () => {
    const text = await render(readyState(), null)
    expect(text).toContain('重启安装')
  })
})

describe('UpdatePanel · 不能应用内安装的形态行为不变', () => {
  it('Linux .deb 仍给「打开所在目录」+ 包管理器引导', async () => {
    const text = await render(
      readyState({
        downloadAsset: { platform: 'linux', arch: 'x64', filename: 'corum-desktop_0.8.5_amd64.deb', downloadUrl: 'https://x/y', size: 1024 },
        downloadedFile: { path: '/home/u/.corum/updates/corum-desktop_0.8.5_amd64.deb', filename: 'corum-desktop_0.8.5_amd64.deb', size: 1024 },
      }),
      bridgeOf({ getPlatform: () => 'linux' }),
    )
    expect(text).toContain('打开所在目录')
    expect(text).not.toContain('重启安装')
  })

  it('平台与扩展名错配（fail-closed）⇒ 仍走手动安装引导', async () => {
    const text = await render(
      readyState({
        downloadAsset: { platform: 'win32', arch: 'x64', filename: 'Corum-0.8.5.zip', downloadUrl: 'https://x/y', size: 1024 },
        downloadedFile: { path: 'C:\\u\\Corum-0.8.5.zip', filename: 'Corum-0.8.5.zip', size: 1024 },
      }),
      bridgeOf({ getPlatform: () => 'win32' }),
    )
    expect(text).toContain('打开所在目录')
    expect(text).not.toContain('重启安装')
  })
})

describe('UpdatePanel · 退出时安装失败必须看得见', () => {
  it('★ 上次退出时安装失败 ⇒ 面板给出可见提示（不是静默）', async () => {
    const text = await render(
      readyState(),
      bridgeOf({
        getPlatform: () => 'win32',
        getExitInstallOutcome: async () => ({ kind: 'failed' as const, version: '0.9.9' }),
      }),
    )
    expect(text).toContain('没有成功')
    expect(text).toContain('0.9.9')
    expect(text).toContain('重新检查')
  })

  it('上次安装成功（applied）⇒ 不显示失败提示', async () => {
    const text = await render(
      readyState(),
      bridgeOf({
        getPlatform: () => 'win32',
        getExitInstallOutcome: async () => ({ kind: 'applied' as const, version: '0.8.5' }),
      }),
    )
    expect(text).not.toContain('没有成功')
  })

  it('读取结果失败（老 preload 抛错）⇒ 静默降级，不编造失败', async () => {
    const text = await render(
      readyState(),
      bridgeOf({
        getPlatform: () => 'win32',
        getExitInstallOutcome: async () => { throw new Error('boom') },
      }),
    )
    expect(text).not.toContain('没有成功')
  })

  it('失败提示带 data 标记（供实机判据定位）', async () => {
    const win = createWindow('<html><body></body></html>')
    Object.assign(globalThis, {
      window: win,
      document: win.document,
      HTMLElement: win.HTMLElement,
      Node: win.Node,
      IS_REACT_ACT_ENVIRONMENT: true,
    })
    ;(win as unknown as { corumDesktop?: unknown }).corumDesktop = bridgeOf({
      getPlatform: () => 'win32',
      getExitInstallOutcome: async () => ({ kind: 'failed' as const, version: '0.9.9' }),
    })
    container = win.document.createElement('div')
    win.document.body.appendChild(container)
    root = createRoot(container as HTMLElement)
    await act(async () => {
      root!.render(<UpdatePanel api={apiOf(readyState())} onClose={() => {}} heroImageSrc={HERO} editor={null} />)
    })
    expect(win.document.querySelector('[data-update-exit-install-failed]')).not.toBeNull()
  })
})
