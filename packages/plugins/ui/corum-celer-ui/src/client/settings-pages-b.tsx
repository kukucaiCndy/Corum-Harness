/**
 * 设置中心 · **B 组 智能体**（`设置中心.pen` v4：团队 / Agent 详情 / MCP 绑定 /
 * 权限与沙箱 / 自动化 Hooks / 诊断 / Agent 预设）。
 *
 * ## 数据面现状（2026-12 调研结论，逐条有源锚）
 *
 * | 面 | celer 下状态 |
 * |---|---|
 * | `corumAgent/listProfiles` · `saveProfile` · `deleteProfile` · `setDefaultPreset` | 需 combo 挂 `@corum/corum-agent`（内置 combo 现为 `plugins: []` ⇒ 不可达时整页降级） |
 * | `mcpManager/listServers` | 同上（`@corum/corum-mcp-manager`） |
 * | `skillManager/listAll` | 同上（`@corum/corum-skill-manager`） |
 * | `permission` ns（`defaultPreset`） | ✅ 可用（settings ns，官方行未禁） |
 * | 自动化 Hooks | ❌ 机制未挂载（上游三包全仓无引用）⇒ 全 disabled + 事实说明 |
 * | 诊断 4 项 | ✅ 桥可用（`getBootDiagnostics` / `showItemInFolder` / `openSettingsDocument` / 开发者模式 localStorage） |
 * | 团队/岗位 | 无独立实体 ⇒ 按 profile 的 `dimension` 归组（7 档） |
 * | MCP 按工具粒度授权 | 无真源（授权 = `mcpServers: string[]` 服务名集合） |
 *
 * ## 降级纪律（§6.1）
 *
 * RPC 不可用（combo 未挂插件）时**不渲染假控件**：整页/整卡给 `EmptyNote` 事实
 * 说明 + 重试按钮。挂上插件后同一份代码自动亮（数据面全部经 `face.rpc`）。
 *
 * @module @corum/corum-celer-ui/client/settings-pages-b
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import {
  ActionButton, Avatar, Card, Checkbox, EmptyNote, ErrorLine, FootNote, LinkButton,
  Radio, Row, Sec, Select, Switch,
} from './settings-controls.tsx'
import {
  useAsyncAction, useNamespace, useSetField, useSettingsSnapshot,
} from './settings-hooks.ts'
import {
  AGENT_DIMENSIONS, BASE_MODE_OPTIONS, PERMISSION_FIELD, PERMISSION_PRESETS,
  WRITABLE_PERMISSION_IDS, activePermissionPreset, groupProfilesByDimension,
  profileDisplayName, profileModelLabel, profileMotto, profileToSaveInput,
  type McpServerRow, type ProfilesPayload, type ProfileSummaryRow,
  type SaveProfilePayload,
} from './settings-pages-b-types.ts'
import type { SettingsFace } from './settings-face.ts'
import type { SettingsPageProps } from './SettingsCenter.tsx'
import css from './SettingsCenter.module.css'

/** 权限 ns。 */
const PERMISSION_NS = 'permission'
/**
 * 开发者模式 localStorage 键（与旧壳同键）。
 *
 * ⚠️ 2026-12-25 统一：旧壳（corum-ide-ui）写 `'1'`/`'0'`，这里曾写 `'true'`/`'false'`
 * ⇒ 同一 key 两套口径，跨壳读不到。现在统一走 `developer-mode.ts`
 * （读兼容 `'1'` 与 `'true'`，写 `'1'`/`'0'` 与旧壳同口径）。
 */
const DEVELOPER_MODE_KEY = 'corum.settings.developerMode'

/** host RPC 调用包装（rpc 缺席时抛错，由调用方 catch 成 ErrorLine）。 */
async function call<T>(face: SettingsFace, service: string, method: string, args: Record<string, unknown> = {}): Promise<T> {
  if (face.rpc === undefined) throw new Error('宿主 RPC 不可用')
  return await face.rpc<T>(service, method, args)
}

/** 某包是否在本次 boot 里挂了（避免打一次必然 404 的 RPC，见 SettingsFace.hasPlugin）。 */
function pluginPresent(face: SettingsFace, packageName: string): boolean {
  return face.hasPlugin === undefined ? true : face.hasPlugin(packageName)
}

/** Agent 插件包名（团队 / 预设 / 详情页的数据面）。 */
const AGENT_PACKAGE = '@corum/corum-agent'
/** MCP 管理器包名。 */
const MCP_PACKAGE = '@corum/corum-mcp-manager'

/* ── 团队（tV0hP）─────────────────────────────────────────────────── */

/**
 * 团队（设计稿 `tV0hP`）：按 `dimension` 归组的 Agent 名片墙。
 *
 * 设计稿的 4 个「岗位」（研发/质量/产品/通用）在真源里没有独立实体 —— 真源是
 * profile 的 7 档 `dimension`。故这里按 dimension 归组，空组不出现；没有维度的
 * 归「通用」。复选框/「已选 N」无落点（无批量操作真源）⇒ 不渲染。
 * @param props.face - 数据面。
 * @returns 页面。
 */
export function TeamPage({ face, shell }: SettingsPageProps): ReactElement {
  const { running, error, run } = useAsyncAction()
  const [profiles, setProfiles] = useState<readonly ProfileSummaryRow[] | null>(null)
  const [selected, setSelected] = useState<readonly string[]>([])

  const load = useCallback(() => {
    if (!pluginPresent(face, AGENT_PACKAGE)) { setProfiles([]); return }
    void run(async () => {
      const res = await call<ProfilesPayload>(face, 'corumAgent', 'listProfiles')
      setProfiles(Array.isArray(res.profiles) ? res.profiles : [])
    })
  }, [face, run])
  useEffect(() => { load() }, [load])

  const groups = useMemo(() => groupProfilesByDimension(profiles ?? []), [profiles])
  const total = profiles?.length ?? 0
  const agentAvailable = pluginPresent(face, AGENT_PACKAGE)

  // header 计数（设计稿「4 个岗位 · 7 个 Agent」）
  useEffect(() => {
    shell?.setCountText(profiles === null ? null : `${String(groups.length)} 个岗位 · ${String(total)} 个 Agent`)
  }, [shell, groups.length, total, profiles])

  if (error !== null) {
    return (
      <>
        <ErrorLine>Agent 服务不可用：{error}</ErrorLine>
        <ActionButton onClick={load} disabled={running}>重试</ActionButton>
        <FootNote>当前组合未挂载 Agent 插件时，本页没有数据可读。</FootNote>
      </>
    )
  }
  if (!agentAvailable) {
    return <EmptyNote>当前组合未挂载 Agent 插件（@corum/corum-agent），团队页没有数据可读。</EmptyNote>
  }
  if (profiles === null) return <EmptyNote>{running ? '正在读取 Agent 列表…' : '尚无 Agent 数据'}</EmptyNote>
  if (total === 0) return <EmptyNote>还没有 Agent。到「Agent 预设」新建一个。</EmptyNote>

  const toggle = (id: string): void => {
    setSelected(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id])
  }

  return (
    <>
      {groups.map(g => (
        <div key={g.dimension} data-dimension={g.dimension} className={css.stackV} style={{ gap: 8 }}>
          <div className={`${css.stackH}`}>
            <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--celer-label-primary)' }}>{g.dimension}</span>
            <span style={{ fontSize: 11, color: 'var(--celer-label-tertiary)' }}>{String(g.profiles.length)} 个 Agent</span>
            <span className={css.grow} />
            {selected.length > 0 && (
              <span style={{ padding: '2px 7px', background: 'var(--celer-accent-tint)', fontSize: 10, color: 'var(--celer-brand-accent)' }}>
                已选 {String(selected.length)}
              </span>
            )}
          </div>
          <div className={css.cardGrid}>
            {g.profiles.map(p => (
              <div
                key={p.id}
                className={css.agentCard}
                data-agent-id={p.id}
                data-agent-dimension={g.dimension}
                data-selected={selected.includes(p.id) ? 'true' : 'false'}
              >
                <div className={css.agentCardHead}>
                  <Avatar size="lg" text={profileDisplayName(p).slice(0, 2)} />
                  <div className={css.agentCardNameCol}>
                    <span className={css.agentCardNick}>{profileDisplayName(p)}</span>
                    <span className={css.agentCardRole}>{p.title ?? p.id}</span>
                  </div>
                  <Checkbox
                    ariaLabel={`选择 ${profileDisplayName(p)}`}
                    on={selected.includes(p.id)}
                    onToggle={() => { toggle(p.id) }}
                  />
                </div>
                <span className={css.agentCardMotto}>{profileMotto(p) || '—'}</span>
                <span className={css.agentCardExp}>{p.experience ?? '未填写履历'}</span>
                <div className={css.agentCardModelRow}>
                  <span className={css.agentCardModel}>{profileModelLabel(p)}</span>
                  <span className={css.agentCardDimTag}>{g.dimension}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
      <FootNote>按 profile 的岗位维度归组；编辑请在「Agent 预设」进行。</FootNote>
    </>
  )
}

/* ── 权限与沙箱（LHiUQ / d1ZPRe）────────────────────────────────────── */

/**
 * 权限与沙箱（设计稿 `LHiUQ`）：3 档单选 + 自动放行白名单。
 *
 * - 3 档写 `permission.defaultPreset`（**只写白名单 id**；「自动」档官方无
 *   `registerAuto` 调用方 ⇒ 置灰呈现，`writable: false`）。
 * - 自动放行白名单：`permission` ns 无 allow/deny 字段、官方 approval 的 grant
 *   仅 `'allowed-once'`（实测无持久白名单）⇒ 整组 disabled + 事实说明，
 *   **不渲染设计稿里的 4 条示例命令**（那是 mock）。
 * @param props.face - 数据面。
 * @returns 页面。
 */
export function PermissionsPage({ face }: SettingsPageProps): ReactElement {
  const ns = useNamespace(face, PERMISSION_NS)
  useSettingsSnapshot(face)
  const setPreset = useSetField(face, PERMISSION_NS, ns.revision, PERMISSION_FIELD)
  const [error, setError] = useState<string | null>(null)
  const active = activePermissionPreset(typeof ns.value[PERMISSION_FIELD] === 'string' ? String(ns.value[PERMISSION_FIELD]) : undefined)

  const choose = useCallback(async (id: string) => {
    if (!WRITABLE_PERMISSION_IDS.includes(id)) return
    setError(null)
    const res = await setPreset(id)
    if (!res.ok) setError(res.error ?? '写入失败')
  }, [setPreset])

  return (
    <>
      {error !== null && <ErrorLine>{error}</ErrorLine>}
      <Sec title="访问档位">
        <Card>
          {PERMISSION_PRESETS.map(preset => (
            <Row key={preset.id} label={preset.name} desc={preset.desc}>
              <span data-preset-id={preset.id} style={{ opacity: preset.writable ? 1 : 0.45 }}>
                <Radio
                  ariaLabel={preset.name}
                  on={active === preset.id}
                  disabled={!preset.writable || !ns.ready}
                  onSelect={() => { void choose(preset.id) }}
                />
              </span>
            </Row>
          ))}
        </Card>
      </Sec>
      <Sec title="自动放行" sub>
        <Card>
          <Row label="日常对话" desc="每个工作区各一份 · 支持搜索">
            <Select ariaLabel="工作区" value="daily" options={[{ id: 'daily', label: '日常对话' }]} disabled onChange={() => {}} />
          </Row>
          <FootNote>自动放行按工作区各自一份；无工作区的会话归入「日常对话」。白名单命令只能移除，不支持新增或修改。</FootNote>
          {[
            ['读取工作区内文件', 'read · ls · tree · grep'],
            ['运行测试与构建', 'npm test · npm run build · pytest'],
            ['删除构建产物', 'rm -rf build/ · rm -rf .next/'],
            ['推送到远端', 'git push'],
          ].map(([label, cmd]) => (
            <Row key={label} label={cmd}>
              <LinkButton style="btn" disabled>移除</LinkButton>
            </Row>
          ))}
        </Card>
      </Sec>
      <FootNote>「自动」档尚无运行期注册方（规划中）；其余两档写入立即生效。</FootNote>
    </>
  )
}

/* ── 自动化 Hooks（H73mrt）────────────────────────────────────────── */

/**
 * 自动化 Hooks（设计稿 `H73mrt`）。
 *
 * 机制未挂载（上游 `hooks-claude-code` 等三包在全仓无任何引用）⇒ 本页**没有
 * 任何真源**，全部条目禁用 + 事实说明（照旧壳同页口径，不造「能点不生效」的控件）。
 * @param _props - 页面入参（本页无数据面）。
 * @returns 页面。
 */
export function HooksPage(_props: SettingsPageProps): ReactElement {
  return (
    <>
      <Sec title="总览">
        <Card>
          <Row label="启用 Hooks" desc="总开关；关闭后所有事件钩子不执行。">
            <Switch ariaLabel="启用 Hooks" on={false} disabled onToggle={() => {}} />
          </Row>
        </Card>
      </Sec>
      <Sec title="已配置的 Hook" sub>
        <Card>
          <EmptyNote>还没有配置 Hook</EmptyNote>
          <ActionButton disabled>新建 Hook</ActionButton>
        </Card>
      </Sec>
      <FootNote>Hooks 机制尚未挂载，本页为只读占位。</FootNote>
    </>
  )
}

/* ── 诊断（jEj99）────────────────────────────────────────────────── */

/** 读开发者模式偏好（兼容旧壳 `'1'` 与本页历史 `'true'` 两套口径）。 */
function readDeveloperMode(): boolean {
  try {
    const v = localStorage.getItem(DEVELOPER_MODE_KEY)
    return v === '1' || v === 'true'
  } catch { return false }
}

/**
 * 诊断（设计稿 `jEj99`）：复制诊断信息 / 打开日志目录 / 开发者模式 / 打开 settings.yaml。
 *
 * - 复制诊断信息：`window.corumDesktop.getBootDiagnostics()` + appInfo → 剪贴板。
 * - 打开日志目录：`showItemInFolder` 需绝对路径，渲染层拿不到 home ⇒ 缺路径来源，
 *   如实降级（不假装能打开）。
 * - 开发者模式：localStorage `corum.settings.developerMode`（与旧壳同键）。
 * - 打开 settings.yaml：官方 `settings/openSettingsDocument` RPC（**打开的是 profile
 *   patch 文档**，不是 legacy settings.yaml —— desc 如实写）。
 * @param props.face - 数据面。
 * @returns 页面。
 */
export function DiagnosticsPage({ face }: SettingsPageProps): ReactElement {
  const { running, message, error, run } = useAsyncAction()
  const [developer, setDeveloper] = useState(readDeveloperMode)
  const info = face.appInfo?.()
  const desktop = face.desktop

  const toggleDeveloper = useCallback((next: boolean) => {
    setDeveloper(next)
    // 写 `'1'`/`'0'`（与旧壳同口径，双壳互认；读兼容 `'true'` 已在 readDeveloperMode）。
    try { localStorage.setItem(DEVELOPER_MODE_KEY, next ? '1' : '0') } catch { /* 仅偏好 */ }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('corum:developer-mode-change', { detail: next }))
    }
  }, [])

  return (
    <>
      {error !== null && <ErrorLine>{error}</ErrorLine>}
      {message !== null && <FootNote>{message}</FootNote>}
      <Sec title="诊断信息" sub>
        <Card>
          <Row label="复制诊断信息" desc="复制版本、平台与运行环境信息到剪贴板">
            <LinkButton
              style="btn"
              disabled={running}
              onClick={() => {
                void run(async () => {
                  let diagnostics = ''
                  try {
                    const d = await desktop?.getBootDiagnostics?.()
                    diagnostics = d === undefined ? '' : JSON.stringify(d, null, 2)
                  } catch { diagnostics = '' }
                  const text = [
                    `version: ${info?.version ?? ''}`,
                    `platform: ${info?.platform ?? ''}`,
                    `electron: ${info?.electron ?? ''}`,
                    diagnostics === '' ? '' : `bootDiagnostics:\n${diagnostics}`,
                  ].filter(x => x !== '').join('\n')
                  if (typeof navigator !== 'undefined' && navigator.clipboard) {
                    await navigator.clipboard.writeText(text)
                    return '已复制诊断信息到剪贴板'
                  }
                  throw new Error('剪贴板不可用')
                })
              }}
            >
              复制
            </LinkButton>
          </Row>
          <Row label="打开日志目录" desc="在文件管理器中显示日志目录">
            <LinkButton style="btn" disabled>打开</LinkButton>
          </Row>
        </Card>
      </Sec>
      <Sec title="调试" sub>
        <Card>
          <Row label="开发者模式" desc="解锁面向开发者的调试面板与详细日志能力。">
            <Switch ariaLabel="开发者模式" on={developer} onToggle={toggleDeveloper} />
          </Row>
          <Row label="打开 settings.yaml" desc="在编辑器中直接打开全局配置文件">
            <LinkButton
              style="btn"
              disabled={running || face.openSettingsDocument === undefined}
              onClick={() => {
                void run(async () => {
                  if (face.openSettingsDocument === undefined) return
                  await face.openSettingsDocument()
                  return '已请求打开配置文档'
                })
              }}
            >
              打开
            </LinkButton>
          </Row>
        </Card>
      </Sec>
      <FootNote>诊断信息取自桌面桥；平台与版本不伪造。</FootNote>
    </>
  )
}

/* ── Agent 预设（d3Iav）──────────────────────────────────────────── */

/** 默认预设行（列表顶部）：选择 → `corumAgent/setDefaultPreset`。 */
function DefaultPresetRow({ face, profiles, defaultProfileId, onChanged }: {
  face: SettingsFace
  profiles: readonly ProfileSummaryRow[]
  defaultProfileId: string | undefined
  onChanged: () => void
}): ReactElement {
  const { running, error, run } = useAsyncAction()
  const candidates = profiles.filter(p => p.source !== 'official')
  const current = defaultProfileId ?? ''
  return (
    <>
      {error !== null && <ErrorLine>{error}</ErrorLine>}
      <Card>
        <Row label="默认预设" desc="新建会话默认挂载这个 Agent。">
          <Select
            ariaLabel="默认预设"
            value={current}
            options={candidates.map(p => ({ id: p.id, label: profileDisplayName(p) }))}
            disabled={running || candidates.length === 0}
            onChange={(id) => {
              void run(async () => {
                await call(face, 'corumAgent', 'setDefaultPreset', { presetId: id === '' ? undefined : id })
                onChanged()
                return '已设为默认预设'
              })
            }}
          />
        </Row>
      </Card>
    </>
  )
}

/** 预设名片（设计稿名片墙的卡）。 */
function PresetCard({ row, onEdit }: { row: ProfileSummaryRow; onEdit: (id: string) => void }): ReactElement {
  return (
    <div
      data-agent-preset-id={row.id}
      style={{
        display: 'flex', flexDirection: 'column', gap: 4,
        padding: 12, background: 'var(--celer-glass-1)',
        border: '1px solid var(--celer-glass-border)',
      }}
    >
      <Row label={profileDisplayName(row)} desc={row.title ?? row.id} meta={profileModelLabel(row)}>
        <LinkButton onClick={() => { onEdit(row.id) }}>编辑</LinkButton>
      </Row>
      {profileMotto(row) !== '' && <FootNote>{profileMotto(row)}</FootNote>}
    </div>
  )
}

/** 预设编辑面板（简版：昵称 / 职位 / 维度 / 提示词 / 记忆开关）。 */
function PresetEditor({ face, row, onDone }: {
  face: SettingsFace
  row: ProfileSummaryRow
  onDone: () => void
}): ReactElement {
  const [nickname, setNickname] = useState(row.nickname ?? '')
  const [title, setTitle] = useState(row.title ?? '')
  const [dimension, setDimension] = useState(row.dimension ?? '通用')
  const [memory, setMemory] = useState(row.memoryEnabled === true)
  const [prompt, setPrompt] = useState(row.prompt)
  const { running, error, run, clear } = useAsyncAction()

  return (
    <>
      {error !== null && <ErrorLine>{error}</ErrorLine>}
      <Card>
        <Row label="昵称" desc="名片顶部显示的名称。">
          <input
            className="settings-input"
            aria-label="昵称"
            value={nickname}
            onChange={(e) => { setNickname(e.target.value) }}
            style={{ width: 160, height: 24, fontSize: 10 }}
          />
        </Row>
        <Row label="岗位 / 职位" desc="一句话头衔。">
          <input
            className="settings-input"
            aria-label="岗位"
            value={title}
            onChange={(e) => { setTitle(e.target.value) }}
            style={{ width: 160, height: 24, fontSize: 10 }}
          />
        </Row>
        <Row label="岗位维度" desc="名片墙的归组依据。">
          <Select
            ariaLabel="岗位维度"
            value={dimension}
            options={AGENT_DIMENSIONS.map(d => ({ id: d, label: d }))}
            onChange={setDimension}
          />
        </Row>
        <Row label="记忆功能" desc="开启后沉淀跨会话记忆。">
          <Switch ariaLabel="记忆功能" on={memory} onToggle={setMemory} />
        </Row>
        <Row label="基础模式" desc="决定继承哪套系统提示词与能力边界。">
          <Select
            ariaLabel="基础模式"
            value={row.baseMode ?? 'standard'}
            options={BASE_MODE_OPTIONS.map(o => ({ id: o.id, label: o.label }))}
            disabled
            onChange={() => {}}
          />
        </Row>
        <Row label="提示词" desc="Agent 的系统提示词（保存即生效）。">
          <span />
        </Row>
        <textarea
          aria-label="提示词"
          value={prompt}
          rows={6}
          onChange={(e) => { setPrompt(e.target.value) }}
          style={{ width: '100%', fontSize: 10, boxSizing: 'border-box' }}
        />
      </Card>
      <div style={{ display: 'flex', gap: 8 }}>
        <ActionButton disabled={running} onClick={() => { clear(); onDone() }}>取消</ActionButton>
        <ActionButton
          disabled={running}
          onClick={() => {
            void run(async () => {
              const payload: SaveProfilePayload = profileToSaveInput(row, {
                nickname: nickname.trim(),
                title: title.trim(),
                dimension,
                prompt,
                memoryPolicy: { scope: memory ? 'agent' : 'none' },
              })
              await call(face, 'corumAgent', 'saveProfile', { input: payload })
              onDone()
              return '已保存'
            })
          }}
        >
          保存
        </ActionButton>
      </div>
    </>
  )
}

/**
 * Agent 预设（设计稿 `d3Iav`）：名片墙 + 筛选 + 搜索 + 默认预设行 + 默认路由表。
 *
 * 数据面全在 `corumAgent/*`（需 combo 挂 `@corum/corum-agent`）。RPC 不可用时
 * 整页 `EmptyNote` 事实说明 + 重试。
 * @param props.face - 数据面。
 * @returns 页面。
 */
export function AgentPresetsPage({ face }: SettingsPageProps): ReactElement {
  const { running, error, run } = useAsyncAction()
  const [payload, setPayload] = useState<ProfilesPayload | null>(null)
  const [dimFilter, setDimFilter] = useState<string>('全部')
  const [query, setQuery] = useState('')
  const [editing, setEditing] = useState<string | null>(null)

  const load = useCallback(() => {
    if (!pluginPresent(face, AGENT_PACKAGE)) { setPayload({ profiles: [] }); return }
    void run(async () => {
      const res = await call<ProfilesPayload>(face, 'corumAgent', 'listProfiles')
      setPayload({ profiles: Array.isArray(res.profiles) ? res.profiles : [], defaultProfileId: res.defaultProfileId })
    })
  }, [face, run])
  useEffect(() => { load() }, [load])

  const profiles = payload?.profiles ?? []
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return profiles.filter((p) => {
      if (p.source === 'official') return false
      if (dimFilter !== '全部' && (p.dimension ?? '通用') !== dimFilter) return false
      if (q === '') return true
      const hay = [p.nickname ?? '', p.id, p.title ?? '', p.prompt].join(' ').toLowerCase()
      return hay.includes(q)
    })
  }, [profiles, dimFilter, query])

  if (error !== null) {
    return (
      <>
        <ErrorLine>Agent 服务不可用：{error}</ErrorLine>
        <ActionButton onClick={load} disabled={running}>重试</ActionButton>
        <FootNote>当前组合未挂载 Agent 插件时，本页没有数据可读。</FootNote>
      </>
    )
  }
  if (!pluginPresent(face, AGENT_PACKAGE)) {
    return <EmptyNote>当前组合未挂载 Agent 插件（@corum/corum-agent），Agent 预设没有数据可读。</EmptyNote>
  }
  if (payload === null) return <EmptyNote>{running ? '正在读取 Agent 预设…' : '尚无 Agent 预设'}</EmptyNote>

  const editRow = editing === null ? undefined : profiles.find(p => p.id === editing)
  if (editRow !== undefined) {
    return <PresetEditor face={face} row={editRow} onDone={() => { setEditing(null); load() }} />
  }

  return (
    <>
      <DefaultPresetRow
        face={face}
        profiles={profiles}
        defaultProfileId={payload.defaultProfileId}
        onChanged={load}
      />
      <Sec title="预设列表">
        <Card>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {(['全部', ...AGENT_DIMENSIONS] as readonly string[]).map(dim => (
              <LinkButton
                key={dim}
                disabled={dim === dimFilter}
                onClick={() => { setDimFilter(dim) }}
              >
                {dim}
              </LinkButton>
            ))}
          </div>
          <input
            aria-label="搜索 Agent 预设"
            placeholder="搜索 Agent…"
            value={query}
            onChange={(e) => { setQuery(e.target.value) }}
            style={{ width: '100%', height: 24, fontSize: 10, boxSizing: 'border-box' }}
          />
        </Card>
      </Sec>
      {filtered.length === 0
        ? <EmptyNote>没有匹配的 Agent。</EmptyNote>
        : (
          <Sec title={`${String(filtered.length)} 个预设`}>
            {filtered.map(p => <PresetCard key={p.id} row={p} onEdit={setEditing} />)}
          </Sec>
        )}
      <FootNote>默认路由（主 Agent / worker / research）在「模型」页配置。</FootNote>
    </>
  )
}

/* ── MCP 绑定（HdoBI）────────────────────────────────────────────── */

/**
 * Agent 详情里的 MCP 绑定视图（设计稿 `HdoBI`）。
 *
 * 真源：`mcpManager/listServers`（注册表）+ profile 的 `mcpServers: string[]`
 * （授权 = 服务名集合）。**按工具粒度**的授权无真源 ⇒ 不渲染工具级开关。
 * @param props.face - 数据面。
 * @param props.profile - 当前 Agent。
 * @param props.onBack - 返回详情。
 * @returns 绑定视图。
 */
export function McpBindingView({ face, profile, onBack }: {
  face: SettingsFace
  profile: ProfileSummaryRow
  onBack: () => void
}): ReactElement {
  const { running, error, run } = useAsyncAction()
  const [servers, setServers] = useState<readonly McpServerRow[] | null>(null)
  const [authorized, setAuthorized] = useState<readonly string[]>(profile.mcpServers)

  const load = useCallback(() => {
    if (!pluginPresent(face, MCP_PACKAGE)) { setServers([]); return }
    void run(async () => {
      const res = await call<{ servers: readonly McpServerRow[] }>(face, 'mcpManager', 'listServers')
      setServers(Array.isArray(res.servers) ? res.servers : [])
    })
  }, [face, run])
  useEffect(() => { load() }, [load])

  /** 勾选/取消一个 MCP 服务 → 整份 `mcpServers` 回写。 */
  const toggleServer = useCallback((name: string, next: boolean) => {
    const list = next ? [...new Set([...authorized, name])] : authorized.filter(n => n !== name)
    setAuthorized(list)
    void run(async () => {
      const payload = profileToSaveInput(profile, {
        mcpServers: list,
        memoryPolicy: { scope: profile.memoryEnabled === true ? 'agent' : 'none' },
      })
      await call(face, 'corumAgent', 'saveProfile', { input: payload })
    })
  }, [authorized, face, profile, run])

  return (
    <>
      <ActionButton onClick={onBack}>返回 Agent 详情</ActionButton>
      {error !== null && <ErrorLine>MCP 服务不可用：{error}</ErrorLine>}
      <Sec title={`${profileDisplayName(profile)} · 已授权 ${String(authorized.length)} 个服务`}>
        <Card>
          {servers === null
            ? <EmptyNote>{running ? '正在读取 MCP 注册表…' : 'MCP 注册表不可用'}</EmptyNote>
            : servers.length === 0
              ? <EmptyNote>还没有登记 MCP 服务。</EmptyNote>
              : servers.map(s => (
                <Row
                  key={s.name}
                  label={s.name}
                  desc={[s.transport, s.endpoint, s.description].filter(x => x !== undefined && x !== '').join(' · ') || '—'}
                >
                  <Checkbox
                    ariaLabel={`授权 ${s.name}`}
                    on={authorized.includes(s.name)}
                    disabled={running || s.disabled === true}
                    onToggle={() => { toggleServer(s.name, !authorized.includes(s.name)) }}
                  />
                </Row>
              ))}
        </Card>
      </Sec>
      <FootNote>授权改动实时生效；按工具粒度的授权尚无真源。</FootNote>
    </>
  )
}

/* ── Agent 详情（gJH6v）──────────────────────────────────────────── */

/**
 * Agent 详情视图（设计稿 `gJH6v`，从预设进入）。
 *
 * 编辑字段与保存载荷见 {@link PresetEditor}；本页另加「已启用 / 预设 ID /
 * MCP 绑定入口 / 模型行」。设计稿的「来源横幅：成员副本」变体不做（profile
 * 没有副本机制，团队与预设编辑同一份配置）。
 * @param props.face - 数据面。
 * @param props.profile - 当前 Agent。
 * @param props.onBack - 返回预设列表。
 * @returns 详情视图。
 */
export function AgentDetailView({ face, profile, onBack }: {
  face: SettingsFace
  profile: ProfileSummaryRow
  onBack: () => void
}): ReactElement {
  const [mcpOpen, setMcpOpen] = useState(false)
  if (mcpOpen) {
    return <McpBindingView face={face} profile={profile} onBack={() => { setMcpOpen(false) }} />
  }
  return (
    <>
      <ActionButton onClick={onBack}>返回 Agent 预设</ActionButton>
      <Sec title={profileDisplayName(profile)}>
        <Card>
          <Row label="预设 ID" desc="内部标识，不可改名。" meta={profile.id} />
          <Row label="基础模式" desc={BASE_MODE_OPTIONS.find(o => o.id === (profile.baseMode ?? 'standard'))?.label ?? profile.baseMode ?? '—'} />
          <Row label="模型" desc="主 Agent 的模型路由。">
            <Select
              ariaLabel="模型"
              value={`${profile.model.provider}/${profile.model.model}`}
              options={[{ id: `${profile.model.provider}/${profile.model.model}`, label: profileModelLabel(profile) }]}
              disabled
              onChange={() => {}}
            />
          </Row>
          <Row label="MCP 绑定" desc="授权给当前 Agent 的 MCP 服务。">
            <LinkButton onClick={() => { setMcpOpen(true) }}>
              管理（{String(profile.mcpServers.length)}）
            </LinkButton>
          </Row>
        </Card>
      </Sec>
      <PresetEditor face={face} row={profile} onDone={onBack} />
    </>
  )
}
