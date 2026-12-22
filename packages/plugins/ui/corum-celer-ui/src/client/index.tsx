/**
 * @corum/corum-celer-ui client half — Celer 壳（`celer` combo）。
 *
 * ## 这是什么
 *
 * 按 `design.lib.pen` → `C · 框架 区域` ①–⑨ **1:1 还原**的整窗骨架，与旧
 * `corum-ide-ui`（网格权重模型）无继承关系。
 *
 * ## 面板注册表是 cordis 服务（红线 1）
 *
 * `ctx.reflect.provide('panelRegistry', …)` —— 跨 bundle 单例经根上下文
 * `reflect.store` 保证。**不**用 window 全局 / 模块级单例。
 *
 * ⚠️ provide 必须在 **client root 的同步 apply 体**里（旧壳
 * `corum-desktop/src/client/index.ts` 记着「nested inject block provides are invisible
 * to sibling bundles」的实测失败）。
 *
 * @module @corum/corum-celer-ui/client
 */
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: pulls the `ctx.theme` Context merge + the `theme/change` event.
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
import { type Context as ClientContext } from '@deepseek-ai/cordis'
import { useCallback, useSyncExternalStore } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { CelerFrame } from './CelerFrame.tsx'
import type { CelerFrameProps } from './CelerFrame.tsx'
import { MessagesPanel } from './MessagesPanel.tsx'
import { WorkspacePanel } from './WorkspacePanel.tsx'
import { SettingsCenter } from './SettingsCenter.tsx'
import { assembleSessionsFace, assembleSettingsFace } from './settings-face-assemble.ts'
import { applyTokens, isDarkTheme } from './tokens.ts'
import { applyAppearanceVars, loadAppearancePrefs } from './appearance-prefs.ts'
import type { DrawerPlatform } from './sidebar-drawer.ts'
import type { ArchivedRow, SessionsFace } from './settings-pages-d.tsx'
import type { SettingsFace, SettingsOp, SettingsSnapshot } from './settings-face.ts'
import {
  WORKSPACE_PANEL_ID, createPanelRegistryCore,
  type PanelDescriptor, type PanelRegistryFace, type PanelRegistryState,
} from './panel-registry.ts'

/**
 * 本插件的 inject 声明（红线 4）。
 *
 * 设置中心的数据面要读 `remote.settings`（写设置）与 `configForms`（读镜像）——
 * cordis 的 `remote.*` 命名空间是**逐个 inject 名**门禁的：不声明 `remote.settings`
 * 时访问 `ctx.remote.settings` 会直接抛 `cannot get property "remote.settings"
 * without inject`（实测，2026-12-20）。`remote` / `remote.credentials` /
 * `configForms` / `connection` 同理。
 *
 * 这些行在 celer combo 下都未被禁用（`cordis.celer.patch.yml` 只禁 presentation
 * 层），故声明为硬依赖安全；可选服务（`notifications` / `fontPrefs` /
 * `editorDisplayPrefs` / `shortcuts` / `sessions` / `workspaces`）仍走
 * `ctx.get(..., false)`，缺席时各页按事实说明降级。
 */
export const inject = ['slots', 'theme', 'remote', 'remote.settings', 'remote.credentials', 'configForms', 'connection']

/** 面板注册表的服务名。 */
export const PANEL_REGISTRY_SERVICE = 'panelRegistry'

/**
 * 运行期平台（⑨-⑧ 收起入口按平台二选一）。
 *
 * 桥在就问桥；桥缺席退 UA 粗判；都判不出**保守按 win32**（不占红绿灯位）。
 * @returns 运行期平台。
 */
function resolvePlatform(): DrawerPlatform {
  const bridge = (window as unknown as {
    corumDesktop?: { getPlatform?: () => string }
  }).corumDesktop
  const fromBridge = bridge?.getPlatform?.()
  if (fromBridge === 'darwin' || fromBridge === 'win32' || fromBridge === 'linux') return fromBridge
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent
  if (/Mac|iPhone|iPad/.test(ua)) return 'darwin'
  if (/Win/.test(ua)) return 'win32'
  if (/Linux|X11/.test(ua)) return 'linux'
  return 'win32'
}

/** 内置面板清单（设计稿 ⑦ 面板清单表）。 */
const BUILTIN_PANELS: readonly PanelDescriptor[] = [
  // ⑦-⑥：只有工作区不是满高 —— 它 = 上部 fill + 1px + 底部面板 150。
  { id: WORKSPACE_PANEL_ID, title: '工作区', kind: 'builtin', order: 10, fullHeight: false },
  // 设计稿 ⑦ 面板清单表：设置 = 内建面板（用户菜单「设置」/ Cmd+, → 打开为右区 tab）。
  { id: 'settings', title: '设置', kind: 'builtin', order: 15 },
  { id: 'messages', title: '消息中心', kind: 'builtin', order: 20 },
  { id: 'testsuite', title: '测试中心', kind: 'extension', order: 30 },
  { id: 'browser', title: '浏览器', kind: 'extension', order: 40 },
]

/**
 * 面板内容渲染（设计稿 ⑦ 各面板的 slot 内容）。
 * @param id - 面板 id。
 * @returns 面板内容。
 */
function renderPanelContent(id: string, settingsFace: SettingsFace, sessionsFace: SessionsFace | undefined): ReactNode {
  switch (id) {
    case WORKSPACE_PANEL_ID:
      return <WorkspacePanel />
    case 'messages':
      return <MessagesPanel />
    // 设置 = 内建面板（设计稿 ⑦ 面板清单表）：渲染完整设置中心（826×960 面板）。
    case 'settings':
      return <SettingsCenter face={settingsFace} sessions={sessionsFace} />
    default:
      return (
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          height: '100%', fontSize: 12, color: 'var(--celer-label-tertiary)',
        }}
        >
          {id} · 面板内容待接 occupant
        </div>
      )
  }
  void sessionsFace
}

/**
 * Client plugin body：provide 面板注册表 + 注册内置面板 + 把 CelerFrame 挂进 root 槽。
 * @param ctx - client root context.
 */
/**
 * 订阅面板注册表状态（`useSyncExternalStore`）。
 *
 * ## 为什么需要这层包装
 *
 * 注册表是纯状态机，变更靠 `subscribe` 通知。若把 `core.getState()` 的**一次性快照**
 * 当 props 传给 CelerFrame，open/close 改了 core 却**不会触发重渲染** —— tab 条与内容区
 * 永远停在初始态（2026-12-19 实测：「+」打开消息中心后 tab 列表不变、底部面板不收起）。
 * 故必须经 uSES 订阅，让注册表变更驱动渲染。
 * @param props.registry - 注册表面。
 * @returns 骨架元素树。
 */
function CelerFrameSubscribed({
  registry, ...rest
}: Omit<CelerFrameProps, 'panels' | 'onOpenPanel' | 'onClosePanel'> & {
  registry: PanelRegistryFace
}): ReactElement {
  const panels = useSyncExternalStore(
    useCallback((listener: () => void) => registry.subscribe(() => { listener() }), [registry]),
    () => registry.getState(),
  )
  return (
    <CelerFrame
      {...rest}
      panels={panels}
      onOpenPanel={id => { registry.open(id) }}
      onClosePanel={id => { registry.close(id) }}
    />
  )
}

export function apply(ctx: ClientContext): void {
  const core = createPanelRegistryCore()
  const listeners = new Set<(state: PanelRegistryState) => void>()
  const notify = (state: PanelRegistryState): void => {
    for (const listener of [...listeners]) listener(state)
  }
  const registry: PanelRegistryFace = {
    register: (descriptor: PanelDescriptor) => {
      notify(core.register(descriptor))
      return () => { notify(core.unregister(descriptor.id)) }
    },
    getState: () => core.getState(),
    open: (id) => { notify(core.open(id)) },
    close: (id) => { notify(core.close(id)) },
    focus: (id) => { notify(core.focus(id)) },
    closeOthers: (id) => { notify(core.closeOthers(id)) },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }

  const platform = resolvePlatform()
  // 装配设置中心数据面：任何服务读写抛错都不该拖垮壳（否则整个 celer 插件 failed、
  // 应用停在启动失败页）。组装失败时退化成一个空 face —— 各页给事实说明。
  let settingsFace: SettingsFace
  try {
    settingsFace = assembleSettingsFace(ctx)
  } catch (error) {
    console.error('[celer-shell] settings face assembly failed', error)
    settingsFace = {}
  }
  let sessionsFace: SessionsFace | undefined
  try {
    sessionsFace = assembleSessionsFace(ctx)
  } catch (error) {
    console.error('[celer-shell] sessions face assembly failed', error)
    sessionsFace = undefined
  }

  ctx.effect(() => {
    // 设计 token 写入根元素（--celer-*）。
    //
    // 主题由 **`ctx.theme`** 驱动（官方 ui-theme 服务，celer 行未禁）：`getTheme()` 的
    // `colorScheme` 是已解析的 light/dark（preference=system 时按 OS 解析）。
    // ⚠️ 旧实现只看 `body[data-ds-dark-theme]` 属性 + `prefers-color-scheme` —— 而
    // 把该属性写上去的 `ThemePresenter` 是 `ide-shell`（celer 禁用它）挂的 ⇒ celer 下
    // 「外观主题」改完只落盘、DOM 不变（用户实测「不起作用」）。现在自己订阅 theme/change，
    // 并把 resolved scheme 传给 applyTokens（不依赖 DOM 属性）。
    // 外观本地偏好（界面字体 / 字号 / 密度）：启动即**从主进程读**并投影到根变量。
    //
    // 真源在主进程（desktop-settings.json）而不是 localStorage —— host webserver 绑
    // 临时端口，每次重启都是全新 origin，localStorage 读回 null（LESSONS §10.31；
    // 2026-12-21 Windows 真机复现）。桥读是异步的，所以先用缓存投影一次（避免闪一下
    // 默认字号），读回来再覆盖。
    applyAppearanceVars()
    void loadAppearancePrefs()

    /**
     * 把当前主题快照投影到 DOM（tokens + body 深色属性）。
     *
     * ⚠️ **防重入**：下面有 MutationObserver 监听 `data-ds-dark-theme`（兜底外部改属性），
     * 而本函数又会写该属性 ⇒ 不加护栏会 **setAttribute → observer → applyFromTheme →
     * setAttribute …** 无限循环把页面卡死（2026-12-21 实测：eval 超时 15s）。
     * 用 `applying` 标志 + 「值没变就不写」双保险。
     */
    let applying = false
    const applyFromTheme = (): void => {
      if (applying) return
      applying = true
      try {
        const theme = ctx.get('theme') as { getTheme?: () => { active?: { colorScheme?: string } } } | undefined
        const scheme = theme?.getTheme?.()?.active?.colorScheme
        const dark = scheme === 'dark' ? true : scheme === 'light' ? false : undefined
        applyTokens(document.documentElement, dark)
        // 官方组件（`--dsw-*` 盘）读 body[data-ds-dark-theme]；celer 禁了 ide-shell，
        // 那个 ThemePresenter 没人挂 ⇒ 自己按同一语义维护它（存在=深色，值是空串）。
        if (typeof document !== 'undefined' && document.body !== null) {
          const has = document.body.hasAttribute('data-ds-dark-theme')
          if (dark === true && !has) document.body.setAttribute('data-ds-dark-theme', '')
          else if (dark === false && has) document.body.removeAttribute('data-ds-dark-theme')
        }
      } finally {
        applying = false
      }
    }
    applyFromTheme()
    const offTheme = ctx.on('theme/change', () => { applyFromTheme() })
    const media = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null
    const onScheme = (): void => { applyFromTheme() }
    media?.addEventListener('change', onScheme)
    // 兜底：外部直接改 body 属性（旧壳 / 其它插件）时也能跟上（防重入见上）。
    const themeObserver = new MutationObserver(() => { applyFromTheme() })
    themeObserver.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })

    const disposeRegistry = ctx.reflect.provide(PANEL_REGISTRY_SERVICE, registry)

    const disposes: Array<() => void> = []
    for (const panel of BUILTIN_PANELS) disposes.push(registry.register(panel))
    // 设计稿 ①：默认打开工作区 + 三个 tab（工作区 / 测试中心 / 浏览器）。
    registry.open(WORKSPACE_PANEL_ID)
    registry.open('testsuite')
    registry.open('browser')
    registry.focus(WORKSPACE_PANEL_ID)

    const disposeRoot = ctx.slots.register(
      {
        name: 'root',
        children: {},
        inject: () => ({
          platform,
          registry,
          renderPanel: (id: string) => renderPanelContent(id, settingsFace, sessionsFace),
        }),
      },
      CelerFrameSubscribed,
    )

    return () => {
      disposeRoot()
      for (const d of disposes) d()
      media?.removeEventListener('change', onScheme)
      themeObserver.disconnect()
      offTheme()
      void disposeRegistry()
    }
  }, 'celer-shell: tokens + panel registry + root frame')
}

/** 导出主题判据供测试与外部复用。 */
export { isDarkTheme }
