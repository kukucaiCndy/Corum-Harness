/**
 * B 组（智能体）设置页的**共享类型与纯函数**（`设置中心.pen` v4 `tV0hP` 等 11 页）。
 *
 * 与 `settings-pages-b.tsx` 拆开的原因：类型 + 纯函数可单测，页面组件只做投影。
 *
 * 数据面事实（2026-12 调研，见每处注释的源锚）：
 * - **celer 内置 combo 现在 `plugins: []`** ⇒ `corumAgent/*` / `mcpManager/*` /
 *   `skillManager/*` RPC 都不存在。页面按「领域 RPC 不可用」降级为事实说明，
 *   挂上插件集后同一份代码自动亮（数据面是 `face.rpc`，不写死连接）。
 * - 权限三档写 `permission` ns 的 `defaultPreset`（**不是**三档都能写：
 *   `auto` 档官方无 `registerAuto` 调用方 ⇒ 只渲染并置灰）。
 * - 预设维度 = profile 的 `dimension`（7 档）；「团队/岗位」没有独立实体
 *   （`corumTeam` 服务存在但 UI 从未消费 ⇒ 团队页按 dimension 归组）。
 *
 * @module @corum/corum-celer-ui/client/settings-pages-b-types
 */

/** 工作区权限档（`permission` ns 的 `defaultPreset` 真源：官方 presets 表 + corum base patch 的 read-only 档）。 */
export interface PermissionPresetOption {
  readonly id: string
  readonly name: string
  /** 一句话说明（与设计稿三行文案一致）。 */
  readonly desc: string
  /** 该档是否可写（`auto` 档：运行期派生，尚无注册方 ⇒ 不可写）。 */
  readonly writable: boolean
}

/**
 * 权限三档（`设置中心.pen` `LHiUQ` 三行文案逐字）。
 *
 * `id` 取真源档位名：`read-only` / `workspace-write` / `danger-full-access`
 * （corum-ide-ui `SettingsPermissionsSection.tsx:55-59` 引 base patch 预设表）。
 * 设计稿的「自动」档没有对应的持久 preset id ⇒ `writable: false` 置灰呈现。
 */
export const PERMISSION_PRESETS: readonly PermissionPresetOption[] = [
  { id: 'auto', name: '自动', desc: 'AI 判断风险：低风险直接放行，高风险先问你', writable: false },
  { id: 'workspace-write', name: '工作区读写', desc: '只写工作区内文件；越界操作先问你', writable: true },
  { id: 'danger-full-access', name: '完全权限', desc: '跳过沙箱与全部确认，请谨慎使用', writable: true },
]

/** `permission` ns 用户可写字段（官方 `dsh-permission-presets` 唯一 volatile 字段）。 */
export const PERMISSION_FIELD = 'defaultPreset'

/** 官方 `permission` ns 的 `defaultPreset` 合法取值（写白名单；`auto` 不在其中）。 */
export const WRITABLE_PERMISSION_IDS: readonly string[] = [
  'read-only', 'workspace-write', 'danger-full-access',
]

/**
 * 把一个 `defaultPreset` 值折成三档里高亮的那个 id。
 * @param preset - `permission.defaultPreset` 的当前值。
 * @returns 高亮的预设 id。
 */
export function activePermissionPreset(preset: string | undefined): string {
  if (preset === undefined || preset === '') return 'workspace-write'
  return preset
}

/** 预设维度 7 档（`corum-agent` `profile.ts` 的 `AgentDimension`）。 */
export const AGENT_DIMENSIONS = ['通用', '研发', '产品', '设计', '市场', '自媒体', '创作'] as const

/** 预设基础模式（`SettingsAgentPresetsSection.tsx:785-791` 的 `BASE_MODE_OPTIONS`）。 */
export const BASE_MODE_OPTIONS = [
  { id: 'standard', label: 'standard · 标准（完整编码能力）' },
  { id: 'conductor', label: 'conductor · 指挥模式' },
  { id: 'ptc', label: 'ptc · 程序化工具调用' },
  { id: 'cordis', label: 'cordis · 插件开发' },
] as const

/** 人格预设五项（`SettingsAgentPresetsSection.tsx:812-818`）。 */
export const PERSONA_PRESET_OPTIONS = [
  { id: 'efficient-executor', label: '务实高效' },
  { id: 'steady-coach', label: '简洁直接' },
  { id: 'rigorous-architect', label: '严谨细致' },
  { id: 'innovative-explorer', label: '创新探索' },
  { id: 'custom', label: '自定义' },
] as const

/** 子 Agent 模型三态的「跟随主 Agent」哨兵（host `FOLLOW_MAIN`，逐字）。 */
export const FOLLOW_MAIN = 'follow-main'

/** `corumAgent/listProfiles` 返回的 ProfileSummary 窄化子集（只取设置页要用的字段）。 */
export interface ProfileSummaryRow {
  readonly id: string
  readonly nickname?: string
  readonly title?: string
  readonly dimension?: string
  readonly experience?: string
  readonly persona?: string
  readonly personaPreset?: string
  readonly avatar?: string
  readonly baseMode?: string
  readonly prompt: string
  readonly model: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
  readonly skills: readonly { readonly name: string; readonly versionId?: string }[]
  readonly mcpServers: readonly string[]
  readonly terminal: { readonly mode: string }
  readonly memoryEnabled?: boolean
  readonly source?: 'corum' | 'official'
}

/** `corumAgent/listProfiles` 返回体。 */
export interface ProfilesPayload {
  readonly profiles: readonly ProfileSummaryRow[]
  readonly defaultProfileId?: string | undefined
}

/** `corumAgent/saveProfile` 的入参（只列设置页会写的字段；全部字段语义见 host `SaveProfileInput`）。 */
export interface SaveProfilePayload {
  readonly id: string
  readonly nickname?: string | undefined
  readonly title?: string | undefined
  readonly dimension?: string | undefined
  readonly experience?: string | undefined
  readonly persona?: string | undefined
  readonly personaPreset?: string | undefined
  readonly avatar?: string | undefined
  readonly baseMode?: string | undefined
  readonly prompt?: string | undefined
  readonly model?: { provider: string; model: string; reasoningEffort?: string } | undefined
  readonly skills?: readonly { name: string; versionId?: string }[] | undefined
  readonly mcpServers?: readonly string[] | undefined
  readonly terminal?: { mode: 'sandbox' | 'host' } | undefined
  readonly memoryPolicy?: { scope: 'agent' | 'none' } | undefined
  readonly trust?: 'system' | 'user' | undefined
}

/** `corumAgent/listModels` 或 `session/modelCatalog` 的模型项目（窄化）。 */
export interface ModelCatalogItem {
  readonly provider: string
  readonly id: string
  readonly name?: string
  readonly reasoning?: readonly string[]
}

/**
 * 把一份 `ProfileSummaryRow` 折成保存载荷（**全字段回写**：saveProfile 的
 * 白名单语义是「入参留空 = 清掉该字段」，漏带字段会把用户数据抹掉）。
 * @param row - 当前 profile。
 * @param patch - 要改的字段。
 * @returns 保存载荷。
 */
export function profileToSaveInput(row: ProfileSummaryRow, patch: Partial<SaveProfilePayload> = {}): SaveProfilePayload {
  return {
    id: row.id,
    nickname: row.nickname,
    title: row.title,
    dimension: row.dimension,
    experience: row.experience,
    persona: row.persona,
    personaPreset: row.personaPreset,
    avatar: row.avatar,
    baseMode: row.baseMode,
    prompt: row.prompt,
    model: row.model,
    skills: row.skills,
    mcpServers: row.mcpServers,
    terminal: row.terminal.mode === 'host' ? { mode: 'host' } : { mode: 'sandbox' },
    memoryPolicy: { scope: row.memoryEnabled === true ? 'agent' : 'none' },
    trust: row.source === 'official' ? 'system' : 'user',
    ...patch,
  }
}

/** MCP 服务行（`mcpManager/listServers` 窄化）。 */
export interface McpServerRow {
  readonly name: string
  readonly description?: string
  readonly transport?: string
  readonly endpoint?: string
  readonly disabled?: boolean
}

/**
 * 按维度把 profile 归组（团队页：设计稿的 4 个「岗位」= 维度分组）。
 *
 * 设计稿的「质量」在真源里不是一个 dimension 值（真源 7 档里没有「质量」）⇒
 * 归组只按 `dimension` 分，未标维度的进「通用」。组内顺序保持输入顺序。
 * @param profiles - profile 列表。
 * @returns 分组（按 {@link AGENT_DIMENSIONS} 顺序，空组不出现）。
 */
export function groupProfilesByDimension(
  profiles: readonly ProfileSummaryRow[],
): readonly { dimension: string; profiles: readonly ProfileSummaryRow[] }[] {
  const buckets = new Map<string, ProfileSummaryRow[]>()
  for (const p of profiles) {
    const dim = typeof p.dimension === 'string' && p.dimension !== '' ? p.dimension : '通用'
    const list = buckets.get(dim)
    if (list === undefined) buckets.set(dim, [p])
    else list.push(p)
  }
  const out: { dimension: string; profiles: readonly ProfileSummaryRow[] }[] = []
  for (const dim of AGENT_DIMENSIONS) {
    const list = buckets.get(dim)
    if (list !== undefined && list.length > 0) out.push({ dimension: dim, profiles: list })
  }
  // 未知维度（不在 7 档里的历史值）放最后，不丢。
  for (const [dim, list] of buckets) {
    if (!(AGENT_DIMENSIONS as readonly string[]).includes(dim)) out.push({ dimension: dim, profiles: list })
  }
  return out
}

/**
 * 名片头衔（昵称缺省回落 id —— 设计稿名片顶部那行）。
 * @param row - profile。
 * @returns 展示名。
 */
export function profileDisplayName(row: ProfileSummaryRow): string {
  return row.nickname !== undefined && row.nickname !== '' ? row.nickname : row.id
}

/**
 * 模型展示名（缺 provider/model 时给「未设置」，不炸页）。
 * @param row - profile。
 * @returns `provider / model` 或「未设置」。
 */
export function profileModelLabel(row: ProfileSummaryRow): string {
  const { provider, model } = row.model ?? { provider: '', model: '' }
  if (provider === '' || model === '') return '未设置'
  return `${provider} · ${model}`
}

/**
 * 座右铭（取 prompt 的首个非空行；设计稿名片上的那句短句）。
 * @param row - profile。
 * @returns 首行或空串。
 */
export function profileMotto(row: ProfileSummaryRow): string {
  for (const line of row.prompt.split('\n')) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return ''
}
