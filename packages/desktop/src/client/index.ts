/**
 * corum-desktop client half: framework-level surfaces for the desktop shell.
 * The transport is the official web stack (the renderer loads the host's
 * loopback webserver directly), so this plugin carries no connection glue —
 * only the notification store/host and the resident editor column. Dev HMR is
 * served by the official `dsh-client-hmr` row (webserver SSE), enabled by the
 * desktop overlay.
 * @module corum-desktop/client
 */

import type { Context } from '@deepseek-ai/cordis'
import { createNotificationStore, type NotificationStore } from './notifications.ts'
import { installNativeNotificationMirror, installNotificationBridge } from './notification-bridge.ts'
import { installTrayBridge } from './tray-bridge.ts'
import { mountNotificationHost } from './mount-notifications.tsx'
// Type-only: pulls the `ctx.slots` Context merge (declared by dsh-client-ui-renderer).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: pulls the `corum.editor` SlotMap row (declared by @corum/corum-ide-ui).
import type {} from '@corum/corum-ide-ui/client'
// Type-only: 拉入 fork 装配面的 ctx.remote Context 合并 + corum 事件 $on 类型投影
// （'corum/file/changed' listener 签名由此而来；fork 包在 cordis.patch.yml 以
// immediately:true 装配，remote 服务在本 bundle ctx.inject 回调运行时已就绪）。
import type {} from '@corum/corum-api-remotes/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { EditorColumn } from './editor/EditorColumn.tsx'
import type { EditorApiRef, EditorColumnInjected, ProjectEditorState } from './editor/EditorColumn.tsx'
import { createBuiltinBrowserPanelBus } from './editor/builtin-browser-signal.ts'
import { isFloatingWindow } from './window-role.ts'
import { createCorumEditor, createEditorReadySource, type CorumEditorService } from './editor/corum-editor.ts'
import { createCorumReviewSync, type CorumReviewSyncService } from './editor/review-sync.ts'
import { createFontPrefs, setFontPrefsInstance, type FontPrefsStore } from './editor/font-prefs.ts'
import { createDisplayPrefs, setDisplayPrefsInstance, type DisplayPrefsStore } from './editor/display-prefs.ts'
import { createCorumFsClient, type CorumFsClient } from './editor/corum-fs-client.ts'
import { createCorumTerminalClient } from './editor/corum-terminal-client.ts'
import type { FsEntry } from './editor/ExplorerPane.tsx'
import { createManualWorkspaceSource } from './editor/project-workspace.ts'
import { workspaceRelativePath } from '../shared/preview-path.ts'
import { resolveProjectRoot } from '../shared/project-root.ts'

/** Required services: none — this is the wire root; the code-editor view registers lazily below. */
export const inject: string[] = []

/**
 * 跨 bundle 能力接口（dev-conventions §2.4）：本 bundle inject 的 ctx.layout
 * 类型面是官方基线 ILayout（corum 运行时 LayoutController 是其超集，新增
 * showRegion 面）。用局部能力接口收窄 + 可选链调用，不强耦合 ide-ui 实现包。
 */
interface ShowRegionCapableLayout {
  /** 点亮区域（清 userShown 运行时隐藏 + 树 hidden 持久化；实现缺该面时缺席）。 */
  showRegion?: (slot: string) => void
}

// Context merge: the framework notification store is injectable by any plugin.
declare module '@deepseek-ai/cordis' {
  interface Context {
    notifications: NotificationStore
    /**
     * 「在编辑器打开」可编程入口（统一事件中心三-2：corum:open-in-editor
     * 跨 bundle CustomEvent 服务化）。chat 等消费端用局部能力接口收窄注入
     * （dev-conventions §2.4 红线 2/3）。
     */
    corumEditor: CorumEditorService
    /**
     * S22 第三阶段「AI 修改审查 · 与左侧 Review 卡双向同步」（cordis 服务，跨 bundle
     * 单例）：编辑器侧发布「文件 → 待审 / 总块数」，Review 卡（corum-ui-chat）经收窄
     * 能力接口只读 + 触发（acceptFile / rejectFile / acceptAll / rejectAll）。
     * 状态归属在编辑器侧（只有它有 pre-image 与块切分能力）；实现见
     * editor/review-sync.ts（红线 1：跨 bundle 共享状态必须是 cordis 服务）。
     */
    corumReviewSync: CorumReviewSyncService
    /**
     * fork（corum）P2-8：corumFs 的 11 个 RPC 封装服务（原散在 apply 闭包的注入面）。
     * 本包 provide；消费方经 inject 取（同 bundle 的 EditorColumn 仍走注入面，行为不变）。
     */
    corumFsClient: CorumFsClient
    /**
     * 编辑器/终端「字面」偏好（PRD §4.23 E1/E2/E3、§4.2 乙类）。
     * 本包 provide；Monaco（同 bundle）直接订阅，xterm（panel-bottom-ui）与
     * 设置页（ide-ui）经 inject + 局部能力接口收窄消费（红线 1/3/4）。
     */
    fontPrefs: FontPrefsStore
    editorDisplayPrefs: DisplayPrefsStore
  }
}

/**
 * Client plugin body: framework surfaces over the desktop IPC carrier.
 * @param ctx - client cordis context.
 */
export function apply(ctx: Context): void {
  // Framework notifications (design.pen「row-通知框」): a framework-level
  // capability any combo can use — HMR failure is just the first consumer.
  // The store is provided as `ctx.notifications`; the host renders the toast
  // stack into a body-rooted portal (decoupled from any combo's slot system).
  const notifications = createNotificationStore()
  ctx.provide('notifications', notifications)
  const notificationHost = mountNotificationHost(notifications)
  ctx.effect(() => () => { notificationHost.dispose() }, 'corum-desktop: notification host')
  // Debug/console surface: lets CDP and the devtools console emit a notification
  // without a fiber reference (plugins should inject `ctx.notifications` instead).
  if (typeof window !== 'undefined') {
    ;(window as unknown as { __corumNotify?: NotificationStore['notify'] }).__corumNotify = notifications.notify
  }

  // 字面偏好服务（PRD §4.23 E1/E2/E3、§4.2 乙类，§5 剩余项 3）：单实例
  // provide 到 **client root**（与 ctx.notifications 同层——cordis 嵌套 inject
  // 块（editorCtx）里 provide 的服务对兄弟 bundle 不可见，实测 ide-ui 卡在
  // "waiting for service: fontPrefs"）。Monaco（本 bundle，经 font-prefs 实例
  // 桥取同一实例）/ xterm（panel-bottom-ui inject）/ 设置页（ide-ui inject）共享。
  const fontPrefs = createFontPrefs()
  ctx.provide('fontPrefs', fontPrefs)
  setFontPrefsInstance(fontPrefs)
  // 显示偏好（PRD §4.23 显示九项）：桌面配置是持久化真源，纯浏览器运行时沿用
  // localStorage。**同步 provide 默认值 + 异步 hydrate**——桌面值只能经 IPC 读，
  // 若在这里 await 它，排在下面的通知桥/托盘未读数/编辑器挂载都要等那个
  // round-trip，而三者与显示偏好无关（2026-10-22 审查发现）。
  // 浮窗与主窗共用同一份配置：主进程侧的守卫接受本壳任意窗口（见 ipc.ts
  // 的 isOwnShellFrame），否则浮窗里改设置会静默失败并打 console.error。
  const desktopPrefs = (window as unknown as { corumDesktop?: {
    getEditorDisplayPrefs?: () => Promise<unknown>
    setEditorDisplayPrefs?: (prefs: unknown) => Promise<void>
  } }).corumDesktop
  const editorDisplayPrefs = createDisplayPrefs(desktopPrefs === undefined ? undefined : {
    // 桌面配置没有同步读入口；启动值取默认，真实值由 hydrate() 落地。
    getItem: () => null,
    setItem: (_key, value) => { void desktopPrefs.setEditorDisplayPrefs?.(JSON.parse(value)).catch(error => {
      console.error('[editor] 无法保存显示设置', error)
    }) },
    hydrate: async () => await desktopPrefs.getEditorDisplayPrefs?.(),
  })
  ctx.provide('editorDisplayPrefs', editorDisplayPrefs)
  setDisplayPrefsInstance(editorDisplayPrefs)
  // 读失败不阻断启动：回落到默认值并如实记一条 warn（IPC 未就绪/被拒）。
  // 用 ctx.effect 收口，插件卸载时不让迟到的 hydrate 通知已卸的订阅方。
  void editorDisplayPrefs.hydrate().catch(error => {
    console.warn('[editor] 无法读取显示设置，沿用默认值', error)
  })

  // 常用事件 → 通知栏（2026-09-10 用户「要把一些常用的事件接入通知栏」）。
  // 通知通道此前只有两个罕见失败分支在用，日常使用中根本看不到通知栏；
  // 本 inject 把任务闭环/卡住/阻塞、子 Agent 完成、隔离分支待集成、下载完成
  // 这些「用户需要知道」的事件接上（高频过程事件刻意不接，见 bridge 的选型原则）。
  ctx.inject(['remote', 'sessions', 'notifications', 'layout'], (notifyCtx) => {
    const dispose = installNotificationBridge(notifyCtx, notifications)
    notifyCtx.effect(() => () => { dispose() }, 'corum-desktop: notification bridge')
  })

  // 系统通知镜像：**当前默认关闭**（2026-09-10 用户定调「先降级不开发」）。
  //
  // 代码已就绪（`installNativeNotificationMirror` + 主进程 `corum:notify-native`），
  // 但 macOS（Electron 42+）的 UNNotification **要求代码签名**：本仓开发态与打包版
  // 都是 `linker-signed`，UNNotification 不接受 → 通知必然静默失败
  // （实测 `{ok:false, error:'UNErrorDomain错误1'}`）。
  // 在签名与分发配置就位前打开它只会白跑 IPC，故先关；签名解决后把下面的开关
  // 置 true 即可启用（无需改其他代码）。详见
  // `docs/ASSESSMENT-tray-floating-system-notification.md` §0.5。
  const NATIVE_NOTIFICATIONS_ENABLED = false
  if (NATIVE_NOTIFICATIONS_ENABLED) {
    ctx.effect(
      () => installNativeNotificationMirror(notifications),
      'corum-desktop: native notification mirror',
    )
  }

  // macOS 菜单栏托盘的渲染层半边（2026-09-10 用户「托盘常驻要做」+「托盘提示消息
  // 数量」）：把未读数推给主进程显示在菜单栏标题上，并接托盘菜单的「通知中心」动作。
  // 不走 ctx.inject —— 它只依赖 preload 桥与 notifications store，无 cordis 服务依赖。
  ctx.effect(
    () => installTrayBridge(notifications),
    'corum-desktop: tray bridge',
  )

  // The resident Monaco editor (design.pen ③ 编辑器区合并卡，2026-09-03 改版：
  // 编辑器 + 资源管理器合一张卡): registered into the shell's `corum.editor`
  // slot (declared by @corum/corum-ide-ui, IDE mode only). Monaco's worker/
  // protocol infrastructure lives in this client bundle, so the editor column
  // registers here rather than in a separate plugin (which would have to
  // re-bundle Monaco + re-plumb the worker protocol).
  // inject 面 closeRegion 直通 ctx.layout.closeRegion（原 CLOSE_REGION_EVENT
  // 窗口事件桥已退役）；explorer 面（listDir + generation）内嵌资源管理器
  // 子面板的数据源——原独立插件 @corum/corum-ide-explorer-ui 已并入本卡。
  ctx.inject(['slots', 'layout', 'connection', 'sessions', 'conversation', 'workspaces', 'remote', 'corumNavigation'], (editorCtx) => {
    const connection = editorCtx.get('connection') as ConnectionHandle
    // P2-8：corumFs 调用面收进服务（11 个 RPC 封装单点定义），provide 到 client root
    // 供任意 bundle inject；本 bundle 的 EditorColumn 注入面经同一实例转调。
    const corumFs = createCorumFsClient(connection)
    editorCtx.provide('corumFsClient', corumFs)
    // S7 底部终端：host corumTerminal RPC + 'corum/terminal/output'·'corum/terminal/exit' 推送。
    const corumTerminal = createCorumTerminalClient(connection, editorCtx.remote)

    // ── 资源管理器根目录跟随当前工作区/会话（2026-09-04 用户定调：空态不该
    // 默认打开 host cwd——树/编辑器必须关联当前项目/任务
    // 的工作区）。优先级：**当前选中会话的 cwd** > 该会话所属工作区的 path；
    // **都没有（未打开项目/无会话）→ 广播空态**（资源管理器显示「未打开文件夹」
    // 空态，不开 host cwd）。用户在空态里手动「打开文件夹…」后进入手动覆盖态，
    // 不再随会话事件被冲回会话 cwd。
    //
    // 「当前选中会话」的读法（2026-11 修）：rc3 的 `ISessions.list` 快照**只有**
    // `{ ids, byId, phase, projectionsBySession }`，**没有 `current` 字段**（官方把
    // 视图选择权交给 view owner，见 corum-ui-navigation 的模块注释）。此前这里读
    // `snap.current` 恒为 undefined ⇒ 每次回落到 `workspaces.items[0].path`，而该
    // 顺序是 `compareHeaders = createdAt 倒序`（dsh-workspace 建表逻辑）⇒ 编辑器/
    // 资源管理器永远停在**最新创建**的工作区，与当前对话无关。选择权在 corum 侧
    // 由 `ctx.corumNavigation.selection` 持有，故改读它（inject 声明已加）。
    const sessionsSvc = editorCtx.get('sessions') as {
      list: { subscribe: (fn: () => void) => () => void; getSnapshot: () => { byId: Record<string, { cwd?: string }> } }
    } | undefined
    const workspacesSvc = editorCtx.get('workspaces') as {
      list: {
        subscribe: (fn: () => void) => () => void
        getSnapshot: () => {
          items: readonly {
            path: string
            sessionIds?: readonly string[]
          }[]
        }
      }
    } | undefined
    /** corum 侧的会话选择源（唯一的「当前会话」真值；rc3 的 list 快照不带）。 */
    const mainSelection = (editorCtx.get('corumNavigation') as {
      selection: { subscribe: (fn: () => void) => () => void; getSnapshot: () => { sessionId?: string } }
    } | undefined)?.selection
    const workspaceRootSnapshot = createManualWorkspaceSource(async root => {
      const result = await corumFs.setRoot(root)
      return result
    })
    const projectStates = new Map<string, ProjectEditorState>()
    /**
     * 同步资源管理器/编辑器的项目根到「当前选中会话所属的工作区」。
     *
     * 判据收在纯函数 `resolveProjectRoot`（`../shared/project-root.ts`）：会话行带
     * cwd 就用它；不带时按工作区注册表的 `sessionIds` 反查；**没有当前会话 → 空态**。
     * 手动「打开文件夹…」覆盖优先（用户裁决 2026-12-30）：`manualOverride` 为真时
     * `syncSessionRoot` 返回手动根不跟随会话；清除覆盖（`clearManualOverride()`）后
     * 立即重跑 syncRoot 恢复跟随会话。
     */
    const syncRoot = (): void => {
      const sessionId = mainSelection?.getSnapshot().sessionId
      workspaceRootSnapshot.syncSessionRoot(resolveProjectRoot({
        sessionId,
        sessionsById: sessionsSvc?.list.getSnapshot().byId ?? {},
        workspaces: workspacesSvc?.list.getSnapshot().items ?? [],
      }))
    }
    syncRoot()
    const unsubSessions = sessionsSvc?.list.subscribe(syncRoot)
    const unsubWorkspaces = workspacesSvc?.list.subscribe(syncRoot)
    const unsubSelection = mainSelection?.subscribe(syncRoot)
    const unsubGeneration = connection.generation.subscribe(() => {
      // 重连补 setRoot 走会话根同步通道（不把当前根误标成手动覆盖）。
      workspaceRootSnapshot.syncSessionRoot(workspaceRootSnapshot.get().root, true)
    })
    editorCtx.effect(() => () => {
      unsubSessions?.()
      unsubWorkspaces?.()
      unsubSelection?.()
      unsubGeneration()
    }, 'corum-desktop: workspace root tracking')

    // ── 「在编辑器打开」可编程入口（corumEditor cordis 服务）──
    // 统一事件中心三-2：原 chat → desktop 的 corum:open-in-editor 跨 bundle
    // CustomEvent（fire-and-forget + 100ms 轮询 3s 等 EditorColumn 挂载）服务化。
    // chat 经 inject 'corumEditor' + 局部能力接口收窄调 openFile(absolute)，拿到
    // { ok, error } 结构化反馈；EditorColumn 未挂载时请求挂起，挂载经
    // readySource 通知认领（pending 模式，替代轮询）。
    const rawEditorApiRef: EditorApiRef = { openFile: null, openContentDiff: null, hasUnsavedChanges: null }
    const editorReady = createEditorReadySource()
    // 任一 api 写入/清空都通知就绪源（EditorColumn 挂载/卸载）→ 认领 pending。
    //
    // 两个 setter 都必须 notify：EditorColumn 的 mount effect 是
    // `openFile = …; openContentDiff = …` 顺序赋值，而 setter 里的 notify 是
    // **同步**的 —— 若只有 openFile 触发认领，挂起中的 diff 请求会在
    // openContentDiff 赋上前就被认领一次、看到 null 而放弃，之后再无通知，
    // 最终 3s 超时（实测过的坑）。
    const editorApiRef: EditorApiRef = {
      get hasUnsavedChanges() { return rawEditorApiRef.hasUnsavedChanges },
      set hasUnsavedChanges(fn) { rawEditorApiRef.hasUnsavedChanges = fn },
      get toggleExplorer() { return rawEditorApiRef.toggleExplorer },
      set toggleExplorer(fn) { rawEditorApiRef.toggleExplorer = fn; editorReady.notify() },
      get openFile() { return rawEditorApiRef.openFile },
      set openFile(fn) {
        rawEditorApiRef.openFile = fn
        editorReady.notify()
      },
      get openContentDiff() { return rawEditorApiRef.openContentDiff },
      set openContentDiff(fn) {
        rawEditorApiRef.openContentDiff = fn
        editorReady.notify()
      },
    }

    /** 绝对路径 → corumFs 相对路径（去掉 lastRoot 前缀，保证 / 开头）。 */
    const toRelativePath = (absolute: string): string | null => {
      return workspaceRelativePath(workspaceRootSnapshot.get().root, absolute)
    }

    /** 点亮编辑器区域（两层隐藏一次清）。 */
    const showEditorRegion = (): void => {
      // ① 树 leaf.hidden 持久化标记 → setRegionHidden('corum.editor', false)；
      // ② AppFrame userShown 运行时隐藏集（DEFAULT_HIDDEN 场景，① 管不到）→
      //    layout.showRegion（LayoutController 新增面，AppFrame showRegion 的单槽
      //    包装，同时清 ①+②；保留 ① 让语义显式且防御未来实现变化）。
      // 跨 bundle 窄接口收窄（dev-conventions §2.4 红线 3）：editorCtx.layout 的
      // 类型面是官方基线 ILayout（无 showRegion），用局部能力接口 + 可选链
      // 防御——实现缺该面时静默跳过（编辑器仍可由用户手动点亮），不强耦合
      // ide-ui 实现包。原「setTimeout 50ms + 读 localStorage 字符串匹配 + 模拟
      // 点按钮」hack（6c43655c 引入）随本接口落地删除。
      editorCtx.layout.setRegionHidden('corum.editor', false)
      const layoutShowCapable = editorCtx.layout as unknown as ShowRegionCapableLayout
      layoutShowCapable.showRegion?.('corum.editor')
    }

    const corumEditor = createCorumEditor(editorApiRef, editorReady, {
      toRelativePath,
      openExternalPreview: async (absolute) => {
        const result = await corumFs.openExternalPreview(absolute)
        if (!result.ok || result.value === undefined) {
          throw new Error(result.error?.message ?? '无法打开外部文件预览')
        }
        return result.value
      },
      currentRoot: () => workspaceRootSnapshot.get().root,
      waitForWorkspace: workspaceRootSnapshot.whenReady,
      workspaceVersion: workspaceRootSnapshot.get,
      showEditorRegion,
    }, projectStates)
    // cordis 服务 provide（跨 bundle 单例，root reflect.store 保证）；fiber
    // dispose 时自动撤销注册。
    editorCtx.provide('corumEditor', corumEditor)

    // ── S22 第三阶段：AI 修改审查 ↔ 左侧 Review 卡双向同步（corumReviewSync 服务）──
    // 状态归属在编辑器侧（EditorColumn 经 inject 面拿到本服务：发布待审块数 + 登记
    // 接受/拒绝执行面）；Review 卡（corum-ui-chat）inject 本服务，经收窄能力接口只读 +
    // 触发。红线 1：跨 bundle 共享状态只能走 cordis 服务（root reflect.store 单例），
    // 不能用 window 全局 / 模块级单例。
    const corumReviewSync = createCorumReviewSync()
    editorCtx.provide('corumReviewSync', corumReviewSync)

    // ── 「请求在编辑器区显示内置浏览器面板」总线（见 builtin-browser-signal.ts）──
    // 监听装在**插件 apply**（每窗常驻），不是 EditorColumn —— 编辑器区默认隐藏，
    // 请求到达时 EditorColumn 往往还没挂载，装在组件里的监听会丢信号。
    // EditorColumn 挂载时经注入面订阅，订阅即认领 pending。
    const builtinBrowserPanelBus = createBuiltinBrowserPanelBus({
      refuse: () => isFloatingWindow() ? '内置浏览器只在主窗口可用（视图挂在主窗口上）' : null,
      lightUp: showEditorRegion,
    })
    const disposeBuiltinBrowserListener = builtinBrowserPanelBus.listen()
    editorCtx.effect(() => () => { disposeBuiltinBrowserListener() }, 'corum-desktop: builtin browser panel requests')

    const dispose = editorCtx.slots.inject('corum.editor', () => editorCtx.slots.register(
      {
        name: 'corum.editor',
        inject: (): EditorColumnInjected => ({
          closeRegion: () => { editorCtx.layout.closeRegion('corum.editor') },
          showEditor: () => { editorCtx.layout.setRegionHidden('corum.editor', false) },
          editorApi: editorApiRef,
          // S22 第三阶段：编辑器 ↔ Review 卡双向同步服务（编辑器发布待审块数、接收接受/拒绝）。
          reviewSync: corumReviewSync,
          workspace: workspaceRootSnapshot,
          // 清除手动选目录覆盖后立刻重算一次会话根，恢复随会话跟随。
          clearManualWorkspaceOverride: () => { workspaceRootSnapshot.clearManualOverride(); syncRoot() },
          projectStates,
          // 「浏览器自动化」设置面板的「打开内置浏览器」：订阅即认领 pending，收到即
          // setBrowserOpen(true)（BrowserPanel 挂载后自己 open + 上报 bounds）。
          onBuiltinBrowserPanelRequest: (handler) => builtinBrowserPanelBus.subscribe(handler),
          explorer: {
            generation: connection.generation,
            workspaceRoot: workspaceRootSnapshot,
            listDir: async (path) => await corumFs.list(path),
          },
          readFile: async (path) => await corumFs.read(path),
          // S20 项目级搜索（host 未重启升级前调用会返回明确 RPC 错误，面板如实展示）。
          searchProject: async (query, options) => await corumFs.search(query, options),
          readBinary: async (path) => await corumFs.readBinary(path),
          // 视平面资源卫生：外部只读预览的 tab 关掉后撤销 host 侧登记。
          releaseExternalPreview: async (path) => await corumFs.releaseExternalPreview(path),
          writeFile: async (path, content) => await corumFs.write(path, content),
          // S22 AI 修改审查：取当前会话文件的 Agent 改前 pre-image（host `corumReview/fileBefore`）。
          // 无当前会话 / RPC 失败 / status 非 content|absent 一律返回 null ⇒ 编辑器侧隐藏审查横幅。
          fetchReviewFileBefore: async (path) => {
            const sessionId = mainSelection?.getSnapshot().sessionId
            if (sessionId === undefined || sessionId === '') return null
            // 编辑器侧路径带前导 `/`（workspaceRelativePath 产物）；host 的 touched 键是裸 git 相对路径 ⇒ 去掉前导 `/`。
            const gitPath = path.replace(/^\/+/, '')
            try {
              const response = await connection.rpc.call('/api', 'corumReview/fileBefore', {
                args: { sessionId, path: gitPath },
              }) as { ok: boolean; value?: { exists: boolean; content: string; created: boolean; status?: 'content' | 'absent' | 'unavailable' | 'missing' }; error?: { message?: string } }
              if (!response.ok || response.value === undefined) {
                console.warn('[corum-desktop] corumReview/fileBefore failed:', response.error?.message)
                return null
              }
              const value = response.value
              return {
                exists: value.exists,
                content: value.content,
                created: value.created,
                status: value.status ?? (value.exists ? 'content' : 'missing'),
              }
            } catch (error) {
              console.warn('[corum-desktop] corumReview/fileBefore threw:', error)
              return null
            }
          },
          // S22 拒绝可撤销（写盘前记撤销点；host `corumReview/recordReject`）。记录失败返回 null ⇒ 调用方不写盘。
          recordReviewReject: async (input) => {
            const sessionId = mainSelection?.getSnapshot().sessionId
            if (sessionId === undefined || sessionId === '') return null
            const gitPath = input.path.replace(/^\/+/, '')
            try {
              const response = await connection.rpc.call('/api', 'corumReview/recordReject', {
                args: { sessionId, path: gitPath, afterContent: input.afterContent, rejectedContent: input.rejectedContent, hunkIds: [...input.hunkIds] },
              }) as { ok: boolean; value?: { ok: boolean; recoveryId?: string; message?: string }; error?: { message?: string } }
              if (!response.ok || response.value === undefined || !response.value.ok || typeof response.value.recoveryId !== 'string') {
                console.warn('[corum-desktop] corumReview/recordReject failed:', response.error?.message ?? response.value?.message)
                return null
              }
              return { recoveryId: response.value.recoveryId }
            } catch (error) {
              console.warn('[corum-desktop] corumReview/recordReject threw:', error)
              return null
            }
          },
          // S22 拒绝可撤销（按记录 id 把被拒块改回 Agent 改后的样子；host `corumReview/undoReject`）。
          undoReviewReject: async (recoveryId) => {
            try {
              const response = await connection.rpc.call('/api', 'corumReview/undoReject', {
                args: { recoveryId },
              }) as { ok: boolean; value?: { ok: boolean; path?: string; content?: string; message?: string }; error?: { message?: string } }
              if (!response.ok || response.value === undefined) {
                console.warn('[corum-desktop] corumReview/undoReject failed:', response.error?.message)
                return null
              }
              return { ok: response.value.ok, ...response.value.path !== undefined ? { path: response.value.path } : {}, ...response.value.content !== undefined ? { content: response.value.content } : {}, ...response.value.message !== undefined ? { message: response.value.message } : {} }
            } catch (error) {
              console.warn('[corum-desktop] corumReview/undoReject threw:', error)
              return null
            }
          },
          // 原生保存对话框走 window.corumDesktop 桥（红线 1 合法只读挂载；宿主未重启升级前该面缺席 ⇒ 返回明确 error）。
          saveFileDialog: async (options) => {
            const bridge = (window as unknown as { corumDesktop?: { saveFileDialog?: (opts?: { title?: string; defaultPath?: string; filters?: Array<{ name: string; extensions: string[] }> }) => Promise<{ path: string | null; cancelled?: boolean; error?: string }> } }).corumDesktop
            if (typeof bridge?.saveFileDialog !== 'function') return { path: null, error: '保存对话框桥不可用（请重启应用）' }
            try {
              return await bridge.saveFileDialog(options)
            } catch (err) {
              // 常见根因是主进程未重启加载 corum:save-file-dialog handler：裸 IPC 错误只进 console 供排查，给用户看人话。
              console.error('[corum-desktop] 保存对话框桥调用异常', err)
              return { path: null, error: '保存对话框不可用：主进程未加载该功能，请重启应用' }
            }
          },
          mkdirp: async (path) => await corumFs.mkdir(path),
          deletePath: async (path) => await corumFs.delete(path),
          renamePath: async (from, to) => await corumFs.rename(from, to),
          absolutePath: async (path) => await corumFs.absolutePath(path),
          revealPath: async (path) => await corumFs.reveal(path),
          startWatch: async () => await corumFs.watch(),
          // 统一事件中心：文件变更走官方 forwarded-Remote-event 通道（host
          // corumFs 在 watcher 去抖回调里 emit 批量 changes；真实推送——三期已删
          // 2s pollChanges 兜底 + host 端点）。$on 返回的 dispose 由组件 unmount 时调用。
          onFileChanged: (listener) => editorCtx.remote.$on('corum/file/changed', listener),
          terminal: corumTerminal,
          addSelectionToConversation: async (path, selection) => {
            const sessions = editorCtx.get('sessions') as unknown as {
              scope(id: string): Context
            }
            // 「当前会话」读 corumNavigation.selection（rc3 的 list 快照无 current
            // 字段——同上方根目录跟随的说明）。
            const currentSessionId = (): string | undefined => mainSelection?.getSnapshot().sessionId
            const id = currentSessionId()
            if (id === undefined || id === '') return { ok: false, error: '当前没有打开的会话' }
            try { await workspaceRootSnapshot.whenReady() } catch (error) { return { ok: false, error: String(error) } }
            if (currentSessionId() !== id || toRelativePath(path) === null) return { ok: false, error: '项目或对话已切换，请重新选择代码' }
            const scope = sessions.scope(id)
            const conversation = scope.get('conversation') as unknown as {
              input: { for(ctx: Context): { appendCodeSelection?(value: { path: string; startLine: number; endLine: number; text: string }, open: () => void): boolean } }
            } | undefined
            const inserted = conversation?.input.for(scope).appendCodeSelection?.({ path, ...selection }, () => {
              void corumEditor.openFile(path).then(result => { if (result.ok) corumEditor.revealLine?.(selection.startLine) })
            })
            return inserted ? { ok: true } : { ok: false, error: '当前输入框忙碌，稍后再添加代码引用' }
          },
          addToConversation: (path: string) => {
            // 方案 A（子代理调查结论）：@path 追加进当前会话草稿，与手打
            // @-mention 完全同构（发送时发路径文本，agent 侧工具自行读文件）。
            // conversation 是 cordis service（root 单例），sessions.scope 寻址
            // 当前会话——不碰红线（inject 获取，非 window 全局）。
            const sessionsSvc = editorCtx.get('sessions') as {
              scope: (id: string) => Context
            } | undefined
            const currentId = mainSelection?.getSnapshot().sessionId
            if (sessionsSvc === undefined || currentId === undefined || currentId === '') {
              return { ok: false as const, error: '当前没有打开的会话' }
            }
            const scoped = sessionsSvc.scope(currentId)
            const conversation = scoped.get('conversation') as {
              input: { for: (actx: Context) => { restoreDraft: (content: { type: 'text'; text: string }[]) => unknown } }
            } | undefined
            if (conversation === undefined) {
              return { ok: false as const, error: '会话服务未就绪' }
            }
            const input = conversation.input.for(scoped)
            input.restoreDraft([{ type: 'text', text: `@${path} ` }])
            return { ok: true as const }
          },
        }),
      },
      EditorColumn,
    ))
    return () => {
      dispose()
    }
  })
}
