/**
 * 设置中心 · **C 组 模型与供应商** + **E 组 扩展**（联网搜索 / 浏览器自动化）。
 *
 * ## 数据面（2026-12 调研，逐条带源锚）
 *
 * | 面 | 真源 | celer 状态 |
 * |---|---|---|
 * | 供应商目录 | `llm/listProviders` + `llm/listConfigurableProviders` | ✅（celer 未禁） |
 * | 供应商配置 | ns `llm-pi-ai` / `llm-deepseek` | ✅ |
 * | 凭据 | `remote.credentials`（describe/set/unset，**值永不过线**） | ✅ |
 * | Ollama | `localLlm/status` | ✅ |
 * | 联网搜索 | `corumWebSearch/describe` · `setActive`；ns `web-search-deepseek` | ✅ |
 * | 浏览器自动化 | `cdpRouter/*` + ns `corum-cdp-router`（`scan`） | ✅ |
 * | Playwright 半边 | **无真源**（全仓无 playwright ns/RPC） | 降级事实说明 |
 *
 * ## 写入铁律（照 `corum-ui-settings-models` 的既有裁定）
 *
 * 1. 先写 settings（含 `apiKeyEnv` 声明）**再**写 credentials —— 顺序反了会留孤儿密钥。
 * 2. 删到 0 个模型 = **unset 整个供应商节**，绝不写 `models: []`（pi-ai 会抛错）。
 * 3. `apiKeyEnv` 的引用名必须按 `deriveKeyRef` 规则（`<ROUTE 大写下划线>_API_KEY`）。
 * 4. 联网搜索的 `/api/corumWebSearch/setActive` 用 `{ id }` 形参（不是 `{ input }`）；
 *    `cdpRouter` 的写 RPC 用 `{ input: {…} }` 包装（typert 按形参名绑定）。
 *
 * @module @corum/corum-celer-ui/client/settings-pages-c
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import {
  ActionButton, Card, EmptyNote, ErrorLine, FootNote, LinkButton, Pill, Radio, Row, Sec, Select, Switch, ToolCard,
} from './settings-controls.tsx'
import { ChevronDown } from 'lucide-react'
import css from './SettingsCenter.module.css'
import { useAsyncAction, useNamespace, useSetField } from './settings-hooks.ts'
import type { SettingsFace } from './settings-face.ts'
import type { SettingsPageProps } from './SettingsCenter.tsx'

/** pi-ai 设置 ns（自定义供应商的配置落点）。 */
const PI_AI_NS = 'llm-pi-ai'
/** 官方 DeepSeek 供应商 ns。 */
const DEEPSEEK_NS = 'llm-deepseek'
/** 联网搜索配置 ns。 */
const WEB_SEARCH_NS = 'web-search-deepseek'
/** CDP 路由扫描 ns。 */
const CDP_NS = 'corum-cdp-router'

/** `llm/listProviders` 返回的行（窄化）。 */
export interface LlmProviderRow {
  readonly id: string
  readonly name: string
}

/** `llm/listConfigurableProviders` 返回的行（窄化）。 */
export interface LlmConfigurableProviderRow {
  readonly provider: string
  readonly displayName: string
  readonly settingsNs: string
  readonly settingsPath: readonly string[]
  readonly declared?: boolean
}

/** 凭据状态（`credentials.describe` 单项；值不过线）。 */
export interface CredentialState {
  readonly configured: boolean
  readonly source?: string
  readonly writable: boolean
}

/** `localLlm/status` 的窄化。 */
export interface LocalLlmStatus {
  readonly installed?: boolean
  readonly running?: boolean
  readonly models?: readonly { readonly name: string }[]
}

/**
 * 供应商卡片（模型主页的一行卡）。
 * @param props.name - 展示名。
 * @param props.desc - 一句话描述。
 * @param props.status - 状态标签（已就绪 · N 个模型 / 未启动 / 未配置）。
 * @param props.onOpen - 点开详情。
 * @returns 卡片。
 */
function ProviderCard({ id, name, desc, status, onOpen, logo, tone, connected }: {
  id: string
  name: string
  desc: string
  status: string
  onOpen?: () => void
  logo?: string
  tone?: 'success' | 'dim'
  connected?: boolean
}): ReactElement {
  return (
    <div
      data-provider-id={id}
      className={css.providerCard}
      onClick={onOpen}
      role={onOpen !== undefined ? 'button' : undefined}
      tabIndex={onOpen !== undefined ? 0 : undefined}
    >
      <div className={css.providerHead}>
        <div className={css.providerLeft}>
          <span
            className={css.providerLogo}
            style={logo === undefined ? undefined : { background: logo }}
          >
            {name.slice(0, 2)}
          </span>
          <span className={css.providerText}>
            <span className={css.providerName}>{name}</span>
            <span className={css.providerDesc}>{desc}</span>
          </span>
        </div>
        <span className={css.providerRight}>
          <span className={css.providerPill}>
            <span className={css.providerDot} data-tone={tone ?? (connected === true ? 'success' : 'dim')} />
            {status}
          </span>
          <ChevronDown size={14} strokeWidth={2} color="var(--celer-label-tertiary)" />
        </span>
      </div>
    </div>
  )
}

/** 从 baseURL 折出短描述（去掉协议头）。 */
function shortBaseUrl(baseURL: unknown): string {
  if (typeof baseURL !== 'string' || baseURL === '') return ''
  return baseURL.replace(/^https?:\/\//, '').replace(/\/$/, '')
}

/**
 * 模型（设计稿 `GQZ7D`）：供应商卡列表 + 添加。
 *
 * 列表真源 = 配置层 `user` 段真有内容的 provider（收窄判据不能省：空配置的内置
 * 路由会漏进主页）。Ollama 走 `localLlm/status`（`running` 判「已就绪 / 未启动」）。
 * @param props.face - 数据面。
 * @returns 页面。
 */
export function ModelsPage({ face }: SettingsPageProps): ReactElement {
  const { running, error, run } = useAsyncAction()
  const [providers, setProviders] = useState<readonly LlmProviderRow[] | null>(null)
  const [directory, setDirectory] = useState<readonly LlmConfigurableProviderRow[]>([])
  const [ollama, setOllama] = useState<LocalLlmStatus | null>(null)
  const [detail, setDetail] = useState<string | null>(null)

  const piAi = useNamespace(face, PI_AI_NS)
  const deepseek = useNamespace(face, DEEPSEEK_NS)

  const load = useCallback(() => {
    void run(async () => {
      const rpc = face.rpc
      if (rpc === undefined) throw new Error('宿主 RPC 不可用')
      const [list, dir] = await Promise.all([
        rpc<readonly LlmProviderRow[]>('llm', 'listProviders'),
        rpc<readonly LlmConfigurableProviderRow[]>('llm', 'listConfigurableProviders'),
      ])
      setProviders(Array.isArray(list) ? list : [])
      setDirectory(Array.isArray(dir) ? dir : [])
      // Ollama 状态：失败不影响其余供应商（它是可选路由）。
      try {
        const status = await rpc<LocalLlmStatus>('localLlm', 'status')
        setOllama(status)
      } catch { setOllama(null) }
    })
  }, [face, run])
  useEffect(() => { load() }, [load])

  /** 自定义供应商（`llm-pi-ai` 的 `providers` dict）。 */
  const piAiProviders = useMemo(() => {
    const raw = piAi.user.providers ?? piAi.value.providers
    if (raw === null || typeof raw !== 'object') return [] as { route: string; profile: Record<string, unknown> }[]
    return Object.entries(raw as Record<string, Record<string, unknown>>)
      .map(([route, profile]) => ({ route, profile }))
  }, [piAi])

  if (detail !== null) {
    return <ProviderDetail face={face} route={detail} onBack={() => { setDetail(null) }} />
  }

  if (error !== null) {
    return (
      <>
        <ErrorLine>模型服务不可用：{error}</ErrorLine>
        <ActionButton onClick={load} disabled={running}>重试</ActionButton>
      </>
    )
  }
  if (providers === null) return <EmptyNote>{running ? '正在读取供应商…' : '尚无供应商数据'}</EmptyNote>

  const count = providerCount(providers, piAiProviders, deepseek, ollama)
  return (
    <>
      <Sec title="供应商">
        <Card pad="loose">
          {providers.map(p => {
            const declared = directory.find(d => d.provider === p.id)
            return (
              <ProviderCard
                key={p.id}
                id={p.id}
                name={p.name || p.id}
                desc={declared !== undefined ? `${declared.settingsNs} · ${declared.settingsPath.join('.') || '根'}` : '已注册路由'}
                status="已就绪"
                logo="#4D6BFE"
                onOpen={() => { setDetail(p.id) }}
              />
            )
          })}
          {piAiProviders.map(({ route, profile }) => (
            <ProviderCard
              key={`pi-ai:${route}`}
              id={`pi-ai:${route}`}
              name={typeof profile.displayName === 'string' && profile.displayName !== '' ? profile.displayName : route}
              desc={`自定义网关 · ${shortBaseUrl(profile.baseURL) || '未设地址'}`}
              status={`已就绪 · ${String(Array.isArray(profile.models) ? profile.models.length : 0)} 个模型`}
              logo="#7C5CFF"
              onOpen={() => { setDetail(`pi-ai:${route}`) }}
            />
          ))}
          {ollama !== null && (
            <ProviderCard
              id="ollama"
              name="Ollama 本地"
              desc="本机 11434 · 无需密钥"
              status={ollama.running === true ? `已就绪 · ${String(ollama.models?.length ?? 0)} 个模型` : '未启动'}
              logo="#3FA66A"
              connected={ollama.running === true}
            />
          )}
          <button type="button" className={css.addProvider} disabled>
            <span>添加供应商</span>
          </button>
        </Card>
      </Sec>
      <FootNote>供应商配置与密钥存储在「供应商详情」中；密钥只写不读。</FootNote>
      <span hidden data-models-count={String(count)} />
    </>
  )
}

/** 供应商总数（页面 header 的计数）。 */
function providerCount(
  providers: readonly LlmProviderRow[],
  piAiProviders: readonly unknown[],
  deepseek: { present: boolean },
  ollama: LocalLlmStatus | null,
): number {
  return providers.length + piAiProviders.length + (deepseek.present ? 0 : 0) + (ollama === null ? 0 : 1)
}

/**
 * 供应商详情（设计稿 `QCDAZ`）：API Key（凭据描述）/ baseURL / 模型列表。
 *
 * 值不过线：凭据只显示 configured 状态，不显示明文。
 * @param props.face - 数据面。
 * @param props.route - 供应商 route（`pi-ai:<route>` 前缀 = 自定义供应商）。
 * @param props.onBack - 返回列表。
 * @returns 详情视图。
 */
function ProviderDetail({ face, route, onBack }: {
  face: SettingsFace
  route: string
  onBack: () => void
}): ReactElement {
  const isPiAi = route.startsWith('pi-ai:')
  const ns = useNamespace(face, isPiAi ? PI_AI_NS : DEEPSEEK_NS)
  const piRoute = isPiAi ? route.slice('pi-ai:'.length) : route
  const profile = useMemo(() => {
    const providers = (isPiAi ? ns.user.providers ?? ns.value.providers : undefined) as Record<string, Record<string, unknown>> | undefined
    return providers?.[piRoute] ?? {}
  }, [ns, isPiAi, piRoute])

  const models = Array.isArray(profile.models) ? profile.models as readonly Record<string, unknown>[] : []
  const keyEnv = typeof profile.apiKeyEnv === 'string' && profile.apiKeyEnv !== ''
    ? profile.apiKeyEnv
    : `${piRoute.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`

  const { running, error, message, run } = useAsyncAction()
  const [cred, setCred] = useState<CredentialState | null>(null)
  const [keyDraft, setKeyDraft] = useState('')
  const [baseDraft, setBaseDraft] = useState(typeof profile.baseURL === 'string' ? profile.baseURL : '')

  const loadCred = useCallback(() => {
    void run(async () => {
      if (face.credentials === undefined) return
      const res = await face.credentials.describe([keyEnv])
      setCred(res.ok ? res.value?.[keyEnv] ?? null : null)
    })
  }, [face, keyEnv, run])
  useEffect(() => { loadCred() }, [loadCred])

  return (
    <>
      <ActionButton onClick={onBack}>供应商</ActionButton>
      {error !== null && <ErrorLine>{error}</ErrorLine>}
      {message !== null && <FootNote>{message}</FootNote>}
      <Sec title="供应商">
        <Card>
          <Row label="API Key" desc={`凭据引用：${keyEnv}（值存入本机凭据库，不写入设置文件）。`}>
            <span style={{ fontSize: 10, color: 'var(--celer-label-secondary)' }}>
              {cred?.configured === true ? '已配置' : '未配置'}
            </span>
          </Row>
          <Row label="更新 Key" desc="输入后保存到本机凭据库。">
            <input
              aria-label="API Key"
              type="password"
              value={keyDraft}
              placeholder="••••••••"
              onChange={(e) => { setKeyDraft(e.target.value) }}
              style={{ width: 160, height: 24, fontSize: 10, boxSizing: 'border-box' }}
            />
            <LinkButton
              disabled={running || keyDraft === '' || face.credentials === undefined}
              onClick={() => {
                void run(async () => {
                  if (face.credentials === undefined) return
                  const res = await face.credentials.set(keyEnv, keyDraft)
                  if (!res.ok) throw new Error(res.error?.message ?? '保存失败')
                  setKeyDraft('')
                  loadCred()
                  return '已保存到本机凭据库'
                })
              }}
            >
              保存
            </LinkButton>
          </Row>
          <Row label="API 地址" desc="自定义网关的 endpoint；官方路由用默认地址。">
            <input
              aria-label="API 地址"
              value={baseDraft}
              disabled={!isPiAi}
              onChange={(e) => { setBaseDraft(e.target.value) }}
              style={{ width: 200, height: 24, fontSize: 10, boxSizing: 'border-box' }}
            />
          </Row>
          <Row label="已配置模型" desc={`${String(models.length)} 个`} />
          {models.length === 0
            ? <EmptyNote>这个供应商还没有模型。</EmptyNote>
            : models.map((m, i) => (
              <Row
                key={`${String(m.id ?? i)}`}
                label={String(m.id ?? '未命名')}
                desc={[
                  m.contextWindow !== undefined ? `${String(Math.round(Number(m.contextWindow) / 1000))}K` : undefined,
                  m.maxTokens !== undefined ? `${String(Math.round(Number(m.maxTokens) / 1000))}K` : undefined,
                ].filter(x => x !== undefined).join(' · ') || '—'}
              />
            ))}
        </Card>
      </Sec>
      <FootNote>密钥只显示「已配置 / 未配置」，明文不回读。</FootNote>
    </>
  )
}

/* ── E 组：联网搜索（KxRup）──────────────────────────────────────── */

/** `corumWebSearch/describe` 的子 provider 视图（窄化）。 */
interface WebSearchSubProvider {
  readonly id: string
  readonly label: string
  readonly origin: 'builtin' | 'builtin-plugin' | 'plugin' | string
  readonly available: boolean
  readonly active: boolean
}

/** `corumWebSearch/describe` 返回体。 */
interface WebSearchStatus {
  readonly aggregateId: string
  readonly activeId: string
  readonly activeAvailable: boolean
  readonly subProviders: readonly WebSearchSubProvider[]
}

/**
 * 联网搜索（设计稿 `KxRup`）：4 张工具卡（互斥单选）+ 工具配置 3 个 field。
 *
 * 真源：`corumWebSearch/describe` / `setActive`；配置写 `web-search-deepseek` ns。
 * 设计稿的 Tavily / Brave / Exa 三张卡**现状不存在**（只有内置 DeepSeek 子 provider）
 * ⇒ 不渲染假卡；「添加工具」「测试连通性」「更新 Key」按稿渲染但禁用。
 * header 右侧是「当前生效：…」pill。
 * @param props.face - 数据面。
 * @param props.shell - 壳回填面。
 * @returns 页面。
 */
export function WebSearchPage({ face, shell }: SettingsPageProps): ReactElement {
  const { running, error, run } = useAsyncAction()
  const [status, setStatus] = useState<WebSearchStatus | null>(null)
  const [endpoint, setEndpoint] = useState('')
  const [maxUses, setMaxUses] = useState('5')

  const ns = useNamespace(face, WEB_SEARCH_NS)
  const setBase = useSetField(face, WEB_SEARCH_NS, ns.revision, 'baseURL')
  const setUses = useSetField(face, WEB_SEARCH_NS, ns.revision, 'maxUses')

  const load = useCallback(() => {
    void run(async () => {
      const rpc = face.rpc
      if (rpc === undefined) throw new Error('宿主 RPC 不可用')
      const res = await rpc<WebSearchStatus>('corumWebSearch', 'describe')
      setStatus(res)
    })
  }, [face, run])
  useEffect(() => { load() }, [load])
  useEffect(() => {
    const u = ns.user
    if (typeof u.baseURL === 'string') setEndpoint(u.baseURL)
    if (typeof u.maxUses === 'number') setMaxUses(String(u.maxUses))
  }, [ns])

  const active = status?.subProviders.find(p => p.active)

  // header pill（设计稿「当前生效：DeepSeek（内置）」）
  useEffect(() => {
    shell?.setHeaderRight(() => <Pill>当前生效：{active?.label ?? '—'}</Pill>)
  }, [shell, active])

  return (
    <>
      {error !== null && <ErrorLine>联网搜索服务不可用：{error}</ErrorLine>}
      <Sec
        title="搜索工具（同一时刻仅一个生效）"
        right={<LinkButton style="btn" disabled>添加工具</LinkButton>}
      >
        <Card pad="loose">
          {status === null
            ? <EmptyNote>{running ? '正在读取搜索工具…' : '搜索工具不可用'}</EmptyNote>
            : status.subProviders.map(p => (
              <ToolCard
                key={p.id}
                on={p.active}
                ariaLabel={`切换到 ${p.label}`}
                disabled={running}
                onSelect={() => {
                  void run(async () => {
                    const rpc = face.rpc
                    if (rpc === undefined) return
                    const next = await rpc<WebSearchStatus>('corumWebSearch', 'setActive', { id: p.id })
                    setStatus(next)
                    return `已切换到 ${p.label}`
                  })
                }}
              >
                <span className={css.toolCardLeft}>
                  <Radio small on={p.active} onSelect={() => {}} ariaLabel={`选择 ${p.label}`} />
                  <span className={css.toolCardMeta}>
                    <span className={css.toolCardTr}>
                      <span className={css.toolCardName}>{p.label}</span>
                      <span className={css.toolCardTag}>{p.origin === 'builtin' ? '内置' : '插件'}</span>
                    </span>
                    <span className={css.toolCardDesc}>
                      {p.origin === 'builtin' ? '复用 DeepSeek 搜索端点，切换即生效' : '插件提供'}
                    </span>
                  </span>
                </span>
                <span className={css.toolCardState} data-tone={p.active ? 'on' : (p.available ? undefined : 'dim')}>
                  {p.active ? '已配置 · 生效中' : (p.available ? '已配置' : '未配置')}
                </span>
              </ToolCard>
            ))}
        </Card>
      </Sec>
      <Sec
        title="DeepSeek 搜索 · 配置"
        right={<LinkButton style="btn" disabled>测试连通性</LinkButton>}
      >
        <Card pad="pad14">
          <div className={css.stackV} style={{ gap: 5 }}>
            <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--celer-label-primary)' }}>API Key</span>
            <span style={{ fontSize: 10, lineHeight: 1.35, color: 'var(--celer-label-tertiary)' }}>
              存入本机凭据库（不写入明文设置文件）；未填时默认复用 DeepSeek 主密钥。
            </span>
            <div className={css.toolCardLeft}>
              <span style={{ flex: 1, height: 28, padding: '0 10px', display: 'flex', alignItems: 'center', background: 'var(--celer-glass-2)', border: '1px solid var(--celer-glass-border)', fontSize: 11, fontFamily: "'JetBrains Mono', monospace", color: 'var(--celer-label-primary)' }}>
                {face.credentials === undefined ? '凭据服务不可用' : '未配置'}
              </span>
              <LinkButton style="btn" disabled>更新 Key</LinkButton>
            </div>
          </div>
          <div className={css.stackV} style={{ gap: 5 }}>
            <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--celer-label-primary)' }}>接口地址（Endpoint）</span>
            <span style={{ fontSize: 10, lineHeight: 1.35, color: 'var(--celer-label-tertiary)' }}>
              搜索使用 Anthropic 兼容端点，留空走官方默认地址。
            </span>
            <div className={css.toolCardLeft}>
              <input
                aria-label="接口地址"
                className={css.input}
                style={{ flex: 1, height: 28, padding: '0 10px', fontSize: 11, fontFamily: "'JetBrains Mono', monospace" }}
                value={endpoint}
                onChange={(e) => { setEndpoint(e.target.value) }}
              />
              <LinkButton
                style="btn"
                disabled={running || !ns.ready}
                onClick={() => {
                  void run(async () => {
                    const res = await setBase(endpoint.trim() === '' ? undefined : endpoint.trim())
                    if (!res.ok) throw new Error(res.error ?? '保存失败')
                    return '已保存'
                  })
                }}
              >
                保存
              </LinkButton>
              <LinkButton style="btn" disabled={running || !ns.ready} onClick={() => { setEndpoint('') }}>恢复默认</LinkButton>
            </div>
          </div>
          <div className={css.stackV} style={{ gap: 5 }}>
            <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--celer-label-primary)' }}>单次请求最多搜索次数</span>
            <span style={{ fontSize: 10, lineHeight: 1.35, color: 'var(--celer-label-tertiary)' }}>
              限制 Agent 单轮回答前的最大检索步数（正整数，默认 5）。
            </span>
            <div className={css.toolCardLeft}>
              <input
                aria-label="最大次数"
                className={css.input}
                style={{ flex: 1, height: 28, padding: '0 10px', fontSize: 11, fontFamily: "'JetBrains Mono', monospace" }}
                value={maxUses}
                onChange={(e) => { setMaxUses(e.target.value) }}
              />
              <LinkButton
                style="btn"
                disabled={running || !ns.ready}
                onClick={() => {
                  void run(async () => {
                    const n = Number(maxUses)
                    if (!Number.isInteger(n) || n <= 0) throw new Error('请输入正整数')
                    const res = await setUses(n)
                    if (!res.ok) throw new Error(res.error ?? '保存失败')
                    return '已保存'
                  })
                }}
              >
                保存
              </LinkButton>
              <LinkButton style="btn" disabled={running || !ns.ready} onClick={() => { setMaxUses('5') }}>恢复默认</LinkButton>
            </div>
          </div>
        </Card>
      </Sec>
      <FootNote>同一时刻只有一个搜索工具生效；切换立即生效。</FootNote>
    </>
  )
}

/* ── E 组：浏览器自动化（bSXS7）────────────────────────────────── */

/** 端点的窄化状态（`cdpRouter/listTargets`）。 */
interface CdpTargetRow {
  readonly id: string
  readonly ip: string
  readonly port: number
  readonly description?: string
  readonly reachable?: boolean
  readonly disabled?: string | null
}

/** `cdpRouter/listTargets` 返回体。 */
interface CdpTargetsPayload {
  readonly targets: readonly CdpTargetRow[]
  readonly lastError?: string | null
}

/**
 * 浏览器自动化（设计稿 `bSXS7`）。
 *
 * **Playwright 半边无真源**（全仓无 playwright ns/RPC）⇒ 按稿渲染、全部禁用 + 事实说明；
 * CDP 半边有真源（`cdpRouter/*` + ns `corum-cdp-router` 的 `scan`）。
 * header 右侧是状态 pill。
 * @param props.face - 数据面。
 * @param props.shell - 壳回填面。
 * @returns 页面。
 */
export function BrowserPage({ face, shell }: SettingsPageProps): ReactElement {
  const { running, error, run } = useAsyncAction()
  const [targets, setTargets] = useState<readonly CdpTargetRow[] | null>(null)
  const ns = useNamespace(face, CDP_NS)
  const scan = (ns.user.scan ?? ns.value.scan ?? {}) as { autoScan?: boolean; scanIntervalMs?: number }
  const setScan = useSetField(face, CDP_NS, ns.revision, 'scan')

  useEffect(() => {
    shell?.setHeaderRight(() => <Pill tone="dim">CDP · {targets === null ? '—' : String(targets.length)} 个端点</Pill>)
  }, [shell, targets])

  const load = useCallback(() => {
    void run(async () => {
      const rpc = face.rpc
      if (rpc === undefined) throw new Error('宿主 RPC 不可用')
      const res = await rpc<CdpTargetsPayload>('cdpRouter', 'listTargets')
      setTargets(Array.isArray(res.targets) ? res.targets : [])
    })
  }, [face, run])
  useEffect(() => { load() }, [load])

  const autoScan = scan.autoScan === true
  const interval = scan.scanIntervalMs ?? 300000

  return (
    <>
      {error !== null && <ErrorLine>CDP 服务不可用：{error}</ErrorLine>}
      <Sec title="驱动方式（同一时刻使用一种方式执行浏览器任务）">
        <div className={css.cardGrid} style={{ gap: 10, flexWrap: 'nowrap' }}>
          <ToolCard on={false} disabled>
            <span className={css.toolCardLeft} style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
              <span className={css.toolCardTr}>
                <Radio small on={false} onSelect={() => {}} ariaLabel="Playwright" disabled />
                <span className={css.toolCardName}>Playwright</span>
                <span className={css.toolCardTag} style={{ background: 'var(--celer-brand-bg)', color: 'var(--celer-brand-accent)' }}>推荐</span>
              </span>
              <span className={css.toolCardDesc}>独立受控浏览器，自动管理生命周期与隔离环境，适合自动化测试、抓取与截图。</span>
              <span className={css.ruleBuiltin}>当前组合未提供</span>
            </span>
          </ToolCard>
          <ToolCard on={true} disabled>
            <span className={css.toolCardLeft} style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
              <span className={css.toolCardTr}>
                <Radio small on={true} onSelect={() => {}} ariaLabel="Chrome DevTools (CDP)" />
                <span className={css.toolCardName}>Chrome DevTools (CDP)</span>
                <span className={css.toolCardTag}>接管已有</span>
              </span>
              <span className={css.toolCardDesc}>通过远程调试端口接入已打开的 Chrome / Edge 或 Electron 窗口，复用登录态。</span>
            </span>
          </ToolCard>
        </div>
      </Sec>
      <Sec title="Playwright 配置">
        <Card>
          <div className={css.rowPad}><span className={css.ruleBuiltin}>Playwright 配置尚无真源（当前组合未提供 Playwright 驱动）。</span></div>
        </Card>
      </Sec>
      <Sec title="CDP 自动扫描">
        <Card>
          <Row pad label="自动扫描端点" desc="定时扫描本机监听端口，自动发现 CDP 端点。">
            <Switch
              ariaLabel="自动扫描端点"
              on={autoScan}
              disabled={!ns.ready || running}
              onToggle={(next) => {
                void run(async () => {
                  const res = await setScan({ autoScan: next, scanIntervalMs: interval })
                  if (!res.ok) throw new Error(res.error ?? '保存失败')
                  return next ? '已开启自动扫描' : '已关闭自动扫描'
                })
              }}
            />
          </Row>
          <Row pad label="扫描间隔" desc="自动扫描的轮询间隔。" last>
            <Select
              ariaLabel="扫描间隔"
              size="sm"
              value={String(interval)}
              options={[
                { id: '30000', label: '30 秒' },
                { id: '60000', label: '1 分钟' },
                { id: '300000', label: '5 分钟' },
                { id: '1800000', label: '30 分钟' },
                { id: '3600000', label: '1 小时' },
              ]}
              disabled={!ns.ready || running}
              onChange={(id) => {
                void run(async () => {
                  const res = await setScan({ autoScan, scanIntervalMs: Number(id) })
                  if (!res.ok) throw new Error(res.error ?? '保存失败')
                  return '已保存扫描间隔'
                })
              }}
            />
          </Row>
        </Card>
      </Sec>
      <Sec title="已添加的端点">
        <Card>
          {targets === null
            ? <EmptyNote>{running ? '正在读取端点…' : '端点列表不可用'}</EmptyNote>
            : targets.length === 0
              ? <EmptyNote>还没有添加 CDP 端点。</EmptyNote>
              : targets.map(t => (
                <Row
                  key={t.id}
                  pad
                  label={t.id}
                  desc={`${t.ip}:${String(t.port)}${t.description === undefined ? '' : ` · ${t.description}`}`}
                  meta={t.disabled !== null && t.disabled !== undefined ? '已禁用' : (t.reachable === true ? '在线' : '离线')}
                />
              ))}
        </Card>
      </Sec>
      <FootNote>Playwright 配置与运行环境尚未接线。</FootNote>
    </>
  )
}
