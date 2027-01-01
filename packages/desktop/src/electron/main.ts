/**
 * corum-desktop Electron main entry: the shell (combo manager).
 *
 * 纯壳不携带 DSH_HOME 和 dsh 内容（cli.ts 已净化环境）：启动后先显示壳自
 * 带的 combo 管理页（corumapp://combo/index.html），用户选择 combo 后，壳
 * 按该 combo 注入环境变量 / 工作目录 / 覆盖规则（CORUM_COMBO_PLUGINS /
 * CORUM_COMBO_PATCHES），spawn 一个独立的 dsh host 子进程（SYSTEM Node，
 * lib/bridge.js），再把窗口切到 dsh client 页面（?combo=<id>）。切换 combo
 * = 换 host 进程。
 *
 * `--smoke` 跳过 combo 页：以无 combo 的 web profile 启动 host，等待渲染端
 * 连接握手（api-gateway 的 generation source 发出 `$events/result` unary 或
 * 打开 `$events` 流）后退出 0。
 * `--combo=<id>` 跳过 combo 页直接进入指定 combo（开发快捷方式）。
 * @module corum-desktop/electron/main
 */

import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, Menu, MenuItem, nativeImage, session } from 'electron'
import { registerSchemes, registerProtocols } from './protocol.ts'
import { registerIpc } from './ipc.ts'
import { createCorumTray, type CorumTray } from './tray.ts'
import { createCorumDock, type CorumDock } from './dock.ts'
import { corumWindowTitle, pinWindowTitle } from './window-title.ts'
import { probeVcRuntime, describeVcRuntimeProblem, installVcRuntime, VC_REDIST_FILENAME } from './vc-runtime.ts'
import type { ShellMenuHost } from './shell-menu.ts'
import { HostBridgeClient, type BridgeReady } from './bridge-client.ts'
import { findCombo, loadAllCombos, sanitizeComboEnv, touchCombo, type Combo } from './combos.ts'
import { resolveMasterKeyB64, MASTER_KEY_ENV, KEY_UNAVAILABLE_POLICY_ENV } from './credentials-key.ts'
import { getPlatformModule } from './platform/index.ts'
import { createStartupScreen } from './startup-screen.ts'
import { createBuiltinBrowser, BUILTIN_BROWSER_STATE_CHANNEL, type BuiltinBrowserController, type BuiltinBrowserEvent } from './browser-view.ts'
import { readStartupAnimationEnabled } from './startup-settings.ts'
import { resolveStartupTheme } from './startup-themes.ts'
import { resolveDesktopHome } from '../host/home.ts'
import { performExitInstallUpdate } from './update-install.ts'
import {
  clearAttemptMarker, judgeAttemptOutcome, planExitInstall, readAttemptMarker, writeAttemptMarker,
  type AttemptOutcome,
} from './exit-update.ts'
import { planUserDataDir, prepareUserDataDir } from './user-data-dir.ts'
import { resolveAcpCliPath } from './acp-paths.ts'

/**
 * Whether this launch runs from a packaged bundle: the bundled host runtime
 * lives at `Resources/host` only in a packaged app (extraResource). More
 * reliable than `app.isPackaged`, which reports false when the binary is run
 * directly (`.app/Contents/MacOS/<name>`).
 */
function isPackaged(): boolean {
  return existsSync(join(process.resourcesPath, 'host', 'lib', 'bridge.js'))
}

/**
 * 烘入的目标平台常量（打包链 tsdown `define` 写入，`CORUM_TARGET_PLATFORM`
 * 透传四步之一）。**它回答的是「这份产物是为谁打的」，只用于①下面的一致性
 * 断言②host 侧编译期特化瘦身③诊断——禁止用于选实现**（行为事实源只有一个
 * = `process.platform`；拿它替代运行时平台会让断言退化成恒真废码，
 * docs/PLAN-2026-10-07 §7.1 已拍板）。dev 态未烘入时该标识符不存在，
 * 读取必须走 typeof 守卫。
 */
declare const __CORUM_TARGET_PLATFORM__: string | undefined

function bakedTargetPlatform(): string | undefined {
  return typeof __CORUM_TARGET_PLATFORM__ === 'undefined' ? undefined : __CORUM_TARGET_PLATFORM__
}

/**
 * 跨平台一致性断言（用户 2026-10-07 拍板：**默认开启 + 硬失败**）：
 * 打包态启动早期校验「烘入的目标平台 === 实际运行平台」，不一致 ⇒ 大声报错
 * 并拒绝启动（列出两者，指出这是错平台的产物）。
 *
 * ⚠️ 覆盖范围有限（别夸大）：它只抓「bake 值 ↔ 产物目标」错配（人为写错
 * flag）；**抓不到产物内部混装**（Electron 是 Linux 而 build/node 是 Mach-O）
 * ——后者由冲烟 `scripts/corum-smoke.mjs` 的 checkNodeRuntimePlatform() 抓。
 * 两道守卫缺一不可（方案 §2.2 表）。
 *
 * 放行口 `CORUM_PLATFORM_ASSERT=off` 仅供交叉构建/仿真，使用时打印显著警告。
 * 打包态未烘入常量（= 打包链漏了 define 注入）同样拒绝启动（fail-loud）。
 */
function assertRuntimePlatform(): void {
  const baked = bakedTargetPlatform()
  if (process.env.CORUM_PLATFORM_ASSERT === 'off') {
    if (baked !== undefined && baked !== process.platform) {
      process.stderr.write(
        `[corum-desktop] ⚠️ CORUM_PLATFORM_ASSERT=off：跨平台一致性断言已放行，`
        + `产物目标 "${baked}" ≠ 实际运行平台 "${process.platform}"（仅限交叉构建/仿真）\n`,
      )
    }
    return
  }
  if (!isPackaged()) return // dev 态无烘入常量，断言只对打包产物生效
  if (baked === undefined) {
    process.stderr.write(
      '[corum-desktop] FATAL: 打包产物缺少烘入的目标平台常量 __CORUM_TARGET_PLATFORM__'
      + '（打包链的 tsdown define 未生效）。请重跑四步打包链（build → pack:host → pack:node → pack:app）。\n',
    )
    app.exit(1)
    return
  }
  if (baked !== process.platform) {
    process.stderr.write(
      `[corum-desktop] FATAL: 这是为 "${baked}" 打的产物，却在 "${process.platform}" 上运行`
      + `（错平台的产物）。请下载/构建 ${process.platform} 版本。\n`,
    )
    app.exit(1)
  }
}

/**
 * The Node binary that runs the host child. Packaged: the bundled official
 * Node staged by `fetch-node.mjs` under `Resources/node`; dev: the CLI
 * launcher's process.execPath.
 *
 * **The layout differs per platform** (2026-10-08): the POSIX archives
 * (`node-v…-{darwin,linux}-….tar.gz`) put the binary at `bin/node`, but the
 * Windows archive (`node-v…-win-x64.zip`) extracts a **root-level `node.exe`**
 * — there is no `bin/` directory. Hardcoding `bin/node` (as this did) yields a
 * nonexistent path on Windows, so `spawn` fails and the host never boots.
 */
function hostNode(): string {
  if (isPackaged()) {
    if (process.platform === 'win32') return join(process.resourcesPath, 'node', 'node.exe')
    return join(process.resourcesPath, 'node', 'bin', 'node')
  }
  return process.env.CORUM_HOST_NODE ?? 'node'
}

/** Absolute path of the host bridge entry (packaged: inside Resources/host). */
function bridgePath(): string {
  if (isPackaged()) return join(process.resourcesPath, 'host', 'lib', 'bridge.js')
  return join(dirname(fileURLToPath(import.meta.url)), 'bridge.js')
}

/**
 * Absolute path of the official `dsh` CLI entry (`@deepseek-ai/dsh/lib/bin.js`).
 *
 * The ACP subagent provider spawns this as a child process with `--profile acp`
 * to drive an out-of-process agent session.
 *
 * - **packaged**: `Resources/host/node_modules/@deepseek-ai/dsh/lib/bin.js`
 * - **dev**: `dirname(main.js)/../node_modules/@deepseek-ai/dsh/lib/bin.js`
 *
 * Passed to the host child as `CORUM_ACP_CLI_PATH`.
 * The path logic is extracted to `acp-paths.ts` for testability.
 */
function acpCliPath(): string {
  return resolveAcpCliPath(isPackaged(), process.resourcesPath, import.meta.url)
}

/** Absolute directory of the bundled Monaco language workers. */
function monacoWorkersPath(): string {
  if (isPackaged()) return join(process.resourcesPath, 'host', 'lib', 'workers')
  return join(dirname(fileURLToPath(import.meta.url)), 'workers')
}

/** Absolute directory of the shell-owned static images (brand logo / ambient). */
function shellAssetsPath(): string {
  if (isPackaged()) return join(process.resourcesPath, 'assets')
  // dev: lib/main.js → packages/desktop/assets（源码静态资源目录）。
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'assets')
}

/** Whether this launch is the keyless smoke check. */
const SMOKE = process.argv.includes('--smoke')

/** `--combo=<id>` 的值（如有）。兼容 `--combo=coding` 与 `--combo coding` 两种写法。 */
function comboArg(): string | null {
  for (const arg of process.argv) {
    if (arg.startsWith('--combo=')) {
      const value = arg.slice('--combo='.length)
      return value === '' ? null : value
    }
  }
  const idx = process.argv.indexOf('--combo')
  const value = idx >= 0 ? process.argv[idx + 1] : undefined
  return value !== undefined && value !== '' ? value : null
}

/**
 * 本次启动要进入的 combo。
 *
 * corum 已收敛为**单一编程 Agent 应用**（`BUILTIN_COMBOS` 只剩 `coding` 一个），
 * 「选工作流」这一步因此变成**只有一个选项的额外点击**——用户 2026-10-07 明确要求
 * 直接进主界面。故规则改为：
 *   · `--combo=<id>` 显式指定 ⇒ 进它（缺省即开发/自动化快捷方式）；
 *   · 否则若**只存在一个 combo** ⇒ 直接进它（当前即 IDE）；
 *   · 否则（0 个或多个，例如用户自建了额外 combo）⇒ 停在壳的启动器页由用户选。
 * 保留了启动器页与 `combo` 切换链路，多 combo 场景不受影响。
 */
function initialComboId(): string | null {
  const explicit = comboArg()
  if (explicit !== null) return explicit
  const all = loadAllCombos()
  return all.length === 1 ? all[0].id : null
}

const INITIAL_COMBO_ID = initialComboId()

/**
 * 本次启动是否 celer combo（Q3 用户 2026-12-26 拍板）。
 *
 * 判据（查过事实源）：`--combo=celer` 直接进 celer（`INITIAL_COMBO_ID`），
 * 或 combo 注入的环境变量 `CORUM_DESKTOP_MODE=celer`
 * （`combos.ts` 的 `BUILTIN_COMBOS` 里 celer 的 `env` 就是它）。
 * celer 是固定块骨架（264+1+508+1+826=1600），窗口尺寸与最小尺寸必须按设计稿给；
 * 非 celer（IDE 等）保持原 1280×860 / minWidth 1219 / minHeight 427 完全不变。
 */
const CELER_LAUNCH = INITIAL_COMBO_ID === 'celer' || process.env.CORUM_DESKTOP_MODE === 'celer'

/**
 * Dev mode (HMR enabled): forward the renderer console to stderr so hot-swap
 * logs (`corum-desktop-hmr: hot-swapped ...`) and renderer errors stay visible in
 * the terminal that launched the shell. The smoke check always forwards.
 */
const DEV = process.env.CORUM_DEV_HMR !== undefined && process.env.CORUM_DEV_HMR !== ''

let mainWindow: BrowserWindow | null = null
let quitting = false
/** macOS 菜单栏托盘（常驻入口）；非 macOS 或创建失败时为 null。 */
let tray: CorumTray | null = null
/** macOS Dock 侧常驻能力（未读徽标 / 右键菜单 / 图标显隐）；同上。 */
let dock: CorumDock | null = null
/** 当前 host bridge（combo 切换时整体替换）。 */
let bridge: HostBridgeClient | null = null
/** 当前协议集（只服务 combo 壳页 + shell 静态资源；dsh 页走官方 webserver）。 */
let protocols: ReturnType<typeof registerProtocols> | null = null
let startupScreen: ReturnType<typeof createStartupScreen> | null = null
/**
 * 内置浏览器控制器（右侧编辑器/资源浏览器区域拉起的真 WebContentsView）。
 *
 * 懒建：第一次点「打开内置浏览器」时才 `session.fromPartition(...)` + `WebContentsView`，
 * 平时不占任何资源；窗口 closed / 退出时 dispose（删 run/builtin-browser.json）。
 */
let builtinBrowser: { controller: BuiltinBrowserController; dispose: () => void } | null = null
/**
 * 上次「退出时安装」的结果（启动时判定一次，渲染层经 IPC 读走）。
 *
 * 只在 `failed` 时有意义：安装器是 detached + `stdio: 'ignore'`，主进程拿不到它的
 * 退出码，所以靠「标记里的版本 vs 当前版本」判定。`failed` 必须让用户看见 ——
 * 否则就是「点了更新、什么都没发生」。
 */
let lastExitInstallOutcome: AttemptOutcome = { kind: 'none' }
/**
 * 把内置浏览器 view 的真实变化推给主窗渲染层（工具条据此同步地址栏/后退前进/错误，
 * 并在 view 被关掉时收起面板）。
 *
 * 通道名从 `browser-view-policy.ts` 的常量取（主进程内同一条打包链，不存在跨 bundle 拆分）；
 * preload 那侧是 sandboxed CJS，**字面量**写着同一个通道名（两处逐字相同是契约）。
 */
function publishBuiltinBrowserEvent(event: BuiltinBrowserEvent): void {
  const win = mainWindow
  if (win === null || win.isDestroyed()) return
  const wc = win.webContents
  if (wc.isDestroyed() || wc.isCrashed()) return
  try {
    wc.send(BUILTIN_BROWSER_STATE_CHANNEL, event)
  } catch {
    // Render frame disposed mid-send — drop the message（与 sendToMain 同款处理）。
  }
}
function getBuiltinBrowser(): BuiltinBrowserController | null {
  if (builtinBrowser === null) builtinBrowser = createBuiltinBrowser(() => mainWindow, publishBuiltinBrowserEvent)
  return builtinBrowser.controller
}

/**
 * 应用版本号：读本包 `package.json`。
 *
 * **不能用 `app.getVersion()`**：dev 态主进程由 `spawn(electronPath, [main.js])`
 * 拉起（入口是 .js 文件而非 app 目录），Electron 没有 app 包可读，会回落成
 * **Electron 自身的 bundle 版本**（实测 dev 显示 v43.x 而非 v0.x）。与
 * `ipc.ts` 的 `corum:app-version` 保持同一事实源。
 *
 * @returns 版本号；读取失败返回 'unknown'。
 */
function readAppVersion(): string {
  try {
    return JSON.parse(
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../package.json'), 'utf8'),
    ).version as string
  } catch {
    return 'unknown'
  }
}

/**
 * 视口与窗口 content size 一致性校准（用户 2026-12-27 报障：按 CMD+R 刷新后
 * 窗口右侧出现大片黑色区域——原生标题栏/红绿灯横跨全宽 1728，但渲染内容卡在
 * 旧的 1280 宽，`window.innerWidth` 保持 1280 而 `window.outerWidth` 为 1728）。
 *
 * 根因是 Chromium / Electron 在 reload（或最大化状态切换叠加 reload）后残留了
 * 旧的视口尺寸 / device emulation override，未随窗口 contentView 重新同步。
 *
 * 这里在 `did-finish-load`（延迟 300ms）与窗口 `resize`（防抖 150ms）后做一次
 * **非破坏性**校准：正常情况下 inner 与 content size 一致，只读不改尺寸；
 * 只有差值 > 2px 才做视口唤醒。三平台通用（不区分 darwin），不触碰 CELER_LAUNCH
 * 的 minWidth/minHeight 约束。
 */
function ensureViewportMatchesWindow(win: BrowserWindow): void {
  const timers = new Set<NodeJS.Timeout>()
  const schedule = (ms: number, fn: () => void): void => {
    const t = setTimeout(() => {
      timers.delete(t)
      fn()
    }, ms)
    timers.add(t)
  }

  const isDrifted = (iw: number, ih: number, cw: number, ch: number): boolean =>
    Math.abs(iw - cw) > 2 || Math.abs(ih - ch) > 2

  const readInner = async (): Promise<{ iw: number; ih: number } | undefined> => {
    if (win.isDestroyed() || win.webContents.isDestroyed()) return undefined
    try {
      const raw = await win.webContents
        .executeJavaScript('JSON.stringify({ iw: window.innerWidth, ih: window.innerHeight })')
        .catch(() => undefined)
      if (typeof raw !== 'string') return undefined
      const parsed = JSON.parse(raw) as { iw?: unknown; ih?: unknown }
      if (typeof parsed.iw !== 'number' || typeof parsed.ih !== 'number') return undefined
      return { iw: parsed.iw, ih: parsed.ih }
    } catch {
      // 导航中断 / frame 已销毁：本次跳过，下次事件再校准。
      return undefined
    }
  }

  /**
   * 外部 CDP `Emulation.setDeviceMetricsOverride` 残留不会被 `disableDeviceEmulation()`
   * 清除。仅在外部调试器未 attach 时用内置 debugger 短暂清理；若 DevTools / 外部 CDP
   * 已 attach，`isAttached()` 为 true 或 attach 抛错 → catch 跳过，绝不抢占调试器。
   */
  const clearCdpMetricsOverrideIfSafe = async (): Promise<void> => {
    if (win.isDestroyed() || win.webContents.isDestroyed()) return
    const dbg = win.webContents.debugger
    if (dbg.isAttached()) return
    let attachedHere = false
    try {
      dbg.attach('1.3')
      attachedHere = true
      await dbg.sendCommand('Emulation.clearDeviceMetricsOverride').catch(() => undefined)
    } catch {
      // attach 失败（外部调试器并发接入等）：放弃 CDP 路径，走原生视口唤醒。
    } finally {
      if (attachedHere && !win.isDestroyed()) {
        try {
          dbg.detach()
        } catch {
          // 忽略 detach 时的竞态。
        }
      }
    }
  }

  /**
   * 最大化/全屏下不改状态的视口唤醒：微幅抖动 `win.setBounds`（frame 宽 +1px 后
   * 60ms 还原），触发系统 contentView 真实 resize 事件。严禁在最大化下用
   * `setContentSize`（macOS 会退出最大化）。实机验证：单独调 `contentView.setBounds`
   * 在最大化下无法触发 Chromium 视口重算，而 `setBounds` ±1px 抖动可恢复
   * innerWidth === outerWidth 且 `win.isMaximized()` 保持 true。
   */
  const wakeMaximizedWindowBounds = (): void => {
    if (win.isDestroyed()) return
    try {
      const b = win.getBounds()
      win.setBounds({ x: b.x, y: b.y, width: b.width + 1, height: b.height }, false)
      schedule(60, () => {
        if (win.isDestroyed()) return
        try {
          win.setBounds({ x: b.x, y: b.y, width: b.width, height: b.height }, false)
        } catch {
          // 忽略窗口已销毁竞态。
        }
      })
    } catch {
      // 忽略：交给下一次 resize/load 再校准。
    }
  }

  const calibrate = (reason: string): void => {
    if (win.isDestroyed() || win.webContents.isDestroyed()) return

    void (async () => {
      const first = await readInner()
      if (!first || win.isDestroyed()) return
      const [cw, ch] = win.getContentSize()
      if (!isDrifted(first.iw, first.ih, cw, ch)) return

      process.stderr.write(
        `[corum-shell] viewport drift detected (${reason}): inner=${first.iw}x${first.ih} content=${cw}x${ch}\n`,
      )
      // 禁止调用 webContents.disableDeviceEmulation()：实机实测 Electron 43 在从未
      // 开启过设备模拟（enableDeviceEmulation）的窗口上调用它会直接触发 native 空
      // 指针解引用 SIGSEGV（0x0+0xf8），JS try/catch 完全无法捕获，主进程直接闪退；
      // 而普通 resize / reload 视口抖动在从未开过设备模拟时也会满足 drift 条件。
      // 视口残留 override 已由 clearCdpMetricsOverrideIfSafe()（CDP
      // Emulation.clearDeviceMetricsOverride，仅在没有外部 debugger attach 时执行）
      // 清除，配合下方原生 setBounds / setContentSize ±1px 视口唤醒覆盖即可恢复
      // （均已实机验证足够），无需也不允许再调用 disableDeviceEmulation()。
      await clearCdpMetricsOverrideIfSafe()

      // 先尝试一次轻量焦点/重排触发（窗口未显示时跳过）。
      if (win.isVisible()) {
        try {
          win.webContents.focus()
        } catch {
          // ignore
        }
      }

      schedule(80, () => {
        if (win.isDestroyed()) return
        void (async () => {
          const second = await readInner()
          if (!second || win.isDestroyed()) return
          const [sw, sh] = win.getContentSize()
          if (!isDrifted(second.iw, second.ih, sw, sh)) return

          if (win.isMaximized() || win.isFullScreen()) {
            wakeMaximizedWindowBounds()
          } else {
            try {
              win.setContentSize(sw + 1, sh, false)
              schedule(16, () => {
                if (win.isDestroyed()) return
                try {
                  win.setContentSize(sw, sh, false)
                } catch {
                  // ignore
                }
              })
            } catch {
              // setContentSize 失败（如窗口尺寸约束边界）：回退到 bounds 微幅唤醒。
              wakeMaximizedWindowBounds()
            }
          }

          schedule(120, () => {
            if (win.isDestroyed()) return
            void readInner().then((after) => {
              if (!after || win.isDestroyed()) return
              const [fw, fh] = win.getContentSize()
              process.stderr.write(
                `[corum-shell] viewport calibrate result (${reason}): inner=${after.iw}x${after.ih} content=${fw}x${fh} maximized=${String(win.isMaximized())}\n`,
              )
            })
          })
        })()
      })
    })()
  }

  win.webContents.on('did-finish-load', () => {
    schedule(300, () => { calibrate('did-finish-load') })
  })
  let resizeDebounce: ReturnType<typeof setTimeout> | undefined
  win.on('resize', () => {
    if (resizeDebounce !== undefined) clearTimeout(resizeDebounce)
    resizeDebounce = setTimeout(() => {
      resizeDebounce = undefined
      calibrate('resize')
    }, 150)
  })
  win.once('closed', () => {
    if (resizeDebounce !== undefined) {
      clearTimeout(resizeDebounce)
      resizeDebounce = undefined
    }
    for (const t of timers) clearTimeout(t)
    timers.clear()
  })
}

function createWindow(): void {
  // 窗口最小尺寸（2026-08-27 用户定调 + col-nav 调整 + 主窗口边距改 0 后重算）：
  // 以 IDE 布局声明的区域最小几何为硬下限，保证左侧导航栏 / 中间对话区 / 顶部
  // 标题栏在非全屏缩窗时完整显示，右侧编辑器/终端/资源管理器等压缩区不被压垮。
  // 主窗口边距已改 0（无 frame padding），推导（与 ide-layout.ts registerSlot 同源）：
  //   宽 = root row 三列最小宽之和 = sidebar 300 + convo 509 + right-col
  //        (max(editor 205 + explorer 205 = 410, panel 200 兜底) = 410) = 1219
  //   高 = max(left-col 需 标题栏40+内容200=240, right-col 需 row-top 200 + 终端227
  //        = 427) = 427（titlebar-row 在 left-col 全高内不额外占窗口高，右侧是瓶颈）
  mainWindow = new BrowserWindow({
    // celer combo（Q3 用户 2026-12-26 拍板）：整窗基准 1600×1000（设计稿
    // `design.lib.pen` ⑩ 空间账 264+1+508+1+826=1600 / 40+960=1000），
    // 硬下限 minWidth 1600（固定块硬下限，与 `corum-celer-ui/geometry.ts`
    // 的 WINDOW_MIN_WIDTH 一致）+ minHeight 960（保证 body ≥920 不被压塌）。
    // 非 celer 保持原 1280×860 / 1219×427 不变（见上方推导注释）。
    ...(CELER_LAUNCH
      ? { width: 1600, height: 1000, minWidth: 1600, minHeight: 960 }
      : { width: 1280, height: 860, minWidth: 1219, minHeight: 427 }),
    // 窗口标题（2026-08-28 改名）：中文「矩道」、英文「Corum」，按系统语言选。
    // 这里设的是**初始值**；页面加载后由 pinWindowTitle() 钉住（基座 <title> 会覆盖它）。
    title: corumWindowTitle(),
    show: !SMOKE,
    backgroundColor: '#0E0E1C',
    // 窗口 Chrome 平台选路收进 electron/platform/（P1：window-chrome 能力）。
    // macOS：hiddenInset（隐藏原生标题栏但保留左上角红绿灯，灯位内联到内容区），
    // 红绿灯与标题栏图标中线对齐（实测定标 y=13、x=12）；Windows/Linux 系统标题栏，
    // 渲染层同样自绘顶栏。
    ...getPlatformModule().windowChromeOptions('main'),
    webPreferences: {
      preload: join(dirname(fileURLToPath(import.meta.url)), 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  })
  // 钉住窗口标题：基座前端页面的 <title> 是「DeepSeek Harness」，Electron 默认会拿它
  // 覆盖上面设的品牌名（page-title-updated）。详见 window-title.ts。
  pinWindowTitle(mainWindow)
  ensureViewportMatchesWindow(mainWindow)
  // registerIpc 在建窗之前执行；窗口状态事件必须在窗口建立后绑定。
  const chromeWindow = mainWindow
  const publishMaximize = (maximized: boolean): void => {
    if (!chromeWindow.isDestroyed()) chromeWindow.webContents.send('corum:maximize-change', maximized)
  }
  chromeWindow.on('maximize', () => { publishMaximize(true) })
  chromeWindow.on('unmaximize', () => { publishMaximize(false) })
  // 启动默认最大化（2026-12-16 用户定调「启动默认以全屏的形式」）：
  // 三平台一致用 maximize() 而不是 fullscreen —— 窗口铺满工作区但保留系统
  // 菜单栏/任务栏与窗口控制按钮，用户可随时还原为小窗（fullscreen 会在 macOS
  // 切进独立 Space、Windows 盖掉任务栏，且退出路径不同）。SMOKE 模式窗口本就
  // 不显示（show: !SMOKE），不参与最大化。
  if (!SMOKE) mainWindow.maximize()
  // 自检：上报实际生效的窗口最小尺寸（验证 minWidth/minHeight 是否被 Electron 采纳）。
  if (DEV) {
    const [mw, mh] = mainWindow.getMinimumSize()
    console.log(`[corum-shell] window min size effective: ${mw}x${mh}`)
  }
  /**
   * 关窗语义（2026-09-10 用户定调「托盘常驻要做」）。
   *
   * 有托盘时：点红点 / ⌘W **不再退出**，而是把窗口藏起来 —— 后台的会话轮次、
   * 子 Agent、编排批次继续跑，用户经菜单栏图标随时回来（这正是「常驻」的意义；
   * 否则托盘图标会随关窗一起消失，等于没有）。
   *
   * 真正的退出只有两条路：托盘菜单「退出 矩道 Corum」与 ⌘Q —— 二者都走
   * `app.quit()`，`before-quit` 会把 `quitting` 置位并先 flush 会话日志。
   * 所以这里必须检查 `quitting`，否则退出流程会被自己的 preventDefault 卡住。
   *
   * 没有托盘（非 macOS / 托盘创建失败）时保持原语义（关窗即退出）：宁可少一个
   * 功能，也不能让用户关掉窗口后再也找不回应用。
   */
  mainWindow.on('close', (event) => {
    if (DEV) {
      process.stderr.write(`[corum-shell] main window close requested (tray=${tray === null ? 'null' : 'ready'}, quitting=${String(quitting)})\n`)
    }
    if (quitting || tray === null) return
    event.preventDefault()
    // 常驻模式下这条日志是「窗口为什么没关掉」的唯一线索，不随 DEV 关掉。
    process.stderr.write('[corum-shell] close intercepted → hide (tray resident)\n')
    mainWindow?.hide()
  })
  mainWindow.on('closed', () => {
    if (DEV) process.stderr.write('[corum-shell] main window closed → app.quit()\n')
    // 内置浏览器视图随主窗一起销毁（否则它会成为一个没有窗口的孤儿 target，
    // 还留着 run/builtin-browser.json 让 cdp-router 一直排除一个不存在的页）。
    builtinBrowser?.dispose()
    builtinBrowser = null
    mainWindow = null
    // 主窗关闭 = 退出整个 app（连带所有脱出的浮动窗）。浮动窗没有独立存活
    // 意义——它渲染的是主窗会话的内容，主窗没了它就成了孤儿。走 app.quit()
    // 触发 before-quit 的会话 flush，再退出。
    //
    // 注意：常驻模式下这条路只在**真正退出**时才走到（关窗已被上面的 close
    // 处理器拦成 hide）。
    app.quit()
  })
  // 右键上下文菜单（三平台通用）：Electron 默认在普通文本元素（非 input/
  // textarea）上不弹右键菜单，用户选中对话消息后无法右键复制（只能 Ctrl+C）。
  // 注册 webContents 的 'context-menu' 事件，根据选中态/可编辑态弹原生菜单
  // （剪切/复制/粘贴/全选）。这是 Electron 标准做法，三平台行为一致。
  mainWindow.webContents.on('context-menu', (_event, params) => {
    const menu = Menu.buildFromTemplate([
      // 仅在有选中文本时显示「剪切/复制」。
      ...(params.selectionText !== ''
        ? [
          {
            label: '剪切',
            role: 'cut' as const,
            // 仅在可编辑区域启用（否则 disabled）。
            enabled: params.isEditable,
          },
          {
            label: '复制',
            role: 'copy' as const,
            accelerator: 'CmdOrCtrl+C',
          },
        ]
        : []),
      // 仅在可编辑区域显示「粘贴」。
      ...(params.isEditable
        ? [
          {
            label: '粘贴',
            role: 'paste' as const,
            accelerator: 'CmdOrCtrl+V',
          },
          { type: 'separator' as const },
        ]
        : []),
      {
        label: '全选',
        role: 'selectAll' as const,
        accelerator: 'CmdOrCtrl+A',
      },
    ])
    menu.popup()
  })
  if (SMOKE || DEV) {
    mainWindow.webContents.on('console-message', (details, ...rest) => {
      // Electron ≥ 30: first arg is an Event<WebContentsConsoleMessageEventParams>
      // (object carrying `message`/`level`); the legacy positional args follow.
      const message = typeof details === 'object' && details !== null
        ? (details as { message?: unknown }).message ?? rest[1]
        : details
      const level = typeof details === 'object' && details !== null
        ? (details as { level?: unknown }).level ?? rest[0]
        : rest[0]
      process.stderr.write(`[renderer:${String(level)}] ${String(message)}\n`)
    })
    mainWindow.webContents.on('did-fail-load', (_event, code, description) => {
      process.stderr.write(`[smoke] renderer failed to load: ${code} ${description}\n`)
      app.exit(1)
    })
  }
}

/**
 * 把应用图标设到 Dock（dev 态默认是 electron.icns；打包态由 electron-builder 的
 * `mac.icon` 写进 Info.plist）。
 *
 * **幂等，且必须在每次 Dock 显隐变更后重放**：`dock.hide()/show()` 会切换激活策略，
 * Dock 会重新取图标，自定义图标随之丢失（回退成 bundle 图标 = dev 态的 Electron 默认
 * 图标）。这类「设置过又被系统重置」的状态必须有一个可重放的入口，否则就是
 * 「用户看到图标莫名其妙变回默认」这类只有肉眼能发现的 bug。
 */
function applyDockIcon(): void {
  if (process.platform !== 'darwin') return
  const icon = nativeImage.createFromPath(join(dirname(fileURLToPath(import.meta.url)), '../assets/icon.png'))
  if (icon.isEmpty()) {
    process.stderr.write('[corum-desktop] dock icon asset missing (assets/icon.png)\n')
    return
  }
  app.dock?.setIcon(icon)
}

/**
 * 显示并聚焦主窗口（托盘菜单「显示主窗口」与 macOS dock 点击共用一条路径）。
 *
 * 隐藏（`hide()`）与最小化（`minimize()`）都算「不在眼前」，必须都处理：
 * 只 show 不 restore 会让窗口以图标形态停在 Dock 里，看起来像没反应。
 */
function showMainWindow(): void {
  if (DEV) process.stderr.write('[corum-shell] show main window\n')
  if (mainWindow === null || mainWindow.isDestroyed()) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

/** 显示主窗口并让渲染层展开通知中心（托盘菜单第二项）。 */
function openNotificationCenter(): void {
  showMainWindow()
  const contents = mainWindow?.webContents
  if (contents === undefined || contents.isDestroyed()) return
  try {
    contents.send('corum:open-notification-center')
  } catch {
    // render frame 已 dispose（重载/崩溃竞态）：丢一条打开指令无害。
  }
}

/**
 * 按 combo 构造 host 子进程的环境：纯壳环境（cli.ts 已净化，不含 DSH_HOME
 * 等 dsh 内容）+ combo 声明的环境变量 + 插件集 / 覆盖规则的注入。
 * @param combo - null 表示无 combo（smoke）：不注入任何 dsh 派生参数。
 */
function buildHostEnv(combo: Combo | null): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value
  }
  // API Key 主密钥注入（safeStorage 封装，见 credentials-key.ts）：host 侧
  // corum-credentials-local 据此对凭证值 AES-256-GCM 加密落盘。smoke（combo
  // 为 null）同样注入——smoke 路径也走 credentials 服务。safeStorage 不可用时
  // resolveMasterKeyB64 返回 undefined，host 侧进入「拒绝写密文」降级。
  const masterKey = resolveMasterKeyB64()
  if (masterKey !== undefined) env[MASTER_KEY_ENV] = masterKey
  // 主密钥不可用时的启动策略（2026-10-09）。**只有拿不到密钥时才注入**，且
  // 只给 dev 注入 `degrade`：
  //   · dev：钥匙串条目 ACL 绑定请求方 cdhash，而 dev 跑的是 node_modules 里的
  //     上游 Electron 二进制（ad-hoc、无 Team ID ⇒ 无稳定身份可授权），重新解析
  //     Electron 版本就会失配弹密码框 ⇒ 不该因此让整棵树起不来。
  //   · 打包态：**保持默认 fail-loud**（不注入 = `fail`），发布产物绝不静默降级；
  //     由发版前的 `scripts/corum-smoke.mjs` 把它拦在发版之前。
  // ⚠️ 上面的 env 是 `process.env` 的**全量拷贝**，故必须**先删**再按需设：
  // 否则用户 shell 里恰好有 `CORUM_CREDENTIALS_KEY_UNAVAILABLE=degrade` 就会
  // 泄漏进打包进程，把「发布产物绝不静默降级」这条保证悄悄绕过（fail-open）。
  delete env[KEY_UNAVAILABLE_POLICY_ENV]
  if (masterKey === undefined && !isPackaged()) env[KEY_UNAVAILABLE_POLICY_ENV] = 'degrade'
  // 父进程 PID：host 侧据此定期探活（stdin EOF 在「管道的写端被其它 Electron
  // 子进程继承」时不触发——实测打包版 kill -9 主进程后 host 仍活着）。
  env.CORUM_PARENT_PID = String(process.pid)
  // Node executable 路径（阶段 5 ACP）：host 子进程里的 ACP wrapper
  // （corum-subagent/acp）据此 + CORUM_ACP_CLI_PATH 构造 ACP 子进程 spawn argv。
  // dev 态 cli.ts 已把 CORUM_HOST_NODE=process.execPath 注入 Electron main 的 env，
  // 但 buildHostEnv 拷贝的是 process.env（可能已被净化或来自不同上下文），
  // 且打包态不经 cli.ts——所以这里显式写 hostNode() 确保 dev/packaged 一致。
  // combo=null（smoke）也一样注入——smoke 路径也可能启 ACP provider。
  env.CORUM_HOST_NODE = hostNode()
  // ACP 子进程 CLI 路径（阶段 5）：host 侧 launcher（resolveAcpCommand）据此
  // 构造子进程 spawn 的 command+args——`node <CORUM_ACP_CLI_PATH> --profile acp`。
  // dev 态 node_modules 在 packages/desktop/node_modules；打包态在
  // Resources/host/node_modules。见 acpCliPath() 的路径推导。
  env.CORUM_ACP_CLI_PATH = acpCliPath()
  // 烘入的目标平台透传给 host 子进程：host 侧 Node bundle 是平台无关构建
  // （define 不烘它），@corum/corum-platform 的 getBakedTargetPlatform()
  // 改从这里读（与 main 进程断言读的是同一个事实源）。dev 态无烘入值不传。
  const baked = bakedTargetPlatform()
  if (baked !== undefined) env.CORUM_TARGET_PLATFORM = baked
  // 应用版本号 + 更新缓存目录透传给 host 子进程：
  // @corum/corum-update-checker 的 getUpdateState / checkForUpdates 读它做
  // semver 比较与下载落盘。版本号读本包 package.json（与 ipc.ts 的
  // corum:app-version 同一事实源）；更新目录 = desktop home 下的 updates/。
  const appVersionForHost: string = readAppVersion()
  if (appVersionForHost.length > 0) env.CORUM_APP_VERSION = appVersionForHost
  env.CORUM_UPDATES_DIR = join(resolveDesktopHome(), 'updates')
  // 便携版 Git 注入 PATH：打包态自带 PortableGit（Windows），host 侧 spawn('git')
  // 从 PATH 找 git。干净系统没装 git 时不会 ENOENT。非 Windows 系统自带 git（跳过）。
  if (isPackaged() && process.platform === 'win32') {
    const gitBin = join(process.resourcesPath, 'git', 'bin')
    const gitCmd = join(process.resourcesPath, 'git', 'cmd')
    // 优先 bin（含完整工具链），回退 cmd（只有 git.exe 的 wrapper）
    const gitPath = existsSync(join(gitBin, 'git.exe')) ? gitBin
      : existsSync(join(gitCmd, 'git.exe')) ? gitCmd : null
    if (gitPath !== null) {
      env.PATH = `${gitPath};${env.PATH ?? ''}`
    }
  }
  if (combo === null) return env
  // combo.env 先过黑名单（NODE_OPTIONS / DYLD_* / ELECTRON_RUN_AS_NODE 等解释器/
  // 链接器接管类 key 一律剔除并告警），再合并进子进程环境。
  for (const [key, value] of Object.entries(sanitizeComboEnv(combo.env))) env[key] = value
  if (combo.plugins.length > 0) env.CORUM_COMBO_PLUGINS = combo.plugins.join(',')
  if (combo.patches.length > 0) env.CORUM_COMBO_PATCHES = combo.patches.join(',')
  return env
}

/**
 * Windows 上确认 VC++ 运行库可用；不可用则**抛出具名错误**（而不是让 native
 * dlopen 抛那句误导性的「指定模块找不到」）。
 *
 * 检查顺序与 Windows 的 DLL 解析顺序一致：随包 `Resources/node/` 优先，其次
 * System32。随包那份由 `fetch-node.mjs` 的 `stageVcRuntime` 打进产物，所以正常
 * 安装的包在这里应当直接通过。
 *
 * 只在 win32 + 打包态生效：dev 态用系统 node，缺 DLL 时其报错已足够直白，
 * 不必干扰开发流程。
 */
async function ensureVcRuntimeAvailable(): Promise<void> {
  if (!isPackaged()) return
  const before = probeVcRuntime({ bundledDir: join(process.resourcesPath, 'node') })
  if (before.ok) return

  // 缺失 ⇒ 先用随包的官方安装包静默装一次（2026-10-22 用户定调：
  // 「把 VC++ 内置到安装包，检测没有就启动安装」）。
  process.stderr.write(`[corum-desktop] VC runtime missing: ${before.missing.join(', ')}; attempting auto-install\n`)
  const installer = join(process.resourcesPath, 'vcredist', VC_REDIST_FILENAME)
  const result = await installVcRuntime(installer)
  process.stderr.write(`[corum-desktop] VC runtime auto-install: ${result.message}\n`)

  // 装完复探：安装器可能报成功但 DLL 仍未落地（例如需要重启），所以以**实际探测**
  // 为准，而不是只看退出码。
  const after = probeVcRuntime({ bundledDir: join(process.resourcesPath, 'node') })
  if (after.ok) return

  // 仍未就位 ⇒ 抛出「可操作」的错误（含缺失项与手动安装指引），而不是让 host 起不来
  // 却只报一句误导性的「The specified module could not be found」。
  const message = describeVcRuntimeProblem(after) + `\n\n自动安装结果：${result.message}`
  process.stderr.write(`${message}\n`)
  throw new Error(message)
}

/**
 * 按 combo（或 null）spawn host 子进程。替换旧实例（combo 切换 = 换进程）；
 * 热重启（同实例 restart）只换 ready 负载。dsh 页面走官方 webserver，协议集
 * 无需随 host 更新。
 * @returns 新 host 的 ready 负载（authenticatedUrl）。
 */
async function spawnHost(combo: Combo | null): Promise<BridgeReady> {
  if (bridge !== null) bridge.dispose()
  const spawnT0 = Date.now()
  // Windows：host 起不来最常见的原因之一是缺 VC 运行库（原生模块 dlopen 失败，
  // 报的却是「The specified module could not be found」）。在 spawn 之前先探一次，
  // 把它变成一条指名道姓的错误，而不是让用户对着那句误导性的话猜。
  if (process.platform === 'win32') await ensureVcRuntimeAvailable()
  const next = new HostBridgeClient(
    hostNode(), bridgePath(), buildHostEnv(combo), combo?.cwd,
    // 默认 ready 超时（公开签名的第 5 位，tests/startup.test.mjs 按序传参，不能插队）。
    undefined,
    // host 的 stderr 必须落盘：打包态下 Electron main 由 launchd 拉起，
    // 0/1/2 全指向 /dev/null ⇒ 原先 'inherit' 的 host 诊断（installFailLoud
    // 写出的未捕获异常/拒绝）被整个丢掉（2026-11-21 两次「界面卡住」查不到死因）。
    join(resolveDesktopHome(), 'run', 'host.log'),
  )
  bridge = next
  const ready = await next.ready()
  process.stderr.write(`[corum-desktop] host 子进程 spawn→ready +${Date.now() - spawnT0}ms\n`)
  next.onReady((nextReady) => {
    if (nextReady === ready) return // skip the initial spawn's handshake
    process.stderr.write('[corum-desktop] host child restarted\n')
    // Host restart 后 webserver 端口/URL 变了 → 重新 loadURL 让 renderer
    // 连到新 webserver 并重新加载 client bundle（含新安装/卸载的插件）。
    // 不 reload 的话 renderer 还连着旧 URL（已死），页面卡住不更新。
    //
    // 这条路径**同时是运行期自动重启的恢复手段**（2026-11-21）：host 在 ready
    // 之后死掉时 bridge-client 会自己 respawn，新一代 ready 到达这里 ⇒ 页面
    // 连同连接一起重载，等于用户此前只能靠手动重启应用达到的状态。
    const win = mainWindow
    if (win !== null && !win.isDestroyed()) {
      void win.loadURL(nextReady.authenticatedUrl)
    }
  })
  next.onExit((exit) => {
    process.stderr.write(
      `[corum-desktop] host died while running (code ${String(exit.code)}`
      + `${exit.signal === null ? '' : `, signal ${exit.signal}`}, occurrence ${String(exit.attempt)}): `
      + `${exit.restarting ? 'respawning automatically' : 'no respawn (shell shutting down)'}\n`,
    )
  })
  return ready
}

/** 壳层 combo 启动：按 combo 注入并 spawn host，成功后窗口切到官方 dsh web 页。 */
async function launchCombo(id: string, showStartup = false): Promise<{ ok: boolean; error?: string }> {
  const combo = findCombo(id)
  if (combo === null) return { ok: false, error: `unknown combo: ${id}` }
  touchCombo(id)
  const win = mainWindow
  if (win === null || win.isDestroyed()) return { ok: false, error: 'no window' }
  if (showStartup) {
    startupScreen?.dispose()
    const theme = await resolveStartupTheme(shellAssetsPath())
    startupScreen = createStartupScreen(win, readStartupAnimationEnabled(), () => { void launchCombo(id, true) }, theme)
  }
  const screen = showStartup ? startupScreen : null
  try {
    // 阶段发布：`env` 现在覆盖「检查环境 + 唤醒 Agent」两件事（2026-10-17 合并）。
    //
    // 合并原因：环境检查本身**几乎瞬时完成**，原先 `env` 与 `spawn` 在同一 tick
    // 连发，env 段的 src 刚设置就被 spawn 覆盖（实测轨迹 `0ms play(env)` 紧接着
    // `0ms src→spawn`），一帧都没显示。为了让它「看得见」而加人为等待，等于拿启动
    // 速度换观感 —— 而用户明确要求启动要快。合并后这一段有真实工作可等
    // （spawnHost 实测 5.3s），名实相符，也不需要任何 sleep。
    screen?.publishStage('env', 10)
    const ready = await spawnHost(combo)
    process.stderr.write(`[corum-desktop] combo "${combo.id}" host ready (${ready.authenticatedUrl})\n`)
    if (win.isDestroyed()) return { ok: false, error: 'no window' }
    screen?.publishStage('plugins', 60)
    await win.loadURL(ready.authenticatedUrl)
    if (screen !== null) {
      // 这里原先有个 900ms 的「可见下限」，同样是为观感白等。
      // 实测 loadURL 本身通常已耗时数百 ms，加上 mounting 之后还要等主界面挂载，
      // plugins 段（2.5s）实际可见时长足够；不再人为叠加等待。
      screen.publishStage('mounting', 85)
      // 等应用挂载完成；frontend 的 boot 提示文字不代表主界面已就绪。
      const selector = combo.env?.CORUM_DESKTOP_MODE === 'ide' ? '[data-session-band]' : '#root > *, #app > *'
      let timer: ReturnType<typeof setTimeout> | undefined
      let waiting = true
      try {
        await Promise.race([
          (async () => {
            while (waiting) {
              const mounted = await win.webContents.executeJavaScript(`
                !document.querySelector('[data-dsh-boot]') && !!document.querySelector(${JSON.stringify(selector)})
              `)
              if (mounted) return
              await new Promise(resolve => setTimeout(resolve, 100))
            }
          })(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('主界面加载超时，请重试启动')), 30_000)
          }),
        ])
      } finally {
        waiting = false
        clearTimeout(timer)
      }
      screen.ready()
    }
    return { ok: true }
  } catch (error) {
    screen?.fail(error instanceof Error ? error.message : String(error))
    process.stderr.write(`[corum-desktop] combo "${combo.id}" launch failed: ${String(error)}\n`)
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

async function main(): Promise<void> {
  /**
   * 统一应用身份 —— **必须在任何 safeStorage 调用之前**（2026-09-26 修）。
   *
   * 为什么必需：macOS 上 `safeStorage` 用**应用名**选 Keychain 条目
   * （`<app.getName()> Safe Storage`）。dev 态直接跑 Electron 二进制时身份是
   * `Electron`，而打包态是 `corum-desktop`（= package.json 的 name）——两者是
   * **两个不同的 Keychain 条目**，于是同一个 home 里的 `$CORUM_HOME/.master-key`
   * 谁建的、另一方就解不开：
   *
   *   `credentials-local(encrypted): a stored credential is encrypted but the
   *    master key is unavailable`  ⇒ **整棵插件树加载失败，应用起不来**。
   *
   * 实测（4 组对照，2026-09-26）：不 setName 时 dev 解不开打包态建的密钥；
   * `app.setName('corum-desktop')` 后两边互通。故显式固定这一个名字，使
   * dev / 打包态 / 各调试端口实例**共用同一 Keychain 条目**。
   *
   * 注意：名字来源于 package.json 的 `name`（`corum-desktop`），而 showName 用的
   * `productName`（`Corum`）只影响 Dock/菜单显示 —— 改名会**换 Keychain 条目**，
   * 使既有 `.master-key` 解不开，因此这里的字面量必须与 package.json 的 `name` 保持一致。
   */
  app.setName('corum-desktop')

  // 多实例隔离：默认所有 corum-desktop 实例会挤在同一个 user-data-dir
  // （~/Library/Application Support/Electron），共享 Chromium profile/锁/
  // 网络服务进程——一个实例（如 IDE 测试窗口）的渲染/网络崩溃会传染另一个
  // （如正在对话的窗口）。给每个实例独立的 user-data-dir：按 mode + 调试端口
  // 区分，互不干扰。CORUM_USER_DATA_DIR 可显式覆盖。
  //
  // ⚠️ 落点**必须**是持久目录，**不能**是 `os.tmpdir()`（2026-10-23 事故）：
  // user-data-dir 里的 `Local State` 存着 Chromium OSCrypt 主密钥
  // （Windows = DPAPI 保护），而 `safeStorage` 在 Windows/Linux 上就靠它工作。
  // 落点放在临时目录时，任何「清 C 盘」这类日常清理都会删掉它 ⇒ 下一代启动
  // 换了一把新密钥 ⇒ `$CORUM_HOME/.master-key` 解不开 ⇒ 全部 `enc:v1:` 凭证
  // 失效 ⇒ host 插件树在 corum-credentials 处抛错并 **exit 1**，界面只剩
  // 「后台启动失败：进程提前退出（code 1）」。真机实测见 user-data-dir.ts 的模块注释。
  //
  // 光换落点还不够：既有用户的密钥封装在**旧临时目录**的 Local State 里，
  // 直接换根等于让所有人的主密钥立刻失效。故首次在新根启动时把旧 Local State
  // 迁移过来（幂等，详见 `migrateLocalState`）。
  const userDataReady = prepareUserDataDir(planUserDataDir({
    env: process.env,
    appData: app.getPath('appData'),
    tempRoot: os.tmpdir(),
    // 迁移只对 Windows 生效（见 user-data-dir.ts 的三平台二进制取证）。
    // 注意：**不传版本** —— 「只运行一次」靠幂等保证，按运行版本比较会让
    // 升级上来的老用户拿不到迁移（详见 shouldMigrateLocalState 注释）。
    platform: process.platform,
  }))
  process.stderr.write(
    `[corum-desktop] user-data-dir: ${userDataReady.dir}`
    + `（${userDataReady.migrated ? '已迁移 Local State' : '未迁移'}：${userDataReady.reason}）\n`,
  )
  if (userDataReady.degraded) {
    // 大声告警：退化态意味着这台机器仍可能再遇到 2026-10-23 那个事故
    // （清理工具删了临时目录 ⇒ 凭证全失效 ⇒ 起不来）。
    process.stderr.write(
      '[corum-desktop] ⚠️ user-data-dir 退化到临时目录：'
      + '清理工具清空临时目录会导致已保存的全部凭证失效（需要重新录入 API Key）\n',
    )
  }
  app.setPath('userData', userDataReady.dir)

  /**
   * 单实例锁（2026-09-10 加，随托盘常驻一起来的必需项）。
   *
   * 为什么在托盘这一轮必须加：托盘图标是**每个进程一个 status item**，而「开机自启 +
   * 手动再点一次」是极容易发生的事 —— 两个进程就是菜单栏上两个一模一样的图标，
   * 用户点哪个都只说对一半（各自有自己的未读数与窗口）。锁在 `userData` 上（见上
   * 一段：按 mode + 调试端口隔离），所以不同 combo / 不同调试端口的实例仍可并存，
   * 只有「同一个实例再启动一次」会被合并到已有实例。
   *
   * 第二个实例不自己建窗口/托盘，而是把已有实例的主窗口请到前台后退出 —— 这也正好
   * 是用户点 Dock 图标或再次双击应用时的预期行为。
   */
  // 跨平台一致性断言（P0，硬失败）：错平台的产物在这里就被拦下，
  // 早于建窗/建 host。必须在单实例锁**之前**——否则第二个实例会静默
  // 「移交并退出」而不报真正的原因。
  assertRuntimePlatform()

  if (!app.requestSingleInstanceLock()) {
    process.stderr.write('[corum-desktop] another instance already owns the lock; handing over and exiting\n')
    app.quit()
    return
  }
  app.on('second-instance', () => { showMainWindow() })

  // 收敛 no-sandbox：仅「未签名 dev 构建」才禁用 Chromium 沙盒。dev（未打包）
  // 态 macOS 对未签名二进制拒绝沙盒初始化，窗口会空白，故追加 no-sandbox；
  // 打包签名版（isPackaged()=true，经 electron-builder 签名/notarize）恢复
  // Chromium 沙盒（不再追加）。CORUM_NO_SANDBOX=0/1 可显式覆盖自动判定
  // （排查沙盒兼容性时手动切换）。Must run before app.whenReady().
  const noSandboxEnv = process.env.CORUM_NO_SANDBOX
  const noSandbox = noSandboxEnv !== undefined && noSandboxEnv !== ''
    ? noSandboxEnv !== '0' && noSandboxEnv.toLowerCase() !== 'false' // 显式覆盖
    : !isPackaged() // 自动判定：dev 未打包禁用，打包签名版恢复沙盒
  if (noSandbox) {
    app.commandLine.appendSwitch('no-sandbox')
  }
  // Linux 的 safeStorage 后端必须**显式**指定：Chromium 在 Linux 上不像 macOS 那样
  // 自动选中密钥环后端，默认落到「无可用后端」⇒ `safeStorage.isEncryptionAvailable()`
  // 返回 false ⇒ 主密钥无法封装、凭证加密整层降级（用户可见症状是
  // 「暂时无法保存确认状态，请重试」）。
  //
  // 2026-10-07 在 Ubuntu 24.04 上实测（三组对照，同一台机、同一用户、keyring 正常）：
  //   默认                     ⇒ ❌ 不可用
  //   --password-store=gnome-libsecret ⇒ ✅ 可用
  //   --password-store=basic           ⇒ ❌ 不可用
  // 故 Linux 上显式选 gnome-libsecret（`basic` 是 Chromium 的明文兜底，不能用于
  // 真正要保护的主密钥，故不作为后备）。可用 CORUM_LINUX_PASSWORD_STORE 覆盖
  // （例如无 GNOME 的桌面环境改用 kwallet 等）。
  // Must run before app.whenReady().
  // 平台选路收进 electron/platform/（P1：safe-storage 能力）：只有 Linux 需要
  // 显式给 password-store 后端（gnome-libsecret，可被 CORUM_LINUX_PASSWORD_STORE
  // 覆盖）；macOS 自动选中 keychain、Windows 用 DPAPI，均返回 '' 不设。
  {
    const store = getPlatformModule().passwordStore()
    if (store !== '') app.commandLine.appendSwitch('password-store', store)
  }
  // GPU 合成：默认开启。历史上这里无条件 appendSwitch('disable-gpu')，让整个渲染
  // 走软件光栅——corum 的「液态玻璃」皮肤到处是 backdrop-filter，代价变成每帧全屏
  // 重算模糊：设置面板打开（整屏 mask blur 8px + 面板 blur 16px）时若背后内容在动
  // （串流对话/动画），实测整机从 44 FPS 掉到 7 FPS（2026-09-09 用户报障，CDP 实测
  // 复现：只去掉两层 backdrop-filter 立刻回到 42 FPS）。开启 GPU 后这些模糊交给合成
  // 器，代价可忽略。需要回退到软件渲染时设 CORUM_DISABLE_GPU=1。
  // Must run before app.whenReady().
  const disableGpuEnv = process.env.CORUM_DISABLE_GPU
  const disableGpu = disableGpuEnv !== undefined && disableGpuEnv !== ''
    && disableGpuEnv !== '0' && disableGpuEnv.toLowerCase() !== 'false'
  if (disableGpu) {
    app.commandLine.appendSwitch('disable-gpu')
  }
  // CDP walkthrough (scripts/walkthrough-s4-shot.mjs): an opt-in remote-debugging
  // port so geometry/theme assertions and screenshots can run against the
  // live window. Off by default; zero effect on normal launches.
  const debugPort = process.env.CORUM_DEBUG_PORT
  if (debugPort !== undefined && debugPort !== '') {
    app.commandLine.appendSwitch('remote-debugging-port', debugPort)
    // remote-allow-origins '*' 仅为 walkthrough 脚本（scripts/walkthrough-*.mjs）
    // 从 ws 升级握手的 origin 校验兜底；allow-origins 的收窄由下面的
    // remote-debugging-address 绑回环兜底（本机任意进程之外的连接根本到不了
    // 端口）。若未来需要跨机调试，应显式收窄/枚举 origin，而不是放开地址绑定。
    app.commandLine.appendSwitch('remote-allow-origins', '*')
    app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1')
  }
  registerSchemes()
  await app.whenReady()
  // 清理历史 dsh-auth-* 认证 cookie：官方 dsh-client-connection 的
  // browser-auth 用 sha256(host:port) 当 cookie 名（每端口一个），Electron 复用
  // 单 user-data-dir 时所有 ephemeral 端口的 cookie 全挤在同一个 cookie 库，
  // 日积月累把请求头撑爆 → 长 /plugins combo URL 触发 Node maxHeaderSize 上限
  // 返回 431（曾误判为 404，见 PROGRESS.md 2026-08-30）。这些 cookie 是 HttpOnly、
  // Path=/、Max-Age=30 天，启动时清掉全部（当前实例的会在 loadURL 时重新种）。
  // 只清 loopback 域，不误伤其它站点。
  try {
    const ses = session.defaultSession
    if (ses !== null && ses !== undefined) {
      const all = await ses.cookies.get({})
      const stale = all.filter(c =>
        c.name.startsWith('dsh-auth-')
        && (c.domain === '127.0.0.1' || c.domain === 'localhost'
          || c.domain === '.127.0.0.1' || c.domain === '.localhost'))
      for (const c of stale) {
        const scheme = c.secure ? 'https' : 'http'
        const domain = (c.domain ?? '').replace(/^\./, '')
        await ses.cookies.remove(`${scheme}://${domain}`, c.name)
      }
      if (stale.length > 0) {
        process.stderr.write(`[corum-desktop] purged ${stale.length} stale dsh-auth-* cookie(s)\n`)
      }
    }
  } catch (error) {
    process.stderr.write(`[corum-desktop] dsh-auth cookie purge failed: ${String(error)}\n`)
  }
  // macOS dock 图标（dev 态默认 electron.icns，这里显式换成 corum logo；打包态由
  // electron-builder 的 mac.icon 写进 Info.plist）。assets/icon.png = 标识 v3 暗面图标
  // （`scripts/gen-app-icons.mjs` 按 `doc/UXDesign/design.lib.pen` 的 App 图标规格生成）。
  //
  // ⚠️ 必须能被**重复调用**：`app.dock.setIcon()` 设的是 `NSApp.applicationIconImage`，
  // 而任何**切激活策略**的动作（`dock.hide()` / `dock.show()`）都会让 Dock 重新取图标，
  // 自定义图标随之丢失、回退到 bundle 图标（dev 态 = Electron 默认图标）——用户看到的
  // 就是「图标变回默认了」（2026-09-10 实测踩到，见 dock.ts 的 reapplyDockIcon）。
  applyDockIcon()
  // 协议提前注册（无需 host）：combo 管理页（corumapp://combo/…）在纯壳阶段
  // 就能加载。dsh 页面走官方 webserver（dist + bundle + boot graph 注入全由
  // 官方 web-runtime/modules 行负责），壳协议只保留 combo 页与 shell 静态资源。
  protocols = registerProtocols(monacoWorkersPath(), shellAssetsPath())
  // 壳层 IPC 一次性注册：bridge 通过 getter 解析（combo 切换换实例）；托盘同理
  // 走 getter（托盘在 createWindow 之后才建，但 IPC 可能更早被调用）。
  registerIpc(() => bridge, () => mainWindow, { launchCombo, getTray: () => tray, getDock: () => dock, getStartupScreen: () => startupScreen, startupAssetsDir: shellAssetsPath(), getBuiltinBrowser, getExitInstallOutcome: () => lastExitInstallOutcome })

  // ── 启动期：**不再**自动安装待应用更新（2026-12-11 用户定调「B+C」）──────
  //
  // 旧实现会在**建窗之前**直接 `app.quit()` 交给安装脚本 —— 用户双击图标后什么都
  // 没出来就退了，与「应用闪退」无法区分（正是用户报的那件事）。现在：
  //   - **Windows**：改走「退出时安装」（Chrome 式）——见 `before-quit` 里的
  //     `applyExitInstall`。用户正常退出时才装，下次启动就是新版。
  //   - **macOS / Linux**：点「重启安装」显式触发（`performInstallUpdate`），不隐式抢跑。
  //
  // 这里只保留一件事：**读上次「退出时安装」的结果**。安装器是 detached +
  // `stdio: 'ignore'`，主进程拿不到它的退出码，所以靠「标记里的版本 vs 当前版本」
  // 判定（装成功 ⇒ 版本必然前进）。失败必须让用户看见 —— 否则就是「点了更新、
  // 什么都没发生」。判定后清标记，保证失败只提示一次。
  if (!SMOKE && isPackaged()) {
    const updatesDir = join(resolveDesktopHome(), 'updates')
    const outcome = judgeAttemptOutcome(readAttemptMarker(updatesDir), readAppVersion())
    clearAttemptMarker(updatesDir)
    lastExitInstallOutcome = outcome
    if (outcome.kind === 'failed') {
      process.stderr.write(`[corum-desktop] exit-time update to ${outcome.version} did not apply (still ${readAppVersion()})\n`)
    }
  }

  createWindow()
  // macOS 的两个常驻入口（2026-09-10 用户定调「托盘常驻要做」+「下面的 dock 栏也做一下」）：
  //   - 菜单栏托盘（status item）：未读数字是**被遮挡时**仍可见的主载体；
  //   - Dock（下方 Dock 栏）：未读徽标 + 右键菜单。
  // 两者共用同一份菜单模板（`shell-menu.ts`）与同一份未读推送（`ipc.ts` 扇出），
  // 避免「同一功能两个入口给了两套功能树 / 两个不一样的数字」。
  // 建在 createWindow 之后：菜单第一项要能显示主窗口；且 `tray !== null` 是关窗语义
  // 从「退出」降级为「藏起来」的开关（见 createWindow 的 close 处理器）。
  // smoke 不建：那条路径要的是可预期的「起→握手→退」，多一个常驻入口会吊住进程。
  if (!SMOKE) {
    const menuHost: ShellMenuHost = {
      showMainWindow,
      openNotificationCenter,
      quit: () => { app.quit() },
      isDockHidden: () => dock?.isHidden() ?? false,
      setDockHidden: (hidden) => {
        dock?.setHidden(hidden)
        // 两份菜单实例各自持有勾选态：改完必须都重建，否则另一个入口显示的是旧状态。
        tray?.refresh()
        dock?.refresh()
      },
    }
    // 能力显式化（P1）：tray/dock 是否创建由 capabilities 的显式布尔驱动，
    // 而非靠 create 返回 null 去悟——Linux/Windows 的 tray=false/dock=false 是
    // 「该平台当前无此能力」的事实，直接联动「关窗即退出」语义（功能缺口另计）。
    const caps = getPlatformModule().capabilities
    if (caps.dock) {
      dock = createCorumDock({
        ...menuHost,
        // 显隐切换会重置 Dock 图标（见 applyDockIcon 的注释）：让 dock 模块在每次
        // 变更后把它重放回去。
        reapplyDockIcon: applyDockIcon,
        // 遮挡判定：窗口不存在 / 已隐藏 / 未聚焦 —— 三者的共同语义是「用户看不到主窗」，
        // 此时新通知才值得让 Dock 图标跳一下（窗口在前台时系统也会让 bounce 返回 -1）。
        shouldAttractAttention: () => {
          const win = mainWindow
          if (win === null || win.isDestroyed()) return true
          return !win.isVisible() || win.isMinimized() || !win.isFocused()
        },
      })
    }
    if (caps.tray) {
      tray = createCorumTray({ ...menuHost, assetsDir: shellAssetsPath() })
    }
    process.stderr.write(`[corum-desktop] tray: ${tray === null ? 'unavailable (non-darwin or failed)' : 'ready'}\n`)
    process.stderr.write(`[corum-desktop] dock: ${dock === null ? 'unavailable (non-darwin or failed)' : 'ready'}\n`)
  }
  process.stderr.write('[corum-desktop] window created (combo launcher)\n')

  if (SMOKE) {
    // 无 combo 的 web profile 启动（等价旧 minimal boot）。直连方案的就绪信号
    // 是 authenticatedUrl 上报 + webserver 可达：fetch 一次首页验证 HTTP 起。
    const ready = await spawnHost(null)
    process.stderr.write(`[corum-desktop smoke] authenticatedUrl: ${ready.authenticatedUrl}\n`)
    const outcome = await (async (): Promise<boolean> => {
      // Readiness = the webserver accepted the launch token: the first GET `/`
      // with `?token=<launchToken>` answers 303 (token → signed-cookie exchange,
      // redirect to `/`), NOT 200. A bare fetch must not follow the redirect —
      // the real Electron loadURL completes the cookie exchange through
      // Chromium's cookie jar. 401 would mean the token was rejected (a real
      // failure); 303 proves the full chain (bind → /api route → auth) is up.
      for (let attempt = 0; attempt < 10; attempt++) {
        try {
          const response = await fetch(ready.authenticatedUrl, {
            redirect: 'manual',
            signal: AbortSignal.timeout(5_000),
          })
          process.stderr.write(`[corum-desktop smoke] attempt ${attempt}: HTTP ${response.status}\n`)
          if (response.status === 303) return true
          if (response.status === 401) return false // token rejected — no point retrying
        } catch (error) {
          process.stderr.write(`[corum-desktop smoke] attempt ${attempt}: ${String(error)}\n`)
        }
        await new Promise(resolve => setTimeout(resolve, 500))
      }
      return false
    })()
    if (outcome) {
      process.stdout.write('corum-desktop smoke: host child + webserver + authenticatedUrl OK\n')
      app.quit()
    } else {
      process.stderr.write('corum-desktop smoke failed: webserver unreachable at reported authenticatedUrl\n')
      app.exit(1)
    }
  } else if (INITIAL_COMBO_ID !== null) {
    const combo = findCombo(INITIAL_COMBO_ID)
    if (combo === null) {
      // 只有「显式 --combo=<不存在的 id>」才会走到这里（单 combo 的自动选择必然是
      // 存在的），故退回启动器页并如实说明，而不是静默进错应用。
      process.stderr.write(`[corum-desktop] unknown combo: ${INITIAL_COMBO_ID}; falling back to the launcher\n`)
      await mainWindow?.loadURL('corumapp://combo/index.html')
    } else {
      await launchCombo(combo.id, true)
    }
  } else {
    // 0 个或多个 combo：显示 combo 管理页由用户选（壳自带静态页，零 dsh 依赖）。
    await mainWindow?.loadURL('corumapp://combo/index.html')
  }
}

// macOS：点 Dock 图标（或在无窗口时被激活）= 把常驻隐藏的主窗口请回来。
// 没有这一段，用户关窗后用 Dock 唤起会「什么都没发生」。
app.on('activate', (_event, hasVisibleWindows) => {
  if (DEV) process.stderr.write(`[corum-shell] activate (hasVisibleWindows=${String(hasVisibleWindows)})\n`)
  if (mainWindow === null || mainWindow.isDestroyed()) return
  showMainWindow()
})

app.on('window-all-closed', () => {
  if (DEV) process.stderr.write('[corum-shell] window-all-closed → app.quit()\n')
  app.quit()
})

/**
 * Windows「退出时安装」：用户正常退出时，把已下载的更新交给 NSIS 安装器静默装掉。
 *
 * ## 为什么必须在 `app.exit(0)` 的**前一行** spawn
 *
 * NSIS 安装器内部会 `CHECK_APP_RUNNING`（模板 `allowOnlyOneInstallerInstance.nsh`）：
 * 发现 `Corum.exe` 还在跑就**立刻** `taskkill` —— 静默模式下 `MessageBox ... /SD IDOK`
 * 默认直接走 `doStopProcess`，没有任何等待（`--updated` 才给 1.3s 宽限，我们不传它）。
 *
 * 所以**不能**在 `before-quit` 开头 spawn：那时 session flush 还没做完，安装器会把
 * 正在 flush 的进程杀掉，丢失会话尾部日志。必须等到 `finally` 里、`app.exit(0)`
 * 的前一行 —— 那里本进程马上消失，而安装器启动（读归档头）要零点几秒，等它走到
 * `CHECK_APP_RUNNING` 时我们已经不在了。
 *
 * ## 什么情况下不装
 *
 * - 非 Windows：macOS/Linux 走「重启安装」显式路径，不在退出时偷跑。
 * - dev / smoke：dev 跑的是本地代码，smoke 要的是可预期的「起→握手→退」。
 * - `planExitInstall` 判不出 `ready`（状态文件缺失/文件不在/大小不符/版本不更新）：
 *   任何一条不满足就不装 —— 装错比不装糟得多。
 */
function applyExitInstall(): void {
  if (process.platform !== 'win32') return
  if (SMOKE || !isPackaged()) return
  const updatesDir = join(resolveDesktopHome(), 'updates')
  const verdict = planExitInstall(updatesDir, readAppVersion())
  if (verdict.kind !== 'ready') {
    if (verdict.kind === 'invalid') {
      process.stderr.write(`[corum-desktop] exit-time install skipped: ${verdict.reason}\n`)
    }
    return
  }
  const result = performExitInstallUpdate({ downloadedPath: verdict.path })
  if (!result.ok) {
    process.stderr.write(`[corum-desktop] exit-time install could not start: ${result.error ?? 'unknown'}\n`)
    return
  }
  // 标记必须在 spawn 之后写：spawn 失败却写了标记，下次启动会误报「装失败了」。
  writeAttemptMarker(updatesDir, verdict.version)
  process.stderr.write(`[corum-desktop] exit-time install started for ${verdict.version}\n`)
}

app.on('before-quit', (event) => {
  if (quitting) return
  event.preventDefault()
  quitting = true
  // 内置浏览器：退出前先摘掉视图并删运行记录（before-quit 之后 app.exit 直接杀进程，
  // 不做这一步会留下一个陈旧的 run/builtin-browser.json）。
  builtinBrowser?.dispose()
  builtinBrowser = null
  // Durable-flush every live session's buffered log BEFORE the host child is
  // killed: the append-only log flushes at turn/idle boundaries, so a Cmd+Q /
  // window close otherwise strands the un-flushed tail (the torn frame the
  // repair pass then has to recover). Wait for the drain, then exit.
  void (async () => {
    try {
      if (bridge !== null) {
        const result = await bridge.sessionFlush()
        process.stderr.write(`[corum-desktop] quit flush: ${result.ok ? `${result.flushed ?? 0} session(s) flushed` : `failed: ${result.error ?? '?'}`}\n`)
      }
    } catch (error) {
      process.stderr.write(`[corum-desktop] quit flush error: ${String(error)}\n`)
    } finally {
      // 必须显式杀掉 host 子进程：它是独立 OS 进程，`app.exit()` 不会连带杀死它。
      // 此前这里写着「The host child is killed when its parent exits」——是错的：
      // 子进程的 webserver 句柄会把它永远吊着，于是每次退出都留下一个**孤儿 host**，
      // 继续攥着打开过的 session.lock，下一次启动就读不到那些会话
      // （2026-09-09 用户报「模型选择失败」；PROGRESS 第 60 轮）。
      bridge?.dispose()
      // Windows「退出时安装」（2026-12-11 B）：**必须在 app.exit(0) 的前一行** ——
      // 安装器一发现 Corum.exe 在跑就 taskkill，放早了会把正在 flush 的进程杀掉
      // （见 applyExitInstall 的完整说明）。装完**不重启**：下次启动就是新版。
      applyExitInstall()
      app.exit(0)
    }
  })()
})

void main().catch((error) => {
  console.error('corum-desktop fatal:', error instanceof Error ? error.stack ?? error.message : String(error))
  app.exit(1)
})
