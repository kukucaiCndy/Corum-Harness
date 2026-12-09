/**
 * cdp-router 的 client 半 —— 「设置 › 扩展 › 浏览器自动化」面板。
 *
 * ## 这个面板回答什么
 *
 * 两个不同的问题，页面上也分成两块，**不要混成一张表**：
 *
 *  1. **现场有什么？**（「发现的端点」）—— 本机正在跑、且开了 CDP 调试端口的端点：
 *     Chrome / Chromium / 任意 Electron 应用 / Corum。由插件**启动时自动扫一次**，
 *     页面首屏只展示那次缓存结果；用户可点「重新扫描」显式刷新。
 *  2. **配置里有什么？**（「已添加的端点」）—— 写进 `cdp-targets.json` 的那些。它们可能
 *     指向**此刻并不存在**的端点（关了 / 端口变了）。
 *
 * ## 常规面板只给结论，不给调试面（2026-12 精简）
 *
 * 配置文件路径、Agent 工具名、`scan.problems` 诊断**一律不渲染**（用户口径：调试诊断
 * 信息不该出现在常规面板上）。但**错误不吞**：RPC 失败/操作错误仍走底部那行 `error`；
 * 配置真的读不出来时 `lastError` 仍给一行提示（配置文件不存在属**正常默认形态**，不提示）。
 *
 * ## 为什么状态必须来自探活，而不是「配置合法」
 *
 * 旧实现只有一根轴：`disabledReason()`（护栏：9222 需 allowMain）。于是一条指向早已
 * 关闭端口的配置照样显示「可用」——**状态是谎报**，比不显示更糟（用户实测踩到：三条
 * 配置全不通，界面全绿）。现在 `disabled`（策略）与 `reachable`（现场）分开显示。
 *
 * ## 手动端点表单（2026-12）
 *
 * 通用 CDP 目标不该逼用户手改 JSON：页面上直接给一个「加一条端点」表单（id / ip /
 * port / 描述），走**已有的** `cdpRouter/upsertTarget` RPC（`{ input: { target } }`
 * 包装），校验仍然是 `targets.ts` 那一份（未知键/非法 ip/重复 endpoint 都 fail loud）。
 * 删除同理走 `cdpRouter/removeTarget`。
 *
 * ## 视觉：照「设置 › 扩展 › 联网搜索」页复刻
 *
 * 设计稿里**没有**独立画 CDP 页（只有左侧导航项 `item-cdp-targets`），故按同一
 * 扩展组已定稿的「联网搜索」页（`设置中心.pen` 节点 `u9P4u`）的组件语言复刻：
 * intro（13/600 标题 + 11 说明）→ 若干分组卡片（`$glass-1` / r16 / pad 6,16,10,16）→
 * 组内 row（`$label-primary` 13/600 + `$label-tertiary` 11 说明 + 右侧控件）。
 *
 * 全部内联 style + 壳 token，**零字面 hex、零 CSS Module**（同 corum-web-search 的
 * 做法，红线 §3.5：插件不得静态 value-import 壳 client bundle 的组件）。
 *
 * @module @corum/corum-cdp-router/client
 */

import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { defineSettingsSection, registerSettingsSection } from '@corum/plugin-ui-contract'

/** 已配置的 target（与服务侧 `ProbedTarget` 同形）。 */
interface TargetRow {
  readonly id: string
  readonly ip: string
  readonly port: number
  readonly readOnly?: boolean
  readonly allowMain?: boolean
  readonly description?: string
  /** 非 null = 被护栏禁用（如 9222 没给 allowMain）。 */
  readonly disabled: string | null
  /** 此刻端点是否应答（`disabled` 非 null 时恒 false，不探）。 */
  readonly reachable: boolean
  /** 探活失败原因；`'未探测（probe: false）'` 表示根本没探，不是「不通」。 */
  readonly probeError: string | null
}

/** 自动发现到的实例（与服务侧 `DiscoveredTarget` 同形）。 */
interface DiscoveredRow {
  readonly id: string
  readonly port: number
  readonly role: string
  /** 端点类型（`corum` / `chrome` / `electron` / `unknown`）—— 决定显示哪一类身份信息。 */
  readonly endpointKind?: string
  readonly appName?: string | null
  /** corum 特有：基座版本。非 corum 端点恒为 null，**不要渲染**。 */
  readonly releaseVersion: string | null
  readonly releaseCommit: string | null
  readonly electronVersion: string | null
  /** 浏览器版本（如 `156.0.8078.80`）。 */
  readonly browserVersion?: string | null
  readonly headless?: boolean
  readonly source: string
}

interface TargetsPayload {
  readonly configPath: string
  readonly generation: number
  readonly targets: readonly TargetRow[]
  readonly lastError: string | null
}

interface ScanPayload {
  readonly targets: readonly DiscoveredRow[]
  readonly problems: readonly string[]
  readonly scannedAt?: string | null
  readonly scanning?: boolean
}

/**
 * 自动扫描设置视图（与服务侧 `ScanSettingsView` 同形）。
 *
 * `scanIntervalMs` 是**配置值**，`activeIntervalMs` 是**定时器真正在用的值** ——
 * 两者不一致就说明「设置存了但没生效」，页面据此提示，而不是假装一致。
 */
interface ScanSettingsView {
  readonly autoDiscover: boolean
  readonly scanIntervalMs: number
  readonly activeIntervalMs: number | null
  readonly timerActive: boolean
  readonly minIntervalMs: number
  readonly maxIntervalMs: number
  readonly defaultIntervalMs: number
  readonly lastScanAt: string | null
}

/** 调 host RPC 的最小接口（`connection.rpc.call` 的形状）。 */
interface RpcCaller {
  (service: string, method: string, args?: Record<string, unknown>): Promise<unknown>
}

/** 面板注入面。 */
interface Injected {
  readonly rpc: RpcCaller
}

// ── 设计稿取值的样式常量（数值全部来自 设置中心.pen 节点 u9P4u 及其子节点） ──

/** 分组卡片：设计稿 `group-*` = fill $glass-1 / r16 / pad [6,16,10,16] / vertical。 */
const GROUP: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 2,
  padding: '10px 16px 10px 16px',
  borderRadius: 16,
  background: 'var(--corum-glass-1)',
}

/** 组标题：设计稿 `gt` = 12/600 / $label-secondary。 */
const GROUP_TITLE: React.CSSProperties = {
  fontSize: 12,
  fontWeight: 600,
  color: 'var(--dsw-alias-label-secondary)',
}

/** 行：设计稿 `row-*` = gap 12 / pad [10,2]。 */
const ROW: React.CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 12,
  padding: '10px 2px',
}

/** 行的左侧（label + desc）：设计稿 `meta` = vertical / gap 2 / fill_container。 */
const META: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 2,
  flex: 1,
  minWidth: 0,
}

/** 行标题：13/600 / $label-primary。 */
const LABEL: React.CSSProperties = {
  fontSize: 13,
  fontWeight: 600,
  color: 'var(--dsw-alias-label-primary)',
}

/** 行说明：11 / normal / $label-tertiary。 */
const DESC: React.CSSProperties = {
  fontSize: 11,
  fontWeight: 'normal',
  color: 'var(--dsw-alias-label-tertiary)',
}

/** 分隔线：设计稿 `d*` = h1 / $glass-border。 */
const DIVIDER: React.CSSProperties = {
  height: 1,
  background: 'var(--corum-glass-border)',
  margin: '0 2px',
}

/** 按钮：设计稿 `btn-*` = $glass-3 / r8 / pad [7,12] / 12-600 label。 */
const BUTTON: React.CSSProperties = {
  padding: '7px 12px',
  borderRadius: 8,
  border: 'none',
  background: 'var(--corum-glass-3)',
  color: 'var(--dsw-alias-label-primary)',
  fontSize: 12,
  fontWeight: 600,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
}

/** 数值/端点一律等宽（设计稿里 id、端口、版本号都是 mono 语感）。 */
const MONO: React.CSSProperties = {
  fontFamily: 'JetBrains Mono, ui-monospace, monospace',
  fontSize: 11,
  color: 'var(--dsw-alias-label-tertiary)',
}

/** 数字输入（复用行内 input 的取值规格：r8 / $glass-2 / pad 7,10 / 12）。 */
const INPUT: React.CSSProperties = {
  width: 72,
  padding: '7px 10px',
  borderRadius: 8,
  border: '1px solid var(--corum-glass-border)',
  background: 'var(--corum-glass-2)',
  color: 'var(--dsw-alias-label-primary)',
  fontSize: 12,
  outline: 'none',
}

/**
 * 开关控件 —— 1:1 复刻设计稿 `switch-off`（CDs9f）与 on 态。
 *
 * 尺寸/配色全按设计稿：36×20 / radius 10 / off `$glass-3` + `$glass-border` stroke、
 * knob 16×16 `$label-secondary` 居左；on `$brand-primary`、knob 移右。
 * 用内联样式而非 CSS Module：本插件不引任何 CSS Module（红线 §3.5）。
 *
 * @param props.checked - 当前状态
 * @param props.onChange - 切换回调
 * @param props.disabled - 是否禁用（请求进行中）
 * @param props.label - 无障碍标签
 */
function Switch({ checked, onChange, disabled, label }: {
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
  label: string
}) {
  const knob: React.CSSProperties = {
    position: 'absolute',
    top: 1,
    left: checked ? 18 : 2,
    width: 16,
    height: 16,
    borderRadius: '50%',
    background: checked ? 'var(--corum-label-on-brand)' : 'var(--dsw-alias-label-secondary)',
    transition: 'left 0.2s ease, background 0.2s ease',
  }
  return (
    <button
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      disabled={disabled}
      onClick={() => { if (disabled !== true) onChange(!checked) }}
      style={{
        position: 'relative',
        flex: 'none',
        width: 36,
        height: 20,
        padding: 0,
        border: `1px solid ${checked ? 'transparent' : 'var(--corum-glass-border)'}`,
        borderRadius: 10,
        background: checked ? 'var(--dsw-alias-brand-primary)' : 'var(--corum-glass-3)',
        cursor: disabled === true ? 'not-allowed' : 'pointer',
        opacity: disabled === true ? 0.5 : 1,
        overflow: 'hidden',
        transition: 'background 0.2s ease',
      }}
    >
      <span style={knob} />
    </button>
  )
}

/**
 * 一条实例/目标的条目卡：设计稿 `provider-card` = $glass-2 / r10 / pad [8,10] / gap 10。
 *
 * @param props.name - 主标题（id 或实例名）
 * @param props.meta - 副行（端点 · 版本 · 来源）
 * @param props.state - 右侧状态文本
 * @param props.stateColor - 状态颜色 token
 * @param props.action - 右侧可选按钮
 */
function Card({ name, meta, state, stateColor, action }: {
  name: string
  meta: string
  state: string
  stateColor: string
  action?: ReactNode
}) {
  return (
    <div style={{
      display: 'flex',
      alignItems: 'center',
      gap: 10,
      padding: '8px 10px',
      borderRadius: 10,
      background: 'var(--corum-glass-2)',
      border: '1px solid var(--corum-glass-border)',
    }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: 1, minWidth: 0 }}>
        <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>{name}</span>
        <span style={{ ...MONO, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{meta}</span>
      </div>
      <span style={{ fontSize: 11, color: stateColor, whiteSpace: 'nowrap' }}>{state}</span>
      {action}
    </div>
  )
}

/**
 * 把一个扫描到的端点描述成「标题 / 副行 / 徽标」，**按端点类型分档**。
 *
 * 这一层存在的理由：`releaseVersion`（基座版本）是 **corum 特有**的，只有在目标实例
 * 页面的 `__DSH_BOOT__.release` 里才有。对用户手起的 `chrome --remote-debugging-port`
 * 渲染「基座版本未知」是错的 —— 它根本没有基座，谈不上「未知」。所以身份信息必须
 * 按 `endpointKind` 分流，而不是把 corum 的字段对所有端点套一遍。
 *
 * @param t - 扫描结果里的一条
 * @returns 标题、副行、徽标文案
 */
function describeEndpoint(t: DiscoveredRow): { title: string; meta: string; badge: string } {
  const port = `127.0.0.1:${t.port}`
  const kind = t.endpointKind ?? 'unknown'

  if (kind === 'corum') {
    // corum：基座版本是主信息（跨版本对照的前提），来源与有没有窗口也一并给出。
    // 读不到版本（本地/开发构建）就**整段省略**——「基座版本未知」是调试措辞，
    // 常规面板不该出现（用户口径：调试诊断信息不进常规面板）。
    const bits = [port, t.releaseVersion === null ? null : `基座 ${t.releaseVersion}`,
      t.releaseCommit === null ? null : `@${t.releaseCommit}`, t.source]
      .filter((x): x is string => x !== null)
    return {
      title: 'Corum',
      meta: bits.join(' · '),
      badge: t.role === 'main' ? '主实例' : t.role === 'verify' ? '验证实例' : '实例',
    }
  }

  if (kind === 'chrome' || kind === 'electron') {
    // 浏览器/Electron：显示应用名 + 它自己的版本，**不出现基座版本**。
    const name = kind === 'electron' ? (t.appName ?? 'Electron 应用') : (t.appName ?? 'Chrome')
    const version = kind === 'electron' ? t.electronVersion : t.browserVersion
    const bits = [port, version === null || version === undefined ? null : `v${version}`]
      .filter((x): x is string => x !== null)
    return {
      title: t.headless === true ? `${name}（无头）` : name,
      meta: [...bits, t.source].join(' · '),
      badge: kind === 'chrome' ? '浏览器' : 'Electron',
    }
  }

  // unknown：只要能连上就是合法 CDP 端点，但别假装知道它是什么。
  return {
    title: 'CDP 端点',
    meta: `${port} · ${t.source}`,
    badge: '未识别',
  }
}

/** 状态色：把 (disabled, reachable) 两条轴收敛成一个给人看的结论 + 颜色。 */
function statusOf(t: TargetRow): { text: string; color: string } {
  const offline = 'var(--dsw-alias-state-error-primary)'
  const warn = 'var(--dsw-alias-state-warn-primary)'
  const ok = 'var(--dsw-alias-state-success-primary)'
  if (t.disabled !== null) return { text: '被护栏禁用', color: warn }
  if (t.probeError === '未探测（probe: false）') return { text: '未探测', color: 'var(--dsw-alias-label-tertiary)' }
  if (t.reachable) return { text: t.readOnly === true ? '在线 · 只读' : '在线', color: ok }
  return { text: '离线（端口无应答）', color: offline }
}

/** 手动端点表单的草稿。 */
interface EndpointDraft {
  readonly id: string
  readonly ip: string
  readonly port: string
  readonly description: string
}

/** 视图的回调面：视图只负责渲染，写动作一律由容器走 RPC。 */
interface PanelActions {
  readonly rescan: () => void
  readonly toggleAuto: (next: boolean) => void
  readonly changeInterval: (value: string) => void
  readonly saveInterval: () => void
  readonly changeDraft: (patch: Partial<EndpointDraft>) => void
  readonly addEndpoint: () => void
  readonly removeEndpoint: (id: string) => void
  /**
   * 请求壳「在编辑器区显示内置浏览器面板」。
   *
   * ⚠️ 面板**不建视图**：只发信号 + 等回执（见 {@link requestBuiltinBrowserPanel}）。
   */
  readonly requestBuiltinBrowserPanel: () => void
}

/** 纯视图的输入面（无 hook：数据与回调全由容器下发，故可静态渲染断言）。 */
interface PanelViewProps {
  readonly listed: TargetsPayload | null
  readonly scan: ScanPayload | null
  readonly settings: ScanSettingsView | null
  readonly intervalValue: string
  readonly intervalDirty: boolean
  readonly autoOn: boolean
  readonly busy: boolean
  readonly error: string | null
  readonly draft: EndpointDraft
  readonly actions: PanelActions
  /** 壳是否提供内置浏览器桥（浏览器环境/老壳为 false，按钮禁用）。 */
  readonly browserAvailable: boolean
  /** 请求打开浏览器面板的失败原因（成功/未尝试为 null）。 */
  readonly browserError: string | null
  /** 请求已被编辑器区接收时的提示（未尝试/失败为 null）。 */
  readonly browserNote: string | null
}

/**
 * 「配置不存在」是**正常默认形态**（host 已按示例兜底），不是错误 ——
 * 用户没建过 `cdp-targets.json` 是常态，不该在常规面板上刷一行提示。
 * 其余 `lastError`（解析失败 / 校验失败）才是真错误，照旧给一行。
 *
 * @param lastError - host 给的配置诊断
 * @returns 是否属正常默认形态（不渲染）
 */
function isBenignConfigNote(lastError: string): boolean {
  return lastError.includes('配置文件不存在')
}

/**
 * 面板的**纯视图**（无 hook）：三块 —— 发现的端点（现场）/ 已添加的端点（配置，含删除）/
 * 手动添加端点。写动作全部经 `actions` 交给容器走**已有的** host RPC。
 *
 * 抽成纯函数是为了让「常规面板不出现调试噪声」这条判据能被真实渲染断言
 * （见 `tests/panel-copy.spec.ts`），而不是只能靠源码文本守卫。
 *
 * @param props - 视图状态与回调
 */
export function CdpPanelView(props: PanelViewProps): JSX.Element {
  const { listed, scan, settings, intervalValue, intervalDirty, autoOn, busy, error, draft, actions, browserAvailable, browserError, browserNote } = props

  const scannedLabel = scan?.scannedAt != null
    ? `上次扫描 ${new Date(scan.scannedAt).toLocaleTimeString()}`
    : null
  const onlineCount = listed?.targets.filter(t => t.disabled === null && t.reachable).length ?? 0
  /** 真错误才提示：正常默认形态（配置文件不存在）不算。 */
  const configError = listed !== null && listed.lastError !== null && !isBenignConfigNote(listed.lastError)
    ? listed.lastError
    : null
  /** 允许范围/默认值只进输入框的 title（悬浮才看得到），不占面板正文。 */
  const intervalRange = settings === null
    ? ''
    : `允许 ${settings.minIntervalMs / 1000}~${settings.maxIntervalMs / 1000} 秒，默认 ${settings.defaultIntervalMs / 1000} 秒`

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* ── intro：设计稿 intro = 13/600 标题 + 11 说明 ── */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        <span style={LABEL}>浏览器自动化</span>
        <span style={{ ...DESC, lineHeight: 1.6 }}>
          连接 Chrome、Electron 或其他开启调试端口的应用；也可以在编辑器区拉起内置浏览器。
        </span>
      </div>

      {/* ── ⓪ 内置浏览器（壳能力：主进程 WebContentsView，CDP 端口上是一个独立 page target） ── */}
      <div style={GROUP}>
        <span style={GROUP_TITLE}>内置浏览器</span>
        <div style={{ ...ROW, padding: '8px 2px' }}>
          <div style={META}>
            <span style={LABEL}>在编辑器区打开</span>
            <span style={DESC}>
              拉起一个真浏览器视图；它与主界面同端口，用 cdp_* 工具按页面标题选中它。
            </span>
          </div>
          <button
            type="button"
            data-browser-open=""
            style={{ ...BUTTON, opacity: busy || !browserAvailable ? 0.5 : 1 }}
            disabled={busy || !browserAvailable}
            onClick={actions.requestBuiltinBrowserPanel}
          >
            打开内置浏览器
          </button>
        </div>
        {browserNote !== null
          ? (
            <div style={{ padding: '4px 2px 8px' }}>
              <span
                data-browser-note=""
                style={{ fontSize: 11, color: 'var(--dsw-alias-label-secondary)' }}
              >
                {browserNote}
              </span>
            </div>
          )
          : null}
        {browserError !== null
          ? (
            <div style={{ padding: '4px 2px 8px' }}>
              <span style={{ fontSize: 11, color: 'var(--dsw-alias-state-warn-primary)' }}>{browserError}</span>
            </div>
          )
          : null}
      </div>

      {/* ── ① 扫描结果（现场有什么） ── */}
      <div style={GROUP}>
        <span style={GROUP_TITLE}>发现的端点</span>

        {/* 自动扫描：开关 + 间隔。关掉即不挂定时器（保存后立刻生效）。 */}
        <div style={ROW}>
          <div style={META}>
            <span style={LABEL}>自动扫描</span>
            <span style={DESC}>定时刷新本机端点列表</span>
          </div>
          <Switch
            checked={autoOn}
            disabled={busy || settings === null}
            label="自动扫描"
            onChange={actions.toggleAuto}
          />
        </div>

        <div style={DIVIDER} />

        {/* 间隔：只在开启时可编辑（关掉时它不生效，编辑它没有意义）。 */}
        <div style={ROW}>
          <div style={META}>
            <span style={LABEL}>扫描间隔</span>
            <span style={DESC}>秒</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input
              style={{ ...INPUT, opacity: autoOn ? 1 : 0.5 }}
              inputMode="numeric"
              aria-label="扫描间隔（秒）"
              placeholder={settings === null ? '' : String(settings.defaultIntervalMs / 1000)}
              title={intervalRange}
              value={intervalValue}
              disabled={!autoOn || busy || settings === null}
              onChange={e => actions.changeInterval(e.target.value)}
            />
            <button
              type="button"
              style={{ ...BUTTON, opacity: (!autoOn || busy || !intervalDirty) ? 0.5 : 1 }}
              disabled={!autoOn || busy || !intervalDirty}
              onClick={actions.saveInterval}
            >
              保存
            </button>
          </div>
        </div>

        <div style={DIVIDER} />

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 2px' }}>
          <button
            type="button"
            style={{ ...BUTTON, opacity: busy ? 0.5 : 1 }}
            disabled={busy}
            onClick={actions.rescan}
          >
            {busy ? '扫描中…' : '重新扫描'}
          </button>
          {scannedLabel !== null ? <span style={DESC}>{scannedLabel}</span> : null}
        </div>
        <div style={DIVIDER} />
        {scan === null || scan.targets.length === 0
          ? (
            <div style={{ padding: '10px 2px', display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span style={DESC}>未发现端点</span>
              <span style={{ ...MONO, fontSize: 11 }}>
                chrome --remote-debugging-port=9333
              </span>
            </div>
          )
          : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 2px 10px' }}>
              {scan.targets.map(t => {
                const ident = describeEndpoint(t)
                return (
                  <Card
                    key={`${t.id}-${t.port}`}
                    name={`${ident.title} · 127.0.0.1:${t.port}`}
                    meta={ident.meta}
                    state={ident.badge}
                    stateColor="var(--dsw-alias-brand-primary)"
                  />
                )
              })}
            </div>
          )}
      </div>

      {/* ── ② 已添加的端点（配置里有什么） ── */}
      <div style={GROUP}>
        <span style={GROUP_TITLE}>已添加的端点</span>
        <div style={{ ...ROW, padding: '8px 2px' }}>
          <div style={META}>
            <span style={DESC}>
              {listed === null ? '读取中…' : `在线 ${onlineCount} / 共 ${listed.targets.length}`}
            </span>
          </div>
        </div>
        <div style={DIVIDER} />
        {listed === null
          ? null
          : listed.targets.length === 0
            ? (
              <div style={{ padding: '10px 2px' }}>
                <span style={DESC}>还没有端点</span>
              </div>
            )
            : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 2px 10px' }}>
                {listed.targets.map(t => {
                  const s = statusOf(t)
                  return (
                    <Card
                      key={t.id}
                      name={`${t.id} · ${t.ip}:${t.port}`}
                      meta={t.disabled !== null
                        ? t.disabled
                        : t.description ?? (t.reachable ? '已应答 /json/version' : t.probeError ?? '无应答')}
                      state={s.text}
                      stateColor={s.color}
                      action={(
                        <button
                          type="button"
                          style={{ ...BUTTON, opacity: busy ? 0.5 : 1 }}
                          disabled={busy}
                          onClick={() => { actions.removeEndpoint(t.id) }}
                        >
                          删除
                        </button>
                      )}
                    />
                  )
                })}
              </div>
            )}
        {configError !== null
          ? (
            <div style={{ padding: '8px 2px' }}>
              <span style={{ fontSize: 11, color: 'var(--dsw-alias-state-warn-primary)' }}>
                配置问题：{configError}
              </span>
            </div>
          )
          : null}
      </div>

      {/* ── ③ 手动添加端点（通用目标无需手改 JSON） ── */}
      <div style={GROUP}>
        <span style={GROUP_TITLE}>手动添加端点</span>
        <div style={{ ...ROW, padding: '8px 2px' }}>
          <div style={META}>
            <span style={DESC}>添加扫描不到的端点</span>
          </div>
        </div>
        <div style={DIVIDER} />
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, padding: '10px 2px' }}>
          <input
            style={{ ...INPUT, width: 110 }}
            aria-label="目标 id"
            placeholder="id（如 chrome-1）"
            value={draft.id}
            disabled={busy}
            onChange={e => actions.changeDraft({ id: e.target.value })}
          />
          <input
            style={{ ...INPUT, width: 130 }}
            aria-label="监听地址（IP）"
            placeholder="127.0.0.1"
            value={draft.ip}
            disabled={busy}
            onChange={e => actions.changeDraft({ ip: e.target.value })}
          />
          <input
            style={{ ...INPUT, width: 80 }}
            inputMode="numeric"
            aria-label="CDP 端口"
            placeholder="9333"
            value={draft.port}
            disabled={busy}
            onChange={e => actions.changeDraft({ port: e.target.value })}
          />
          <input
            style={{ ...INPUT, width: 160 }}
            aria-label="描述（可选）"
            placeholder="描述（可选）"
            value={draft.description}
            disabled={busy}
            onChange={e => actions.changeDraft({ description: e.target.value })}
          />
          <button
            type="button"
            style={{ ...BUTTON, opacity: busy ? 0.5 : 1 }}
            disabled={busy}
            onClick={actions.addEndpoint}
          >
            添加
          </button>
        </div>
      </div>

      {/* 连接失败 / 操作错误照旧显示（精简掉的是调试面，不是错误面）。 */}
      {error !== null
        ? <span style={{ fontSize: 11, color: 'var(--dsw-alias-state-error-primary)' }}>{error}</span>
        : null}
    </div>
  )
}

/**
 * 「请求在编辑器区显示内置浏览器面板」信号 —— renderer → 壳的**一次性触发事件**。
 *
 * ## 为什么面板不能自己建视图
 *
 * 内置浏览器的 view 由主进程 `WebContentsView` 持有，它的**位置与尺寸只由
 * `BrowserPanel` 的占位 div 上报**。面板自己调 `openBuiltinBrowser()` 只会建出一个
 * 用默认 bounds 的 view：没有占位就没有 `setBounds`，view 落在不可见的位置 ——
 * 用户点「打开内置浏览器」**什么也看不到**（实测缺陷），还会留下与面板生命周期脱钩的
 * 孤儿 view/record。
 *
 * 故正确语义是「请编辑器区显示浏览器面板」：view 的建/关与 bounds 生命周期全部归
 * `BrowserPanel`（挂载时 open、卸载时 close），本面板**只发信号、不建 view**。
 *
 * ## 通道形态
 *
 * window CustomEvent —— 与壳的 `OPEN_SETTINGS_SECTION_EVENT`（`corum:open-settings-section`）
 * 同一形态的一次性触发信号（AGENTS 红线 1 的合法例外：写一次、发完即弃，不承载共享可变
 * 状态）。本面板与 `EditorColumn` 都在 IDE 主窗的同一个 window 里，事件同步送达。
 *
 * 回执走同名的 `corum:open-builtin-browser:ack`（`detail: { ok, reason? }`）：
 * 编辑器区被点亮/在浮窗/槽位缺席时如实回报，面板据此给用户一行可读提示，**不静默**。
 */
export const OPEN_BUILTIN_BROWSER_PANEL_EVENT = 'corum:open-builtin-browser'
/** 回执事件（`detail: { ok: boolean; reason?: string }`）。 */
export const OPEN_BUILTIN_BROWSER_PANEL_ACK_EVENT = 'corum:open-builtin-browser:ack'

/** 回执事件的 detail（失败时 `reason` 是给用户看的一句话）。 */
export interface BuiltinBrowserPanelAck {
  readonly ok: boolean
  readonly reason?: string
}

/** 壳的应答超时（编辑器区未挂载 / 没人监听时不能无限等）。 */
const BUILTIN_BROWSER_ACK_TIMEOUT_MS = 4000

/**
 * 发一次「打开浏览器面板」请求并等回执。
 *
 * **不发** `openBuiltinBrowser`（view 由 BrowserPanel 建，见 {@link OPEN_BUILTIN_BROWSER_PANEL_EVENT}）。
 *
 * @param requestId - 本次请求的关联号（回执 detail 里带回来，丢弃过期回执）
 * @returns `{ ok: true }`（编辑器区已接收）或 `{ ok: false, reason }`（没人接/失败原因）
 */
export function requestBuiltinBrowserPanel(requestId: string): Promise<BuiltinBrowserPanelAck> {
  return new Promise<BuiltinBrowserPanelAck>((resolve) => {
    if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') {
      resolve({ ok: false, reason: '当前环境没有窗口事件通道（需要桌面壳）' })
      return
    }
    const timer = setTimeout(() => {
      window.removeEventListener(OPEN_BUILTIN_BROWSER_PANEL_ACK_EVENT, onAck)
      resolve({ ok: false, reason: '编辑器区没有应答（内置浏览器面板未装配）' })
    }, BUILTIN_BROWSER_ACK_TIMEOUT_MS)
    const onAck = (event: Event): void => {
      const detail = (event as CustomEvent<{ requestId?: string } & BuiltinBrowserPanelAck>).detail
      if (detail === null || detail === undefined || detail.requestId !== requestId) return
      clearTimeout(timer)
      window.removeEventListener(OPEN_BUILTIN_BROWSER_PANEL_ACK_EVENT, onAck)
      resolve({ ok: detail.ok === true, ...(detail.reason === undefined ? {} : { reason: detail.reason }) })
    }
    window.addEventListener(OPEN_BUILTIN_BROWSER_PANEL_ACK_EVENT, onAck)
    window.dispatchEvent(new CustomEvent(OPEN_BUILTIN_BROWSER_PANEL_EVENT, { detail: { requestId } }))
  })
}

/**
 * 「浏览器自动化」设置面板（容器）：持有状态与写动作，渲染交给 {@link CdpPanelView}。
 *
 * 写动作全部走**已有的** host RPC（`upsertTarget` / `removeTarget` /
 * `setScanSettings` / `rescan`），校验只有 `targets.ts` 一份。
 *
 * 内置浏览器不在这里实现：它是**壳能力**（主进程 WebContentsView）。本面板只发
 * 「请求在编辑器区显示浏览器面板」的信号（见 {@link requestBuiltinBrowserPanel}），
 * view 的建/关与 bounds 生命周期归 `BrowserPanel`；壳缺席时按钮禁用。
 *
 * @param props.rpc - host RPC 调用器
 * @param props.close - 壳下发的关闭设置面板回调（打开浏览器后自动收起设置，让用户看见结果）
 */
export function CdpTargetsPanel({ rpc, close }: Injected & { close?: () => void }): JSX.Element {
  const [listed, setListed] = useState<TargetsPayload | null>(null)
  const [scan, setScan] = useState<ScanPayload | null>(null)
  const [settings, setSettings] = useState<ScanSettingsView | null>(null)
  const [intervalDraft, setIntervalDraft] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [browserError, setBrowserError] = useState<string | null>(null)
  const [browserNote, setBrowserNote] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  /** 壳的内置浏览器桥（红线 3：本地能力接口收窄，不 import 壳类型）。 */
  const browserBridge = (typeof window === 'undefined'
    ? undefined
    : (window as unknown as { corumDesktop?: { openBuiltinBrowser?: (url?: string) => Promise<{ ok: boolean; error?: string }> } }).corumDesktop)
  const browserAvailable = browserBridge?.openBuiltinBrowser !== undefined
  // 手动端点表单（通用目标无需手改 JSON）。
  const [draft, setDraft] = useState<EndpointDraft>({
    id: '',
    ip: '127.0.0.1',
    port: '',
    description: '',
  })

  /**
   * 载入首屏：配置（**带探活**，这样「离线」才是真结论）+ 上次自动扫描的缓存
   * + 自动扫描设置。
   *
   * 用 `lastScan` 而不是 `discoverTargets`：插件启动时已按配置扫过，
   * 首屏直接读那次结果即可 —— 开设置页这个动作不该再打一轮端口。
   */
  const load = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const [l, s, st] = await Promise.all([
        // 传 `{}`（= 无参）：网关对**空参**是放行的，只有「带了字段却不叫 input」才被拒。
        // 这三条 RPC 都不需要参数（探活与否是缺省行为），所以不做 `input` 包装。
        rpc('cdpRouter', 'listTargets', {}) as Promise<TargetsPayload>,
        rpc('cdpRouter', 'lastScan', {}) as Promise<ScanPayload>,
        rpc('cdpRouter', 'scanSettings', {}) as Promise<ScanSettingsView>,
      ])
      setListed(l)
      setScan(s)
      setSettings(st)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }, [rpc])

  /** 用户显式点「重新扫描」：走 `rescan`（真扫 + 更新缓存），再重读一遍配置探活。 */
  const rescan = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const s = await rpc('cdpRouter', 'rescan', {}) as ScanPayload
      setScan(s)
      // 扫描后重读配置与设置：实例可能刚起来，上一轮的「离线」结论需要更新；
      // 设置里的 lastScanAt 也跟着变了。
      const [l, st] = await Promise.all([
        rpc('cdpRouter', 'listTargets', {}) as Promise<TargetsPayload>,
        rpc('cdpRouter', 'scanSettings', {}) as Promise<ScanSettingsView>,
      ])
      setListed(l)
      setSettings(st)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }, [rpc])

  /**
   * 保存自动扫描设置（开关或间隔）。host 写盘后会**立刻重挂定时器**，
   * 所以返回的视图里 `activeIntervalMs` 应该马上跟着变。
   *
   * @param patch - 只改给的字段
   */
  const saveSettings = useCallback(async (patch: { autoDiscover?: boolean; scanIntervalMs?: number }) => {
    setBusy(true)
    setError(null)
    try {
      const st = await rpc('cdpRouter', 'setScanSettings', {
        // typert 网关按**形参名**取字段：本方法只有一个形参 `input`，带字段时必须套一层。
        input: patch,
      }) as ScanSettingsView
      setSettings(st)
      setIntervalDraft(null)
      // 开关刚被打开 ⇒ host 顺手扫了一次，把结果拉回来。
      setScan(await rpc('cdpRouter', 'lastScan', {}) as ScanPayload)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }, [rpc])

  useEffect(() => { void load() }, [load])

  /**
   * 手动加/改一条端点 —— 走**已有的** `cdpRouter/upsertTarget` RPC。
   *
   * 校验仍然只有 `targets.ts` 一份：未知键、非法 ip、非法 port、重复 id、重复 endpoint
   * 都由 host 抛错（fail loud），这里只把错误显示出来，不做第二套校验。
   *
   * 默认 `readOnly: true` / `allowMain: false`：通用目标默认不该被写、也不该碰主实例。
   */
  const addEndpoint = useCallback(async () => {
    const port = Number(draft.port)
    if (draft.id.trim() === '' || draft.ip.trim() === '' || !Number.isInteger(port) || port <= 0) {
      setError('id / ip 必填，port 必须是 1-65535 的整数')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await rpc('cdpRouter', 'upsertTarget', {
        // typert 网关按形参名取字段：`upsertTargetRemote(input)` 只有一个形参 `input`。
        input: {
          target: {
            id: draft.id.trim(),
            ip: draft.ip.trim(),
            port,
            readOnly: true,
            allowMain: false,
            ...(draft.description.trim() === '' ? {} : { description: draft.description.trim() }),
          },
        },
      })
      // ⚠️ `upsertTarget` 回的是**纯配置视图**（`reachable` 一律 false、`probeError: null`）
      // —— 直接拿它渲染会把「没探过」显示成「离线」。所以写完必须重新走带探活的
      // `listTargets`，状态才是真实探测结果。
      setListed(await rpc('cdpRouter', 'listTargets', {}) as TargetsPayload)
      setDraft({ id: '', ip: '127.0.0.1', port: '', description: '' })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }, [rpc, draft])

  /** 删一条已添加的端点 —— 走**已有的** `cdpRouter/removeTarget` RPC。 */
  const removeEndpoint = useCallback(async (id: string) => {
    setBusy(true)
    setError(null)
    try {
      await rpc('cdpRouter', 'removeTarget', { input: { id } })
      // 同上：删完重新探活取真实状态。
      setListed(await rpc('cdpRouter', 'listTargets', {}) as TargetsPayload)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }, [rpc])

  /** 秒是最贴近用户心智的单位；配置里存毫秒（host 契约不变）。 */
  const intervalSeconds = settings === null ? null : Math.round(settings.scanIntervalMs / 1000)
  const intervalValue = intervalDraft ?? (intervalSeconds === null ? '' : String(intervalSeconds))
  const autoOn = settings?.autoDiscover === true

  /**
   * 请求编辑器区显示内置浏览器面板（**不直接建 view**，见 {@link OPEN_BUILTIN_BROWSER_PANEL_EVENT}）。
   *
   * 成功 = 编辑器区已接收（BrowserPanel 挂载 → 它自己 open + 上报 bounds）；
   * 失败 = 壳没接（浮窗 / 槽位缺席 / 没人监听），如实给一行原因，不静默。
   */
  const requestBrowserPanel = useCallback(async () => {
    if (browserBridge?.openBuiltinBrowser === undefined) {
      setBrowserError('当前环境没有内置浏览器能力（需要桌面壳）')
      return
    }
    setBrowserError(null)
    setBrowserNote(null)
    try {
      const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`
      const ack = await requestBuiltinBrowserPanel(requestId)
      if (!ack.ok) {
        setBrowserError(ack.reason ?? '未能打开内置浏览器面板')
        return
      }
      setBrowserNote('已在编辑器区打开内置浏览器')
      // 设置面板是模态层：收起它，用户才看得见右侧刚出现的浏览器面板。
      close?.()
    } catch (e) {
      setBrowserError(e instanceof Error ? e.message : String(e))
    }
  }, [browserBridge, close])

  const actions: PanelActions = {
    rescan: () => { void rescan() },
    toggleAuto: (next) => { void saveSettings({ autoDiscover: next }) },
    changeInterval: (value) => { setIntervalDraft(value) },
    saveInterval: () => {
      const secs = Number(intervalValue)
      if (!Number.isInteger(secs) || secs <= 0) {
        setError('扫描间隔必须是正整数秒')
        return
      }
      void saveSettings({ scanIntervalMs: secs * 1000 })
    },
    changeDraft: (patch) => { setDraft({ ...draft, ...patch }) },
    addEndpoint: () => { void addEndpoint() },
    removeEndpoint: (id) => { void removeEndpoint(id) },
    requestBuiltinBrowserPanel: () => { void requestBrowserPanel() },
  }

  return (
    <CdpPanelView
      listed={listed}
      scan={scan}
      settings={settings}
      intervalValue={intervalValue}
      intervalDirty={intervalDraft !== null}
      autoOn={autoOn}
      busy={busy}
      error={error}
      draft={draft}
      actions={actions}
      browserAvailable={browserAvailable}
      browserError={browserError}
      browserNote={browserNote}
    />
  )
}

/**
 * 面板声明（落进设置 ›「扩展」分组）。
 *
 * `Component` 收到 `Injected` + 壳下发的 owner props（`close`）：打开浏览器面板后要
 * 收起设置模态层，否则用户看不到右侧刚出现的浏览器。
 */
const section = defineSettingsSection<Injected>({
  id: 'corum-cdp-router.targets',
  label: () => '浏览器自动化',
  // 走「扩展」分组，与其它插件设置同列
  order: 600,
  Component: CdpTargetsPanel,
})

/** 官方 `connection` 服务的最小能力面（只用到 `rpc.call`，红线 3：不耦合实现包类型）。 */
interface RpcConnection {
  readonly rpc: {
    call(
      channel: string,
      endpoint: string,
      payload: { args: Record<string, unknown> },
    ): Promise<
      | { readonly ok: true; readonly value: unknown }
      | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }
    >
  }
}

/**
 * 由 `connection` 造一个命名空间化 RPC 调用器。
 *
 * 不 import `@corum/plugin-sdk/client`（它 re-export 的 `makeCorumRpcCall` 会把
 * `@corum/corum-ui-base` 的样式链拉进 client bundle，见文件头注释），这里就地写
 * 三行等价实现：`connection.rpc.call('/api', '<service>/<method>', { args })`。
 *
 * @param connection - client `connection` 服务
 * @returns `rpc(service, method, args)`
 */
function makeRpc(connection: RpcConnection): RpcCaller {
  return async (service, method, args = {}) => {
    const result = await connection.rpc.call('/api', `${service}/${method}`, { args })
    if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
    return result.value
  }
}

/**
 * client 半的 inject 声明（**cordis 服务名**；与 `package.json` 的
 * `dsh.client.inject` 是两件事，那边写的是包名边）。
 *
 * ⚠️ 本模块**不能有 `export default`**：cordis 的 `Loader.unwrapExports` 对 ESM
 * 只取 `exports.default ?? exports`，一旦有 default 导出，插件对象就变成那个裸函数，
 * 命名空间上的 `inject` 被**整个丢掉** ⇒ fiber 的 inject 集合为空 ⇒ `ctx.slots`
 * 抛 `cannot get property "slots" without inject` ⇒ 该 entry apply 失败 ⇒
 * web boot 的 `assertEntriesActive` 抛错 ⇒ 整页「Failed to load plugins」，
 * `[data-session-band]` 永不出现（表现为「主界面加载超时」）。
 * 实测证据（2026-10-30，安装态 /Applications/Corum.app + CDP）：
 * `failed to apply loader entry (@corum/corum-cdp-router): cannot get property "slots" without inject`。
 */
export const inject = ['slots', 'connection']

/**
 * client 半入口：注册设置面板。
 *
 * 用 `ctx.inject([...], cb)` 等 `slots` / `connection` 就绪后再注册（红线 4：不直接
 * 摸未装配的服务）；面板要的 `rpc` 由本节声明的 `inject` 注入面下发，而不是从
 * `renderSlot` 的 owner props 里取（壳只下发 `{ close }`）。
 *
 * @param ctx - client 上下文
 */
export function apply(ctx: unknown): void {
  const face = ctx as {
    inject(names: string[], callback: (scoped: unknown) => void): void
  }
  face.inject(['slots', 'connection'], (scoped) => {
    const ready = scoped as {
      slots: unknown
      connection?: RpcConnection
    }
    if (ready.connection === undefined) return
    const rpc = makeRpc(ready.connection)
    const dispose = registerSettingsSection(ready.slots, {
      ...section,
      inject: (): Injected => ({ rpc }),
    } as never)
    // 面板随插件卸载一起消失
    ;(scoped as { effect?: (fn: () => () => void) => void }).effect?.(() => dispose)
  })
}
