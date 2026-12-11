/**
 * corum-cdp-router —— CDP 路由（corum 本体标准插件）。
 *
 * ## 它是什么
 *
 * 把「连到任意 Corum 实例的 CDP 端口、在它的页面里执行代码 / 调它的 host RPC」
 * 做成一等能力。**这是所有跨实例测试装置的地基**：
 *
 * ```
 * 测试装置（CorumTestSuite 等）
 *    │ 依赖本服务的 evaluate / callRpc
 *    ▼
 * corum-cdp-router（本插件，装在被测方之外的「测试方」实例里）
 *    │ CDP WebSocket
 *    ▼
 * 被测实例（零安装：不装插件、不需要 token）
 * ```
 *
 * ## 为什么它必须是「测别人」而不是「测自己」
 *
 * 用户口径（2026-10-29）：「这个插件用来测试的是另外的实例，永远不是测试自己」。
 * 自测没有意义 —— 它证明不了「同一个用例在另一个基座版本上是否还成立」。
 * 所以本插件一切能力的入口都带 `targetId`，**没有「默认测自己」的分支**。
 *
 * ## 两层暴露面
 *
 * 1. **cordis 服务**（`super(ctx, 'cdpRouter')`）：`@Remote` RPC，供同进程的插件调用
 *    （如 CorumTestSuite）。
 * 2. **Agent 标准工具**（`defineAgentTool`）：Agent 可直接用，**不需要任何 MCP 配置**
 *    —— 这是与旧方案（扩展包里的 stdio MCP server）的根本区别。
 *
 * ## 为什么 inject 里只有 `tools`
 *
 * `tools` 是注册 Agent 工具的必要条件（`ctx.tools.register`），且必须在 `apply` 里
 * **同步**注册（工具面在每回合开头快照）。其余能力（文件读写、CDP）都是自足的，
 * 不依赖别的 cordis 服务 —— 这保证了它在不同基座版本上的可移植性。
 *
 * @module @corum/corum-cdp-router
 */

import { existsSync } from 'node:fs'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
// 只取类型：这个 import 同时把 `declare module '@deepseek-ai/cordis'` 的增强带进来
// （`ctx.settings` 的类型就是这么来的；不 import 它 TS 会报 Property 'settings' does not exist）。
// rc3（0.2.1-rc.3）适配：`SettingsForms.register()` 已删除，settings 命名空间改由
// 插件 Config（volatile 字段）自动发现 —— 详见下方 `Config` 与 `readStoredScan()`。
import type { SettingsDescriptor } from '@deepseek-ai/dsh-settings'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { defineAgentTool, registerAgentTool, type ToolDefinition } from '@corum/plugin-sdk'

import {
  CdpError,
  VIEWPORT_NOT_RESTORED,
  click,
  connectSession,
  captureScreenshot,
  contextMenu,
  describeViewport,
  drag,
  ensureRealViewport,
  excludeBuiltinBrowserPages,
  readBuiltinBrowserTargetIds,
  reloadPageAndWait,
  hover,
  insertText,
  listPages,
  pressKey,
  readViewport,
  redactUrl,
  resize,
  viewportPolicyFor,
  type CdpPage,
  type CdpSession,
  type Point,
  type ViewportInfo,
  type ViewportPolicyKind,
} from './cdp-client.ts'
import { discover, probePort, type CdpEndpointKind, type DiscoveredTarget, type DiscoverResult } from './discover.ts'
import {
  SCAN_INTERVAL_MAX_MS,
  SCAN_INTERVAL_MIN_MS,
  SCAN_SETTINGS_DEFAULT,
  SCAN_SETTINGS_NAMESPACE,
  normalizeScanSettings,
  resolveScanSchedule,
  type ScanSettings,
} from './scan-settings.ts'
import { callRpcOnSession, readRemoteIdentity, wrapArgs, type RemoteRpcResult, type RpcShape } from './remote-rpc.ts'
import {
  CDP_TARGETS_FILENAME,
  CDP_TARGETS_VERSION,
  CdpTargetsConfigError,
  MAIN_INSTANCE_PORT,
  disabledReason,
  readConfig,
  readLegacyScanInterval,
  resolveConfigPath,
  sampleConfig,
  validateConfig,
  writeConfig,
  type CdpTarget,
  type CdpTargetsConfig,
} from './targets.ts'

/** 服务名（决定 RPC 前缀 `/api/cdpRouter/*`）。 */
export const name = 'cdpRouter'

/**
 * 只 inject `tools` / `settings` —— 见模块头注释。
 *
 * ⚠️ 漏声明会在 `ctx.tools` 上抛 `cannot get property "tools" without inject`
 * （本仓已付学费）；`settings` 同理（构造函数里要访问 `ctx.settings`，见下方
 * `settingsForms` 的注释）。
 *
 * ## `settings` 为什么必须在这里声明（2026-11-03 实测崩溃）
 *
 * 第一版写成 `(ctx as unknown as { settings?: ... }).settings` —— 只是绕过**类型检查**，
 * cordis 运行时仍会拦：`cannot get property "settings" without inject` ⇒ 该 loader
 * entry apply 失败 ⇒ **整个插件树起不来**（宿主在启动动画就退出，code 1）。
 *
 * 所以它必须在模块级 inject 里声明（红线 4：不要用 ctx.get 摸未装配的服务）。
 * 代价是「缺 settings 的宿主上本插件不挂载」—— 这比「静默不挂」好：本仓的历史教训是
 * 静默少一批能力比硬失败更难查（见 `docs/LESSONS.md` §4.51）。
 */
export const inject = ['tools', 'settings']

/**
 * settings 命名空间 `corum-cdp-router` 的 **rc3 Config 声明**。
 *
 * 0.1.5 线（main 上的原实现）用 `ctx.settings.register(ns, schema, { base })` 拿
 * scope；rc3 的 `SettingsForms` 已删除 `register()` —— 命名空间由插件 Config
 * （volatile 字段）声明后经 `settings.describe()` 自动发现，**settings ns =
 * entry id**（cordis.patch.yml 的 insert 行 id `corum-cdp-router`）。读写 =
 * `ctx.settings.update(ns, patch)` / `describe()`（与 corum-web-search /
 * corum-memory 的 rc3 迁移同款，见 `docs/` 各自的 rc3 迁移注释）。
 *
 * `scan` 字段故意 `.default(undefined)`：保持「用户没写过 = 未设置」的语义，
 * `scanSettings()` 的旧配置迁移兜底（`readLegacyScanInterval`）才能生效——
 * 若 schema 给了非 undefined 的缺省，describe 恒回填一个值，迁移路径就被短路了。
 */
export interface Config {
  scan: Volatile<ScanSettings | undefined>
}

export const Config = z.object({
  scan: z.object({
    autoScan: z.boolean().default(SCAN_SETTINGS_DEFAULT.autoScan),
    scanIntervalMs: z.number().default(SCAN_SETTINGS_DEFAULT.scanIntervalMs),
  }).default(undefined as unknown as ScanSettings).volatile(),
})

/**
 * 一条已配置目标的运行期视图（配置字段 + 两条独立的判定轴）。
 *
 * `disabled`（策略）与 `reachable`（现场）**不能合并成一个字段**：前者是「允不允许连」，
 * 后者是「此刻连不连得上」。合并会导致「允许但对方没起」被误报成「被护栏禁用」，
 * 用户就失去了修复方向（该去启动实例，还是该去改 allowMain）。
 */
export interface ProbedTarget extends CdpTarget {
  /** 非 null = 策略禁止连接（护栏原因）。 */
  readonly disabled: string | null
  /** 此刻 `/json/version` 是否应答（`disabled` 非 null 时恒为 false，不探）。 */
  readonly reachable: boolean
  /** 探活失败的原因（`reachable === true` 时为 null）。 */
  readonly probeError: string | null
}

/** 目标清单的解析结果（含来源与是否首次）。 */
export interface TargetListResult {
  readonly configPath: string
  readonly generation: number
  readonly autoDiscover: boolean
  readonly targets: readonly ProbedTarget[]
  readonly lastError: string | null
}

/**
 * 自动扫描设置的对外视图（`scanSettings` / `setScanSettings` 的返回）。
 *
 * `scanIntervalMs` 是**配置值**，`activeIntervalMs` 是**定时器真正在用的值**。
 * 两者分开暴露是有意的：配置改了却没重挂时它们不一致，页面据此能显示
 * 「设置已保存，但当前生效的仍是 X」而不是假装一致。
 */
export interface ScanSettingsView {
  /** 开关：关掉即不挂定时器、启动也不扫。 */
  readonly autoDiscover: boolean
  /** 配置里的扫描间隔（毫秒）。 */
  readonly scanIntervalMs: number
  /** 定时器当前实际使用的间隔；未挂定时器为 null。 */
  readonly activeIntervalMs: number | null
  /** 定时器是否真的挂着。 */
  readonly timerActive: boolean
  /** 允许的最小间隔（毫秒），供 UI 校验与提示。 */
  readonly minIntervalMs: number
  /** 允许的最大间隔（毫秒）。 */
  readonly maxIntervalMs: number
  /** 缺省间隔（毫秒）。 */
  readonly defaultIntervalMs: number
  /** 上次扫描时刻（ISO）；null = 还没扫过。 */
  readonly lastScanAt: string | null
}

/** `evaluate` 的入参。 */
export interface EvaluateInput {
  /** 目标 id（`listTargets` 返回的那个）。**没有默认值**——不测自己。 */
  readonly targetId: string
  /** 要执行的表达式（可 await，本服务已开 awaitPromise）。 */
  readonly expression: string
  /** 求值超时（毫秒）。 */
  readonly timeoutMs?: number
  /** 显式选页：/json/list 的 target id（内置浏览器面板用它点名）。 */
  readonly pageId?: string
  /** 显式选页：页面标题子串（内置浏览器页与主界面同端口，靠标题区分）。 */
  readonly pageTitleIncludes?: string
}

/** `evaluate` 的结果。 */
export interface EvaluateOutput {
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: { readonly code: string; readonly message: string }
  /** 目标页 URL（已脱敏）。 */
  readonly pageUrl: string | null
  /** 目标实例身份（基座版本等），便于留档判断「测的是哪个版本」。 */
  readonly identity: {
    readonly releaseVersion: string | null
    readonly releaseCommit: string | null
    readonly rev: string | null
    readonly bootEntries: number
    readonly origin: string | null
  } | null
}

/** `callRpc` 的入参。 */
export interface CallRpcInput {
  readonly targetId: string
  readonly namespace: string
  readonly method: string
  /** args 形状：`none` 或 `named`（键 = 目标方法的形参名）。 */
  readonly shape?: RpcShape
  readonly payload?: Record<string, unknown>
  readonly timeoutMs?: number
  /** 显式选页：/json/list 的 target id。 */
  readonly pageId?: string
  /** 显式选页：页面标题子串。 */
  readonly pageTitleIncludes?: string
}

/** `callRpc` 的结果。 */
export interface CallRpcOutput extends RemoteRpcResult {
  readonly targetId: string
}

// ── 内置浏览器（壳能力）经 CDP 驱动 ───────────────────────────────────────────

/**
 * 「目标不是 Corum 桌面实例」的那一句话（**所有内置浏览器工具共用**，措辞必须一致）。
 *
 * 什么时候用它：主页面里没有 `window.corumDesktop` 桥 —— 普通 Chrome、手起的浏览器、
 * 别的 Electron 应用、被测实例的**内置浏览器页**（主进程刻意不挂 preload）都属于这种。
 * 这不是「调用失败」，是「目标压根没有这个能力」，必须与壳拒绝（白名单/未打开）分开。
 */
export const NOT_CORUM_DESKTOP_MESSAGE = '目标不是 Corum 桌面实例，无内置浏览器能力'

/** 「拉起内置浏览器面板」信号的 window 事件名（与壳 `builtin-browser-signal.ts` 逐字相同）。 */
export const OPEN_BUILTIN_BROWSER_PANEL_EVENT = 'corum:open-builtin-browser'

/** 轮询 `builtinBrowserState()` 等待面板挂载的总预算（毫秒）。 */
export const BUILTIN_BROWSER_OPEN_TIMEOUT_MS = 5000

/** 单次轮询的间隔（毫秒）。 */
export const BUILTIN_BROWSER_POLL_INTERVAL_MS = 200

/** 单次页内桥调用的超时（毫秒）。 */
export const BUILTIN_BRIDGE_CALL_TIMEOUT_MS = 8000

/**
 * 向目标实例问「它的内置浏览器页 targetId」时最多问几页。
 *
 * 只为兜住「普通浏览器开了很多标签页」的形态：那类目标上每页都会答 `hasBridge:false`，
 * 不设上限就会为一次缺省选页逐页建连。壳页一旦答话就 break（见方法注释），所以 Corum
 * 目标通常只问 1~2 页。
 */
const BUILTIN_PROBE_MAX_PAGES = 8

/** 探测用的建连超时（比默认 5s 短：它只是辅助判据，不能拖慢主调用）。 */
const BUILTIN_PROBE_CONNECT_TIMEOUT_MS = 2000

/** 探测表达式的求值超时（毫秒）。 */
const BUILTIN_PROBE_TIMEOUT_MS = 3000

/**
 * 导航的页内超时（毫秒）——比状态查询长：`navigateBuiltinBrowser` 要等 `loadURL`
 * 落地（外网慢页可能好几秒），超时给太紧会把「慢」误报成「失败」。
 */
export const BUILTIN_BROWSER_NAVIGATE_TIMEOUT_MS = 15000

/** 打开内置浏览器的结果。 */
export interface OpenBuiltinBrowserOutput {
  readonly ok: boolean
  readonly targetId: string
  /** 内置浏览器页的 CDP target id（未打开时为 null）——用它可显式点名操作那页。 */
  readonly builtinTargetId: string | null
  readonly url: string | null
  readonly title: string | null
  readonly error?: { readonly code: string; readonly message: string }
}

/** 状态查询的结果（未打开 = `open:false`，**不是错误**）。 */
export interface BuiltinBrowserStateOutput {
  readonly ok: boolean
  readonly targetId: string
  readonly open: boolean
  readonly builtinTargetId?: string | null
  readonly url?: string
  readonly title?: string
  readonly canGoBack?: boolean
  readonly canGoForward?: boolean
  readonly error?: { readonly code: string; readonly message: string }
}

/** 导航/关闭的结果（壳给的失败原因原样返回）。 */
export interface BuiltinBrowserActionOutput {
  readonly ok: boolean
  readonly targetId: string
  readonly url?: string | null
  readonly title?: string | null
  readonly error?: { readonly code: string; readonly message: string }
}

/** `cdp_list_pages` 的结果。 */
export interface ListPagesOutput {
  readonly ok: boolean
  readonly targetId: string
  readonly reachable: boolean
  readonly pages: readonly { readonly id: string; readonly url: string; readonly title?: string }[]
  readonly error?: string
}

/**
 * 构造「在目标主页面里探测桥并调一个方法」的页内表达式。
 *
 * ## 为什么自己包一层 `hasBridge` / `hasMethod`
 *
 * 页里没有 `window.corumDesktop`（普通 Chrome / 别的 Electron 应用 / 内置浏览器页本身）
 * 时，直接 `window.corumDesktop.x()` 会抛 TypeError，而 CDP 会把它变成
 * `cdp/evaluate-threw` —— 调用方分不清「目标没这个能力」与「壳拒绝了这次动作」。
 * 这里先探桥、没有就返回 `hasBridge:false`，把这两类答案彻底分开；
 * 桥在但方法不在（更旧的壳版本）则回 `hasMethod:false`，同样不与「壳拒绝」混淆。
 *
 * 参数全部走 `JSON.stringify` 注入（与 `buildRpcExpression` 同口径），不拼字符串。
 *
 * @param method - 桥方法名（只允许白名单里的三个）
 * @param args - 该方法的实参
 * @returns 可交给 `Runtime.evaluate` 的表达式（awaitPromise 已开）
 */
export function buildBuiltinBridgeExpression(
  method: 'builtinBrowserState' | 'navigateBuiltinBrowser' | 'closeBuiltinBrowser',
  args: readonly unknown[] = [],
): string {
  return `(async () => {
  const bridge = window.corumDesktop;
  const method = ${JSON.stringify(method)};
  const args = ${JSON.stringify(args)};
  if (!bridge || typeof bridge !== 'object') return { hasBridge: false, hasMethod: false };
  if (typeof bridge[method] !== 'function') return { hasBridge: true, hasMethod: false };
  try {
    const result = await bridge[method](...args);
    return { hasBridge: true, hasMethod: true, result: result === undefined ? null : result };
  } catch (e) {
    return { hasBridge: true, hasMethod: true, result: { ok: false, error: String(e && e.message ? e.message : e) } };
  }
})()`
}

/**
 * 构造「在目标主页面里发一次『请显示内置浏览器面板』信号」的页内表达式。
 *
 * ⚠️ **不发 `openBuiltinBrowser`**：view 的建/关与 bounds 生命周期归 `BrowserPanel`
 * （挂载时自己 open + 上报占位矩形）。谁在面板外面直接 open，谁就得到一个用默认
 * bounds、落在不可见处的孤儿 view（2026-12 实测缺陷，见壳 `builtin-browser-signal.ts`）。
 *
 * detail 形状照壳的 `BuiltinBrowserPanelRequest`：**只带 `requestId`**（壳的监听只认
 * 它，缺了直接丢弃这次请求）。初始地址不由事件携带 —— 面板挂载后由调用方走
 * `navigateBuiltinBrowser` 补（同样过主进程白名单）。
 *
 * @param requestId - 本次请求的关联号
 * @returns 可交给 `Runtime.evaluate` 的表达式
 */
export function buildOpenBuiltinBrowserExpression(requestId: string): string {
  return `(async () => {
  const bridge = window.corumDesktop;
  if (!bridge || typeof bridge !== 'object') return { hasBridge: false, hasMethod: false };
  if (typeof bridge.builtinBrowserState !== 'function') return { hasBridge: true, hasMethod: false };
  try {
    window.dispatchEvent(new CustomEvent(${JSON.stringify(OPEN_BUILTIN_BROWSER_PANEL_EVENT)}, { detail: ${JSON.stringify({ requestId })} }));
    return { hasBridge: true, hasMethod: true, dispatched: true };
  } catch (e) {
    return { hasBridge: true, hasMethod: true, dispatched: false, error: String(e && e.message ? e.message : e) };
  }
})()`
}

/**
 * 构造「问这一页：目标实例的内置浏览器页 targetId 是多少」的页内表达式（**只读**）。
 *
 * ## 为什么需要它（2026-12-09 实测缺陷）
 *
 * `connectSession` 的缺省选页靠**本进程**的 `$CORUM_HOME/run/builtin-browser.json`
 * 排除内置浏览器 target。目标实例是**别的**实例时，它的记录在**它的** home 里，本地读不到
 * ⇒ 排除集为空 ⇒ `/json/list` 顺序又不保证 ⇒ 通用工具（`cdp_evaluate` / `cdp_call_rpc` /
 * `cdp_run_script`）的缺省选页可能落到目标实例的**内置浏览器页**。
 *
 * 实测形态：目标实例开着内置浏览器（`https://example.com/`）时，`cdp_evaluate` 不带选页
 * 参数求值落在那一页（`identity.origin = https://example.com`、没有桥），而工具描述写的
 * 是「默认选页，自动排除内置浏览器」。那页没有 preload，后续任何依赖桥的判断都会得到
 * 假的「不是 Corum 实例」类结论。
 *
 * `/json/list` 里内置页与壳页**没有可区分的静态字段**（实测：两者的 `type` / `description`
 * 都一样，URL 形态也可以都是 http），所以只能**问壳页**：`builtinBrowserState()` 返回的
 * `state.targetId` 就是目标实例内置浏览器页的 CDP target id。
 *
 * 表达式只读（只调 `builtinBrowserState`），所以在候选页上逐页求值是安全的。
 *
 * @returns 可交给 `Runtime.evaluate` 的表达式
 */
export function buildBuiltinTargetIdProbeExpression(): string {
  return `(async () => {
  const bridge = window.corumDesktop;
  if (!bridge || typeof bridge !== 'object') return { hasBridge: false };
  if (typeof bridge.builtinBrowserState !== 'function') return { hasBridge: true, hasMethod: false, targetId: null };
  try {
    const result = await bridge.builtinBrowserState();
    const state = result && typeof result === 'object' ? result.state : null;
    const targetId = state && typeof state.targetId === 'string' && state.targetId !== '' ? state.targetId : null;
    return { hasBridge: true, hasMethod: true, targetId };
  } catch (e) {
    return { hasBridge: true, hasMethod: true, targetId: null };
  }
})()`
}

/**
 * 读 {@link buildBuiltinTargetIdProbeExpression} 的页内应答（纯函数，可单测）。
 *
 * @param raw - 页内求值结果
 * @returns `{ hasBridge, targetId }`；`targetId` 为 null = 这页没报出内置浏览器页
 */
export function readProbedBuiltinTargetId(raw: unknown): { hasBridge: boolean; targetId: string | null } {
  if (raw === null || typeof raw !== 'object') return { hasBridge: false, targetId: null }
  const r = raw as { hasBridge?: unknown; targetId?: unknown }
  return {
    hasBridge: r.hasBridge === true,
    targetId: typeof r.targetId === 'string' && r.targetId !== '' ? r.targetId : null,
  }
}

/** 壳桥返回的 `state` 形状（与 preload 的 `BuiltinBrowserBridgeResult` 同形）。 */
function readBridgeState(raw: unknown): {
  readonly targetId: string
  readonly url: string
  readonly title: string
  readonly canGoBack: boolean
  readonly canGoForward: boolean
} | null {
  if (raw === null || typeof raw !== 'object') return null
  const state = (raw as { state?: unknown }).state
  if (state === null || typeof state !== 'object') return null
  const s = state as Record<string, unknown>
  if (typeof s.targetId !== 'string' || s.targetId === '') return null
  return {
    targetId: s.targetId,
    url: typeof s.url === 'string' ? s.url : '',
    title: typeof s.title === 'string' ? s.title : '',
    canGoBack: s.canGoBack === true,
    canGoForward: s.canGoForward === true,
  }
}

/** 壳桥返回的 `{ ok, error? }` 里的 error 文本（没有则为 null）。 */
function readBridgeError(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object') return null
  const error = (raw as { error?: unknown }).error
  return typeof error === 'string' && error !== '' ? error : null
}

/**
 * 页内表达式自报「这页没有 `window.corumDesktop` 桥」（`{ hasBridge: false }`）。
 *
 * 单独判它，是因为它**不是失败**而是「换一页」的信号（见 `evaluateOnMainPage` 的逐页验桥）。
 */
function isNoBridgeValue(raw: unknown): boolean {
  return raw !== null && typeof raw === 'object' && (raw as { hasBridge?: unknown }).hasBridge === false
}

/**
 * 把候选页排成「壳页面优先」：**主页面**（非 `?floating=`）在前，浮窗在后。
 *
 * 组内保持 `/json/list` 的原始顺序（不臆造顺序）。纯函数，可单测。
 *
 * @param pages - 候选页面
 * @returns 排序后的新数组（不改原数组）
 */
export function orderShellPagesFirst(pages: readonly CdpPage[]): CdpPage[] {
  const main = pages.filter(p => !p.rawUrl.includes('floating='))
  const floating = pages.filter(p => p.rawUrl.includes('floating='))
  return [...main, ...floating]
}

// ── runScript 类型 ───────────────────────────────────────────────────────────

/** runScript 中的一个步骤（action + 该 action 的字段）。 */
export interface ScriptStep {
  /**
   * 动作。
   *
   * **真实输入步**：`click` / `key` / `type` / `hover` / `contextmenu` / `drag`
   * ——全部走 CDP `Input.*` 域派发**真实**事件（`isTrusted:true`）；
   * 判据/证据步：`assert` / `eval` / `wait` / `resize` / `screenshot`。
   */
  readonly action:
    | 'click' | 'type' | 'key' | 'wait' | 'eval' | 'resize' | 'screenshot' | 'assert'
    | 'hover' | 'contextmenu' | 'drag'
  /** 可选标签，出现在结果的 label 字段里。 */
  readonly label?: string
  // click / hover / contextmenu / drag（源）
  readonly selector?: string
  readonly clickJs?: boolean | string
  /**
   * `drag` 的终点：元素选择器（与 `to` 二选一）。元素必须可见。
   *
   * 与 `selector` 一起表达「把 selector 拖到 toSelector 上」——这是拖拽排序/移动
   * 这类用例的最小输入面。
   */
  readonly toSelector?: string
  /** `drag` 的终点：显式视口坐标（与 `toSelector` 二选一，只校验有限数字）。 */
  readonly to?: Point
  /** `drag` 的中间 `mouseMoved` 步数（默认 4，最少 1）。 */
  readonly dragMoves?: number
  /**
   * `drag` 是否补发**原生 HTML5 拖放**事件（默认 `true`）。
   *
   * 置 `false` 只在一种场合有意义：页面里自己实现了指针驱动的拖放，且对多余的
   * `dragEnter/dragOver/drop` 会做出错误反应。源元素不是 `draggable` 时该字段无效果
   * （本来就没有原生拖放可补）。
   */
  readonly dragNative?: boolean
  // type
  readonly text?: string
  readonly into?: string
  readonly submit?: boolean
  readonly expectValue?: string
  // key
  readonly key?: string
  // wait
  readonly wait?: number
  // eval
  readonly eval?: string
  // resize
  readonly resize?: { width: number; height: number } | { reset: true }
  // screenshot
  readonly screenshot?: string
  /**
   * 显式放行「模拟视口截图」（默认 false）：仅当调用方就是要在模拟视口下看布局时
   * 置 true。缺省时若视口非真实（inner !== outer），screenshot 步骤直接 `ok: false`
   * —— 静默产出「看起来正常但其实是假视口」的图正是 2026-11-02 事故的根源。
   */
  readonly emulatedViewportOk?: boolean
  // assert
  readonly exists?: boolean
  readonly count?: number
  readonly textContains?: string
  readonly textEquals?: string
  readonly style?: Record<string, string>
  readonly js?: string
  readonly expect?: unknown
  /**
   * **只对本步**放行 failFast（默认 false，即失败即停）。
   *
   * 仅用于「证据步骤」——截图/诊断这类失败不该让后续断言不跑，但**绝不能**全局
   * `failFast: false`：那会把真正的行为失败一路放过去，把红报告成绿（T7）。
   *
   * 语义边界：
   * - 该步失败仍然 `ok: false`，顶层 `ok` 仍为 `false`（失败不会被掩盖）；
   * - 只是**不 break**，后续步骤照常执行并各自记录结果；
   * - 只有调用方在**该步**显式写 `nonBlocking: true` 才生效。
   */
  readonly nonBlocking?: boolean
  /**
   * **条件步**（只允许真实输入步：`click` / `key` / `hover` / `contextmenu` / `drag`，
   * 2026-11-07）：执行前先在目标页里求值这段表达式
   * （`Runtime.evaluate`，`awaitPromise: true` + `returnByValue: true`），按真值归一
   * （`Boolean(...)`，非布尔值不报错）。
   *
   * 语义：
   * - truthy ⇒ 本步照旧派发**真实 Input**（`Input.dispatchMouseEvent` /
   *   `Input.dispatchKeyEvent`），结果与无条件步一致；
   * - falsy ⇒ **跳过**本步：本步 `ok: true`，但没有派发任何 Input，`observed` 与
   *   `skipped` 里留 `{ skipped: true, reason: 'when-false' }` 证据（跳步不是失败，
   *   也不是「跑过了」）；
   * - 表达式**抛错 / 求值超时** ⇒ 本步 `ok: false`（fail closed）：读不到前置条件时
   *   既不能假装跳过、也不能硬点下去。
   *
   * 为什么别的 action 不接受 `when`：条件能跳过判据步，就等于可以把 assert/eval/type
   * 静默掏空，一份「全绿」报告可能一条真实行为都没验证。写错位置直接报
   * `run-script/when-unsupported`（不静默忽略 —— 忽略同样等于没写）。
   */
  readonly when?: string
}

/** `when` 为假而跳过本步的证据（**不是失败**：该步没有派发任何真实 Input）。 */
export interface StepSkipEvidence {
  readonly skipped: true
  readonly reason: 'when-false'
  /** 求值为假的 `when` 表达式原文（回放/定位用）。 */
  readonly when: string
}

/** runScript 的入参。 */
export interface RunScriptInput {
  readonly targetId: string
  /** 页面 URL 子串匹配（如 `floating=someSlot`），用于多窗口/浮窗分流。 */
  readonly pageUrlIncludes?: string
  /** 显式选页：/json/list 的 target id（内置浏览器面板用它点名）。 */
  readonly pageId?: string
  /** 显式选页：页面标题子串（内置浏览器页与主界面同端口，靠标题区分）。 */
  readonly pageTitleIncludes?: string
  readonly steps: readonly ScriptStep[]
  /** 整体超时（毫秒），默认 60000。 */
  readonly timeoutMs?: number
  /** 某步失败时是否立刻停止。默认 true —— 搜集证据后继续需要显式设 false。 */
  readonly failFast?: boolean
}

/** 单步执行结果。 */
export interface StepResult {
  readonly index: number
  readonly action: string
  readonly label: string
  readonly ok: boolean
  readonly error?: string
  /** assert 步骤的观测值（诊断用）。 */
  readonly observed?: string
  /** screenshot 步骤的截图名（base64 在顶层 screenshots 数组里）。 */
  readonly screenshot?: string
  /**
   * 该步失败但被 `nonBlocking: true` 显式放行（仅为诊断可见性而回显，T7）。
   * 出现本字段**不改变** `ok: false` 的事实，也不改变顶层 `ok`。
   */
  readonly nonBlocking?: boolean
  /**
   * 该步被 `when` 条件判为假而**跳过**（此时 `ok: true`）。
   *
   * 与 `nonBlocking` 的区别：那是「失败了但放行」，这是「前置条件不成立，本来就不该做」。
   * 出现本字段意味着**没有派发任何真实 Input**，所以既不能读成「跑过了」，也不能读成失败。
   */
  readonly skipped?: StepSkipEvidence
}

/** runScript 的结果。 */
export interface RunScriptOutput {
  readonly ok: boolean
  readonly targetId: string
  /**
   * **本次实际执行所在页面的 URL**（已脱敏，不含 token）。
   *
   * 为什么必须由 router 给（2026-11-07 裁决 5）：脚本跑在哪个窗口/页面，调用方事后无法
   * 从别处知道 —— 多窗口目标上「浮窗还是主窗」直接决定证据指向对不对。旧实现只能靠
   * 「再 evaluate 一次默认页」猜，那与真相不是一个东西。
   *
   * 建连失败 / 目标不存在时为 `null`（`error` 说明原因）；只要能建连就一定有值。
   */
  readonly pageUrl: string | null
  readonly results: readonly StepResult[]
  /**
   * **本次窗口**的 console 增量（屏障之后）。
   * `preExisting` 是 `Runtime.enable`/`Log.enable` 回放出来的存量条目数，不计入
   * `count`/`errors`；`windowStartMs` 是屏障时刻（epoch 毫秒），没有则为 `null`。
   * 旧 CTS 只读 `count`/`errors`，语义未变（只是不再把历史错误算进本次）。
   */
  readonly console: {
    readonly count: number
    readonly errors: readonly string[]
    readonly preExisting: number
    readonly windowStartMs: number | null
  }
  readonly network: { readonly count: number; readonly failed: readonly { url: string; errorText: string; canceled: boolean; blockedReason?: string }[] }
  /** 所有截图（base64 + name，让调用方决定落盘）。 */
  readonly screenshots: readonly { name: string; base64: string; size: number }[]
  /** 目标身份（基座版本等）。 */
  readonly identity: {
    readonly releaseVersion: string | null
    readonly releaseCommit: string | null
    readonly rev: string | null
    readonly bootEntries: number
    readonly origin: string | null
  } | null
  readonly durationMs: number
  /**
   * 会话结束时的视口实测值（读失败则省略，不让整个脚本因此失败）。
   * `emulated: true` 表示截图/断言是在模拟视口下产生的 —— 不可作为真实窗口证据。
   * `geometry` 三态见 {@link ViewportInfo}（`unmeasurable` 时**不可**当真实证据）。
   */
  readonly viewport?: ViewportInfo
  /**
   * 本次会话里的 Emulation override 是否已复原（T1）。
   * - `true` —— 走过 override，clear 成功**且复核视口不再是 emulated**；
   * - `false` —— 走过 override，但 clear 抛错**或复核仍 emulated**（视口被钉住，
   *   该实例后续截图不可当真实证据，需重载页面或重启目标实例）；
   * - 字段缺省 —— 本次没动过视口，无需复原。
   */
  readonly viewportRestored?: boolean
  /** 复原失败的原因（仅当 `viewportRestored === false` 时给出）。 */
  readonly clearError?: string
  /**
   * 本案例**开始**时发现并自愈了残留 override（上一个案例/会话留下的假视口）。
   *
   * 只有「开局测量是 emulated、clear 后复测恢复真实」才为 `true`；自愈失败不会走到
   * 这里 —— 那是 fail-closed 的 `cdp/viewport-not-restored`（见 {@link RunScriptOutput.error}）。
   */
  readonly viewportSelfHealed?: boolean
  /** 失败时的错误码（整体失败）。 */
  readonly error?: { code: string; message: string }
}

/** 一次服务实例的状态（不跨实例共享；随 ctx.effect 清理）。 */
interface RouterState {
  /** 上次成功加载的配置代际（用于诊断「配置变了吗」）。 */
  generation: number
  /**
   * **最近一次自动扫描的结果**（进程生命周期内缓存）。
   *
   * 为什么缓存在服务上而不是每次让界面现扫：扫描要读 pid 记录 + 逐个探
   * `/json/version`，是**跨进程 IO**，界面每次挂载都跑一遍会让设置页开得慢，
   * 而且开页这个动作本身不改变现场。口径是「**按 `scanIntervalMs` 周期扫**（见
   * `applyScanSchedule`），用户点「重新扫描」显式刷新」。
   */
  scan: DiscoverResult | null
  /** 扫描发生时刻（ISO）；`null` = 还没扫过。 */
  scannedAt: string | null
  /** 正在扫描中（防抖：避免并发点击打出一堆探测）。 */
  scanning: boolean
  /** 当前生效的定时器（`autoDiscover: false` 时为 null）。 */
  timer: ReturnType<typeof setInterval> | null
  /** 当前定时器生效的间隔（毫秒）；仅用于诊断「配置改了但还没重挂」。 */
  activeIntervalMs: number | null
}

/**
 * rc3 `SettingsForms` 上本插件用到的面（窄化，红线 3：不耦合实现包的完整类型面）。
 *
 * 读 = `describe()` 找 ns（`SettingsDescriptor` 只取 ns/value 两字段）；写 =
 * `update(ns, patch)`。旧线的 `register()/scope.get()/scope.update()` 三件套
 * 在 rc3 已整体删除（见上方 `Config` 注释）。
 */
interface SettingsFormsFace {
  describe(options?: unknown): readonly SettingsDescriptor[]
  update(ns: string, patch: object, expectedRevision?: number): Promise<void>
}

/**
 * CDP 路由服务。
 */
export class CdpRouterService extends TypertRemoteService {
  private readonly state: RouterState = {
    generation: 0,
    scan: null,
    scannedAt: null,
    scanning: false,
    timer: null,
    activeIntervalMs: null,
  }

  /**
   * settings 面（rc3 `SettingsForms`，ns `corum-cdp-router`）。
   *
   * `settings` 已在模块级 `inject` 里声明，所以构造时**一定**装配好（不声明会被
   * cordis 运行时拦下，整个插件树起不来——见 inject 注释）。ns 本身由模块级
   * `Config` 声明自动进 describe，无需运行期注册。
   */
  private readonly settingsForms: SettingsFormsFace

  constructor(ctx: Context) {
    super(ctx, 'cdpRouter')
    this.settingsForms = ctx.settings as SettingsFormsFace
    ctx.effect(() => () => {
      this.state.scan = null
      this.state.scannedAt = null
      this.stopScanTimer()
    })
  }

  /**
   * 按当前配置挂上（或撤掉）自动扫描定时器，并在启用时先扫一次。
   *
   * 用户口径（2026-11-03）：「增加一个自动扫描开关和间隔设置，用户可以关闭并设置
   * 扫描间隔」。所以「扫不扫」「多久扫」**都来自配置**，不是常量：
   *  - `autoDiscover: false` ⇒ **不挂定时器**，启动时也不扫（关掉就该真关掉）；
   *  - `autoDiscover: true` ⇒ 先扫一次，此后每 `scanIntervalMs` 扫一次。
   *
   * 幂等 + 可重挂：配置改了（UI 存盘 / 手改文件）后调本方法即可换间隔，
   * 不会留下两个并发的定时器。
   *
   * 注入 `timer`/`clear` 是为了可测：测试传假定时器，不真等 5 分钟。
   *
   * @param options.settings - 扫描设置（不传则现读 settings 命名空间）
   * @param options.timer - 定时器工厂（默认 `setInterval`）
   * @param options.clear - 定时器清理（默认 `clearInterval`）
   * @returns 生效的间隔（毫秒）；关闭时为 null
   */
  applyScanSchedule(options: {
    settings?: ScanSettings
    timer?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>
    clear?: (handle: ReturnType<typeof setInterval>) => void
  } = {}): number | null {
    const clear = options.clear ?? clearInterval
    this.stopScanTimer(clear)

    const plan = resolveScanSchedule(options.settings ?? this.scanSettings())
    if (plan.intervalMs === null) {
      // 关掉 = 不挂定时器、也不做启动扫描。缓存留着（页面仍能显示上次结果）。
      return null
    }

    // 启用时先扫一次：用户打开应用就想看到现场，不该等第一个间隔到点。
    if (plan.scanImmediately) void this.runScan()

    const timer = options.timer ?? setInterval
    this.state.timer = timer(() => { void this.runScan() }, plan.intervalMs)
    this.state.activeIntervalMs = plan.intervalMs
    return plan.intervalMs
  }

  /**
   * 撤掉现有定时器（幂等）。
   *
   * @param clear - 清理函数（默认 `clearInterval`；测试可注入）
   */
  private stopScanTimer(clear: (handle: ReturnType<typeof setInterval>) => void = clearInterval): void {
    if (this.state.timer !== null) {
      clear(this.state.timer)
      this.state.timer = null
    }
    this.state.activeIntervalMs = null
  }

  /**
   * 执行一次扫描并写进状态（并发安全：同一时刻只跑一趟）。
   *
   * `scanPorts` **默认开**：这是通用 CDP 扫描器，不是「corum 实例扫描器」。
   * 用户手起一个 `chrome --remote-debugging-port=N` 也是合格目标（本插件存在的理由
   * 正是「不想为每个客户端写死端口」），只扫 pid 记录会永远看不到它。
   *
   * @param scanPorts - 是否做监听端口扫描（默认开；关掉只扫 pid 记录，快很多）
   * @returns 扫描结果
   */
  private async runScan(scanPorts = true): Promise<DiscoverResult> {
    if (this.state.scanning) return this.state.scan ?? { targets: [], problems: [] }
    this.state.scanning = true
    try {
      // pid 记录优先（带 home/combo/role），端口扫描兜住「没有 pid 记录的端点」：
      // 手起的 Chrome、别的 home 起的实例。
      const result = await discover({ scanPorts })
      this.state.scan = result
      this.state.scannedAt = new Date().toISOString()
      return result
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      const failed: DiscoverResult = { targets: [], problems: [`扫描失败：${message}`] }
      this.state.scan = failed
      this.state.scannedAt = new Date().toISOString()
      return failed
    } finally {
      this.state.scanning = false
    }
  }

  /**
   * 解析目标清单（每次调用都重读，配置改了即时生效 —— 与 `cdpTargets` 同口径）。
   *
   * 返回的是**纯配置视图**（`reachable` 一律按 `false` 占位）：探活是 IO，
   * 只有对外的 `listTargets` 才付这个代价。内部判定（`requireTarget`）只需要
   * 知道「配置里有没有这条、是否被护栏禁掉」，不该因为一个用来找 id 的调用
   * 去打一圈端口。
   *
   * @returns 清单与诊断
   */
  private loadTargets(): TargetListResult & { readonly config: CdpTargetsConfig } {
    const configPath = resolveConfigPath()
    try {
      const { config, exists } = readConfig(configPath)
      this.state.generation += 1
      return {
        configPath,
        generation: this.state.generation,
        autoDiscover: config.autoDiscover,
        config,
        targets: config.targets.map(t => ({ ...t, disabled: disabledReason(t), reachable: false, probeError: null })),
        lastError: exists ? null : `配置文件不存在，已按示例处理（autoDiscover: ${config.autoDiscover}，targets: 0）`,
      }
    } catch (error: unknown) {
      const message = error instanceof CdpTargetsConfigError
        ? `${error.code}: ${error.message}`
        : error instanceof Error ? error.message : String(error)
      this.state.generation += 1
      const fallback = sampleConfig()
      return {
        configPath,
        generation: this.state.generation,
        autoDiscover: false,
        config: fallback,
        targets: [],
        lastError: message,
      }
    }
  }

  /**
   * 按 id 找一个可用的 target。
   *
   * 三重校验：存在、未被护栏禁用、端口可达（可达性由调用处探测，这里只做前两项）。
   *
   * @param targetId - 目标 id
   * @returns target
   * @throws {Error} 找不到或被禁用（消息里列出可用 id —— 不让人猜）
   */
  private requireTarget(targetId: string): CdpTarget {
    const listed = this.loadTargets()
    const hit = listed.config.targets.find(t => t.id === targetId)
    if (hit === undefined) {
      const available = listed.config.targets.map(t => t.id)
      throw new Error(
        `未知 targetId ${JSON.stringify(targetId)}。可用：${available.length === 0 ? '(无，请先在 cdp-targets.json 里加一条)' : available.join(', ')}`
      )
    }
    const blocked = disabledReason(hit)
    if (blocked !== null) throw new Error(`拒绝连接 target ${hit.id}：${blocked}`)
    return hit
  }

  /**
   * 列目标（**含真实可达性**）。
   *
   * ## 为什么要探活，而不是只报「配置合法」
   *
   * 旧实现的状态只来自 `disabledReason()`（护栏：9222 需 allowMain），于是
   * 一条指向**早已关闭**端口的配置照样显示「可用」。用户实测踩到：配置里三条
   * （9333 / 9400 / 9346）全部不通，界面却全绿 —— 状态是**谎报**，比不显示更糟。
   *
   * 现在每条并发探一次 `/json/version`（默认 900ms 超时，串起来也不会卡太久；
   * 端口数通常个位数）。`reachable` 与 `disabled` 是**两条独立的轴**：
   *  - `disabled !== null`：策略上禁止连（护栏），优先级最高；
   *  - `reachable === false`：策略允许，但**此刻没人接**（实例没起 / 端口变了）。
   *
   * @param input - `{ probe?: boolean }`，`probe: false` 可跳过探活（只读配置，极快）
   * @returns 清单与诊断
   */
  @Remote('listTargets')
  async listTargetsRemote(input: Record<string, unknown> | undefined): Promise<TargetListResult> {
    const { config, ...rest } = this.loadTargets()
    // `probe: false` = 只读配置，一条端口都不打（界面首屏可用它先渲染出骨架）。
    // 此时 `reachable` 一律 false 且 `probeError` 说明「未探测」，**不能用它当作
    // 「不通」的证据** —— 页面要按 `probeError` 区分「没探」与「探了不通」。
    if (input?.probe === false) {
      return {
        ...rest,
        targets: config.targets.map(t => ({
          ...t,
          disabled: disabledReason(t),
          reachable: false,
          probeError: '未探测（probe: false）',
        })),
      }
    }
    const probed: ProbedTarget[] = await Promise.all(config.targets.map(async (t) => {
      const disabled = disabledReason(t)
      // 被护栏禁掉的条目**不再探端口**：结论已经定了，多探一次只是浪费。
      if (disabled !== null) return { ...t, disabled, reachable: false as const, probeError: null }
      // ⚠️ `probePort` 走**返回值**表达失败（不可达时回 `reachable: false` 的 blank 对象），
      // **不抛错**。写成 `await probePort(...)` 然后当成功，会让每个死端口都报「在线」——
      // 那正是本次要修的那类谎报，换了个地方复发。判据必须读返回值本身。
      // ⚠️ 必须传 `t.ip`：旧实现写死 127.0.0.1，远程/别的网卡上的目标会被判成「离线」。
      const probe = await probePort(t.port, 900, t.ip)
      if (probe.reachable) return { ...t, disabled: null, reachable: true as const, probeError: null }
      return {
        ...t,
        disabled: null,
        reachable: false as const,
        probeError: `端口 ${t.port} 无应答（/json/version 未响应）`,
      }
    }))
    return { ...rest, targets: probed }
  }

  /**
   * 显式重新扫描本机实例（用户点「重新扫描」走这里）。
   *
   * `listTargets` 的 `targets` 是**配置里有什么**；本方法是**现场有什么** ——
   * 两者是不同的问题，页面上也分开呈现（「已采纳的目标」vs「扫描到的实例」）。
   *
   * @param input - `{ scanPorts?: boolean }`
   * @returns 扫描结果 + 扫描时刻
   */
  @Remote('rescan')
  async rescanRemote(input: Record<string, unknown> | undefined): Promise<DiscoverResult & { scannedAt: string | null }> {
    // 用户点「重新扫描」要的是**最全**的现场，故默认带端口扫描（`scanPorts: false` 可显式关闭）。
    const result = await this.runScan(input?.scanPorts !== false)
    return { ...result, scannedAt: this.state.scannedAt }
  }

  /**
   * 读**上次扫描的缓存结果**（不触发新扫描）。
   *
   * 页面首屏用它：插件启动时已经扫过一次（`startAutoScan`），首屏直接展示那次
   * 结果即可，不必每次开设置页都重新打端口。
   *
   * @returns 缓存结果（`scannedAt === null` 表示还没扫过）
   */
  @Remote('lastScan')
  lastScanRemote(_input: Record<string, unknown> | undefined): DiscoverResult & { scannedAt: string | null; scanning: boolean } {
    return {
      targets: this.state.scan?.targets ?? [],
      problems: this.state.scan?.problems ?? [],
      scannedAt: this.state.scannedAt,
      scanning: this.state.scanning,
    }
  }

  /**
   * 从 settings 面读已存的扫描设置段（raw，未规范化）。
   *
   * rc3 适配：旧线是 `settingsScope.get()`；rc3 改为 `describe()` 找 ns 直读。
   * ns 不在 describe（用户从未写过、且 Config 声明尚未被 configEditor 收录）或
   * describe 抛错时返回 `undefined`，让 `scanSettings()` 走默认/迁移兜底 ——
   * 一个 UI 偏好读取失败不该放大成 CDP 主能力故障。
   *
   * @returns 已存的段（可为空对象）；ns 未注册或读取失败时 undefined
   */
  private readStoredScan(): { scan?: unknown } | undefined {
    try {
      const found = this.settingsForms.describe().find(d => d.ns === SCAN_SETTINGS_NAMESPACE)
      if (found === undefined) return undefined
      return (found.value ?? {}) as { scan?: unknown }
    } catch {
      return undefined
    }
  }

  /**
   * 读当前扫描设置（settings 命名空间 → 规范化后的值）。
   *
   * 迁移兜底：若 settings 里还没写过、而旧配置文件里留有 `scanIntervalMs`，
   * 用那个值作为初始间隔 —— 升级用户的设置不至于悄悄丢回默认。
   *
   * @returns 规范化后的扫描设置
   */
  private scanSettings(): ScanSettings {
    const stored: { scan?: unknown } | undefined = this.readStoredScan()
    if (stored?.scan !== undefined) return normalizeScanSettings(stored.scan)
    const legacy = readLegacyScanInterval(resolveConfigPath())
    return legacy === undefined
      ? SCAN_SETTINGS_DEFAULT
      : normalizeScanSettings({ ...SCAN_SETTINGS_DEFAULT, scanIntervalMs: legacy })
  }

  /**
   * 读自动扫描设置（开关 + 间隔 + 生效状态）。
   *
   * 页面要能回答「它现在到底扫不扫、多久扫一次」，所以除配置值外还回报**生效值**
   * （`activeIntervalMs`）与定时器是否真的挂着 —— 配置改了但没重挂时两者会不一致，
   * 那正是需要看得见的诊断。
   *
   * @returns 开关、配置间隔、生效间隔、是否已挂定时器
   */
  @Remote('scanSettings')
  scanSettingsRemote(_input: Record<string, unknown> | undefined): ScanSettingsView {
    const current = this.scanSettings()
    return {
      autoDiscover: current.autoScan,
      scanIntervalMs: current.scanIntervalMs,
      activeIntervalMs: this.state.activeIntervalMs,
      timerActive: this.state.timer !== null,
      minIntervalMs: SCAN_INTERVAL_MIN_MS,
      maxIntervalMs: SCAN_INTERVAL_MAX_MS,
      defaultIntervalMs: SCAN_SETTINGS_DEFAULT.scanIntervalMs,
      lastScanAt: this.state.scannedAt,
    }
  }

  /**
   * 改自动扫描设置（开关 / 间隔），写 settings 后**立刻重挂定时器**。
   *
   * ## 为什么写 settings 而不写 `cdp-targets.json`
   *
   * 后者是跨版本共享的「测哪个实例」事实源，而旧版对它的未知顶层键是 fail loud 的
   * —— 把一个纯 UI 偏好写进去，会让换回旧版的实例整份配置作废（实测事故，
   * 详见 `scan-settings.ts` 模块头）。settings 天生容忍未知键，是这类偏好的正确归属。
   *
   * @param input - `{ autoDiscover?: boolean, scanIntervalMs?: number }`（都可选）
   * @returns 写完后的设置视图
   * @throws 间隔超出允许区间或不是整数
   */
  @Remote('setScanSettings')
  async setScanSettingsRemote(input: Record<string, unknown> | undefined): Promise<ScanSettingsView> {
    const current = this.scanSettings()
    const autoScan = typeof input?.autoDiscover === 'boolean' ? input.autoDiscover : current.autoScan
    let scanIntervalMs = current.scanIntervalMs
    if (input?.scanIntervalMs !== undefined) {
      const raw = input.scanIntervalMs
      if (typeof raw !== 'number' || !Number.isInteger(raw)) {
        throw new Error('scanIntervalMs 必须是整数毫秒')
      }
      if (raw < SCAN_INTERVAL_MIN_MS || raw > SCAN_INTERVAL_MAX_MS) {
        throw new Error(`扫描间隔必须在 ${SCAN_INTERVAL_MIN_MS / 1000}~${SCAN_INTERVAL_MAX_MS / 1000} 秒之间`)
      }
      scanIntervalMs = raw
    }

    const next: ScanSettings = { autoScan, scanIntervalMs }
    // ⚠️ 必须 await：`update` 落地后才写进 profile patch，而下面的返回值走
    // `scanSettingsRemote()` 重新**从文档读**。不 await 会读到旧值 ⇒ 接口回报的
    // 是上一次的设置（实测踩到：传 autoDiscover:true + 300000，回来却是
    // false + 60000），调用方（设置页）会显示成「没保存成功」。
    // （rc3 适配：旧线是 `settingsScope.update({ scan: next })`；rc3 的
    // `SettingsForms.update(ns, patch)` 落 profile patch，写路径同理必须 await。）
    await this.settingsForms.update(SCAN_SETTINGS_NAMESPACE, { scan: next })
    // 立刻按新设置重挂（关掉会撤定时器；打开会先扫一次）。
    this.applyScanSchedule({ settings: next })
    return this.scanSettingsRemote(undefined)
  }

  /**
   * 目标端点的**实测类型**（`corum` / `chrome` / `electron` / `unknown`）。
   *
   * ## 为什么必须现场探一次，而不是读配置里写的
   *
   * 视口判据档位（{@link viewportPolicyFor}）直接决定「会不会把普通网页判成假视口、
   * 会不会自动 reload 用户的页面」。配置里的 `discovered.endpointKind` 是**采纳那一刻**
   * 的快照 —— 端口可能已经换成了别的东西（同一个 9333，上午是 corum、下午是手起的
   * Chrome）。所以这里以 `/json/version` 的**当前**实测为准：
   *  - `discovered.endpointKind === 'corum'` 但实测不是 corum ⇒ 用实测（保守）；
   *  - 配置里没有 `discovered`（手写 target / 旧配置）⇒ 实测是 corum 才用严格档。
   *
   * 探活失败（端口不通 / 探测超时）⇒ `unknown` ⇒ 通用档：**不 fail closed**，
   * 也不 reload —— 目标连不上是另一件事，不该靠刷用户页面来表达。
   *
   * @param target - 已校验的 target
   * @returns 端点类型（永不为 null）
   */
  private async endpointKindOf(target: CdpTarget): Promise<CdpEndpointKind> {
    try {
      const probe = await probePort(target.port, 900, target.ip)
      if (probe.reachable) return probe.kind
    } catch {
      // probePort 走返回值表达失败，正常不抛；真抛了也按 unknown 兜住。
    }
    return 'unknown'
  }

  /**
   * 目标实例**自己的**内置浏览器页 targetId（跨实例也能拿到；拿不到 ⇒ 空数组）。
   *
   * ## 为什么本地记录不够
   *
   * `readBuiltinBrowserTargetIds()` 读的是**本进程**的 `$CORUM_HOME/run/builtin-browser.json`。
   * 目标是**别的**实例时它的记录在**它的** home 里 ⇒ 本地读不到 ⇒ 缺省选页的排除集为空
   * ⇒ `/json/list` 顺序又不保证 ⇒ 通用工具可能落到目标的内置浏览器页（无 preload、无桥）。
   * 2026-12-09 实测：`cdp_evaluate` 不带选页参数时落在了目标实例的内置浏览器页上。
   *
   * ## 怎么拿
   *
   * 向候选页逐页求值一个**只读**探针（`builtinBrowserState()`）：
   * - 答出 `targetId` ⇒ 那就是目标内置浏览器页的 CDP target id，立刻返回（不必再问）；
   * - 答 `hasBridge:false`（内置浏览器页 / 普通网页）⇒ 换下一页；**这类页上只跑过只读探针**；
   * - 建连失败 / 求值抛错 ⇒ 跳过（辅助判据不改变主调用的成败）。
   *
   * 最多问 {@link BUILTIN_PROBE_MAX_PAGES} 页（普通浏览器多标签场景的兜底）。
   *
   * @param target - 已校验的 target
   * @returns 要排除的 target id 列表（通常 0 或 1 条）
   */
  private async remoteBuiltinBrowserTargetIds(target: CdpTarget): Promise<string[]> {
    let pages: readonly CdpPage[]
    try {
      pages = await listPages(target.port, 2000, target.ip)
    } catch {
      return []
    }
    const candidates = orderShellPagesFirst(pages).slice(0, BUILTIN_PROBE_MAX_PAGES)
    const expression = buildBuiltinTargetIdProbeExpression()
    for (const page of candidates) {
      let session: CdpSession
      try {
        session = await connectSession(target.port, {
          ip: target.ip,
          pageId: page.id,
          connectTimeoutMs: BUILTIN_PROBE_CONNECT_TIMEOUT_MS,
        })
      } catch {
        continue
      }
      try {
        const probed = readProbedBuiltinTargetId(await session.evaluate(expression, BUILTIN_PROBE_TIMEOUT_MS))
        if (probed.targetId !== null) return [probed.targetId]
      } catch {
        // 辅助判据：探针失败不改变主调用结果。
      } finally {
        session.close()
      }
    }
    return []
  }

  /**
   * 缺省选页要排除的内置浏览器 target id（**本地记录 ∪ 目标实例自报**）。
   *
   * - 本地记录：目标就是本进程时能读到，零额外开销；
   * - 目标自报：目标是别的实例时唯一可行的来源（见 {@link remoteBuiltinBrowserTargetIds}）。
   *
   * ⚠️ 只在**缺省选页**时调用：显式点名（`pageId` / `pageTitleIncludes` / `pageUrlIncludes`）
   * 的语义是「我就要这一页」，不许排除（要操作内置浏览器页的人正是靠它点名）。
   *
   * 自报只对**实测是 Corum 桌面端**的目标做（{@link endpointKindOf}）：内置浏览器是壳能力，
   * 普通 Chrome / 别的 Electron 应用压根没有，逐页探只会白花连接（普通浏览器多标签时尤其贵）。
   *
   * @param target - 已校验的 target
   * @returns 去重后的排除集
   */
  private async defaultExcludedPageIds(target: CdpTarget): Promise<string[]> {
    const ids = new Set(readBuiltinBrowserTargetIds())
    if (await this.endpointKindOf(target) === 'corum') {
      for (const id of await this.remoteBuiltinBrowserTargetIds(target)) ids.add(id)
    }
    return [...ids]
  }

  /**
   * 视口判据档位**开关**（诊断/测试用，默认恒 `false`）。
   *
   * 正常运行时档位只来自 `endpointKindOf` 的**现场实测**，没有第二条来源。本方法
   * 存在的唯一目的是让 `runScriptRemote` 能被单测驱动（测试用 `Object.create` 绕过
   * 构造函数，探不了真实端口）—— 测试用 `vi.spyOn` 打开它即可走 Corum 严格档。
   *
   * ⚠️ 它**不能**用来绕过「普通端点不 fail-closed、不 reload」：只有显式打开时才生效，
   * 默认路径永远以现场实测为准。
   *
   * @returns 是否强制使用 corum 严格档
   */
  protected forceCorumViewportPolicy(): boolean {
    return false
  }

  /**
   * 探测某个目标是否可达（只连 `/json/version`，不建 WebSocket）。
   * @param input - `{ targetId }`
   * @returns 可达性与身份
   */
  @Remote('probeTarget')
  async probeTargetRemote(input: Record<string, unknown> | undefined): Promise<{
    targetId: string
    reachable: boolean
    pages: readonly { id: string; url: string }[]
    error?: string
  }> {
    const targetId = typeof input?.targetId === 'string' ? input.targetId : ''
    const target = this.requireTarget(targetId)
    try {
      const pages = await listPages(target.port, 2000, target.ip)
      return { targetId, reachable: true, pages: pages.map(p => ({ id: p.id, url: p.safeUrl })) }
    } catch (error: unknown) {
      return {
        targetId,
        reachable: false,
        pages: [],
        error: error instanceof CdpError ? error.message : String(error),
      }
    }
  }

  /**
   * 在目标实例的页面里执行一段 JS。
   *
   * 这是本服务的核心能力：目标实例**零安装** —— 不需要在它上面装任何插件，
   * 也不需要拿它的 token（页面自带）。
   *
   * @param input - `{ targetId, expression, timeoutMs? }`
   * @returns 求值结果 + 目标身份
   */
  @Remote('evaluate')
  async evaluateRemote(input: Record<string, unknown> | undefined): Promise<EvaluateOutput> {
    const targetId = typeof input?.targetId === 'string' ? input.targetId : ''
    const expression = typeof input?.expression === 'string' ? input.expression : ''
    const timeoutMs = typeof input?.timeoutMs === 'number' ? input.timeoutMs : 15000
    // 显式选页（内置浏览器面板）：给了就走点名，不参与「默认排除内置页」那条判据。
    const pageId = typeof input?.pageId === 'string' ? input.pageId : undefined
    const pageTitleIncludes = typeof input?.pageTitleIncludes === 'string' ? input.pageTitleIncludes : undefined
    if (expression.trim() === '') {
      return { ok: false, error: { code: 'cdp-router/empty-expression', message: 'expression 不能为空' }, pageUrl: null, identity: null }
    }
    let target: CdpTarget
    try {
      target = this.requireTarget(targetId)
    } catch (error: unknown) {
      return {
        ok: false,
        error: { code: 'cdp-router/unknown-target', message: error instanceof Error ? error.message : String(error) },
        pageUrl: null,
        identity: null,
      }
    }
    let session
    try {
      // 缺省选页才排除内置浏览器页（本地记录 ∪ 目标实例自报）；显式点名时不排除。
      const excludePageIds = pageId === undefined && pageTitleIncludes === undefined
        ? await this.defaultExcludedPageIds(target)
        : undefined
      session = await connectSession(target.port, {
        ip: target.ip,
        ...(pageId !== undefined ? { pageId } : {}),
        ...(pageTitleIncludes !== undefined ? { pageTitleIncludes } : {}),
        ...(excludePageIds !== undefined && excludePageIds.length > 0 ? { excludePageIds } : {}),
      })
    } catch (error: unknown) {
      return {
        ok: false,
        error: {
          code: error instanceof CdpError ? error.code : 'cdp-router/connect-failed',
          message: error instanceof Error ? error.message : String(error),
        },
        pageUrl: null,
        identity: null,
      }
    }
    try {
      const identity = await readRemoteIdentity(session)
      const value = await session.evaluate(expression, timeoutMs)
      return { ok: true, value, pageUrl: session.pageUrl, identity }
    } catch (error: unknown) {
      return {
        ok: false,
        error: {
          code: error instanceof CdpError ? error.code : 'cdp-router/evaluate-failed',
          message: error instanceof Error ? error.message : String(error),
        },
        pageUrl: session.pageUrl,
        identity: null,
      }
    } finally {
      session.close()
    }
  }

  /**
   * 调目标实例的 host RPC（经页面内 fetch，自带鉴权）。
   *
   * @param input - `{ targetId, namespace, method, shape?, payload?, timeoutMs? }`
   * @returns RPC 结果
   */
  @Remote('callRpc')
  async callRpcRemote(input: Record<string, unknown> | undefined): Promise<CallRpcOutput> {
    const targetId = typeof input?.targetId === 'string' ? input.targetId : ''
    const namespace = typeof input?.namespace === 'string' ? input.namespace : ''
    const method = typeof input?.method === 'string' ? input.method : ''
    if (namespace === '' || method === '') {
      return { targetId, ok: false, httpStatus: 0, error: { code: 'cdp-router/bad-args', message: 'namespace 与 method 必填' } }
    }
    const shape = (input?.shape ?? { kind: 'none' }) as RpcShape
    const payload = (input?.payload ?? {}) as Record<string, unknown>
    const timeoutMs = typeof input?.timeoutMs === 'number' ? input.timeoutMs : 20000
    // 显式选页（内置浏览器面板）：给了就走点名，不参与「默认排除内置页」那条判据。
    const pageId = typeof input?.pageId === 'string' ? input.pageId : undefined
    const pageTitleIncludes = typeof input?.pageTitleIncludes === 'string' ? input.pageTitleIncludes : undefined

    let target: CdpTarget
    try {
      target = this.requireTarget(targetId)
    } catch (error: unknown) {
      return {
        targetId,
        ok: false,
        httpStatus: 0,
        error: { code: 'cdp-router/unknown-target', message: error instanceof Error ? error.message : String(error) },
      }
    }
    let session
    try {
      // 缺省选页才排除内置浏览器页（本地记录 ∪ 目标实例自报）；显式点名时不排除。
      const excludePageIds = pageId === undefined && pageTitleIncludes === undefined
        ? await this.defaultExcludedPageIds(target)
        : undefined
      session = await connectSession(target.port, {
        ip: target.ip,
        ...(pageId !== undefined ? { pageId } : {}),
        ...(pageTitleIncludes !== undefined ? { pageTitleIncludes } : {}),
        ...(excludePageIds !== undefined && excludePageIds.length > 0 ? { excludePageIds } : {}),
      })
    } catch (error: unknown) {
      return {
        targetId,
        ok: false,
        httpStatus: 0,
        error: {
          code: error instanceof CdpError ? error.code : 'cdp-router/connect-failed',
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
    try {
      const result = await callRpcOnSession(session, namespace, method, wrapArgs(shape, payload), timeoutMs)
      return { targetId, ...result }
    } finally {
      session.close()
    }
  }

  // ── 内置浏览器（壳能力）经 CDP 驱动 ───────────────────────────────────────
  //
  // ## 为什么走「主页面 + window.corumDesktop 桥」而不是新协议
  //
  // 内置浏览器是**目标实例的壳能力**（主进程 WebContentsView），跨实例驱动它只有一条
  // 现成的路：在目标实例**主页面**里执行 JS 调 `window.corumDesktop.*`。这样天然支持
  // 「驱动别的实例」（与本插件的 targetId 模型一致），不需要动 host↔main 的 bridge
  // 协议，也不需要新的领域事件。
  //
  // ## 两条硬纪律
  //
  // 1. **绝不在内置浏览器页里执行**：那页**没有 preload**（主进程刻意不挂），所以没有
  //    `corumDesktop` 桥 —— 在那里执行只会拿到「目标不是 Corum 桌面实例」这种假错误。
  //    故这里一律走**缺省选页**（`connectSession` 的默认分支已经排除内置浏览器 target），
  //    显式点名（pageId/pageTitleIncludes/pageUrlIncludes）在本组方法里**不接受**。
  // 2. **不抛、fail loud**：连接/求值失败都转成可读 error；每次调用都有超时，不会挂死。

  /**
   * 连上目标实例的**壳页面**（主页面优先，**绝不在内置浏览器页里执行动作**）并求值一段表达式。
   *
   * ## 为什么不能只靠 `connectSession` 的缺省选页
   *
   * 缺省选页排除内置浏览器 target 的依据是**本进程**的 `$CORUM_HOME/run/builtin-browser.json`
   * —— 目标实例是**别的**实例时，它的记录在**它的** home 里，本地读不到，排除集就是空的，
   * `/json/list` 顺序又不保证 ⇒ 可能连到目标的内置浏览器页。那页**没有 preload**，
   * 在里面执行只会得到一句假错误（「目标不是 Corum 桌面实例」）。
   *
   * 故这里自己排序 + 逐页验桥：
   * 1. 候选 = 全部 page target，剔除本地记录里的内置浏览器 target（读得到就排掉）；
   * 2. 主页面（非 `?floating=`）优先，浮窗兜底（保持 `/json/list` 原序）；
   * 3. 逐页求值：**页面自报没有 `window.corumDesktop` 桥就换下一页**（动作表达式自己会先探桥，
   *    所以「没桥的页」上**不会**执行任何动作 —— 内置浏览器页正是这种）；
   * 4. 全部候选都没桥 ⇒ 把最后那个 `{ hasBridge: false }` 原样交回调用方，由它给出
   *    「目标不是 Corum 桌面实例」这一句；连接/求值**失败**则立刻 fail loud（不重试，
   *    避免把一次有副作用的动作在另一页上重复执行）。
   *
   * @param input - `{ targetId, expression, timeoutMs? }`
   * @returns `{ ok, value?, pageId? }` 或 `{ ok:false, error:{code,message} }`
   */
  private async evaluateOnMainPage(input: {
    readonly targetId: string
    readonly expression: string
    readonly timeoutMs?: number
  }): Promise<{
    readonly ok: boolean
    readonly value?: unknown
    /** 本次实际执行所在的页面 id（诊断用）。 */
    readonly pageId?: string
    readonly error?: { readonly code: string; readonly message: string }
  }> {
    const timeoutMs = typeof input.timeoutMs === 'number' ? input.timeoutMs : 10000
    let target: CdpTarget
    try {
      target = this.requireTarget(input.targetId)
    } catch (error: unknown) {
      return {
        ok: false,
        error: { code: 'cdp-router/unknown-target', message: error instanceof Error ? error.message : String(error) },
      }
    }
    let pages: readonly CdpPage[]
    try {
      pages = await listPages(target.port, 2000, target.ip)
    } catch (error: unknown) {
      return {
        ok: false,
        error: {
          code: error instanceof CdpError ? error.code : 'cdp-router/list-failed',
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
    if (pages.length === 0) {
      return {
        ok: false,
        error: {
          code: 'cdp/no-page',
          message: `:${target.port} 上没有可附加的页面 target（type=page 且带 webSocketDebuggerUrl）`,
        },
      }
    }
    // 本地记录读得到就排掉（同一台机器同一个 home 的常见形态）；读不到不猜 —— 靠下面的验桥兜底。
    const excluded = excludeBuiltinBrowserPages(pages, readBuiltinBrowserTargetIds())
    // 全被排除时回落全集（与 connectSession 的缺省口径一致：宁可验桥失败，也不报「找不到页面」）。
    const candidates = orderShellPagesFirst(excluded.length > 0 ? excluded : pages)

    let lastNoBridge: unknown
    let lastConnectError: { code: string; message: string } | null = null
    for (const page of candidates) {
      let session: CdpSession
      try {
        // 显式点名这一页（按 id）：选页判据已经由上面的排序做完，不再走缺省分支。
        session = await connectSession(target.port, { ip: target.ip, pageId: page.id })
      } catch (error: unknown) {
        // 页面在 list 与 connect 之间消失了：换下一个候选（此时还没有任何动作被执行）。
        lastConnectError = {
          code: error instanceof CdpError ? error.code : 'cdp-router/connect-failed',
          message: error instanceof Error ? error.message : String(error),
        }
        continue
      }
      try {
        const value = await session.evaluate(input.expression, timeoutMs)
        if (isNoBridgeValue(value)) {
          // 这页不是壳页面（内置浏览器页就是这种）：换下一个候选，不算失败。
          lastNoBridge = value
          continue
        }
        return { ok: true, value, pageId: page.id }
      } catch (error: unknown) {
        // 求值失败 = fail loud，不换页重试（动作可能有副作用，重复执行比报错更糟）。
        return {
          ok: false,
          pageId: page.id,
          error: {
            code: error instanceof CdpError ? error.code : 'cdp-router/evaluate-failed',
            message: error instanceof Error ? error.message : String(error),
          },
        }
      } finally {
        session.close()
      }
    }
    if (lastNoBridge !== undefined) {
      // 所有候选页都没有桥：把最后那个 `{ hasBridge:false }` 交回去，由调用方统一措辞。
      return { ok: true, value: lastNoBridge }
    }
    return {
      ok: false,
      error: lastConnectError ?? { code: 'cdp-router/connect-failed', message: '没有可用的页面 target' },
    }
  }

  /**
   * 在目标实例主页面里**探测桥**并调一个方法。
   *
   * 页内表达式统一返回 `{ hasBridge, hasMethod, result }`：
   * - `hasBridge === false` ⇒ 目标不是 Corum 桌面实例（或页面没挂 preload）；
   * - `hasMethod === false` ⇒ 是桌面实例，但壳版本太旧、没有这个桥方法；
   * - `result.ok === false` ⇒ 壳拒绝了这次动作（`result.error` 是主进程白名单/状态给的原话）。
   *
   * 三者必须分开：调用方（与用户）要能分清「目标没这个能力」与「壳不让我做这件事」。
   *
   * @param input - `{ targetId, method, args?, timeoutMs? }`
   * @returns 探测/调用结果
   */
  private async callBuiltinBridge(input: {
    readonly targetId: string
    readonly method: 'builtinBrowserState' | 'navigateBuiltinBrowser' | 'closeBuiltinBrowser'
    readonly args?: readonly unknown[]
    readonly timeoutMs?: number
  }): Promise<{
    readonly ok: boolean
    /** 壳桥返回的对象（`{ ok, error?, state? }`）。 */
    readonly result?: unknown
    readonly error?: { readonly code: string; readonly message: string }
  }> {
    const expression = buildBuiltinBridgeExpression(input.method, input.args ?? [])
    const out = await this.evaluateOnMainPage({
      targetId: input.targetId,
      expression,
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    })
    if (!out.ok) return out
    const value = out.value
    if (value === null || typeof value !== 'object') {
      return {
        ok: false,
        error: {
          code: 'cdp-router/bad-bridge-result',
          message: `页内桥调用返回的不是对象：${String(value).slice(0, 120)}`,
        },
      }
    }
    const r = value as Record<string, unknown>
    if (r.hasBridge !== true) {
      return {
        ok: false,
        error: { code: 'cdp-router/not-corum-desktop', message: NOT_CORUM_DESKTOP_MESSAGE },
      }
    }
    if (r.hasMethod !== true) {
      return {
        ok: false,
        error: {
          code: 'cdp-router/bridge-method-missing',
          message: `目标实例的壳没有 ${input.method} 桥方法（版本过旧？需要带内置浏览器状态查询的桌面壳）`,
        },
      }
    }
    return { ok: true, result: r.result }
  }

  /**
   * 在目标实例主页面里**拉起内置浏览器面板**并等它真正打开。
   *
   * 两步：① 发 `corum:open-builtin-browser` 信号（编辑器区点亮 → `BrowserPanel` 挂载 →
   * 面板自己 open + 上报 bounds）；② **轮询** `builtinBrowserState()` 直到 `state` 出现。
   * 面板挂载是异步的，不轮询就会「信号发出去了但 view 还没建」就返回假成功。
   *
   * 超时（默认 5s）= fail loud：给出「编辑器区没接住信号」这一类可读原因，而不是
   * 无限等（面板可能根本没装配 / 区域被拖成了浮窗）。
   *
   * 初始地址**不在这里**处理：面板挂载后由调用方走 `builtinBrowserNavigateRemote`
   * （同样过主进程白名单，被拒原因原样返回）。
   *
   * @param input - `{ targetId, timeoutMs? }`
   * @returns 打开结果（含内置页的 CDP target id / url / title）
   */
  async openBuiltinBrowserRemote(input: Record<string, unknown> | undefined): Promise<OpenBuiltinBrowserOutput> {
    const targetId = typeof input?.targetId === 'string' ? input.targetId : ''
    const budgetMs = typeof input?.timeoutMs === 'number' && input.timeoutMs > 0
      ? input.timeoutMs
      : BUILTIN_BROWSER_OPEN_TIMEOUT_MS
    const failure = (code: string, message: string): OpenBuiltinBrowserOutput =>
      ({ ok: false, targetId, builtinTargetId: null, url: null, title: null, error: { code, message } })

    // ① 发信号（同时探桥：目标不是 Corum 桌面实例就在这里 fail loud）。
    const requestId = `cdp-router-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const dispatched = await this.evaluateOnMainPage({
      targetId,
      expression: buildOpenBuiltinBrowserExpression(requestId),
      timeoutMs: BUILTIN_BRIDGE_CALL_TIMEOUT_MS,
    })
    if (!dispatched.ok) {
      return failure(dispatched.error?.code ?? 'cdp-router/evaluate-failed', dispatched.error?.message ?? '发信号失败')
    }
    const raw = dispatched.value
    if (raw === null || typeof raw !== 'object') {
      return failure('cdp-router/bad-bridge-result', `页内返回的不是对象：${String(raw).slice(0, 120)}`)
    }
    const probe = raw as Record<string, unknown>
    if (probe.hasBridge !== true) return failure('cdp-router/not-corum-desktop', NOT_CORUM_DESKTOP_MESSAGE)
    if (probe.hasMethod !== true) {
      return failure(
        'cdp-router/bridge-method-missing',
        '目标实例的壳没有 builtinBrowserState 桥方法（版本过旧？需要带内置浏览器状态查询的桌面壳）',
      )
    }
    if (probe.dispatched !== true) {
      return failure('cdp-router/dispatch-failed', `发「打开内置浏览器面板」信号失败：${String(probe.error ?? '未知原因')}`)
    }

    // ② 轮询直到 state 出现（面板挂载是异步的）。
    const deadline = Date.now() + budgetMs
    let lastError: string | null = null
    for (;;) {
      const state = await this.callBuiltinBridge({
        targetId,
        method: 'builtinBrowserState',
        timeoutMs: BUILTIN_BRIDGE_CALL_TIMEOUT_MS,
      })
      if (!state.ok) {
        return failure(state.error?.code ?? 'cdp-router/evaluate-failed', state.error?.message ?? '状态查询失败')
      }
      const bridgeState = readBridgeState(state.result)
      if (bridgeState !== null) {
        return {
          ok: true,
          targetId,
          builtinTargetId: bridgeState.targetId,
          url: bridgeState.url,
          title: bridgeState.title,
        }
      }
      const err = readBridgeError(state.result)
      if (err !== null) lastError = err
      if (Date.now() >= deadline) {
        return failure(
          'cdp-router/open-timeout',
          `内置浏览器面板在 ${budgetMs}ms 内没有挂载（信号已发出，但编辑器区没接住：`
          + `面板可能未装配，或编辑器区被拖成了浮窗）`
          + (lastError === null ? '' : `；壳最后一次报错：${lastError}`),
        )
      }
      await new Promise<void>(resolve => { setTimeout(resolve, BUILTIN_BROWSER_POLL_INTERVAL_MS) })
    }
  }

  /**
   * 查目标实例内置浏览器的当前状态（**只读**）。
   *
   * 未打开 = `{ ok: true, open: false }`（不是错误）：「没开」与「查失败」必须是两种答案。
   *
   * @param input - `{ targetId }`
   * @returns 状态
   */
  async builtinBrowserStateRemote(input: Record<string, unknown> | undefined): Promise<BuiltinBrowserStateOutput> {
    const targetId = typeof input?.targetId === 'string' ? input.targetId : ''
    const out = await this.callBuiltinBridge({
      targetId,
      method: 'builtinBrowserState',
      timeoutMs: BUILTIN_BRIDGE_CALL_TIMEOUT_MS,
    })
    if (!out.ok) {
      return { ok: false, targetId, open: false, error: out.error ?? { code: 'cdp-router/evaluate-failed', message: '状态查询失败' } }
    }
    const err = readBridgeError(out.result)
    if (err !== null) {
      return { ok: false, targetId, open: false, error: { code: 'cdp-router/bridge-rejected', message: err } }
    }
    const state = readBridgeState(out.result)
    if (state === null) return { ok: true, targetId, open: false }
    return {
      ok: true,
      targetId,
      open: true,
      builtinTargetId: state.targetId,
      url: state.url,
      title: state.title,
      canGoBack: state.canGoBack,
      canGoForward: state.canGoForward,
    }
  }

  /**
   * 让目标实例的内置浏览器导航到给定地址（白名单在**主进程**，这里只转发）。
   *
   * 失败原因原样返回（如「内置浏览器只允许 http/https 地址」「不允许访问本机回环」）——
   * 不改写、不吞，调用方据此同时知道「是壳拒的」与「为什么拒」。
   *
   * @param input - `{ targetId, url }`
   * @returns 导航结果
   */
  async builtinBrowserNavigateRemote(input: Record<string, unknown> | undefined): Promise<BuiltinBrowserActionOutput> {
    const targetId = typeof input?.targetId === 'string' ? input.targetId : ''
    const url = typeof input?.url === 'string' ? input.url.trim() : ''
    if (url === '') {
      return { ok: false, targetId, error: { code: 'cdp-router/bad-args', message: 'url 不能为空' } }
    }
    const out = await this.callBuiltinBridge({
      targetId,
      method: 'navigateBuiltinBrowser',
      args: [url],
      timeoutMs: BUILTIN_BROWSER_NAVIGATE_TIMEOUT_MS,
    })
    if (!out.ok) {
      return { ok: false, targetId, error: out.error ?? { code: 'cdp-router/evaluate-failed', message: '导航失败' } }
    }
    const err = readBridgeError(out.result)
    if (err !== null) return { ok: false, targetId, error: { code: 'cdp-router/bridge-rejected', message: err } }
    const state = readBridgeState(out.result)
    return { ok: true, targetId, url: state?.url ?? null, title: state?.title ?? null }
  }

  /**
   * 关掉目标实例的内置浏览器（主进程摘视图 + 删 run 记录；幂等）。
   *
   * @param input - `{ targetId }`
   * @returns 关闭结果
   */
  async builtinBrowserCloseRemote(input: Record<string, unknown> | undefined): Promise<BuiltinBrowserActionOutput> {
    const targetId = typeof input?.targetId === 'string' ? input.targetId : ''
    const out = await this.callBuiltinBridge({
      targetId,
      method: 'closeBuiltinBrowser',
      timeoutMs: BUILTIN_BRIDGE_CALL_TIMEOUT_MS,
    })
    if (!out.ok) {
      return { ok: false, targetId, error: out.error ?? { code: 'cdp-router/evaluate-failed', message: '关闭失败' } }
    }
    const err = readBridgeError(out.result)
    if (err !== null) return { ok: false, targetId, error: { code: 'cdp-router/bridge-rejected', message: err } }
    return { ok: true, targetId, url: null, title: null }
  }

  /**
   * 列目标实例端口上的**全部页面 target**（含内置浏览器页）。
   *
   * 与 `probeTarget` 同一份探测，但把 `title` 一并带上：内置浏览器页与主界面同端口、
   * URL 形态可能都是 http，**只有 title 能把它们区分开**。
   *
   * @param input - `{ targetId }`
   * @returns 页面列表（不可达时 `reachable:false` + `error`，不抛）
   */
  async listPagesRemote(input: Record<string, unknown> | undefined): Promise<ListPagesOutput> {
    const targetId = typeof input?.targetId === 'string' ? input.targetId : ''
    let target: CdpTarget
    try {
      target = this.requireTarget(targetId)
    } catch (error: unknown) {
      return {
        ok: false,
        targetId,
        reachable: false,
        pages: [],
        error: error instanceof Error ? error.message : String(error),
      }
    }
    try {
      const pages = await listPages(target.port, 2000, target.ip)
      return {
        ok: true,
        targetId,
        reachable: true,
        pages: pages.map(p => ({ id: p.id, url: p.safeUrl, title: p.title })),
      }
    } catch (error: unknown) {
      return {
        ok: false,
        targetId,
        reachable: false,
        pages: [],
        error: error instanceof CdpError ? error.message : String(error),
      }
    }
  }

  /**
   * **长会话脚本执行**：一次 connectSession 顺序执行全部 steps，返回每步结果 +
   * console/网络证据 + 截图 + 目标身份。
   *
   * 这是自测中心的核心入口：每条用例的 CDP 脚本经本路由执行。步骤语义照搬
   * ui-verify.mjs（runStep/runAssertion，319–469 行）—— 已验证的成熟实现。
   *
   * ## failFast 语义
   *
   * 默认 `failFast: true`：某步失败时**标记该步 fail 后停止剩余步骤**，但仍收集
   * 到该步为止的证据。设 `false` 时继续执行后续步骤（用于「收集尽可能多证据」的场景）。
   * 未知 action 始终报 `run-script/unknown-action` 并标记该步 fail。
   *
   * **单步放行（T7）**：`failFast: true` 下仍可用该步自己的 `nonBlocking: true` 让
   * **这一步**失败不中断后续（典型：截图/证据步失败后还要跑断言）。它只放行本步、
   * 不改全局 —— 该步仍 `ok: false`、顶层仍 `ok: false`。
   *
   * ## 证据窗口（T3）
   *
   * `Runtime.enable` / `Log.enable` 会**回放**目标页的历史 console。本方法在 enable
   * 之后立刻打屏障（`evidence.markStart()`），屏障前的条目只计 `console.preExisting`，
   * 屏障后的才算本次的 `count`/`errors`。不用 `Log.clear`（那会清掉目标实例真实的
   * 日志缓冲，副作用外泄）。
   *
   * ## assert 变体（与 ui-verify 一致）
   *
   * - `exists: true/false` → 选择器是否存在
   * - `count: N` → 选择器匹配数
   * - `textContains: '...'` → innerText 是否包含
   * - `textEquals: '...'` → innerText trim 后是否相等
   * - `style: { prop: value }` → getComputedStyle 对比
   * - `js: 'expression'` + `expect?: value` → 执行 JS，与 expect 比对（无 expect 时判 truthy）
   *
   * ## 条件步（`when`，只给真实输入步 click/key/hover/contextmenu/drag）
   *
   * 每步执行**前**在目标页求值 `when`（`awaitPromise` + 真值归一）：
   * truthy 才派发原真实 Input；falsy 直接 `ok: true` + `{skipped:true,reason:'when-false'}`
   * 证据（**不发任何 Input**）；表达式抛错/超时本步 `ok: false`。
   * assert/eval/type/... 上写 `when` 一律报 `run-script/when-unsupported`。
   *
   * @param input - `{ targetId, pageUrlIncludes?, steps, timeoutMs?, failFast? }`
   * @returns 每步结果 + 证据 + 截图
   */
  @Remote('runScript')
  async runScriptRemote(input: Record<string, unknown> | undefined): Promise<RunScriptOutput> {
    const start = Date.now()
    const targetId = typeof input?.targetId === 'string' ? input.targetId : ''
    const pageUrlIncludes = typeof input?.pageUrlIncludes === 'string' ? input.pageUrlIncludes : undefined
    // 显式选页（内置浏览器面板）：给了就走点名，不参与「默认排除内置页」那条判据。
    const pageId = typeof input?.pageId === 'string' ? input.pageId : undefined
    const pageTitleIncludes = typeof input?.pageTitleIncludes === 'string' ? input.pageTitleIncludes : undefined
    const steps = Array.isArray(input?.steps) ? input!.steps as readonly ScriptStep[] : []
    const timeoutMs = typeof input?.timeoutMs === 'number' ? input.timeoutMs : 60000
    const failFast = input?.failFast !== false // 默认 true

    // targetId 空拒
    if (targetId === '') {
      return {
        ok: false,
        targetId: '',
        pageUrl: null,
        results: [],
        console: { count: 0, errors: [], preExisting: 0, windowStartMs: null },
        network: { count: 0, failed: [] },
        screenshots: [],
        identity: null,
        durationMs: Date.now() - start,
        error: { code: 'run-script/empty-target', message: 'targetId 不能为空' },
      }
    }

    let target: CdpTarget
    try {
      target = this.requireTarget(targetId)
    } catch (error: unknown) {
      return {
        ok: false,
        targetId,
        pageUrl: null,
        results: [],
        console: { count: 0, errors: [], preExisting: 0, windowStartMs: null },
        network: { count: 0, failed: [] },
        screenshots: [],
        identity: null,
        durationMs: Date.now() - start,
        error: { code: 'cdp-router/unknown-target', message: error instanceof Error ? error.message : String(error) },
      }
    }

    let session: CdpSession
    try {
      // 缺省选页才排除内置浏览器页（本地记录 ∪ 目标实例自报）；显式点名时不排除。
      const explicit = pageUrlIncludes !== undefined || pageId !== undefined || pageTitleIncludes !== undefined
      const excludePageIds = explicit ? undefined : await this.defaultExcludedPageIds(target)
      session = await connectSession(target.port, {
        ip: target.ip,
        ...(pageUrlIncludes !== undefined ? { pageUrlIncludes } : {}),
        ...(pageId !== undefined ? { pageId } : {}),
        ...(pageTitleIncludes !== undefined ? { pageTitleIncludes } : {}),
        ...(excludePageIds !== undefined && excludePageIds.length > 0 ? { excludePageIds } : {}),
      })
    } catch (error: unknown) {
      return {
        ok: false,
        targetId,
        pageUrl: null,
        results: [],
        console: { count: 0, errors: [], preExisting: 0, windowStartMs: null },
        network: { count: 0, failed: [] },
        screenshots: [],
        identity: null,
        durationMs: Date.now() - start,
        error: {
          code: error instanceof CdpError ? error.code : 'cdp-router/connect-failed',
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }

    // enable 证据域（必须在任何操作之前，否则丢首批事件）
    try {
      await session.send('Runtime.enable', {})
      await session.send('Log.enable', {})
      await session.send('Network.enable', {})
      await session.send('Page.enable', {})
    } catch {
      // enable 失败不致命：某些目标可能不支持全部域，继续执行
    }
    // 屏障（T3）：enable 会回放目标页的历史 console —— 屏障之前的一律只计
    // `console.preExisting`，不进本次的 count/errors。刻意**不用** `Log.clear`：
    // 那会清掉目标实例真实的日志缓冲（副作用外泄到被观测端）。
    session.evidence.markStart()

    let identity: RunScriptOutput['identity'] = null
    try {
      identity = await readRemoteIdentity(session)
    } catch {
      // 身份读取失败不致命
    }

    // ── 开局视口预检 + 残留 override 自愈（2026-11-07 事故：305 张假视口截图）──
    //
    // 事故链路：A3 的 resize 留下的 override 没复原 ⇒ 从 A4 起每个案例测到的视口都是
    // emulated ⇒ 截图守卫全判失败 ⇒ 305 张截图「丢失」，而批次还继续往下跑。
    //
    // 这里在**任何步骤之前**复核一次：残留就 best-effort clear + 复测；清不掉就
    // fail-closed（具名 `cdp/viewport-not-restored`，一个步骤都不执行）—— 绝不允许
    // 继续 click/assert/screenshot 假装带路完成。测量不到（unmeasurable）不算残留，
    // 不拦截（无头/隐藏窗口量不到 outer），交给截图守卫按 unverified 处理。
    //
    // ## 2026-12：判据按端点类型分档，且普通端点**绝不自动重载用户页面**
    //
    // `inner === outer` 只是 Corum 桌面端（macOS 无框窗口）的实测事实。普通 Chrome 有
    // 标签栏/地址栏，`inner !== outer` 是**每一个正常网页**的常态 —— 拿它判「被覆盖」
    // 会把普通网页全部判成假视口，还会在开局先 `Page.reload` 把用户正在看的页面刷掉。
    // 所以：只有实测 `endpointKind === 'corum'` 才走严格档 + reload 兜底；其余端点一律
    // 通用档（判 `unmeasurable`、截图带 `-unverified`、不 fail-closed、不 reload）。
    const viewportPolicy = this.forceCorumViewportPolicy()
      ? 'corum'
      : viewportPolicyFor(await this.endpointKindOf(target))
    let viewportSelfHealed: boolean | undefined
    let startupRestore: { viewport: ViewportInfo; cleared: boolean; restored: boolean } | undefined
    let viewportReload: { reloaded: boolean; waitedMs: number } | undefined
    try {
      startupRestore = await ensureRealViewport(session, { policy: viewportPolicy })
      /**
       * 清不掉就先**重载页面**再复核一次（2026-11-07 rc3 实机）。
       *
       * 实测：一条 resize 用例把页面留在 1219x427 之后，同一轮后续每条用例都在开局
       * fail-closed —— 装置把「上一案留下的残留」判成「本案环境不可用」，一次全量 run
       * 被一条用例整死。`Page.reload()` 能把它拉回真实窗口（实测 1280x860），所以先救；
       * 救不回来才 fail-closed（判据仍是实测，不是 reload 的应答）。
       *
       * ⚠️ **只在 corum 端点上重载**（普通端点的判据不可用，reload 只会刷掉用户的页面）。
       */
      if (viewportPolicy === 'corum' && startupRestore !== undefined && !startupRestore.restored) {
        const reload = await reloadPageAndWait(session)
        const after = await ensureRealViewport(session, { policy: viewportPolicy })
        if (after.restored) {
          startupRestore = after
          viewportSelfHealed = true
        } else {
          startupRestore = after
          viewportReload = reload
        }
      }
    } catch {
      // 读不到视口不致命（等同 unmeasurable）：截图守卫会标注 unverified。
      startupRestore = undefined
    }
    if (startupRestore !== undefined && !startupRestore.restored) {
      const detail = `开局复核视口仍非真实（实测 ${describeViewport(startupRestore.viewport)}）`
        + (viewportReload === undefined
          ? ''
          : `；已尝试重载页面（${viewportReload.reloaded ? '已执行' : '未执行'}，耗时 ${viewportReload.waitedMs}ms）仍不真实`)
      // 复原尝试的结果要如实回传（CTS 证据读 clearError/viewportRestored）。
      const failOut: RunScriptOutput = {
        ok: false,
        targetId,
        // 已经建连：如实回传实际所在页（fail-closed 也要能回答「是在哪一页发现视口坏了」）
        pageUrl: session.pageUrl,
        results: [],
        console: session.evidence.summary().console,
        network: session.evidence.summary().network,
        screenshots: [],
        identity,
        viewport: startupRestore.viewport,
        viewportRestored: false,
        clearError: `${VIEWPORT_NOT_RESTORED}: ${detail}；`
          + 'Emulation.clearDeviceMetricsOverride 是该会话的 no-op（override 按 CDP 会话持有，'
          + '前一会话残留的层新会话清不掉），重载页面也没能拉回真实窗口，'
          + '需重启目标实例后再跑。',
        durationMs: Date.now() - start,
        error: {
          code: VIEWPORT_NOT_RESTORED,
          message: `${detail}；开局即视口不真实，本案例不执行任何步骤（fail-closed），`
            + '需重载该页面或重启目标实例。',
        },
      }
      session.close()
      return failOut
    }
    if (startupRestore !== undefined && startupRestore.cleared && startupRestore.restored) {
      // 只有**复核实测到真实几何**才算自愈成功；unmeasurable 只是「没证据说被覆盖」，
      // 不能写成 selfHealed（那是把「量不出来」冒充成「修好了」）。
      if (startupRestore.viewport.geometry === 'real') viewportSelfHealed = true
    }

    const results: StepResult[] = []
    const screenshots: { name: string; base64: string; size: number }[] = []
    let hadFailure = false
    // 2026-11-02 事故修复：resize（非 reset）会留下 Emulation override，用完必须 clear。
    // 「靠调用方自觉 reset」不可靠（clear 后视口也不一定立即恢复），所以作用域收在
    // runScript 自己手里：本次跑过非 reset 的 resize，finally 里强制 clear。
    //
    // T1 收紧：置位时机从「runStep 成功返回」提前到「**进入 set 之前**」。CDP 命令
    // 抛错不代表 override 没生效（命令可能已下发、只是应答丢了），所以只要试图 set
    // 过，finally 就必须尝试 clear。只有 reset **成功**才清标志。
    let overrideMaybe = false
    // 会话结束时的视口实测值（读失败则省略）。
    let viewport: ViewportInfo | undefined
    // finally 的复原结果（T1）：走过 override 才有值；clear 失败如实回传，不只用
    // console.error 说一下就算完。
    let viewportRestored: boolean | undefined
    let clearError: string | undefined

    try {
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i]!
        const label = step.label ?? `${step.action}#${i}`
        const stepStart = Date.now()

        // 整体超时检查（超时不受 nonBlocking 放行：预算已耗尽，继续跑只会再超时）
        if (Date.now() - start > timeoutMs) {
          results.push({
            index: i,
            action: step.action,
            label,
            ok: false,
            error: `整体超时（${timeoutMs}ms）`,
          })
          hadFailure = true
          if (failFast) break
          continue
        }

        const isSetResize = step.action === 'resize'
          && step.resize !== undefined
          && !('reset' in step.resize && step.resize.reset === true)
        const isResetResize = step.action === 'resize'
          && step.resize !== undefined
          && 'reset' in step.resize && step.resize.reset === true

        try {
          // set 之前就记「可能已覆盖」（见 overrideMaybe 的注释）。
          if (isSetResize) overrideMaybe = true
          const result = await runStep(session, step, i, screenshots, {
            overrideActive: overrideMaybe,
            policy: viewportPolicy,
          })
          // 只有 reset **成功**才清标志；失败（或抛错走到 catch）仍保持 true。
          if (isResetResize && result.ok) overrideMaybe = false
          const blocked = step.nonBlocking === true
          results.push(blocked && !result.ok ? { ...result, nonBlocking: true } : result)
          if (!result.ok) {
            hadFailure = true
            if (failFast && !blocked) break
          }
        } catch (error: unknown) {
          const errMsg = error instanceof CdpError
            ? `${error.code}: ${error.message}`
            : error instanceof Error ? error.message : String(error)
          const blocked = step.nonBlocking === true
          results.push({
            index: i,
            action: step.action,
            label,
            ok: false,
            error: errMsg,
            ...(blocked ? { nonBlocking: true } : {}),
          })
          hadFailure = true
          if (failFast && !blocked) break
        }

        // 避免单步卡死（0 超时保护：stepStart 只用于诊断，不实际限制）
        void stepStart
      }
    } finally {
      // 作用域收尾：先 clear override（只要**试过** set 就清），再**复核**是否真的复原
      // （2026-11-07：clear 的应答不代表复原 —— 见 cdp-client 里 resize/ensureRealViewport
      // 的实机注释），最后关会话。中途抛错也走到这里。
      /** 收尾复核实测到的视口（成功时直接当 viewport 用，省一次读取）。 */
      let restoredViewport: ViewportInfo | undefined
      if (overrideMaybe) {
        try {
          const outcome = await ensureRealViewport(session, { force: true, policy: viewportPolicy })
          restoredViewport = outcome.viewport
          if (outcome.restored) {
            overrideMaybe = false
            // **只有测量到真实几何**才声称`viewportRestored: true`。outer 量不出来
            //（无头/隐藏窗口）时判 unmeasurable —— 那是「没法证明」，不是「已复原」，
            // 如实留空（字段缺省 = 未验证），不伪写 true。
            if (outcome.viewport.geometry === 'real') viewportRestored = true
          } else {
            // clear 命令成功但视口仍是 emulated：如实报失败，不能写 viewportRestored=true。
            viewportRestored = false
            clearError = `${VIEWPORT_NOT_RESTORED}: clear 已下发但复核仍非真实`
              + `（实测 ${describeViewport(outcome.viewport)}）；`
              + 'override 按 CDP 会话持有，需重载该页面或重启目标实例。'
            console.error('[cdp-router] 视口未能复原：'
              + `实测 ${describeViewport(outcome.viewport)}`
              + '——目标实例后续截图不可作为真实窗口证据，需重载页面或重启该实例。')
          }
        } catch (clearErr: unknown) {
          viewportRestored = false
          clearError = clearErr instanceof Error ? clearErr.message : String(clearErr)
          // 仍然大声 log（人有可能会看日志），但**结果里也如实回传**（T1：不能只靠日志）。
          console.error('[cdp-router] Emulation.clearDeviceMetricsOverride 失败：'
            + '目标实例视口可能仍被覆盖，需重启该实例。'
            + `原因：${clearError}`)
        }
      }
      // 视口实测：读失败不致命（省略字段），但这正是「不能假装知道视口是什么」的降级。
      // clear 失败时 overrideActive 仍为 true ⇒ 视图判 emulated（不把残留覆盖说成真实）。
      if (restoredViewport !== undefined) {
        viewport = restoredViewport
      } else {
        try {
          viewport = await readViewport(session, { overrideActive: overrideMaybe, policy: viewportPolicy })
        } catch {
          // 省略 viewport 字段
        }
      }
      session.close()
    }

    const evSummary = session.evidence.summary()

    return {
      ok: !hadFailure,
      targetId,
      pageUrl: session.pageUrl,
      results,
      console: evSummary.console,
      network: evSummary.network,
      screenshots,
      identity,
      ...(viewport !== undefined ? { viewport } : {}),
      ...(viewportRestored !== undefined ? { viewportRestored } : {}),
      ...(clearError !== undefined ? { clearError } : {}),
      ...(viewportSelfHealed !== undefined ? { viewportSelfHealed } : {}),
      durationMs: Date.now() - start,
    }
  }

  /**
   * 往目标清单里加/改一条（写盘）。
   *
   * 校验**不在这层做宽松处理**：`writeConfig` 内部会 `validateConfig`，
   * 未知键 / 非法 ip / 非法 port / 重复 id / 重复 endpoint 一律抛
   * `cdp-targets/config-invalid`（fail loud）。主实例护栏也不在这里放行：
   * 端口 9222 且没写 `allowMain: true` 的条目**能写进去但会被标 disabled**
   * —— 用户能看到「为什么连不上」，而不是条目凭空消失。
   *
   * @param input - `{ target, autoDiscover? }`
   * @returns 写入后的清单
   */
  @Remote('upsertTarget')
  upsertTargetRemote(input: Record<string, unknown> | undefined): TargetListResult {
    const raw = input?.target
    if (raw === null || typeof raw !== 'object') {
      throw new Error('upsertTarget 需要 { target: { id, ip, port } }')
    }
    const configPath = resolveConfigPath()
    const { config } = readConfig(configPath)
    const incoming = raw as CdpTarget
    const idx = config.targets.findIndex(t => t.id === incoming.id)
    const nextTargets = idx === -1
      ? [...config.targets, incoming]
      : [...config.targets.slice(0, idx), incoming, ...config.targets.slice(idx + 1)]
    const next: CdpTargetsConfig = {
      version: CDP_TARGETS_VERSION,
      autoDiscover: typeof input?.autoDiscover === 'boolean' ? input.autoDiscover : config.autoDiscover,
      // 扫描间隔已搬到 settings 命名空间（见 scan-settings.ts），这里不再携带；
      // 写回配置时也不产生该键 —— 否则旧版读到未知键会作废整份配置。
      targets: nextTargets,
    }
    writeConfig(configPath, next)
    const { config: _c, ...rest } = this.loadTargets()
    return rest
  }

  /**
   * 从清单里移除一条。
   * @param input - `{ id }`
   * @returns 写入后的清单
   */
  @Remote('removeTarget')
  removeTargetRemote(input: Record<string, unknown> | undefined): TargetListResult {
    const id = typeof input?.id === 'string' ? input.id : ''
    if (id === '') throw new Error('removeTarget 需要 { id }')
    const configPath = resolveConfigPath()
    const { config } = readConfig(configPath)
    const next: CdpTargetsConfig = {
      version: CDP_TARGETS_VERSION,
      autoDiscover: config.autoDiscover,
      targets: config.targets.filter(t => t.id !== id),
    }
    writeConfig(configPath, next)
    const { config: _c, ...rest } = this.loadTargets()
    return rest
  }

  /**
   * **自动发现本机正在运行的 CDP 端点**（不写配置，只报告）。
   *
   * 为什么这个能力必须内建：「不同的人、不同的机器端口不同」，靠手写配置必然过时。
   * 发现走三条源：pid 记录（带 home/combo/role）→ `/json/version` 身份探测 →
   * CDP 读 `__DSH_BOOT__.release`（基座版本）。
   *
   * 它**只读不写**：发现的实例要不要进 `cdp-targets.json` 由调用方决定
   * （`upsertTarget`）。这样「发现」与「采纳」是两步，用户能先看清再决定。
   *
   * `scanPorts` **默认 true**：手起的 `chrome --remote-debugging-port=N` / 任意开了
   * 调试端口的 Electron 应用**没有 pid 记录**，只读 pid 记录就永远看不见它们
   * （2026-12 用户实测）。显式传 `false` 仍是合法模式（只读 pid，快很多）。
   *
   * @param input - `{ scanPorts?: boolean, maxScan?: number }`
   * @returns 发现的实例 + 诊断问题
   */
  @Remote('discoverTargets')
  async discoverTargetsRemote(input: Record<string, unknown> | undefined): Promise<DiscoverResult> {
    const scanPorts = input?.scanPorts !== false
    const maxScan = typeof input?.maxScan === 'number' ? input.maxScan : undefined
    // 与 `rescan` 走同一个 `runScan`（同一趟逻辑、同一份缓存）：否则「Agent 工具看到的
    // 现场」与「设置页看到的现场」迟早会漂成两种数字。
    if (maxScan !== undefined) {
      return await discover({ scanPorts, maxScan })
    }
    return await this.runScan(scanPorts)
  }

  /**
   * 把当前发现结果**整体采纳**进配置（按 id 合并，已有则更新）。
   *
   * 与 `discoverTargets` 分成两步的理由：发现是「看清现场」，采纳是「改变配置」。
   * 合并策略：同 id 覆盖、新 id 追加；**不删除**已有但这次没发现的（实例可能只是
   * 暂时没起来，自动删掉会让用户下次启动时丢目标）。
   *
   * ## 主实例护栏不因端点类型而削弱
   *
   * 发现出来的 `endpointKind`（chrome / electron / corum）**只用于 UI 展示与能力分档**，
   * 绝不参与护栏判定：`role === 'main'`（端口 9222，或 home 就是 `~/.corum`）时一律
   * 写 `allowMain: false` —— 也就是说，**采纳一个端口 9222 的普通 Chrome 也照样被
   * 护栏禁用**，必须用户手写 `allowMain: true` 才放行。类型信息不能当绕过护栏的后门。
   *
   * @param input - `{ scanPorts?, maxScan? }`
   * @returns 采纳后的清单
   */
  @Remote('adoptDiscovered')
  async adoptDiscoveredRemote(input: Record<string, unknown> | undefined): Promise<TargetListResult & { adopted: number }> {
    const scanPorts = input?.scanPorts !== false
    const result = await discover({ scanPorts })
    const configPath = resolveConfigPath()
    const { config } = readConfig(configPath)
    const merged = new Map(config.targets.map(t => [t.id, t]))
    let adopted = 0
    for (const found of result.targets) {
      const label = found.role === 'main' ? '主实例' : found.role === 'verify' ? '验证实例' : '实例'
      // 描述里只写**已知**的身份。`releaseVersion` 是 corum 特有字段（读目标页面的
      // `__DSH_BOOT__.release`），本地/开发构建读不到；此时写「基座版本未知」会把
      // 「我给不出这个信息」变成一句像故障的噪声，也会让同一批自动采纳的条目
      // 描述里混进 corum 专有词汇（通用调试端口根本不谈基座）。
      const version = found.releaseVersion === null ? '' : ` · 基座 ${found.releaseVersion}`
      merged.set(found.id, {
        id: found.id,
        ip: '127.0.0.1',
        port: found.port,
        readOnly: false,
        ...(found.role === 'main' ? { allowMain: false } : {}),
        description: `自动发现 · ${label}${version}${found.releaseCommit === null ? '' : `@${found.releaseCommit}`}`,
        discovered: {
          role: found.role,
          releaseVersion: found.releaseVersion,
          releaseCommit: found.releaseCommit,
          electronVersion: found.electronVersion,
          home: found.home,
          source: found.source,
          // 2026-12：端点类型与身份一并落盘，供 UI 分档与后续诊断。
          // ⚠️ 只是**观测快照**，运行时判据以现场实测为准（见 endpointKindOf）。
          endpointKind: found.endpointKind,
          appName: found.appName,
          browserVersion: found.browserVersion,
          headless: found.headless,
        },
      })
      adopted += 1
    }
    writeConfig(configPath, {
      version: CDP_TARGETS_VERSION,
      autoDiscover: config.autoDiscover,
      targets: [...merged.values()],
    })
    const { config: _c, ...rest } = this.loadTargets()
    return { ...rest, adopted }
  }

  /**
   * 写一份示例配置（只在文件不存在时写；已存在绝不覆盖）。
   * @returns 写入结果
   */
  @Remote('ensureSampleConfig')
  ensureSampleConfigRemote(_input: Record<string, unknown> | undefined): { created: boolean; configPath: string } {
    const configPath = resolveConfigPath()
    if (existsSync(configPath)) return { created: false, configPath }
    writeConfig(configPath, sampleConfig())
    return { created: true, configPath }
  }
}

// ── runScript 的步骤执行器 ─────────────────────────────────────────────────────
//
// 语义照搬 ui-verify.mjs 的 runStep（319–396 行）与 runAssertion（415–468 行）。
// 它是已验证的成熟实现，字段语义一致。

/** 步骤执行上下文（来自 runScript 的作用域状态）。 */
export interface StepContext {
  /**
   * 会话里**已知**设过 `Emulation.setDeviceMetricsOverride` 且尚未复原（T1）。
   * 置 true 时截图前无需测量即可判 `emulated` —— 比测量更可靠（override 生效中
   * inner/outer 可能恰好相等，测量会把它误判成真实窗口）。
   */
  readonly overrideActive?: boolean
  /**
   * 视口判据档位（缺省 `corum`，保持既有严格语义）。
   *
   * `generic`（普通 Chrome / 任意 Electron 应用）下 `inner !== outer` 是常态，
   * 不得据此判 emulated，也不得据此 fail-closed —— 截图照常产出但标 `-unverified`。
   */
  readonly policy?: ViewportPolicyKind
}

/**
 * 截图前的视口读取（**不抛**）：读不出返回 undefined。
 *
 * 为什么吞异常：校验装置自身故障不该吞掉证据。但调用方必须把 undefined 当作
 * 「未校验」而非「真实」—— 见 {@link describeScreenshotEvidence}。
 *
 * @param session - 已连上的会话
 * @param context - 步骤上下文（`overrideActive`）
 * @returns 视口，或 undefined（读不出）
 */
async function readViewportForEvidence(
  session: CdpSession,
  context: StepContext,
): Promise<ViewportInfo | undefined> {
  try {
    return await readViewport(session, {
      overrideActive: context.overrideActive === true,
      policy: context.policy ?? 'corum',
    })
  } catch {
    return undefined
  }
}

/**
 * 依视口判定生成**证据可信度自述**：截图名后缀 + observed 文本。
 *
 * 三态（T1）：
 * - `real` → 名字不加后缀，可作为真实窗口证据；
 * - `emulated` → `-emulated` 后缀（调用方已显式放行模拟视口）；
 * - `unmeasurable` / 读不出 → `-unverified` 后缀，**不可**作为真实窗口证据。
 *
 * @param name - 调用方给的截图名
 * @param vp - 视口（undefined = 读不出）
 * @param size - 截图字节数（诊断用）
 * @returns 最终名字 + observed 文本
 */
export function describeScreenshotEvidence(
  name: string,
  vp: ViewportInfo | undefined,
  size: number,
): { finalName: string; observed: string } {
  if (vp === undefined) {
    return {
      finalName: `${name}-unverified`,
      observed: `${size} bytes · 视口读取失败（未校验真实性；**不可作为真实窗口证据**）`,
    }
  }
  if (vp.geometry === 'emulated') {
    return {
      finalName: `${name}-emulated`,
      observed: `${size} bytes · 视口 ${vp.innerWidth}x${vp.innerHeight}（emulated，已显式放行）`,
    }
  }
  if (vp.geometry === 'unmeasurable') {
    return {
      finalName: `${name}-unverified`,
      observed: `${size} bytes · 视口不可测量（outer=${vp.outerWidth}x${vp.outerHeight}，无头/隐藏窗口；`
        + '**不可作为真实窗口证据**）',
    }
  }
  return {
    finalName: name,
    observed: `${size} bytes · 视口 ${vp.innerWidth}x${vp.innerHeight}`,
  }
}

/**
 * 接受 `when` 的 action 白名单。
 *
 * **只有真实输入步**（click/key/hover/contextmenu/drag）能带条件：判据步
 * （assert/eval/type/wait/resize/screenshot）一旦能被条件跳过，全绿报告就可能
 * 一条真实行为都没验证。
 */
const WHEN_ACTIONS: readonly string[] = ['click', 'key', 'hover', 'contextmenu', 'drag']

/** 已知 action 列表（只用于「when 写在不接受的 action 上」时的措辞，未知 action 另有报错）。 */
const KNOWN_ACTIONS: readonly string[] = [
  'click', 'type', 'key', 'wait', 'eval', 'resize', 'screenshot', 'assert',
  'hover', 'contextmenu', 'drag',
]

/**
 * 在目标页里求值一段 `when` 表达式，把结果**归一成严格布尔**。
 *
 * 两处归一都必须有：
 *  - **页内** `Boolean(await (expr))`：DOM 节点/数组/数字不能直接 `returnByValue`（节点会
 *    序列化失败），也顺手支持 `await` / Promise / 返回 Promise 的表达式；
 *  - **宿主侧** `Boolean(value)`：保底防御（换执行器/假会话时不依赖页内包装）。
 *
 * 抛错与超时**不在这里吞**：调用方（runStep）必须把它折成 `ok: false`，
 * 读不到前置条件时既不能假装跳过、也不能硬点下去。
 *
 * @param session - 已连上的会话
 * @param when - `when` 表达式原文
 * @returns 归一后的真值
 */
export async function evaluateWhen(session: CdpSession, when: string): Promise<boolean> {
  const value = await session.evaluate(`(async () => Boolean(await (${when})))()`)
  return Boolean(value)
}

/**
 * 把一点坐标格式化成 `x,y`（整数化，避免 0.30000000000000004 这类噪声进证据）。
 *
 * @param point - 视口坐标
 * @returns `x,y` 文本
 */
function formatPoint(point: Point): string {
  return `${Math.round(point.x * 100) / 100},${Math.round(point.y * 100) / 100}`
}

/**
 * 真实输入原语（hover / contextmenu / drag）的 observed 证据：目标几何 + 派发坐标。
 *
 * 为什么要写几何而不只写坐标：坐标是**派发出去**的，尺寸/位置是**读回来**的。
 * 只有坐标时，「元素只有 0 高、事件落在边缘」和「元素正常」在报告里长得一样。
 *
 * 不读元素文本/value 等敏感内容：证据需要的是「打到了哪个位置、多大」，不是页面里写了什么。
 *
 * @param result - 原语结果（可能没有坐标）
 * @returns observed 文本
 */
function describePointerEvidence(result: {
  readonly x?: number
  readonly y?: number
  readonly width?: number
  readonly height?: number
}): string {
  const at = result.x === undefined || result.y === undefined
    ? '坐标未回传'
    : formatPoint({ x: result.x, y: result.y })
  const size = result.width === undefined || result.height === undefined
    ? '尺寸未知'
    : `${Math.round(result.width)}x${Math.round(result.height)}`
  return `${at} · 元素 ${size}`
}

/**
 * 执行单个 step，返回结构化结果。
 *
 * 导出供测试直接驱动（假 CdpSession 驱动 steps）。
 *
 * ## 条件步（`when`，仅真实输入步 click/key/hover/contextmenu/drag）
 *
 * 见 {@link ScriptStep.when}：truthy 才派发原真实 Input；falsy 返回 `ok: true` +
 * `{ skipped: true, reason: 'when-false' }` 证据且**不发任何 Input**；求值抛错/超时
 * 本步 `ok: false`。
 *
 * @param session - 已连上的会话（证据域已 enable）
 * @param step - 步骤定义
 * @param index - 步骤序号（用于截图命名）
 * @param screenshots - 截图累积数组（screenshot 步骤往里推）
 * @param context - 视口上下文（`overrideActive`），缺省视为无 override
 * @returns 步骤结果
 */
export async function runStep(
  session: CdpSession,
  step: ScriptStep,
  index: number,
  screenshots: { name: string; base64: string; size: number }[],
  context: StepContext = {},
): Promise<StepResult> {
  const label = step.label ?? `${step.action}#${index}`

  if (step.when !== undefined) {
    // ① 只有真实输入步（WHEN_ACTIONS = click/key/hover/contextmenu/drag）接受 when；
    //    写错位置**报错**而不是忽略（忽略等于没写）。
    if (!WHEN_ACTIONS.includes(step.action) && KNOWN_ACTIONS.includes(step.action)) {
      return {
        index,
        action: step.action,
        label,
        ok: false,
        error: `run-script/when-unsupported: when 只允许真实输入步（click/key/hover/contextmenu/drag），${step.action} 不接受`
          + '（判据步必须实际执行，不能被条件跳过）',
      }
    }
    if (typeof step.when !== 'string' || step.when.trim() === '') {
      return { index, action: step.action, label, ok: false, error: 'run-script/when-empty: when 必须是非空表达式字符串' }
    }
    // ② 求值：抛错/超时 ⇒ fail closed（不是 skip）。
    let truthy: boolean
    try {
      truthy = await evaluateWhen(session, step.when)
    } catch (error: unknown) {
      const msg = error instanceof CdpError
        ? `${error.code}: ${error.message}`
        : error instanceof Error ? error.message : String(error)
      return {
        index,
        action: step.action,
        label,
        ok: false,
        error: `run-script/when-threw: when 求值失败（${msg}）—— 前置条件未知时既不跳过也不硬执行`,
      }
    }
    // ③ falsy ⇒ 跳过：ok:true（没失败），但证据里留 skip 标记，且不派发任何 Input。
    if (!truthy) {
      const skipped: StepSkipEvidence = { skipped: true, reason: 'when-false', when: step.when }
      return {
        index,
        action: step.action,
        label,
        ok: true,
        observed: JSON.stringify(skipped),
        skipped,
      }
    }
  }

  switch (step.action) {
    case 'wait': {
      const ms = typeof step.wait === 'number' ? step.wait : 0
      await new Promise<void>(r => setTimeout(r, ms))
      return { index, action: 'wait', label, ok: true }
    }

    case 'click': {
      const selector = step.selector ?? ''
      if (selector === '') {
        return { index, action: 'click', label, ok: false, error: 'click 需要 selector' }
      }
      const result = await click(session, selector, step.clickJs !== undefined ? { clickJs: step.clickJs } : {})
      return { index, action: 'click', label, ok: true, observed: result.x !== undefined ? `${result.x},${result.y}` : 'js' }
    }

    case 'hover': {
      const selector = step.selector ?? ''
      if (selector === '') {
        return { index, action: 'hover', label, ok: false, error: 'hover 需要 selector' }
      }
      const result = await hover(session, selector)
      return { index, action: 'hover', label, ok: true, observed: describePointerEvidence(result) }
    }

    case 'contextmenu': {
      const selector = step.selector ?? ''
      if (selector === '') {
        return { index, action: 'contextmenu', label, ok: false, error: 'contextmenu 需要 selector' }
      }
      const result = await contextMenu(session, selector)
      return { index, action: 'contextmenu', label, ok: true, observed: describePointerEvidence(result) }
    }

    case 'drag': {
      const selector = step.selector ?? ''
      if (selector === '') {
        return { index, action: 'drag', label, ok: false, error: 'drag 需要 selector（拖拽源）' }
      }
      if (step.toSelector === undefined && step.to === undefined) {
        return { index, action: 'drag', label, ok: false, error: 'drag 需要 toSelector 或 to{x,y}（终点）' }
      }
      const result = await drag(session, selector, {
        ...(step.toSelector === undefined ? {} : { toSelector: step.toSelector }),
        ...(step.to === undefined ? {} : { to: step.to }),
        ...(typeof step.dragMoves === 'number' ? { moves: step.dragMoves } : {}),
        ...(step.dragNative === undefined ? {} : { native: step.dragNative }),
      })
      const from = result.from ?? { x: result.x ?? 0, y: result.y ?? 0 }
      const to = result.to ?? from
      return {
        index,
        action: 'drag',
        label,
        ok: true,
        observed: `${describePointerEvidence(result)} 拖到 ${formatPoint(to)}（中间 ${result.moves ?? 0} 步 mouseMoved`
          + `${result.nativeDrag === true
            ? ' + 原生 dragEnter/dragOver/drop'
            : step.dragNative === false
              ? '；已按 dragNative:false 关闭原生 DnD'
              : '；源元素不是 draggable，未补发原生 DnD 事件'}）`,
      }
    }

    case 'type': {
      const text = step.text ?? ''
      if (text === '' && step.expectValue === undefined) {
        return { index, action: 'type', label, ok: false, error: 'type 需要 text' }
      }
      const result = await insertText(session, text, {
        ...(step.into !== undefined ? { into: step.into } : {}),
        ...(step.submit === true ? { submit: true } : {}),
        ...(step.expectValue !== undefined ? { expectValue: step.expectValue } : {}),
      })
      return {
        index,
        action: 'type',
        label,
        ok: result.matched !== false,
        ...(result.observed !== undefined ? { observed: result.observed } : {}),
        ...(result.matched === false ? { error: `expectValue 不符：期望 ${JSON.stringify(step.expectValue)} 实得 ${JSON.stringify(result.observed)}` } : {}),
      }
    }

    case 'key': {
      const key = step.key ?? ''
      if (key === '') {
        return { index, action: 'key', label, ok: false, error: 'key 步骤需要 key 字段' }
      }
      await pressKey(session, key)
      return { index, action: 'key', label, ok: true }
    }

    case 'eval': {
      const expr = step.eval ?? ''
      if (expr === '') {
        return { index, action: 'eval', label, ok: false, error: 'eval 步骤需要 eval 字段' }
      }
      const value = await session.evaluate(expr)
      return { index, action: 'eval', label, ok: true, observed: JSON.stringify(value) }
    }

    case 'resize': {
      if (step.resize === undefined) {
        return { index, action: 'resize', label, ok: false, error: 'resize 步骤需要 resize 字段' }
      }
      // endpointKind 决定 reset 之后**能不能**用 Page.reload 兜底：普通端点一律不重载
      // （那会刷掉用户正在看的页面，而 inner/outer 判据在那里本来就不可用）。
      await resize(session, step.resize, context.policy === 'generic' ? 'chrome' : 'corum')
      return { index, action: 'resize', label, ok: true }
    }

    case 'screenshot': {
      const name = step.screenshot ?? `shot-${index}`
      // 截图前校验「视口是真实的」：inner !== outer 说明有 Emulation override 残留
      // 或窗口几何异常，这样的截图不可作为真实窗口证据（2026-11-02 事故的根源就是
      // 拿假视口截图当证据）。显式 `emulatedViewportOk: true` 才放行。
      // 读不出视口（evaluate 挂了等）或量不出窗口外框（outer<=0，无头/隐藏窗口）
      // 都**不拦截图** —— 不能因校验装置自身故障吞掉证据；但也不假装校验过：
      // 截图名带 `-unverified`、observed 如实标注，**不可作为真实窗口证据**（T1）。
      const vp = await readViewportForEvidence(session, context)
      if (vp?.geometry === 'emulated' && step.emulatedViewportOk !== true) {
        return {
          index,
          action: 'screenshot',
          label,
          ok: false,
          error: `视口非真实（inner=${vp.innerWidth}x${vp.innerHeight}, outer=${vp.outerWidth}x${vp.outerHeight}）`
            + '，截图不可作为证据。若确需在模拟视口下截图，请在该步骤显式声明 emulatedViewportOk: true。',
        }
      }
      const shot = await captureScreenshot(session)
      const { finalName, observed } = describeScreenshotEvidence(name, vp, shot.size)
      screenshots.push({ name: finalName, base64: shot.base64, size: shot.size })
      return {
        index,
        action: 'screenshot',
        label,
        ok: true,
        screenshot: finalName,
        observed,
      }
    }

    case 'assert': {
      return runAssertion(session, step, index, label, screenshots, context)
    }

    default: {
      // 未知 action：报 run-script/unknown-action（与 brief 要求一致）
      return {
        index,
        action: String(step.action),
        label,
        ok: false,
        error: `run-script/unknown-action: ${JSON.stringify(step.action)}`,
      }
    }
  }
}

/**
 * 执行一个 assert 步骤。语义照搬 ui-verify.mjs 的 runAssertion（415–468 行）。
 */
export async function runAssertion(
  session: CdpSession,
  step: ScriptStep,
  index: number,
  label: string,
  screenshots: { name: string; base64: string; size: number }[] = [],
  context: StepContext = {},
): Promise<StepResult> {
  // screenshot assert（ui-verify 把 screenshot 归到 assert 里）
  if (step.screenshot !== undefined) {
    const name = step.screenshot
    // 与 screenshot action 同一套防护：假视口截图默认判 FAIL（2026-11-02 事故）。
    // 读不出视口不拦截图（校验装置自身故障不吞证据），observed 如实标注未校验，
    // 且截图名带 `-unverified`（T1：不可当真实窗口证据）。
    const vp = await readViewportForEvidence(session, context)
    if (vp?.geometry === 'emulated' && step.emulatedViewportOk !== true) {
      return {
        index,
        action: 'assert',
        label,
        ok: false,
        observed: `视口非真实（inner=${vp.innerWidth}x${vp.innerHeight}, outer=${vp.outerWidth}x${vp.outerHeight}），截图不可作为证据`
          + '（确需模拟视口截图时显式声明 emulatedViewportOk: true）',
      }
    }
    const shot = await captureScreenshot(session)
    const { finalName, observed } = describeScreenshotEvidence(name, vp, shot.size)
    screenshots.push({ name: finalName, base64: shot.base64, size: shot.size })
    return {
      index,
      action: 'assert',
      label,
      ok: true,
      screenshot: finalName,
      observed,
    }
  }

  const selector = step.selector ?? 'body'
  const selJson = JSON.stringify(selector)

  // exists
  if (step.exists !== undefined) {
    const n = await session.evaluate(`document.querySelectorAll(${selJson}).length`) as number
    return {
      index,
      action: 'assert',
      label,
      ok: (n > 0) === step.exists,
      observed: `count=${n}（期望 exists=${step.exists}）`,
    }
  }

  // count
  if (step.count !== undefined) {
    const n = await session.evaluate(`document.querySelectorAll(${selJson}).length`) as number
    return {
      index,
      action: 'assert',
      label,
      ok: n === step.count,
      observed: `count=${n}（期望 ${step.count}）`,
    }
  }

  // textContains / textEquals
  if (step.textContains !== undefined || step.textEquals !== undefined) {
    const txt = await session.evaluate(`(() => { const el = document.querySelector(${selJson}); return el ? (el.innerText || '') : null })()`) as string | null
    if (txt === null) {
      return { index, action: 'assert', label, ok: false, observed: `选择器无匹配：${selector}` }
    }
    if (step.textContains !== undefined) {
      return {
        index,
        action: 'assert',
        label,
        ok: txt.includes(step.textContains),
        observed: step.textContains,
      }
    }
    // textEquals
    return {
      index,
      action: 'assert',
      label,
      ok: txt.trim() === step.textEquals,
      observed: `实际=${JSON.stringify(txt.trim().slice(0, 80))}`,
    }
  }

  // style
  if (step.style !== undefined) {
    const names = Object.keys(step.style)
    const got = await session.evaluate(`(() => {
      const el = document.querySelector(${selJson}); if (!el) return null
      const cs = getComputedStyle(el)
      const names = ${JSON.stringify(names)}
      const out = {}
      for (const n of names) out[n] = String(cs.getPropertyValue(n) || cs[n] || '').trim()
      return out
    })()`) as Record<string, string> | null
    if (got === null) {
      return { index, action: 'assert', label, ok: false, observed: `选择器无匹配：${selector}` }
    }
    const bad = names.filter(n => String(got[n] ?? '').trim() !== String(step.style![n]).trim())
    return {
      index,
      action: 'assert',
      label,
      ok: bad.length === 0,
      observed: bad.length === 0
        ? names.map(n => `${n}=${step.style![n]}`).join(' ')
        : bad.map(n => `${n}: 期望 ${step.style![n]} 实得 ${String(got[n]).trim()}`).join('; '),
    }
  }

  // js
  if (step.js !== undefined) {
    const got = await session.evaluate(step.js)
    const ok = step.expect === undefined ? Boolean(got) : JSON.stringify(got) === JSON.stringify(step.expect)
    return {
      index,
      action: 'assert',
      label,
      ok,
      observed: `实得 ${JSON.stringify(got)}${step.expect === undefined ? '' : `（期望 ${JSON.stringify(step.expect)}）`}`,
    }
  }

  // 没有 assert 子字段 → 未知断言
  return {
    index,
    action: 'assert',
    label,
    ok: false,
    error: 'run-script/unknown-assert: assert 步骤缺少 exists/count/textContains/textEquals/style/js 字段',
  }
}

/**
 * 构造 Agent 可用的标准工具（不走 MCP 配置）。
 *
 * 工具名用 `cdp_` 前缀，与旧 MCP 版本保持认知连续；但**不再需要任何 MCP 配置**。
 *
 * @param service - 已构造的服务实例
 * @returns 工具定义数组
 */
export function buildAgentTools(service: CdpRouterService): ToolDefinition[] {
  const listTool = defineAgentTool({
    name: 'cdp_list_targets',
    description:
      '列出可用的 CDP 目标（浏览器自动化目标：Chrome / Chromium / 任意开了调试端口的 Electron 应用，'
      + 'Corum 只是其中一种）。每个目标带 id/地址/端口/在线状态/是否被护栏禁用。'
      + '测试前先用它确认「要操作的是哪个目标」。'
      + '⚠️ **它只列「配置里的端点」，不列端点上的页面**：目标实例的**内置浏览器**是同进程的另一个'
      + ' page target，discover / 端口扫描**不会**把它列成独立目标 —— 要感知内置浏览器请用'
      + ' cdp_builtin_browser_state / cdp_list_pages，要拉起它请用 cdp_open_builtin_browser。',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, text: string) => [{ type: 'text' as const, text }],
    },
    async execute() {
      // `listTargetsRemote` 是 async（要并发探活 `/json/version`）——漏 `await` 会把
      // Promise 整个序列化成 `{}`，工具面恒返回空对象却不报错（2026-11-16 实测）。
      const listed = await service['listTargetsRemote']({})
      return JSON.stringify(listed, null, 2)
    },
  })

  const evaluateTool = defineAgentTool({
    name: 'cdp_evaluate',
    description:
      '在**指定目标**的页面里执行一段 JS 并返回结果。目标零安装：不需要装插件、不需要 token。'
      + '**这是通用能力**：普通网页（http/https/file/about）、Chrome、任意 Electron 应用都能用。'
      + '典型用途：读取目标页面状态、断言；目标是 Corum/DSH 宿主时也可调它的 host RPC。',
    parameters: {
      targetId: { type: 'string', description: '目标 id（先用 cdp_list_targets 查看）' },
      expression: { type: 'string', description: '要执行的 JS 表达式（可 await）' },
      timeoutMs: { type: 'number', description: '求值超时，默认 15000' },
      pageId: { type: 'string', description: '显式选页：/json/list 的 target id（内置浏览器页用它点名；不给 = 默认选页，自动排除内置浏览器 —— 含**目标实例自己**的内置浏览器页）' },
      pageTitleIncludes: { type: 'string', description: '显式选页：页面标题子串（内置浏览器页与主界面同端口，靠标题区分）' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, text: string) => [{ type: 'text' as const, text }],
    },
    async execute(args: Record<string, unknown>) {
      const out = await service['evaluateRemote'](args)
      return JSON.stringify(out, null, 2)
    },
  })

  const callRpcTool = defineAgentTool({
    name: 'cdp_call_rpc',
    description:
      '调**指定目标**的 host RPC（经它页面内的 fetch，自带鉴权）。'
      + '⚠️ **只在目标是 Corum / DSH 宿主（页面里有 `/api/<ns>/<method>` 网关）时有效**；'
      + '普通网页没有这套网关，调用必然失败 —— 普通网页请改用 cdp_evaluate 或 cdp_run_script。'
      + 'args 形状必须与方法形参名一致：`none` 表示无参，`named` 时 payload 会被包在 shape.key 下。',
    parameters: {
      targetId: { type: 'string', description: '目标 id' },
      namespace: { type: 'string', description: '服务名，如 agentPresets' },
      method: { type: 'string', description: '方法名，如 list' },
      shapeKey: { type: 'string', description: 'args 要包在哪个键下（留空=无参）。如 _request / request / input' },
      payloadJson: { type: 'string', description: 'args 内容（JSON 字符串），无参时留空' },
      timeoutMs: { type: 'number', description: '页内超时，默认 20000' },
      pageId: { type: 'string', description: '显式选页：/json/list 的 target id（内置浏览器页用它点名；不给 = 默认选页，自动排除内置浏览器 —— 含**目标实例自己**的内置浏览器页）' },
      pageTitleIncludes: { type: 'string', description: '显式选页：页面标题子串（内置浏览器页与主界面同端口，靠标题区分）' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, text: string) => [{ type: 'text' as const, text }],
    },
    async execute(args: Record<string, unknown>) {
      const shapeKey = typeof args.shapeKey === 'string' ? args.shapeKey : ''
      let payload: Record<string, unknown> = {}
      if (typeof args.payloadJson === 'string' && args.payloadJson.trim() !== '') {
        try {
          payload = JSON.parse(args.payloadJson) as Record<string, unknown>
        } catch (error: unknown) {
          return JSON.stringify({
            ok: false,
            error: { code: 'cdp-router/bad-payload', message: `payloadJson 不是合法 JSON：${String(error)}` },
          })
        }
      }
      const out = await service['callRpcRemote']({
        targetId: args.targetId,
        namespace: args.namespace,
        method: args.method,
        shape: shapeKey === '' ? { kind: 'none' } : { kind: 'named', key: shapeKey },
        payload,
        ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
        ...(typeof args.pageId === 'string' ? { pageId: args.pageId } : {}),
        ...(typeof args.pageTitleIncludes === 'string' ? { pageTitleIncludes: args.pageTitleIncludes } : {}),
      })
      return JSON.stringify(out, null, 2)
    },
  })

  const discoverTool = defineAgentTool({
    name: 'cdp_discover_targets',
    description:
      '自动发现本机正在运行的 **CDP 端点**（Chrome / Chromium / 任意开了调试端口的 Electron 应用 / Corum）。'
      + '走 pid 记录 + `/json/version` 身份探测 + 端口扫描兜底（默认开，因为手起的浏览器**没有 pid 记录**）。'
      + '**只读不写**：发现的端点要不要采纳进配置，由你决定后调 cdp_adopt_discovered 或 cdp_upsert_target。'
      + '用途：用户说「操作另一个浏览器/实例」时，先看现场有哪些端点、各是什么类型与版本。'
      + '⚠️ 主实例护栏不受端点类型影响：端口 9222 的目标（哪怕只是普通 Chrome）仍需显式 allowMain。'
      + '⚠️ **发现的是「端点」不是「页面」**：目标实例的**内置浏览器**是同进程的另一个 page target，'
      + 'discover / 端口扫描**不会**列出它 —— 要感知内置浏览器请用 cdp_builtin_browser_state /'
      + ' cdp_list_pages，要拉起它请用 cdp_open_builtin_browser。',
    parameters: {
      scanPorts: {
        type: 'boolean',
        description: '是否做监听端口扫描兜底（**默认 true**；设 false = 只读 pid 记录，快很多但发现不了手起的浏览器）',
      },
      maxScan: { type: 'number', description: '端口扫描上限，默认 40' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, text: string) => [{ type: 'text' as const, text }],
    },
    async execute(args: Record<string, unknown>) {
      const out = await service['discoverTargetsRemote'](args)
      return JSON.stringify(out, null, 2)
    },
  })

  const adoptTool = defineAgentTool({
    name: 'cdp_adopt_discovered',
    description:
      '把自动发现的 CDP 端点整体采纳进 cdp-targets.json（按 id 合并：同 id 覆盖、新 id 追加、'
      + '**不删除**已有但这次未发现的）。采纳后即可用 cdp_evaluate / cdp_run_script 操作它。'
      + '⚠️ 采纳不绕过主实例护栏：端口 9222 的端点会带 `allowMain: false`，仍被标 disabled。'
      + '只想加一条（不想整体合并）时用 cdp_upsert_target。',
    parameters: {
      scanPorts: { type: 'boolean', description: '是否做端口扫描兜底（**默认 true**）' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, text: string) => [{ type: 'text' as const, text }],
    },
    async execute(args: Record<string, unknown>) {
      const out = await service['adoptDiscoveredRemote'](args)
      return JSON.stringify(out, null, 2)
    },
  })

  /**
   * 手动加/改一条目标（**通用 CDP 目标无需手改 JSON**）。
   *
   * 走的是与 UI 同一个 `upsertTarget` RPC ⇒ 同一份 `targets.ts` 校验
   * （未知键 / 非法 ip / 非法 port / 重复 id / 重复 endpoint 一律 fail loud）。
   */
  const upsertTool = defineAgentTool({
    name: 'cdp_upsert_target',
    description:
      '往目标清单里**加一条或改一条** CDP 目标（写 cdp-targets.json，走与设置页同一份校验）。'
      + '用途：自动发现扫不到的端点（远程主机、端口转发、手起的浏览器）直接登记，**不用手改 JSON**。'
      + '`ip` 必须是 IP 字面量（IPv4/IPv6，不接受 URL/主机名）；`port` 1-65535。'
      + '⚠️ 主实例护栏：端口 9222 的条目除非显式 `allowMain: true`，否则会**写进去但被标 disabled**（不会连）。'
      + '未知键/重复 id/重复 endpoint 会直接报错（fail loud），不会「凑合能用」。',
    parameters: {
      id: { type: 'string', description: '目标 id（字母数字与 -_，首字符非分隔符，最长 32）' },
      ip: { type: 'string', description: 'IP 字面量，如 127.0.0.1 / ::1 / 10.0.0.5（不接受 URL/主机名）' },
      port: { type: 'number', description: 'CDP 调试端口，1-65535' },
      description: { type: 'string', description: '可选描述（展示用）' },
      readOnly: { type: 'boolean', description: '只读标记（默认 true：声明这个目标不该被写操作）' },
      allowMain: { type: 'boolean', description: '端口 9222 的主实例护栏开关（默认 false）' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, text: string) => [{ type: 'text' as const, text }],
    },
    async execute(args: Record<string, unknown>) {
      const id = typeof args.id === 'string' ? args.id : ''
      const ip = typeof args.ip === 'string' ? args.ip : ''
      const port = typeof args.port === 'number' ? args.port : Number.NaN
      if (id === '' || ip === '' || !Number.isInteger(port)) {
        return JSON.stringify({
          ok: false,
          error: {
            code: 'cdp-router/bad-args',
            message: 'cdp_upsert_target 需要 id（字符串）、ip（IP 字面量）、port（整数 1-65535）',
          },
        })
      }
      // 默认 readOnly: true / allowMain: false —— 通用目标默认不该被写、不该碰主实例。
      const target: Record<string, unknown> = {
        id,
        ip,
        port,
        readOnly: typeof args.readOnly === 'boolean' ? args.readOnly : true,
        allowMain: typeof args.allowMain === 'boolean' ? args.allowMain : false,
        ...(typeof args.description === 'string' ? { description: args.description } : {}),
      }
      try {
        const out = await service['upsertTargetRemote']({ target })
        return JSON.stringify(out, null, 2)
      } catch (error: unknown) {
        return JSON.stringify({
          ok: false,
          error: { code: 'cdp-targets/config-invalid', message: error instanceof Error ? error.message : String(error) },
        })
      }
    },
  })

  /** 删一条目标（走与设置页同一个 `removeTarget` RPC）。 */
  const removeTool = defineAgentTool({
    name: 'cdp_remove_target',
    description:
      '从目标清单里**删掉一条** CDP 目标（写 cdp-targets.json）。'
      + 'id 不存在时是**空操作**（幂等：清单不变），不会报错。',
    parameters: {
      id: { type: 'string', description: '要删除的目标 id' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, text: string) => [{ type: 'text' as const, text }],
    },
    async execute(args: Record<string, unknown>) {
      const id = typeof args.id === 'string' ? args.id : ''
      if (id === '') {
        return JSON.stringify({
          ok: false,
          error: { code: 'cdp-router/bad-args', message: 'cdp_remove_target 需要 id' },
        })
      }
      try {
        const out = await service['removeTargetRemote']({ id })
        return JSON.stringify(out, null, 2)
      } catch (error: unknown) {
        return JSON.stringify({
          ok: false,
          error: { code: 'cdp-targets/config-invalid', message: error instanceof Error ? error.message : String(error) },
        })
      }
    },
  })

  const runScriptTool = defineAgentTool({
    name: 'cdp_run_script',
    description:
      '在**指定目标**上执行一组 CDP 脚本步骤'
      + '（click/type/key/wait/eval/resize/screenshot/assert/hover/contextmenu/drag）。'
      + '目标是**通用 CDP 端点**：普通网页（http/https/file/about）、Chrome、任意 Electron 应用、Corum 都行。'
      + '一次连接顺序执行全部 steps，返回每步结果 + console/网络证据 + 截图 + 目标身份。'
      + 'assert 变体：exists/count/textContains/textEquals/style/js{expression,expect?}。'
      + '单步可用 `nonBlocking: true` 放行 failFast（仅证据步；该步仍 ok:false、顶层仍 ok:false）。'
      + '真实指针步：hover（只 mouseMoved，不按键）、contextmenu（真实右键 pressed/released）、'
      + 'drag（mouseMoved→mousePressed(left)→多步 mouseMoved→mouseReleased；终点用 toSelector 或 to{x,y}，'
      + '中间步数 dragMoves 默认 4）。源元素是 draggable 时额外补发原生 dragEnter/dragOver/drop'
      + '（实测：合成 mouse 事件在 Chromium 里起不了原生拖放，必须走 Input.dispatchDragEvent；'
      + 'observed 里写明是否补发，仍在「步骤 ok」之外自己断言拖后状态）。'
      + '三者都先做可见性/几何检查，不可见即 fail-closed，'
      + '绝不用页内合成事件。hover/contextmenu 留下的浮层与菜单**不会自动收口**：'
      + '下一步被遮罩挡住是真实行为，脚本要自己收（Escape / 点空白处 / 点菜单项）。'
      + 'click/key/hover/contextmenu/drag 可带 `when` 表达式（页面内求值，truthy 才真发 Input；'
      + 'falsy 本步 ok:true 但记 skipped，不发 Input；求值抛错本步 fail）；'
      + 'assert/eval/type 不接受 when。'
      + '视口守卫按端点类型分档：Corum 端点沿用严格 inner/outer 判据；**普通浏览器端点上'
      + '`inner !== outer` 是常态，不会因此 fail-closed、也绝不会自动重载你的页面**，'
      + '截图照常产出但名字带 `-unverified`（不可当真实窗口证据）。'
      + '截图只传 base64+name（由调用方决定落盘）。',
    parameters: {
      targetId: { type: 'string', description: '目标 id' },
      pageUrlIncludes: { type: 'string', description: '页面 URL 子串匹配（如 floating=someSlot），用于多窗口/浮窗分流' },
      pageId: { type: 'string', description: '显式选页：/json/list 的 target id（内置浏览器页用它点名；不给 = 默认选页，自动排除内置浏览器 —— 含**目标实例自己**的内置浏览器页）' },
      pageTitleIncludes: { type: 'string', description: '显式选页：页面标题子串（内置浏览器页与主界面同端口，靠标题区分）' },
      stepsJson: {
        type: 'string',
        description: 'steps 数组的 JSON 字符串：'
          + '[{action:"click",selector:"...",label:"..."}, '
          + '{action:"click",selector:"...",when:"!!document.querySelector(...)"}, '
          + '{action:"hover",selector:"..."}, '
          + '{action:"contextmenu",selector:"..."}, '
          + '{action:"drag",selector:"...",toSelector:"...",dragMoves:4}]',
      },
      timeoutMs: { type: 'number', description: '整体超时（毫秒），默认 60000' },
      failFast: { type: 'boolean', description: '某步失败时是否停止（默认 true）' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, text: string) => [{ type: 'text' as const, text }],
    },
    async execute(args: Record<string, unknown>) {
      let steps: readonly ScriptStep[] = []
      if (typeof args.stepsJson === 'string' && args.stepsJson.trim() !== '') {
        try {
          const parsed = JSON.parse(args.stepsJson)
          if (!Array.isArray(parsed)) {
            return JSON.stringify({ ok: false, error: { code: 'cdp-router/bad-steps', message: 'stepsJson 必须是数组' } })
          }
          steps = parsed as readonly ScriptStep[]
        } catch (error: unknown) {
          return JSON.stringify({
            ok: false,
            error: { code: 'cdp-router/bad-steps', message: `stepsJson 不是合法 JSON：${String(error)}` },
          })
        }
      }
      const out = await service['runScriptRemote']({
        targetId: args.targetId,
        ...(typeof args.pageUrlIncludes === 'string' ? { pageUrlIncludes: args.pageUrlIncludes } : {}),
        ...(typeof args.pageId === 'string' ? { pageId: args.pageId } : {}),
        ...(typeof args.pageTitleIncludes === 'string' ? { pageTitleIncludes: args.pageTitleIncludes } : {}),
        steps,
        ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
        ...(typeof args.failFast === 'boolean' ? { failFast: args.failFast } : {}),
      })
      return JSON.stringify(out, null, 2)
    },
  })

  // ── 内置浏览器（壳能力）——目标必须是 Corum 桌面实例且开了 CDP 端口 ────────────
  //
  // 这五个工具的实现全部在**目标实例的主页面**里执行 JS 调 `window.corumDesktop.*` 桥
  // （见服务侧 `evaluateOnMainPage`）：所以它们天然支持「驱动别的实例」，与本插件的
  // targetId 模型一致。执行面**排除内置浏览器页**（那页没有 preload、没有桥）。

  const openBuiltinBrowserTool = defineAgentTool({
    name: 'cdp_open_builtin_browser',
    description:
      '在**目标 Corum 桌面实例**里拉起「内置浏览器」面板（编辑器区显示浏览器面板 → 壳建 WebContentsView）。'
      + '**目标必须是 Corum 桌面实例且开了 CDP 端口**；普通 Chrome / 别的 Electron 应用没有这个能力，'
      + '会返回「目标不是 Corum 桌面实例，无内置浏览器能力」。'
      + '与外部 Chrome 的区别：内置浏览器是**壳自带的隔离 session**（每次一个独立 partition，'
      + 'cookie/storage 与应用不共享）、**无 preload**（页面拿不到 window.corumDesktop）、'
      + '**只放行 http/https**、**拒绝 loopback / corumapp / file / javascript / data / blob / devtools**'
      + '（主进程白名单，这里改不了）。'
      + '实现上先发「请显示浏览器面板」信号（面板挂载时自己 open + 上报占位矩形），'
      + '再**轮询**状态直到 view 真的建起来（默认 5s 超时，fail loud）。'
      + '返回内置页的 CDP target id —— 要操作那页里的网页，用它当 cdp_evaluate / cdp_run_script 的 pageId。'
      + '给了 url 时：面板先按默认首页打开，随后自动导航到该地址（同样过主进程白名单，被拒原因原样返回）。',
    parameters: {
      targetId: { type: 'string', description: '目标 id（必须是 Corum 桌面实例；先用 cdp_list_targets 查看）' },
      url: { type: 'string', description: '可选初始地址（只放行 http/https 公网地址；loopback/corumapp/file 一律被主进程拒）' },
      timeoutMs: { type: 'number', description: '等面板挂载的总预算，默认 5000' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, text: string) => [{ type: 'text' as const, text }],
    },
    async execute(args: Record<string, unknown>) {
      const targetId = typeof args.targetId === 'string' ? args.targetId : ''
      if (targetId === '') {
        return JSON.stringify({ ok: false, error: { code: 'cdp-router/bad-args', message: 'cdp_open_builtin_browser 需要 targetId' } })
      }
      const opened = await service['openBuiltinBrowserRemote']({
        targetId,
        ...(typeof args.url === 'string' ? { url: args.url } : {}),
        ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
      })
      // 给了 url：面板已按默认首页打开，再导航过去（白名单原因原样返回）。
      if (!opened.ok || typeof args.url !== 'string' || args.url.trim() === '') {
        return JSON.stringify(opened, null, 2)
      }
      const navigated = await service['builtinBrowserNavigateRemote']({ targetId, url: args.url })
      if (!navigated.ok) return JSON.stringify(navigated, null, 2)
      return JSON.stringify({
        ...opened,
        url: navigated.url ?? opened.url,
        title: navigated.title ?? opened.title,
      }, null, 2)
    },
  })

  const builtinBrowserStateTool = defineAgentTool({
    name: 'cdp_builtin_browser_state',
    description:
      '查**目标 Corum 桌面实例**内置浏览器的当前状态（**只读**，不建也不关 view）。'
      + '**目标必须是 Corum 桌面实例且开了 CDP 端口**。'
      + '返回 `{ open: false }` 表示**没打开**（不是错误）；打开时给 url/title/canGoBack/canGoForward '
      + '与内置页的 CDP target id。'
      + '⚠️ 内置浏览器是同进程的 page target，cdp_discover_targets / 端口扫描**不会**列出它 —— '
      + '要感知它只能用本工具或 cdp_list_pages。',
    parameters: {
      targetId: { type: 'string', description: '目标 id（必须是 Corum 桌面实例）' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, text: string) => [{ type: 'text' as const, text }],
    },
    async execute(args: Record<string, unknown>) {
      const targetId = typeof args.targetId === 'string' ? args.targetId : ''
      if (targetId === '') {
        return JSON.stringify({ ok: false, open: false, error: { code: 'cdp-router/bad-args', message: 'cdp_builtin_browser_state 需要 targetId' } })
      }
      const out = await service['builtinBrowserStateRemote']({ targetId })
      return JSON.stringify(out, null, 2)
    },
  })

  const builtinBrowserNavigateTool = defineAgentTool({
    name: 'cdp_builtin_browser_navigate',
    description:
      '让**目标 Corum 桌面实例**的内置浏览器导航到给定地址。'
      + '**目标必须是 Corum 桌面实例且开了 CDP 端口**，且内置浏览器**已打开**（先用 '
      + 'cdp_open_builtin_browser 拉起）。'
      + '导航白名单在**主进程**（只放行 http/https 公网地址，拒绝 loopback / corumapp / file / '
      + 'javascript / data / blob / devtools）—— 被拒原因**原样返回**，本工具不改写也不放宽。',
    parameters: {
      targetId: { type: 'string', description: '目标 id（必须是 Corum 桌面实例）' },
      url: { type: 'string', description: '目标地址（只放行 http/https 公网地址）' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, text: string) => [{ type: 'text' as const, text }],
    },
    async execute(args: Record<string, unknown>) {
      const targetId = typeof args.targetId === 'string' ? args.targetId : ''
      const url = typeof args.url === 'string' ? args.url : ''
      if (targetId === '' || url.trim() === '') {
        return JSON.stringify({
          ok: false,
          error: { code: 'cdp-router/bad-args', message: 'cdp_builtin_browser_navigate 需要 targetId 与 url' },
        })
      }
      const out = await service['builtinBrowserNavigateRemote']({ targetId, url })
      return JSON.stringify(out, null, 2)
    },
  })

  const builtinBrowserCloseTool = defineAgentTool({
    name: 'cdp_builtin_browser_close',
    description:
      '关掉**目标 Corum 桌面实例**的内置浏览器（主进程摘视图 + 删运行记录；重复关是幂等的）。'
      + '**目标必须是 Corum 桌面实例且开了 CDP 端口**。'
      + '关闭后 cdp_builtin_browser_state 会回到 `{ open: false }`。',
    parameters: {
      targetId: { type: 'string', description: '目标 id（必须是 Corum 桌面实例）' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, text: string) => [{ type: 'text' as const, text }],
    },
    async execute(args: Record<string, unknown>) {
      const targetId = typeof args.targetId === 'string' ? args.targetId : ''
      if (targetId === '') {
        return JSON.stringify({ ok: false, error: { code: 'cdp-router/bad-args', message: 'cdp_builtin_browser_close 需要 targetId' } })
      }
      const out = await service['builtinBrowserCloseRemote']({ targetId })
      return JSON.stringify(out, null, 2)
    },
  })

  const listPagesTool = defineAgentTool({
    name: 'cdp_list_pages',
    description:
      '列**指定目标**端口上的全部页面 target（含主界面、浮窗，以及**内置浏览器页**），'
      + '每条给 `{ id, url, title }`。'
      + '与 cdp_list_targets / cdp_discover_targets 的区别：那两个列的是「端点」，**不列页面**；'
      + '内置浏览器是同进程的 page target，只有本工具能看见它。'
      + '用途：拿到内置浏览器页的 id 后，用它当 cdp_evaluate / cdp_run_script 的 pageId 操作那页里的网页；'
      + '或确认「目标上到底开了哪几个窗口」。'
      + '注意：它只是**列**页面；要看内置浏览器**开没开/在哪个地址**用 cdp_builtin_browser_state，'
      + '要拉起它用 cdp_open_builtin_browser（那两者要求目标是 Corum 桌面实例，本工具对任意端点都可用）。',
    parameters: {
      targetId: { type: 'string', description: '目标 id（先用 cdp_list_targets 查看）' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, text: string) => [{ type: 'text' as const, text }],
    },
    async execute(args: Record<string, unknown>) {
      const targetId = typeof args.targetId === 'string' ? args.targetId : ''
      if (targetId === '') {
        return JSON.stringify({ ok: false, error: { code: 'cdp-router/bad-args', message: 'cdp_list_pages 需要 targetId' } })
      }
      const out = await service['listPagesRemote']({ targetId })
      return JSON.stringify(out, null, 2)
    },
  })

  return [
    listTool, discoverTool, adoptTool, upsertTool, removeTool, evaluateTool, callRpcTool, runScriptTool,
    openBuiltinBrowserTool, builtinBrowserStateTool, builtinBrowserNavigateTool, builtinBrowserCloseTool, listPagesTool,
  ]
}

/**
 * 插件入口：构造服务 + 同步注册 Agent 工具。
 *
 * ⚠️ 工具必须在 `apply` 里**同步**注册（工具面在每回合开头快照）；不要 `await`
 * 之后再注册，否则「第一回合没工具、第二回合才有」。
 *
 * @param ctx - 宿主上下文
 */
export function apply(ctx: Context): void {
  const service = new CdpRouterService(ctx)
  const tools = buildAgentTools(service)
  for (const tool of tools) {
    const dispose = registerAgentTool(ctx.tools, tool)
    ctx.effect(() => dispose)
  }
  // 按配置挂自动扫描（用户口径 2026-11-03：开关与间隔都可配）。关掉时不挂定时器、
  // 也不做启动扫描；打开时先扫一次，此后每 scanIntervalMs 扫一次。故意不 await ——
  // 扫描是跨进程 IO，装配不该等它。
  service.applyScanSchedule()
}

export { CdpError, redactUrl, disabledReason, readConfig, writeConfig, validateConfig, resolveConfigPath }
export { CDP_TARGETS_FILENAME, CDP_TARGETS_VERSION, MAIN_INSTANCE_PORT, CdpTargetsConfigError }
export { discover, inferRole, readPidRecords, probePort, listListeningPorts, readAppVersion, defaultHomes, suggestId, resolveEndpointIdentity } from './discover.ts'
export type { EndpointIdentity, CdpEndpointKind } from './discover.ts'
export type { DiscoveredTarget, DiscoverResult, DiscoverOptions, InstanceRole } from './discover.ts'
export type { CdpTarget, CdpTargetsConfig, RemoteRpcResult, RpcShape }
export { buildRpcExpression, wrapArgs, normalizeResult, callRpc, callRpcOnSession, readRemoteIdentity } from './remote-rpc.ts'
export { listPages, connectSession, evaluateOnPort, click, insertText, pressKey, captureScreenshot, resize, readViewport, buildFinder, ensureRealViewport, reloadPageAndWait, describeViewport, VIEWPORT_NOT_RESTORED, hover, contextMenu, drag, visibleElementBox, DRAG_DEFAULT_MOVES, pickTargetPages, pickCorumPages, excludeBuiltinBrowserPages, readBuiltinBrowserTargetIds, viewportPolicyFor } from './cdp-client.ts'
export type { PointerResult, DragOptions, DragResult, ElementBox, Point, ViewportPolicyKind } from './cdp-client.ts'
export type { CdpSession, CdpPage, CdpParams, Evidence, EvidenceSummary, NetworkTimeSource, ConsoleEntry, NetworkEntry, NetworkFailure, ClickResult, InsertTextResult, ScreenshotResult, ResizeOptions, ConnectOptions, ViewportInfo, ViewportRestoreOutcome, ViewportRestoreOptions } from './cdp-client.ts'
