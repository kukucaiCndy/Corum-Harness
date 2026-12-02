/**
 * PluginsPage —— 集成中心 ·「插件」内容页（Metro 磁贴版）。
 *
 * 对应 design.pen 定稿：iYTAN「集成中心·插件市场」+ fngID「已装插件」。
 *
 * 保留 PR5 的数据面（RPC 方法名与参数逐字未动）：
 *   - list() / search({query}) / detail({entryId}) / install({spec})
 *     / uninstall({entryId}) / setEnabled({entryId, enabled})。
 *
 * 视图结构：
 *   - 页头一行：tab·市场 / tab·已装（pill 形态）+ 搜索框 280×31 + 分类 chips
 *     （全部 / Agent 能力 / 界面 / 主题），下接一条全宽 1px 分隔线。
 *   - 市场态磁贴群分两节：「最热门」（节头 = flame 15 + 文字 13/600，其下
 *     196×120 热排 ×4，取该分类下载量最高 4 条）+「全部插件」（块生成器混排：
 *     固定种子伪随机选块型，块行高 264/128、列宽 264/128 —— 几何由共享包
 *     corum-ui-base/client 的 buildMosaic + MosaicWall 提供，排布只有一个事实源）。
 *     选中具名分类时只渲染该分类的节（节头文字 = 分类名）。
 *   - 磁贴群首张即第一个插件磁贴（设计稿无「添加」磁贴；本地包 / URL 安装入口
 *     在市场「个人」范围，本地/开发中插件直达安装）。
 *   - 磁贴底色 = 四档语义 tint（紫/深紫/灰蓝/堇），直接消费 --corum-tile-* token；
 *     热度角标（火焰 + 周下载量）只出现在市场态；已装态角标位 = 启停开关。
 *   - 磁贴自身没有任何操作按钮（点磁贴只做选中）；安装 / 卸载 / 启停 / 更新统一只在
 *     右侧详情面板底部，按「类型 × 状态」分派：未安装 = 单个「安装」（品牌实色）；
 *     已安装 =「卸载」（error 描边）+ 启停开关；**市场有更高版本**时在「卸载」前多一颗
 *     主按钮「更新至 {latest}」（调 `pluginManager/update`，成功记 `pendingUpdate`
 *     转「待重启生效」，失败原样显示 host 的 `log`）—— 与 `pendingRemoval` 互斥。
 *   - 详情面板 510 固定宽 = hero(150) + body(padding[16,18], space-between)；
 *     三个视图（市场未装 / 市场已装 / 已装 tab）共用同一套字段顺序 —— 名称（大标题）
 *     / id / 版本 / 发布日期 / 作者 / 日志（更新日志）；其余有真值的字段（描述 /
 *     许可证 / 主页 / 仓库 / 安装自 / 关键词 / 热度 / 分类 / 状态）排在「日志」之后。
 *     全部信息就地展示，无二级跳转。
 *   - 已装 tab 是**卡片列表**形态（design.pen g0Dv2n 首版 / VkLsk 点 Corum 内置 /
 *     KRu20 点 dsh 基座 / a34ZQb 空态 / c0nBrl 市场错误态），与市场态仍在用的
 *     磁贴群是两套排布：左列 3 列卡片网格 + 一行两张**系统只读卡**，右列固定宽
 *     400 的详情栏。已装态不再走 buildMosaic —— 磁贴的块几何只为市场态保留。
 *   - 系统只读卡两张：「Corum 内置」（图标 = 应用图标，数量 = kind==='plugin'
 *     的 Corum 功能插件）/「dsh 基座插件」（图标按主题切换的线条鲸鱼，数量 =
 *     kind==='runtime' 条目）。两张卡都**只有查看**：卡面除了选中没有任何按钮，
 *     详情栏也只有标题 / 版本 / 说明 / 只读列表 —— 不调用 setEnabled /
 *     uninstall / update 任何一个变更 RPC（硬约束）。
 *   - 「配置」在 host 侧没有对应端点（设置中心「插件管理」分区已整块收编进本页），
 *     故两处「配置」按钮只给一句诚实提示，不伪造配置面。
 *
 * 色值一律走 --corum-* / --dsw-alias-* token（见同目录 PluginsPage.module.css），
 * 本文件不出现裸 hex。
 * @module corum-ide-integrations-ui/client/PluginsPage
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Blocks, BrainCircuit, Cable, CloudOff, Cpu, Flame, Hammer, KeyRound, LoaderCircle, Lock,
  MousePointerClick, PackageOpen, Palette, Plus, Puzzle, RefreshCw, Route, Search,
  Server, ServerCog, SquareTerminal, Trash2, WandSparkles, X,
} from 'lucide-react'
import {
  buildMosaic, MosaicTileBody, mosaicStyles, mosaicTileClass, MosaicWall, useMosaicColumns, tintForName,
  isNewerVersion,
  type MosaicItemHint, type MosaicSize,
} from '@corum/corum-ui-base/client'
import type { CorumRpcCall } from '@corum/corum-rpc-client/client'
import css from './PluginsPage.module.css'

/* ── 扩展包归属台账（P5d provenance + locked uninstall）────────────────── */

/** 六类资源类别（与 host 侧 ExtensionItemKind 同口径；本页只用 plugins）。 */
type OwnershipKind = 'presets' | 'skills' | 'mcp' | 'plugins' | 'themes' | 'ui'

/** ownership() 返回的 wire 形状（六个 kind 键都在）。 */
type OwnershipWire = Readonly<Record<OwnershipKind, Readonly<Record<string, string>>>>

/** list() 返回的包摘要（只取 id + name 用于显示名 join）。 */
interface PackSummaryWire {
  readonly id: string
  readonly name?: string
  readonly version: string
}

/** list() 返回形状。 */
interface ListWire {
  readonly packs: readonly PackSummaryWire[]
}

/** 全空归属（fail-soft 兜底）。 */
const EMPTY_OWNERSHIP: OwnershipWire = {
  presets: {}, skills: {}, mcp: {}, plugins: {}, themes: {}, ui: {},
}

/**
 * 取扩展包归属台账（页面 mount 时调一次，visible 时补一次）。
 *
 * fail-soft：RPC 不可用 / 抛错时返回空归属，行为与未接入 P5d 一致
 * （卸载按钮全部可点）。与 `corum-ide-integrations-pages-ui/ownership.ts`
 * 同构——本包不跨依赖那个包，就地实现一份。
 */
function useExtensionOwnership(rpc: CorumRpcCall | null): {
  ownerOf: (kind: OwnershipKind, name: string) => string | null
} {
  const [ownership, setOwnership] = useState<OwnershipWire>(EMPTY_OWNERSHIP)
  const [packNames, setPackNames] = useState<Readonly<Record<string, string>>>({})

  const load = useCallback(async (rpcFn: CorumRpcCall): Promise<void> => {
    try {
      const [own, list] = await Promise.all([
        rpcFn<OwnershipWire>('extensionManager', 'ownership', {}),
        rpcFn<ListWire>('extensionManager', 'list', {}),
      ])
      const names: Record<string, string> = {}
      for (const p of list.packs) {
        names[p.id] = p.name !== undefined && p.name !== '' ? p.name : p.id
      }
      setOwnership(own)
      setPackNames(names)
    } catch {
      setOwnership(EMPTY_OWNERSHIP)
      setPackNames({})
    }
  }, [])

  useEffect(() => {
    if (rpc === null) return
    void load(rpc)
  }, [rpc, load])

  useEffect(() => {
    if (rpc === null) return
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') void load(rpc)
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => { document.removeEventListener('visibilitychange', onVisible) }
  }, [rpc, load])

  const ownerOf = useCallback((kind: OwnershipKind, name: string): string | null => {
    const packId = ownership[kind]?.[name]
    if (packId === undefined) return null
    return packNames[packId] ?? packId
  }, [ownership, packNames])

  return { ownerOf }
}

/** provenance 行的值文案：「扩展包 · <pack name>」或「用户导入」。 */
function provenanceLabel(ownerName: string | null, fallback: string): string {
  if (ownerName !== null) return `扩展包 · ${ownerName}`
  return fallback
}

/** pack-owned 资源的卸载禁用 title（四页共用同一句话）。 */
function packOwnedTitle(ownerName: string): string {
  return `由扩展包「${ownerName}」统一管理，请到 集成中心 › 扩展包 卸载整包`
}

/* ── 数据投影（与 host pluginManager 的 wire 形状对齐）─────────────────────── */

/** pluginManager.list 的一条条目投影（字段见 PluginManagerEntry）。 */
export interface InstalledEntry {
  readonly entryId: string
  readonly moduleName: string
  readonly enabled: boolean
  readonly fiberPhase: 'pending' | 'loading' | 'active' | 'failed' | 'unloading' | null
  readonly hasUi: boolean
  readonly version?: string
  readonly description?: string
  /** `plugin` = 用户可插拔的功能插件；`runtime` = cordis/dsh 运行时基元（不在已装页暴露）。 */
  readonly kind: 'plugin' | 'runtime'
}

/** pluginManager.list 的返回投影。 */
interface ListSnapshot {
  readonly entries: readonly InstalledEntry[]
  readonly dshVersion?: string
}

/**
 * 已装 tab 的一张卡片引用（详情栏按它分派出三种只读/可操作视图）。
 *
 * 「普通插件卡」与「系统只读卡」都在同一份 `entries` 上，故用 kind 区分而不是
 * 再造一份数据源：`plugin` 卡可启停/卸载，两张系统卡（corum / dsh）**只读**。
 */
type CardRef =
  | { readonly kind: 'plugin'; readonly entryId: string }
  | { readonly kind: 'corum' }
  | { readonly kind: 'dsh' }

/** 一条更新日志（详情面板「日志」区的一行）。 */
interface ChangelogEntry {
  readonly version: string
  readonly date: string
  readonly note: string
}

/**
 * 详情面板主体的统一字段面（三个视图共用）：名称 + 固定的六项字段 + 可选补充行。
 * 六项 = 名称（大标题）/ id / 版本 / 发布日期 / 作者 / 日志，顺序与文案逐字固定；
 * `extras` 是其余有真值的字段（来源 / 状态 / 许可证 / 主页 / 仓库 / 安装自 /
 * 关键词 / 热度 / 分类），一律排在「日志」之后。
 */
interface DetailFields {
  /** 名称（大标题）：包名末段。 */
  readonly name: string
  /** id：包名全称（等宽展示）。 */
  readonly moduleName: string
  readonly version?: string | undefined
  /** 发布日期（ISO 或 YYYY-MM-DD；截前 10 位展示）。 */
  readonly date?: string | undefined
  /** 作者（真 publisher 优先，否则按包域反推）。 */
  readonly author: string
  /** 日志：该插件自己的版本变更记录。 */
  readonly changelog?: readonly ChangelogEntry[] | undefined
  readonly description?: string | undefined
  readonly extras?: ReadonlyArray<readonly [string, ReactNode]> | undefined
  readonly loading?: boolean | undefined
}


/**
 * pluginManager.search 的一条结果（npm registry 候选）—— **契约 `searchResultSchema` 的 12 字段**。
 *
 * **VF‑2②（X‑3 的收口）**：本 interface 与 `@corum/corum-cloud-contract` 的 `SearchResult`
 * 必须是**双向可赋值**的同一形状，判据在本包 `tests/search-result.contract.spec.ts`
 * （两条 `expectTypeOf(...).toExtend(...)`）。两处细节是那条断言能成立的前提，别「顺手」改回去：
 *
 *  · 可空字段写成 `?: T | undefined` —— 与 `z.infer<typeof searchResultSchema>` 的产物逐字一致。
 *    `exactOptionalPropertyTypes` 下「缺键」与「显式 undefined」是**两个**形状，
 *    少了 `| undefined` 时「契约 → 本页」这个方向类型不兼容（TS2375）；
 *  · `changelog` 用**可变**数组 —— `readonly T[]` 不能赋给契约的 `T[]`，
 *    少了这一点时「本页 → 契约」这个方向类型不兼容（TS2322）。
 *
 * 字段名一个都不许改：三处 UI 各有一份同名 interface（X‑3），改名会让其中一处静默失真。
 */
interface SearchResult {
  readonly name: string
  readonly version: string
  readonly description?: string | undefined
  readonly installed: boolean
  /** 最后更新日期（ISO），详情面板的「发布日期」。 */
  readonly date?: string | undefined
  /** 周下载量。 */
  readonly weeklyDownloads?: number | undefined
  /** 综合评分 0-1。 */
  readonly score?: number | undefined
  /** 发布者（详情面板「作者」；缺省时按包域反推）。 */
  readonly publisher?: string | undefined
  /** 许可证（详情面板可选行）。 */
  readonly license?: string | undefined
  /**
   * 更新日志：该插件自己的版本变更记录。
   *
   * DT‑8 换到自建源后 **wire 上已经有这个字段**（`searchResultSchema.changelog`；
   * 检索结果通常缺省、详情才有），命中时优先用真值；本页仍保留假数据作演示态的兜底，
   * 真值接入后只需把兜底分支删掉。
   */
  readonly changelog?: ChangelogEntry[] | undefined
  /** 星级均值 0-5（自建源真值；`score` 是 0-1 的另一口径，两者不是同一个东西）。 */
  readonly rating?: number | undefined
  /** 可见评论数（自建源真值）。 */
  readonly reviewCount?: number | undefined
}

/** pluginManager.detail 的详情投影（详情面板「配置」用）。 */
interface PluginDetail {
  readonly entryId: string
  readonly moduleName: string
  readonly version?: string
  readonly description?: string
  readonly publisher?: string
  readonly homepage?: string
  readonly repository?: string
  readonly license?: string
  readonly origin: 'official' | 'corum' | 'third-party'
  readonly installedFrom?: string
  readonly keywords?: readonly string[]
}

/** install / uninstall / update 的结果。`restartRequired` 的含义是「**建议重启**」——
 * host 半与 client 半都在约 2 秒内自动热生效（实测 file-vs-registry-timing.md），
 * 重启只为刷新渲染层的**静态启动表**（`__DSH_BOOT__.entries`），不是「让它生效」。 */
interface MutationResult {
  readonly ok: boolean
  readonly restartRequired: boolean
  readonly log?: string
}

/** 本页对外依赖：挂载点（父槽 occupant 注册时）注入的 RPC caller。 */
export interface PluginsPageProps {
  /** `pluginManager` 命名空间的 RPC caller（connection.rpc.call('/api', 'pluginManager/'+method, {args}) 的封装）。 */
  callRemote: <T>(method: string, args: Record<string, unknown>) => Promise<T>
  /**
   * 通用 corum RPC caller（P5d provenance + locked uninstall）。
   * 用于调 `extensionManager/ownership` + `extensionManager/list` 取归属台账；
   * RPC 不可用时页面 fail-soft 为空归属（行为与未接入 P5d 一致）。
   */
  rpc: CorumRpcCall
}

/* ── 桌面 preload 桥的窄化面（红线 3：本地能力接口，不 import 壳实现包）────── */

/** `window.corumDesktop` 上本页用到的能力（其余方法不收窄，按需增补）。 */
interface DesktopBridge {
  restartHost?: () => Promise<{ ok: boolean }>
  /** 应用版本号（主进程读 packages/desktop/package.json）：「Corum 内置」卡的版本行用。 */
  getAppVersion?: () => Promise<string>
  /**
   * 启动诊断：host 侧 profile 预检跳过了哪些 plugin bundle（`$CORUM_HOME/boot-diagnostics.json`）。
   * 这些包**不在** `pluginManager/list` 里 —— 它们从未进入 loader，所以已装页原本看不见它们，
   * 用户只会遇到「我装了但没生效」。这条通道把它们显式暴露出来（方案 §C.3）。
   */
  getBootDiagnostics?: () => Promise<BootDiagnostics | undefined>
}

/** 与 host 侧 `BootDiagnostics` 同形（这里只关心展示需要的字段）。 */
interface BootDiagnostics {
  readonly hostVersion: string
  readonly skipped: ReadonlyArray<{ readonly packageName: string; readonly reason: string; readonly detail: string }>
  /**
   * 启动后自查发现的「装配失败」条目（host 侧 `assembly-diagnose.ts`）。
   * 与 `skipped` 的区别：这些条目**进了** loader（在下面的已装清单里看得见），
   * 但装配失败 ⇒ fiber 永远为空 ⇒ 宿主旧日志只说 `failed to import`（方向是错的）。
   */
  readonly assemblyFailures?: ReadonlyArray<{
    readonly id: string
    readonly packageName: string
    readonly cause: 'no-apply' | 'assembly-other' | 'import-failed'
    readonly reason: string
    readonly causes: readonly string[]
  }>
}

/** 跳过原因的人话（host 侧预检的原因码 → 用户能懂的说法）。 */
const SKIP_REASON_TEXT: Record<string, string> = {
  unresolved: '找不到这个包（没装成功或已被移除）',
  'not-a-bundle': '不是可装载的插件（缺 dsh.bundle 声明）',
  'bad-patch': '挂载配置读不了（cordis.patch.yml 缺失或格式错）',
  incompatible: '与当前应用版本不兼容',
  // 2026-11-28 幽灵安装：patch 里只有 id 定向覆盖行 ⇒ 装了永不进 composition，
  // 用户既看不到也卸不掉。详细原因（含正确写法）在 diagnostics 的 detail 里。
  'no-insert': '插件的挂载配置没有 insert 行（装了也不会加载，需作者补一行 insert）',
}

/** 取 preload 桥（非桌面壳 / 老 preload 下返回 undefined，调用方静默降级）。 */
function desktopBridge(): DesktopBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as unknown as { corumDesktop?: DesktopBridge }).corumDesktop
}

/* ── 展示常量 ─────────────────────────────────────────────────────────────── */

/** 内部 tab。 */
type Tab = 'market' | 'installed'

/** 市场范围分段：公开 = npm registry 上的包；个人 = 本地/开发中插件。 */
type MarketScope = 'public' | 'personal'

/** 一个分类筛选 chip（设计稿：全部 / Agent 能力 / 界面 / 主题）。 */
interface Section {
  readonly id: string
  readonly label: string
  /**
   * 归类关键词（小写，命中包名或描述即归入本分类；「全部」不参与归类筛选，
   * 选中它显示所有结果）。热门是兜底分类，关键词为空——未被具名分类认领的
   * 结果全归热门，从而同一张磁贴不会被归入两个分类。
   */
  readonly keywords: readonly string[]
}

/**
 * 四个分类筛选 + 归类关键词。关键词取 corum 生态的真实分组口径（Agent 能力 =
 * 编排/技能/子智能体/MCP，界面 = 面板/侧栏/编辑器/终端，主题 = 主题/图标/字体）。
 * 「热门」不再是 chip（design.pen 分类只有这四个），它只作兜底归类 + 「最热门」节。
 */
const SECTIONS: readonly Section[] = [
  { id: 'popular', label: '热门', keywords: [] },
  {
    id: 'agent',
    label: 'Agent 能力',
    keywords: ['agent', 'subagent', 'orchestrat', 'skill', 'mcp', 'llm', 'model', 'tool', '记忆', 'memory', 'goal'],
  },
  {
    id: 'ui',
    label: '界面',
    keywords: ['ui', 'panel', 'sidebar', 'editor', 'conversation', 'chat', 'terminal', 'explorer', 'status', '界面', '面板'],
  },
  { id: 'theme', label: '主题', keywords: ['theme', 'palette', 'color', 'icon', 'font', '主题'] },
]

/** 每个分类的磁贴数上限（磁贴群是「概览」，不是完整列表页）。 */
const SECTION_LIMIT = 6

/** 「最热门」热排的张数（design.pen：196×120 ×4）。 */
const HOT_ROW_LIMIT = 4

/** 输入防抖时长（毫秒）。 */
const SEARCH_DEBOUNCE_MS = 300

/**
 * 插件市场假数据（展示用）：检索无结果时兜底，用于看磁贴排布与详情面板的最终效果。
 *
 * 覆盖全部分类（Agent 能力 / 界面 / 主题 / 工具）+ 三种来源（官方 / 本项目 / 第三方），
 * 让块生成器有足够素材排出错落形态、详情面板的每个字段也都有值可看。
 * 结构同 SearchResult；`date`（发布日期）与 `changelog`（更新日志）为展示字段。
 */
const FAKE_MARKET_TILES: readonly SearchResult[] = [
  {
    name: '@corum/corum-memory', version: '1.4.2', weeklyDownloads: 12400,
    description: '为 Agent 提供长期记忆存储与检索。跨会话记住你的偏好、项目上下文与历史决策，支持按主题归档与语义检索。',
    date: '2026-09-28', publisher: 'corum', license: 'MIT',
    changelog: [
      { version: '1.4.2', date: '2026-09-28', note: '语义检索支持按项目命名空间过滤' },
      { version: '1.4.0', date: '2026-09-11', note: '新增主题归档与跨会话召回' },
      { version: '1.3.0', date: '2026-08-22', note: '记忆写入改为异步，不再阻塞轮次' },
    ],
  },
  {
    name: '@corum/corum-terminal-panel', version: '1.2.0', weeklyDownloads: 3800,
    description: '集成终端 / 串口 / SSH 三合一底部面板，支持分屏与会话持久化。',
    date: '2026-09-19', publisher: 'corum', license: 'MIT',
    changelog: [
      { version: '1.2.0', date: '2026-09-19', note: '分屏布局可拖拽，会话重启后恢复' },
      { version: '1.1.0', date: '2026-09-02', note: '串口参数表单补齐校验位与流控' },
    ],
  },
  {
    name: '@corum/corum-neon-purple-theme', version: '3.0.1', weeklyDownloads: 2100,
    description: '深色紫调主题包，含语法高亮与玻璃拟态图层定制。',
    date: '2026-09-30', publisher: 'corum', license: 'CC-BY-4.0',
    changelog: [
      { version: '3.0.1', date: '2026-09-30', note: '修正浅色下代码块对比度不足' },
      { version: '3.0.0', date: '2026-09-14', note: '全量重做，换液态玻璃图层' },
    ],
  },
  {
    name: '@corum/corum-skill-manager', version: '2.1.0', weeklyDownloads: 8100,
    description: '声明式技能包：为 Agent 装配可复用的领域工作流与验证跑器。',
    date: '2026-09-12', publisher: 'corum', license: 'MIT',
    changelog: [
      { version: '2.1.0', date: '2026-09-12', note: '技能可绑定到 Agent 预设并锁版本' },
      { version: '2.0.0', date: '2026-08-28', note: '改用 SKILL.md 单一入口，弃用 JSON 描述' },
    ],
  },
  {
    name: '@corum/corum-mcp-filesystem', version: '0.9.1', weeklyDownloads: 6700,
    description: '让 Agent 读写本地文件系统，支持目录监视与增量同步。',
    date: '2026-09-24', publisher: 'modelcontextprotocol', license: 'Apache-2.0',
    changelog: [
      { version: '0.9.1', date: '2026-09-24', note: '路径白名单支持 glob 通配' },
      { version: '0.9.0', date: '2026-09-08', note: '增量同步改为 inotify 事件驱动' },
    ],
  },
  {
    name: '@corum/corum-git-tools', version: '1.1.0', weeklyDownloads: 5200,
    description: '分支 / 提交 / 差异审查一体化，Agent 可直接操作仓库。',
    date: '2026-09-21', publisher: 'corum', license: 'MIT',
    changelog: [
      { version: '1.1.0', date: '2026-09-21', note: '差异审查支持按文件折叠与逐段评论' },
    ],
  },
  {
    name: '@corum/corum-orchestrate-flow', version: '0.6.2', weeklyDownloads: 4400,
    description: '把多步任务编排成可复现的工作流：阶段、扇出与汇总一体，失败可断点重跑。',
    date: '2026-09-26', publisher: 'corum', license: 'MIT',
    changelog: [
      { version: '0.6.2', date: '2026-09-26', note: '扇出阶段支持并发上限' },
      { version: '0.6.0', date: '2026-09-05', note: '工作流可在画布上可视化编辑' },
    ],
  },
  {
    name: '@corum/corum-ide-explorer-ui', version: '1.0.4', weeklyDownloads: 2900,
    description: '资源管理器界面：文件树 / 拖拽 / 右键菜单，与编辑器联动。',
    date: '2026-09-18', publisher: 'corum', license: 'MIT',
    changelog: [
      { version: '1.0.4', date: '2026-09-18', note: '大仓库下文件树懒加载不再卡顿' },
    ],
  },
  {
    name: '@corum/corum-statusbar-ui', version: '0.4.1', weeklyDownloads: 1600,
    description: '底部状态栏：分支、错误数、连接状态与当前模型一目了然。',
    date: '2026-09-15', publisher: 'corum', license: 'MIT',
    changelog: [
      { version: '0.4.1', date: '2026-09-15', note: '新增连接延迟指示' },
    ],
  },
  {
    name: '@corum/corum-token-counter', version: '0.3.0', weeklyDownloads: 980,
    description: '实时统计每轮会话的 token 消耗与成本，按模型分别记账。',
    date: '2026-09-09', publisher: 'corum', license: 'MIT',
    changelog: [
      { version: '0.3.0', date: '2026-09-09', note: '支持按模型配置单价' },
    ],
  },
  {
    name: '@community/corum-prompt-lint', version: '2.4.0', weeklyDownloads: 3100,
    description: '提示词静态检查：发现歧义、缺失约束与自相矛盾的指令，给出改写建议。',
    date: '2026-09-23', publisher: 'community', license: 'MIT',
    changelog: [
      { version: '2.4.0', date: '2026-09-23', note: '新增矛盾检测规则集' },
      { version: '2.3.0', date: '2026-09-01', note: '规则可通过配置文件关闭' },
    ],
  },
  {
    name: '@community/corum-screenshot-diff', version: '1.0.0', weeklyDownloads: 780,
    description: '视觉回归：对同一页面截图做逐像素比对，输出差异热力图。',
    date: '2026-09-17', publisher: 'community', license: 'BSD-3-Clause',
    changelog: [
      { version: '1.0.0', date: '2026-09-17', note: '首个稳定版：像素比对 + 差异热力图' },
    ],
  },
] as unknown as readonly SearchResult[]

/* ── 展示映射 ─────────────────────────────────────────────────────────────── */

/** 展示名：包名末段（去 scope），如 @corum/corum-ide-sidebar-ui → corum-ide-sidebar-ui。 */
function shortName(moduleName: string): string {
  const base = moduleName.split('/').pop() ?? moduleName
  const shortened = base
    .replace(/^corum-/, '')
    .replace(/^ide-/, '')
    .replace(/-ui$/, '')
    .replace(/-dev$/, '')
  return shortened === '' ? base : shortened
}

/**
 * 作者/发布者小字。npm 检索结果不带 author 字段，故按包域反推：@corum/* → corum，
 * @deepseek-ai/* → deepseek-ai，无域（第三方散包）→ community。
 * 已装条目的详情投影里有真 publisher 时优先用真值。
 */
function authorOf(moduleName: string, publisher?: string): string {
  if (publisher !== undefined && publisher !== '') return publisher
  if (moduleName.startsWith('@corum/')) return 'corum'
  if (moduleName.startsWith('@deepseek-ai/')) return 'deepseek-ai'
  if (moduleName.startsWith('@')) return moduleName.slice(1).split('/')[0] ?? 'community'
  return 'community'
}

/**
 * 本地/开发中包的判定（市场「个人」范围）：「未从 registry 发布」的包 ——
 * workspace 的本项目包（@corum/* / corum-desktop*）+ file:/相对/绝对路径 spec。
 * 公开范围 = npm registry 检索结果；两者互补覆盖。
 */
function isLocalSpec(moduleName: string): boolean {
  return moduleName.startsWith('@corum/')
    || moduleName.startsWith('corum-desktop')
    || moduleName.startsWith('file:')
    || moduleName.startsWith('./')
    || moduleName.startsWith('/')
}

/** 磁贴图标（lucide glyph，按包名语义映射；与设置页插件卡片同口径）。 */
function pluginIcon(moduleName: string, size: number): ReactNode {
  const n = moduleName.toLowerCase()
  if (/memory|记忆/.test(n)) return <BrainCircuit size={size} />
  if (/skill|技能|wand/.test(n)) return <WandSparkles size={size} />
  if (/mcp/.test(n)) return <ServerCog size={size} />
  if (/theme|palette|color|主题/.test(n)) return <Palette size={size} />
  if (/route|router|路由/.test(n)) return <Route size={size} />
  if (/terminal|shell|pty|panel-bottom|terminal/.test(n)) return <SquareTerminal size={size} />
  if (/serial|uart|modbus/.test(n)) return <Cable size={size} />
  if (/ssh|sftp|key|credential/.test(n)) return <KeyRound size={size} />
  if (/model|llm|ollama|artgen/.test(n)) return <Cpu size={size} />
  if (/agent|orchestrat|subagent|goal/.test(n)) return <Puzzle size={size} />
  if (/search|find|grep|server|api/.test(n)) return <Server size={size} />
  if (/ui|ide-|panel|sidebar|explorer|conversation|chat/.test(n)) return <Blocks size={size} />
  return <Puzzle size={size} />
}

/**
 * 两张系统只读卡的品牌图标（`corumapp://app/assets/<name>`，与活动栏同源协议）。
 *
 * Corum = 应用图标（透明底彩色鲸鱼）。dsh = **线条鲸鱼**，且按主题切换两版：
 * 深色主题要白线（`dsh_logo_dark.png`）、浅色主题要黑线（`dsh_logo_light.png`）
 * —— 两个文件都往同一个 `<img>` 上挂，由 CSS 按 `body[data-ds-dark-theme]`
 * 决定显示哪一个（图标是位图，无法用 token 着色）。
 */
const CORUM_LOGO_SRC = 'corumapp://app/assets/icon.png'
const DSH_LOGO_DARK_SRC = 'corumapp://app/assets/dsh_logo_dark.png'
const DSH_LOGO_LIGHT_SRC = 'corumapp://app/assets/dsh_logo_light.png'

/** 系统只读卡的卡头图标（两张卡各自一版；dsh 的深浅两图由 CSS 择一显示）。 */
function systemCardIcon(kind: 'corum' | 'dsh'): ReactNode {
  if (kind === 'corum') {
    return <img className={css.cardLogo} src={CORUM_LOGO_SRC} alt="" draggable={false} />
  }
  return (
    <>
      <img className={`${css.cardLogo} ${css.cardLogoDark}`} src={DSH_LOGO_DARK_SRC} alt="" draggable={false} />
      <img className={`${css.cardLogo} ${css.cardLogoLight}`} src={DSH_LOGO_LIGHT_SRC} alt="" draggable={false} />
    </>
  )
}

/** 归类：返回该结果应当落在的分类 id（具名分类优先，未命中归热门/兜底）。 */
function sectionOf(name: string, description?: string): string {
  const hay = `${name} ${description ?? ''}`.toLowerCase()
  for (const section of SECTIONS) {
    if (section.keywords.length === 0) continue
    if (section.keywords.some(keyword => hay.includes(keyword))) return section.id
  }
  return 'popular'
}

/** 周下载量的展示形（12.4k / 876）。 */
function heatLabel(weeklyDownloads?: number): string | null {
  if (weeklyDownloads === undefined) return null
  if (weeklyDownloads >= 1000) return `${(weeklyDownloads / 1000).toFixed(1)}k`
  return String(weeklyDownloads)
}

/** 详情补充行：只保留有真值的那几条（无值 / 空串的直接丢掉），顺序即入参顺序。 */
function extraRows(
  ...rows: ReadonlyArray<readonly [string, ReactNode | undefined]>
): ReadonlyArray<readonly [string, ReactNode]> {
  return rows.filter((row): row is readonly [string, ReactNode] => row[1] !== undefined && row[1] !== '')
}

/**
 * 磁贴底色的四档语义 tint（design.pen：紫 / 深紫 / 灰蓝 / 堇），按包名语义稳定
 * 映射到共享包的档位：官方/主推 = violet、主题/调色 = deep、MCP/服务类 = slate、
 * 工具/数据/终端 = mauve；同一张磁贴每次渲染取到同一档。
 */

/** 「最热门」热排贴的尺寸标注：热排是 196×120 的独立形态，不在块几何的尺寸序列里。 */
const HOT_TILE_MARK = 'hot' as const


/* ── 页面本体 ─────────────────────────────────────────────────────────────── */

/**
 * 集成中心 ·「插件」页（市场 + 已装，Metro 磁贴版）。
 * @param props - 挂载点注入的 pluginManager RPC caller。
 */
export function PluginsPage({ callRemote, rpc }: PluginsPageProps) {
  const ownership = useExtensionOwnership(rpc)
  const [tab, setTab] = useState<Tab>('installed')
  const [scope, setScope] = useState<MarketScope>('public')
  /* 搜索词：**输入框初始为空**（用户没搜过就不该显示搜索词），也不预填任何默认词
     —— 早先输入框被预填成 `corum plugin`，而「已装」tab 的本地过滤复用同一个
     `query`，导致已装列表被该词过滤成空（实测：「已装」打开即空态）。
     市场目录的挂载预取走 `prefetchCatalog()`（空词 = 目录首页），与输入框解耦。 */
  const [query, setQuery] = useState('')
  /** 分类筛选（'all' = 全部分类）。 */
  const [filter, setFilter] = useState<string>('all')

  // 公开市场检索态（results=null 表示尚未检索完）。
  const [results, setResults] = useState<readonly SearchResult[] | null>(null)
  const [searchError, setSearchError] = useState<string | null>(null)
  // 已装清单（已装 tab 的数据源；市场「个人」范围也用它）。
  const [entries, setEntries] = useState<readonly InstalledEntry[] | null>(null)
  /** 启动时被跳过的插件（host 预检结果；不在 entries 里，单独一段呈现）。 */
  const [skipped, setSkipped] = useState<ReadonlyArray<{ packageName: string; reason: string; detail: string }>>([])
  /**
   * 启动后自查发现的**装配失败**条目（host `assembly-diagnose.ts`）。
   * 它们在 entries 里（装得上、看得见）却没生效 —— 旧宿主对此只说 `failed to import`。
   */
  const [assemblyFailed, setAssemblyFailed] = useState<ReadonlyArray<{
    id: string
    packageName: string
    cause: 'no-apply' | 'assembly-other' | 'import-failed'
    reason: string
    causes: readonly string[]
  }>>([])
  /** dsh 底座版本（host `list` 的顶层字段）：「dsh 基座插件」卡的版本行用它，不逐条取。 */
  const [dshVersion, setDshVersion] = useState<string | undefined>(undefined)
  /** Corum 应用版本（preload 桥的 getAppVersion）：「Corum 内置」卡的版本行用它。 */
  const [appVersion, setAppVersion] = useState<string | undefined>(undefined)

  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set())
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  // 详情面板选中态：市场 tab 记包名，已装 tab 记一个卡片引用（见 CardRef）。
  const [marketId, setMarketId] = useState<string | null>(null)
  /** 已装 tab 选中的卡片；null = 未选中（详情栏走空态引导）。 */
  const [installedSel, setInstalledSel] = useState<CardRef | null>(null)
  /**
   * 本次会话里**刚卸载完**的条目（按 entryId）。
   *
   * 为什么需要它：host 的 `list` RPC 读的是**内存 loader**（`plugin-manager.ts` 的 `list()`
   * 遍历 `this.loader().entries()`）。卸载在 RPC 返回前就把活 fiber 停掉了（`enabled:false`
   * /`fiberPhase:null`，实测 +4 ms 即如此），但**条目行本身**还要再过约 2.18 s 才从 loader
   * 消失（实测 +2 180 ms 时 `list` 已无该行）⇒ 紧接着那次 `refreshList()` 拿回来的行仍带着
   * 这个 entryId，不挡住它，卡片就会渲染成「装好的、可再卸载一次」，与刚看到的 toast 自相
   * 矛盾（2026-11-28 实测，见 `EVIDENCE/install-effect-wording.md` §卸载时序）。
   *
   * 处理：记进来，卡片改成待定态（禁用操作、状态行写明已停用）。不伪造「已消失」，也不
   * 假装「还能再卸载一次」。文案与实测一致：**已经停用**（fiber 已拆），只有静态启动表
   * 里那一行要重启才清。
   *
   * 不持久化：重启后 entryId 本就不在 loader 里，这个集合自然用不到。
   */
  const [pendingRemoval, setPendingRemoval] = useState<ReadonlySet<string>>(() => new Set())
  /**
   * 本次会话里**更新成功但还没重启**的条目（按 entryId）。
   *
   * 与 `pendingRemoval` 同一个根因：`list` RPC 读的是内存 loader，而更新只改
   * node_modules + profile manifest ⇒ 重启前 `refreshList()` 拿回来的 `version`
   * 仍是**旧的**。不记下来的话卡片会继续显示旧版本、继续给「更新」按钮，用户
   * 会以为刚才那一下没生效而反复点。记上来 ⇒ 按钮换成「待重启生效」，且不再
   * 提供更新入口（`pendingUpdate` 与更新按钮互斥）。不持久化：重启后版本自然变新。
   */
  const [pendingUpdate, setPendingUpdate] = useState<ReadonlySet<string>>(() => new Set())
  // 已装详情投影（pluginManager/detail，选中条目变化时拉取）。
  const [detail, setDetail] = useState<PluginDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)

  /* ── 数据读取 ── */

  const refreshList = useCallback(async () => {
    try {
      const snapshot = await callRemote<ListSnapshot>('list', {})
      setEntries(snapshot.entries)
      setDshVersion(snapshot.dshVersion)
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [callRemote])

  const runSearch = useCallback(async (text: string) => {
    const trimmed = text.trim()
    setSearchError(null)
    if (trimmed === '') {
      setResults([])
      return
    }
    try {
      const { results: rows } = await callRemote<{ results: SearchResult[] }>('search', { query: trimmed })
      setResults(rows)
    } catch (e) {
      setSearchError(e instanceof Error ? e.message : String(e))
      setResults(null)
    }
  }, [callRemote])

  /**
   * 市场目录预取（挂载一次）。
   *
   * **为什么不是 `runSearch(INITIAL_QUERY)`**：`INITIAL_QUERY`（`'corum plugin'`）是
   * **子串检索词**，而 npm 包名里不可能出现空格 ⇒ 它在自建源上**恒空**（实测
   * `GET /api/v1/market/search?q=corum%20plugin` ⇒ `{"results":[],"total":0}`）。
   * 空结果的后果不止「市场态没货」：本页「已装」tab 的**更新入口**复用的正是这份
   * 检索结果里的最新版本（见 `latestByName`），恒空 ⇒ 更新入口永远不会出现。
   *
   * 空词 = 「目录首页」：host 的 `search` 已明确「空 q 也打后端」（按后端默认排序
   * 返回目录），这才是「市场里这批插件有没有更新」的真数据源。**请求数仍是挂载时
   * 一次** —— 不为更新检查另开一路请求（brief 约束：不要为了更新多发一次网络请求）。
   */
  const prefetchCatalog = useCallback(async () => {
    setSearchError(null)
    try {
      const { results: rows } = await callRemote<{ results: SearchResult[] }>('search', { query: '' })
      setResults(rows)
    } catch (e) {
      setSearchError(e instanceof Error ? e.message : String(e))
      setResults(null)
    }
  }, [callRemote])

  // 挂载：拉已装清单（市场磁贴要标已装、个人范围要用）+ 预取一次市场目录。
  useEffect(() => { void refreshList() }, [refreshList])

  // 挂载：读启动诊断。非桌面壳 / 老 preload 下静默降级（没有这段也不影响插件管理本身）。
  useEffect(() => {
    const bridge = desktopBridge()
    if (typeof bridge?.getBootDiagnostics !== 'function') return
    let cancelled = false
    void bridge.getBootDiagnostics()
      .then((diagnostics) => {
        if (cancelled) return
        setSkipped(diagnostics?.skipped ?? [])
        setAssemblyFailed(diagnostics?.assemblyFailures ?? [])
      })
      .catch(() => { /* 诊断读不到不该把页面弄挂 */ })
    return () => { cancelled = true }
  }, [])

  /**
   * 移除一个被跳过的插件：它从未进过 loader，`setEnabled` 那条 `loader.resolve(entryId)`
   * 走不通，所以走 host 的 `removeBundle`（直接改 profile manifest 的 bundles 数组）。
   * 结果需要重启才生效（与安装/卸载同口径）。
   */
  const removeSkipped = useCallback(async (packageName: string) => {
    setBusy(prev => new Set(prev).add(packageName))
    try {
      const result = await callRemote<{ ok: boolean; removed: boolean }>('removeBundle', { packageName })
      if (!result.ok) throw new Error('移除失败：host 未确认')
      setSkipped(prev => prev.filter(item => item.packageName !== packageName))
      setNotice(result.removed
        ? `已从启动列表移除 ${packageName}，重启后生效`
        : `${packageName} 不在启动列表里（可能已被移除）`)
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(prev => { const next = new Set(prev); next.delete(packageName); return next })
    }
  }, [callRemote])
  useEffect(() => { void prefetchCatalog() }, [prefetchCatalog])

  // 挂载：取应用版本（「Corum 内置」卡的版本行）。非桌面壳 / 老 preload 下静默降级
  // ——取不到就按「版本未知」展示，不显示假版本号。
  useEffect(() => {
    const bridge = desktopBridge()
    if (typeof bridge?.getAppVersion !== 'function') return
    let cancelled = false
    void bridge.getAppVersion()
      .then((version) => { if (!cancelled) setAppVersion(version) })
      .catch(() => { /* 版本取不到不是错误，按未知展示 */ })
    return () => { cancelled = true }
  }, [])

  // 输入防抖 300ms（Enter 会先取消挂起的那次再立即检索）。
  const timerRef = useRef<number | null>(null)
  const cancelPending = useCallback(() => {
    if (timerRef.current === null) return
    window.clearTimeout(timerRef.current)
    timerRef.current = null
  }, [])
  useEffect(() => cancelPending, [cancelPending])

  /** 搜索框只驱动公开范围的 registry 检索；个人/已装两个本地视图按同一关键字本地过滤。 */
  const onQueryChange = useCallback((text: string) => {
    setQuery(text)
    if (tab !== 'market' || scope !== 'public') return
    cancelPending()
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      void runSearch(text)
    }, SEARCH_DEBOUNCE_MS)
  }, [cancelPending, runSearch, scope, tab])

  /* ── 变更操作 ── */

  const withBusy = useCallback(async (key: string, op: () => Promise<void>) => {
    setBusy(prev => new Set(prev).add(key))
    try {
      await op()
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(prev => { const next = new Set(prev); next.delete(key); return next })
    }
  }, [])

  /** 安装（大贴底部主按钮 / 详情面板主操作）。 */
  const onInstall = useCallback((name: string) => withBusy(`install:${name}`, async () => {
    const result = await callRemote<MutationResult>('install', { spec: name })
    if (!result.ok) {
      setNotice(`安装失败：${result.log ?? '未知错误'}`)
      return
    }
    // 措辞按实测（EVIDENCE/install-effect-wording.md）：装完约 2.2 s 内 host 半与 client 半
    // 就自动热生效、**不需要重启**；唯一真的要重启的只有静态启动表（`__DSH_BOOT__.entries`）。
    setNotice(`已安装 ${name}。重启后出现在启动列表。`)
    setResults(prev => prev?.map(r => (r.name === name ? { ...r, installed: true } : r)) ?? prev)
    await refreshList()
  }), [withBusy, callRemote, refreshList])

  /** 启用开关（kind==='plugin' 才可达；runtime 条目已被过滤，不出现本页）。 */
  const onToggleEnabled = useCallback((entry: InstalledEntry) => withBusy(`toggle:${entry.entryId}`, async () => {
    await callRemote<{ ok: boolean }>('setEnabled', { entryId: entry.entryId, enabled: !entry.enabled })
    await refreshList()
  }), [withBusy, callRemote, refreshList])

  /** 卸载（host 在 RPC 返回前就停掉活 fiber；只有启动列表要重启，见下方实测注释）。 */
  const onUninstall = useCallback((entry: InstalledEntry) => withBusy(`uninstall:${entry.entryId}`, async () => {
    const result = await callRemote<MutationResult>('uninstall', { entryId: entry.entryId })
    if (!result.ok) {
      setNotice(`卸载失败：${result.log ?? '未知错误'}`)
      return
    }
    // 措辞按实测（同目录 §卸载时序）：`uninstall` 在返回前就 `entry.update({disabled:true})`
    // ⇒ 采样 +4 ms 时该条目已 `enabled:false` / `fiberPhase:null`（fiber 已拆），所以**不能**
    // 说「当前仍在运行」；条目本身约 2.18 s 后自动从 `pluginManager/list` 消失（不需重启）；
    // 仍然要重启的是静态启动表中残留的那一行。两句话各说各的事实。
    setNotice(`已卸载 ${shortName(entry.moduleName)}，已停用（重启后从启动列表移除）`)
    // 记下刚卸载的条目：RPC 返回时 `list` 里还有这一行（约 2.2 s 后才消失），不挡住它
    // 就会渲染成「装好的、可再卸载一次」的卡片（见 pendingRemoval 的注释）。
    setPendingRemoval(prev => new Set(prev).add(entry.entryId))
    if (installedSel?.kind === 'plugin' && installedSel.entryId === entry.entryId) setInstalledSel(null)
    await refreshList()
  }), [withBusy, callRemote, refreshList, installedSel])

  /**
   * 更新（市场/已装详情的主按钮）：已装版本 → 市场最新版本。
   *
   * host 侧 `pluginManager/update` 的形参是**单标量 spec**（`<name>@<version>`），
   * 与 `install` 同形；返回 `{ ok, restartRequired, log? }`。
   * 失败**不静默**：把 host 的 `log`（pnpm 的真实原因 / 「产物不可加载」的判据）
   * 原样给出来 —— 「更新失败但什么都不说」比不给这个入口更糟（不说 = 用户以为生效了）。
   * 成功**不伪造整体已生效**：client 半实测 ~113 ms 就换新，但 host 半的 fiber 一次都没重建
   * （5 s @30 ms 采样零状态变化）⇒ 宿主侧仍是旧代码。故记 `pendingUpdate` 并分两句说。
   */
  const onUpdate = useCallback((entry: InstalledEntry, latest: string) => withBusy(`update:${entry.entryId}`, async () => {
    const result = await callRemote<MutationResult>('update', { spec: `${entry.moduleName}@${latest}` })
    if (!result.ok) {
      setNotice(`更新失败：${result.log ?? '未知错误'}`)
      return
    }
    // 见 EVIDENCE/install-effect-wording.md §更新时序：「重启后生效」对界面半是假话。
    setNotice(`已更新到 ${latest}。界面已换新，宿主侧重启后生效。`)
    setPendingUpdate(prev => new Set(prev).add(entry.entryId))
    await refreshList()
  }), [withBusy, callRemote, refreshList])

  /**
   * 「配置」入口：host 的 pluginManager **没有**配置端点，插件的可配置项由各自的
   * 设置分区承载（设置中心「插件管理」分区已整块收编进本页）。故这里只给一句诚实
   * 提示，不伪造一个打不开的配置面，也不调任何不存在的 RPC。
   */
  const onConfigure = useCallback((entry: InstalledEntry) => {
    setNotice(`「${shortName(entry.moduleName)}」的可配置项在设置中心，本页只做启停与卸载。`)
  }, [])

  const onRestart = useCallback(() => {
    void desktopBridge()?.restartHost?.()?.then(() => { setNotice(null) })
  }, [])

  /* ── 视图投影 ── */

  // 已装：**过滤 kind==='runtime'**（运行时基元不在卡片网格暴露，聚合进「dsh 基座插件」卡）。
  const installedPlugins = useMemo(
    () => (entries ?? []).filter(entry => entry.kind === 'plugin'),
    [entries],
  )

  /**
   * 用户安装的插件（第三方 / 本地 / link）——**排除随应用装配的系统插件**：
   * 未被扩展包拥有的 `@corum/*`（Corum 内置）与 `@deepseek-ai/*`（dsh 基座）
   * 不进入可操作磁贴区，它们分别由下方两张只读卡承载。
   *
   * 扩展包拥有的插件优先归用户安装区，即使包名也在 `@corum/*` 下；
   * `ownership()` 异步返回后会触发这里重新分类，并保留扩展包来源与卸载锁定。
   */
  const userPlugins = useMemo(
    () => installedPlugins.filter(entry => (
      ownership.ownerOf('plugins', entry.moduleName) !== null
      || (!entry.moduleName.startsWith('@corum/') && !entry.moduleName.startsWith('@deepseek-ai/'))
    )),
    [installedPlugins, ownership.ownerOf],
  )

  /**
   * 「Corum 内置」卡：未被扩展包拥有的 Corum 自带**功能插件**
   * （`@corum/*` 且 kind==='plugin'）。扩展包拥有的 `@corum/*` 归用户安装区。
   */
  const corumBuiltins = useMemo(
    () => installedPlugins.filter(entry => (
      entry.moduleName.startsWith('@corum/') && ownership.ownerOf('plugins', entry.moduleName) === null
    )),
    [installedPlugins, ownership.ownerOf],
  )

  /**
   * 「dsh 基座插件」卡：`kind === 'runtime'` 的运行时基元条目数。
   *
   * ⚠️ 底座版本取 host `pluginManager/list` 返回的**顶层 `dshVersion`**
   * （= 实际安装的 `@deepseek-ai/dsh-base` 版本），**不是**逐条目的 `entry.version`：
   * runtime 条目多是 loader 伪模块（`cordis:include`、`@deepseek-ai/dsh-tool-…/…`），
   * 它们**没有真实包**、`entry.version` 恒为空。`dshVersion` 缺失时才回落「未知」
   * （不伪造版本号）。
   */
  const systemPlugins = useMemo(
    () => (entries ?? []).filter(entry => entry.kind === 'runtime'),
    [entries],
  )

  const keyword = query.trim().toLowerCase()
  const matches = useCallback((moduleName: string, description?: string): boolean => (
    keyword === ''
    || moduleName.toLowerCase().includes(keyword)
    || shortName(moduleName).toLowerCase().includes(keyword)
    || (description ?? '').toLowerCase().includes(keyword)
  ), [keyword])

  /** 分类筛选（'all' = 全部；否则命中该分类才显示）。 */
  const inFilter = useCallback((moduleName: string, description?: string): boolean => {
    if (filter === 'all') return true
    return sectionOf(moduleName, description) === filter
  }, [filter])

  /** 已装 tab 的可见集（本地过滤，含描述）。 */
  const visibleInstalled = useMemo(
    () => userPlugins.filter(entry => matches(entry.moduleName, entry.description) && inFilter(entry.moduleName, entry.description)),
    [userPlugins, matches, inFilter],
  )

  /** 个人范围 = 已装清单里的本地/开发中插件（本地过滤）。 */
  const personalEntries = useMemo(
    () => userPlugins.filter(e => isLocalSpec(e.moduleName) && matches(e.moduleName, e.description) && inFilter(e.moduleName, e.description)),
    [userPlugins, matches, inFilter],
  )

  /** 公开市场：按分类筛选 + 排序（下载量降序）+ 分组限量。 */
  const marketTiles = useMemo(() => {
    const rows = [...(results ?? [])].filter(r => matches(r.name, r.description) && inFilter(r.name, r.description))
    // 展示用假卡片：检索无结果时兜底，看最终磁贴效果（FAKE_MARKET_TILES）。
    if (rows.length === 0) return [...FAKE_MARKET_TILES]
    if (filter === 'all') {
      const buckets = new Map<string, SearchResult[]>(SECTIONS.map(s => [s.id, []]))
      for (const row of rows) {
        const bucket = buckets.get(sectionOf(row.name, row.description))
        if (bucket !== undefined) bucket.push(row)
      }
      const popular = buckets.get('popular') ?? []
      popular.sort((a, b) => (b.weeklyDownloads ?? 0) - (a.weeklyDownloads ?? 0))
      const picked: SearchResult[] = []
      const seen = new Set<string>()
      // 「全部」视图：热门兜底在前（下载量降序），具名分类按序补充，限量保证磁贴群是概览。
      for (const row of popular) { if (!seen.has(row.name)) { seen.add(row.name); picked.push(row) } }
      for (const section of SECTIONS) {
        if (section.id === 'popular') continue
        for (const row of buckets.get(section.id) ?? []) {
          if (picked.length >= SECTION_LIMIT * 2) break
          if (!seen.has(row.name)) { seen.add(row.name); picked.push(row) }
        }
      }
      return picked.slice(0, SECTION_LIMIT * 2)
    }
    rows.sort((a, b) => (b.weeklyDownloads ?? 0) - (a.weeklyDownloads ?? 0))
    return rows.slice(0, SECTION_LIMIT * 2)
  }, [results, matches, inFilter, filter])

  /** 「最热门」热排：当前市场磁贴里下载量最高的前 4 条（不足 4 条有几条画几条）。 */
  const hotTiles = useMemo(() => {
    if (filter !== 'all') return []
    return [...marketTiles]
      .sort((a, b) => (b.weeklyDownloads ?? 0) - (a.weeklyDownloads ?? 0))
      .slice(0, HOT_ROW_LIMIT)
  }, [marketTiles, filter])

  /** 「全部插件」网格：全量视图排除热排已展示的那几张，具名分类视图直接用全量。 */
  const gridTiles = useMemo(() => {
    if (filter !== 'all') return marketTiles
    const hotNames = new Set(hotTiles.map(r => r.name))
    return marketTiles.filter(r => !hotNames.has(r.name))
  }, [marketTiles, hotTiles, filter])

  /** 市场「个人」范围的磁贴数据（与已装同构）。 */
  const personalTiles = personalEntries

  const installedSet = useMemo(
    () => new Set((entries ?? []).map(entry => entry.moduleName)),
    [entries],
  )

  /**
   * 市场目录里的「最新版本」索引（按包名）—— 更新入口的**唯一**版本来源。
   *
   * 数据就是挂载时那**一次**目录检索（`prefetchCatalog`）的结果，**不逐条另发请求**：
   * 检索结果里已经有该包 ⇒ 用它的 `version`；没有 ⇒ 索引里没有 ⇒ 详情面板不显示
   * 「有新版本」（不猜、不伪造「大概有新版」）。
   */
  const latestByName = useMemo(() => {
    const map = new Map<string, string>()
    for (const row of results ?? []) {
      if (row.version.trim() !== '') map.set(row.name, row.version)
    }
    return map
  }, [results])

  /**
   * 磁贴群列数：`ref` 挂在下面 `css.tiles` 那个容器上，窄窗（单位宽撑不住长名字）
   * 自动降 3 列、宽窗回 6 列；两种模式的块宽恒等，故切换不改整墙宽度。
   */
  const tilesRef = useRef<HTMLDivElement>(null)
  // 每次挂载换一个随机种子：同一批插件重开页面时排布不同（用户要「无规律」）。
  const layoutSeed = useRef(Math.floor(Math.random() * 0xffffffff)).current
  const columns = useMosaicColumns(tilesRef)

  /**
   * 排布提示（与磁贴数据同序）：算法据此把**名字长的**放进 264 宽的槽，不再随机
   * 落进 128 窄贴被截断。名字长度按**实际渲染的那个名字**算——本页贴面一律走
   * `shortName(...)`（包名末段），故长度与贴面所见一致。
   */
  const marketHints = useMemo<MosaicItemHint[]>(
    () => gridTiles.map(r => ({
      nameLength: shortName(r.name).length,
      hasDescription: r.description !== undefined && r.description !== '',
    })),
    [gridTiles],
  )
  const personalHints = useMemo<MosaicItemHint[]>(
    () => personalTiles.map(e => ({
      nameLength: shortName(e.moduleName).length,
      hasDescription: e.description !== undefined && e.description !== '',
    })),
    [personalTiles],
  )
  /**
   * 已装 tab 的排布提示（与可见已装集同序）。
   *
   * 已装态改用磁贴墙后与市场/个人两视图同构：长名字（包名末段）优先占 264 宽的
   * 槽，避免落进 128 窄贴被截断。`hasDescription` 仍传真值——已装条目带 `description`
   * 时算法会把它排进大贴拿额外高度（磁贴本体不渲染描述，但配额据此分配形状）。
   */
  const installedHints = useMemo<MosaicItemHint[]>(
    () => visibleInstalled.map(e => ({
      nameLength: shortName(e.moduleName).length,
      hasDescription: e.description !== undefined && e.description !== '',
    })),
    [visibleInstalled],
  )
  /* ── 详情面板选中态 ── */

  /** 市场态选中的检索结果（默认第一个；切换 tab/视图后回落）。 */
  const selectedMarket = useMemo<SearchResult | InstalledEntry | null>(() => {
    // fork（corum）2026-10-06：市场 tab 已占位「建设中」，无可选磁贴 ⇒ 详情栏恒空态。
    if (tab === 'market') return null
    const pool: readonly (SearchResult | InstalledEntry)[] = scope === 'public' ? marketTiles : personalTiles
    if (pool.length === 0) return null
    const hit = marketId !== null ? pool.find(r => 'name' in r && r.name === marketId) : undefined
    return hit ?? pool[0]
  }, [tab, marketId, scope, marketTiles, personalTiles])

  /**
   * 已装 tab 选中的条目（**只在选中 `kind === 'plugin'` 的卡片时非空**）。
   *
   * 详情栏不再「默认选第一个」：设计稿 a34ZQb 的未选中态是一块明确引导，且系统
   * 只读卡也要能成为选中项 —— 默认选中会把首卡与两张系统卡的选中语义搅在一起。
   * 选中的条目被过滤出可见集（搜索词变了）时回落 null（详情栏回空态）。
   */
  const selectedInstalled = useMemo<InstalledEntry | null>(() => {
    if (installedSel?.kind !== 'plugin') return null
    return visibleInstalled.find(e => e.entryId === installedSel.entryId) ?? null
  }, [installedSel, visibleInstalled])

  /** 详情面板的已装条目兜底：市场态已安装的检索结果也走「已安装」形态
   * （卸载 + 启停开关），按包名在已装清单里对回条目。
   */
  const selectedEntry = useMemo<InstalledEntry | null>(() => {
    if (tab === 'installed') return selectedInstalled
    if (selectedMarket === null) return null
    const name = 'name' in selectedMarket ? selectedMarket.name : selectedMarket.moduleName
    return (entries ?? []).find(entry => entry.moduleName === name) ?? null
  }, [tab, selectedInstalled, selectedMarket, entries])

  // 已装态选中项变化：拉一次 pluginManager/detail（失败静默——详情投影是增强面）。
  useEffect(() => {
    if (selectedEntry === null) return
    let cancelled = false
    setDetail(null)
    setDetailLoading(true)
    void (async () => {
      try {
        const r = await callRemote<{ detail: PluginDetail }>('detail', { entryId: selectedEntry.entryId })
        if (!cancelled) setDetail(r.detail)
      } catch {
        if (!cancelled) setDetail(null)
      } finally {
        if (!cancelled) setDetailLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [selectedEntry, callRemote])

  /** 搜索框提示语随当前视图切换（一个搜索框服务三个视图，不重复画框）。 */
  const searchPlaceholder = tab === 'installed'
    ? '搜索已装插件'
    : scope === 'personal' ? '搜索本地/开发中插件' : '搜索插件…'

  const bridge = typeof window === 'undefined'
    ? undefined
    : (window as unknown as { corumDesktop?: DesktopBridge }).corumDesktop
  const canRestart = typeof bridge?.restartHost === 'function'

  /** 分类 chips（全部 + 具名分类；「热门」不再是 chip，改为节标题）。 */
  const filterChips: ReadonlyArray<readonly [string, string]> = [['all', '全部'], ...SECTIONS.filter(s => s.id !== 'popular').map(s => [s.id, s.label] as const)]

  /* ── 磁贴渲染 ── */

  /**
   * 「最热门」热排贴（196×120 ×4）：热排不进块几何（`.hotRow` 是独立的一行），
   * 故尺寸档固定 small、底色/选中态仍走共享表的拼装，`data-tile-size` 标记 hot。
   */
  const renderHotTile = (row: SearchResult): ReactNode => {
    const active = selectedMarket !== null && 'name' in selectedMarket && selectedMarket.name === row.name
    const heat = heatLabel(row.weeklyDownloads)
    return (
      <button
        key={row.name}
        type="button"
        className={mosaicTileClass({ size: 'small', tint: tintForName(row.name), active, className: css.hotTile })}
        data-tile-size={HOT_TILE_MARK}
        aria-pressed={active}
        onClick={() => { setMarketId(row.name) }}
      >
        {/*
          热排贴 data-tile-size="hot" 不命中共享表的形状分档规则，布局等同默认纵向；
          名称/版本徽章的收档类（hotName / hotVersion）由内层 span 挂进骨架。
        */}
        <MosaicTileBody
          icon={pluginIcon(row.name, 22)}
          name={<span className={css.hotName}>{shortName(row.name)}</span>}
          version={<span className={css.hotVersion}>v{row.version}</span>}
          sub={authorOf(row.name)}
          corner={heat === null ? undefined : (
            <span className={mosaicStyles.tileCorner}>
              <Flame size={12} className={css.tileHeatIcon} />
              <span className={css.tileHeatValue}>{heat}</span>
            </span>
          )}
        />
      </button>
    )
  }

  /** 市场磁贴（检索结果条目 → 磁贴；尺寸由块几何给定）。贴自身无操作按钮。 */
  const renderMarketTile = (row: SearchResult, size: MosaicSize): ReactNode => {
    const active = selectedMarket !== null && 'name' in selectedMarket && selectedMarket.name === row.name
    const heat = heatLabel(row.weeklyDownloads)
    return (
      <button
        key={row.name}
        type="button"
        className={mosaicTileClass({ size, tint: tintForName(row.name), active, glow: size === 'big' })}
        data-tile-size={size}
        aria-pressed={active}
        onClick={() => { setMarketId(row.name) }}
      >
        <MosaicTileBody
          icon={pluginIcon(row.name, size === 'big' ? 34 : 24)}
          name={shortName(row.name)}
          version={`v${row.version}`}
          /* 除 small 外都传描述（tall 纵向空间富余，也吃 3 行）；空串不渲染。 */
          sub={authorOf(row.name)}
          corner={heat === null ? undefined : (
            <span className={mosaicStyles.tileCorner}>
              <Flame size={12} className={css.tileHeatIcon} />
              <span className={css.tileHeatValue}>{heat}</span>
            </span>
          )}
        />
      </button>
    )
  }

  /** 市场「个人」范围磁贴（已装条目 → 磁贴，无热度角标）。 */
  const renderPersonalTile = (entry: InstalledEntry, size: MosaicSize): ReactNode => {
    const active = selectedMarket !== null && 'entryId' in selectedMarket && selectedMarket.entryId === entry.entryId
    return (
      <button
        key={entry.entryId}
        type="button"
        className={mosaicTileClass({ size, tint: tintForName(entry.moduleName), active, glow: size === 'big', className: css.tileWithSwitch })}
        data-tile-size={size}
        aria-pressed={active}
        onClick={() => { setMarketId(entry.entryId) }}
      >
        <MosaicTileBody
          icon={pluginIcon(entry.moduleName, size === 'big' ? 34 : 24)}
          name={shortName(entry.moduleName)}
          version={entry.version !== undefined ? `v${entry.version}` : undefined}
          sub={authorOf(entry.moduleName)}
        />
      </button>
    )
  }

  /* ── 已装 tab 的磁贴（design.pen F5 · 磁贴版 2026-10-24）────────────────────
   * 已装态与市场/个人两视图同构，走同一条 `buildMosaic` + `MosaicWall` 通路：
   * 错落块几何（264×264 大贴 / 264×128 宽贴 / 128×264 高贴 / 128×128 小贴、
   * 8px 间隙、r10、1px 玻璃描边、四档 tint 底）与市场态完全一致，不再另持一份
   * 卡片网格。每张贴是列的直接子元素（CSS 靠 `.mosaicCol > [data-tile-size]`
   * 分档列高），故外层 `<button>` 直接挂 `mosaicTileClass` + `data-tile-size`，
   * 不包壳层。
   *
   * 与市场态唯一的不同在**角标**：市场态角标是热度（火焰 + 周下载量），
   * 已装态角标是启停开关（32×18 pill：开 = `$brand-primary`、关 = `$glass-3`，
   * knob 14×14）—— 复用共享包的 `.tileSwitch` / `.tileSwitchKnob`，不另造样式。
   * 开关走 `corner` 槽（绝对定位右上角，不挤压图标行），点击它**只翻转启停**
   * 不改选中态（`stopPropagation`，与市场态点磁贴选中的语义互不串扰）。
   * 配置 / 卸载 / 状态等操作仍在右侧详情面板底部（`renderPluginDetail`），
   * 磁贴自身只做「选中 + 启停」两件事。
   */

  /**
   * 已装态单张贴（与市场磁贴同几何）。
   *
   * @param entry - 已装条目（`kind === 'plugin'`；runtime 条目已在上游过滤）。
   * @param size - 块几何给的尺寸档（决定字号/图标大小/是否独占列高）。
   * @returns 一张贴（`<button>` 直接挂磁贴类名，是列的直接子元素）。
   */
  const renderInstalledTile = (entry: InstalledEntry, size: MosaicSize): ReactNode => {
    const active = installedSel?.kind === 'plugin' && installedSel.entryId === entry.entryId
    return (
      <button
        key={entry.entryId}
        type="button"
        className={mosaicTileClass({ size, tint: tintForName(entry.moduleName), active, glow: size === 'big' })}
        data-tile-size={size}
        aria-pressed={active}
        onClick={() => { setInstalledSel({ kind: 'plugin', entryId: entry.entryId }) }}
      >
        {/* 磁贴上不放启停开关：启停属于详情面板的操作（用户 2026-10-24 定调）。 */}
        <MosaicTileBody
          icon={pluginIcon(entry.moduleName, size === 'big' ? 34 : 24)}
          name={shortName(entry.moduleName)}
          version={entry.version !== undefined && entry.version !== '' ? `v${entry.version}` : undefined}
          /* sub = 作者 / 模块来源小字（与市场态同口径）。 */
          sub={authorOf(entry.moduleName)}
        />
      </button>
    )
  }

  /**
   * 系统只读卡（Corum 内置 / dsh 基座插件）：**卡面零操作入口**。
   *
   * 底色用 $glass-1（普通卡是 $glass-2）—— 一档更暗，暗示「不可操作的背景层」；
   * footer 换成锁图标，替代普通卡的配置/卸载位。
   * 整卡可点，只做选中（点开右侧只读详情）。
   */
  const renderSystemCard = (kind: 'corum' | 'dsh'): ReactNode => {
    const active = installedSel?.kind === kind
    const isCorum = kind === 'corum'
    const count = isCorum ? corumBuiltins.length : systemPlugins.length
    const versionLine = isCorum
      ? `Corum v${appVersion ?? '未知'}`
      : `dsh ${dshVersion ?? '未知'}`
    return (
      <div
        key={kind}
        className={`${css.card} ${css.systemCard}${active ? ' ' + css.cardActive : ''}`}
        role="button"
        tabIndex={0}
        aria-pressed={active}
        data-system={kind}
        onClick={() => { setInstalledSel({ kind }) }}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' && e.key !== ' ') return
          e.preventDefault()
          setInstalledSel({ kind })
        }}
      >
        <div className={css.cardHead}>
          <span className={css.cardIcon}>{systemCardIcon(kind)}</span>
          <span className={css.cardText}>
            <span className={css.cardName}>{isCorum ? 'Corum 内置' : 'dsh 基座插件'}</span>
            <span className={css.cardDesc}>{versionLine}</span>
          </span>
          <span className={css.cardChip}>{count} 个</span>
        </div>
      </div>
    )
  }

  /**
   * 块行渲染：共享包的 `MosaicWall` 负责「块行 → 列 → 贴」的全部结构与排布
   * （块行 data-mosaic-block、列 data-col、列的宽度与行高都在那边），本页只提供
   * 块序列与单张贴的渲染。贴是列的直接子元素（DOM 里由 Fragment 承载，不产生壳层），
   * 故 CSS 的 `.mosaicCol > [data-tile-size]` 分档列高仍然成立。
   * 本页无入口贴（市场/已装两个 tab 都没有「添加」贴）⇒ 不传 pinFirstTwoSmalls。
   * 落位由算法按 `hints` 决定（长名字占 264 宽槽），数据下标走 `MosaicWall` 的
   * `itemIndex` ⇒ 调用方不再需要「第 i 张贴 = 第 i 条数据」这个假设。
   */
  const renderMosaic = <X,>(
    tiles: readonly X[],
    hints: readonly MosaicItemHint[],
    renderTile: (item: X, size: MosaicSize) => ReactNode,
  ): ReactNode => (
    <MosaicWall
      items={tiles}
      blocks={buildMosaic(tiles, { columns, hints, seed: layoutSeed })}
      columns={columns}
      renderTile={renderTile}
    />
  )

  /* ── 详情面板 ── */

  /**
   * 已安装态的底部操作（市场 tab 的已装卡片 / 已装 tab 详情共用）：
   * 「卸载」+ 启停开关，**有更新时**前面多一颗主按钮「更新至 {latest}」。
   *
   * pack-owned 插件禁用卸载（只能整包卸载），停用开关保持可用。
   * **已卸载待重启**的条目：不给任何操作，只留一句说明（它已不在 profile 里，
   * 再点一次卸载没有意义；启停也改不了即将消失的条目）。更新按钮同理互斥 ——
   * 一个正在被卸载的条目没有「更新」的意义（`pendingRemoval` 优先，先返回）。
   * **已更新待重启**的条目：不再给更新按钮，改为「待重启生效」（否则用户会重复点）。
   *
   * @param entry - 已装条目。
   * @param latest - 该包在市场上的最新版本（市场行的 `version` / 目录索引命中值）；
   *   缺省或不高过已装版本 ⇒ 不渲染更新按钮。
   */
  const renderInstalledActions = (entry: InstalledEntry, latest?: string): ReactNode => {
    if (pendingRemoval.has(entry.entryId)) {
      return (
        <div className={css.detailActions}>
          <span className={css.detailHint} data-pending-removal="true">
            已卸载，已停用（重启后从启动列表移除）
          </span>
        </div>
      )
    }
    /* 更新入口的两个闸门：① 市场版本确实更高（`isNewerVersion` 比对不清时恒 false，
       宁可不给按钮）；② 本会话没有已经点过更新（`pendingUpdate`）。 */
    const updateTarget = latest !== undefined && !pendingUpdate.has(entry.entryId)
      && isNewerVersion(latest, entry.version)
      ? latest
      : null
    const updatePending = pendingUpdate.has(entry.entryId)
    const packOwner = ownership.ownerOf('plugins', entry.moduleName)
    return (
      <div className={css.detailActions}>
        {updateTarget !== null && (
          <button
            type="button"
            className={`${css.actionBtn} ${css.actionPrimary}`}
            data-action="update"
            disabled={busy.has(`update:${entry.entryId}`)}
            onClick={() => { void onUpdate(entry, updateTarget) }}
          >
            {busy.has(`update:${entry.entryId}`) ? <LoaderCircle size={14} className={css.spin} /> : <RefreshCw size={14} />}
            更新至 {updateTarget}
          </button>
        )}
        <button
          type="button"
          className={`${css.actionBtn} ${css.actionDanger}`}
          disabled={busy.has(`uninstall:${entry.entryId}`) || packOwner !== null}
          title={packOwner !== null ? packOwnedTitle(packOwner) : undefined}
          onClick={() => { void onUninstall(entry) }}
        >
          {busy.has(`uninstall:${entry.entryId}`) ? <LoaderCircle size={14} className={css.spin} /> : <Trash2 size={14} />}
          卸载
        </button>
        <button
          type="button"
          role="switch"
          aria-checked={entry.enabled}
          aria-label={`${shortName(entry.moduleName)} 启用开关`}
          className={css.detailSwitch}
          data-off={!entry.enabled || undefined}
          disabled={busy.has(`toggle:${entry.entryId}`)}
          onClick={() => { void onToggleEnabled(entry) }}
        ><span className={css.detailSwitchKnob} /></button>
        {updatePending && (
          <span className={css.detailHint} data-pending-update="true">待重启生效</span>
        )}
      </div>
    )
  }

  /** 未安装态的底部操作：单个「安装」主按钮（品牌实色）。 */
  const renderInstallAction = (name: string): ReactNode => (
    <div className={css.detailActions}>
      <button
        type="button"
        className={`${css.actionBtn} ${css.actionPrimary}`}
        disabled={busy.has(`install:${name}`)}
        onClick={() => { void onInstall(name) }}
      >
        {busy.has(`install:${name}`) ? <LoaderCircle size={14} className={css.spin} /> : <Plus size={14} />}
        安装
      </button>
    </div>
  )

  /** 一条键值行（小字 label + 值）；`mono` 用于包名一类需要等宽展示的值。 */
  const metaRow = (key: string, value: ReactNode, mono = false): ReactNode => (
    <div className={css.detailMetaRow} key={key}>
      <span className={css.detailMetaKey}>{key}</span>
      <span className={`${css.detailMetaValue}${mono ? ' ' + css.detailMono : ''}`}>{value}</span>
    </div>
  )

  /** 「日志」行（更新日志）：每条 = 版本号 + 日期 + 说明；缺失或为空给一句占位。 */
  const changelogRow = (log?: readonly ChangelogEntry[]): ReactNode => (
    <div className={css.detailMetaRow} key="日志">
      <span className={css.detailMetaKey}>日志</span>
      <span className={css.detailMetaValue}>
        {log === undefined || log.length === 0 ? (
          <span className={css.detailLogEmpty}>暂无更新日志</span>
        ) : (
          <span className={css.detailLogList}>
            {log.map(item => (
              <span className={css.detailLogEntry} key={`${item.version}@${item.date}`}>
                <span className={css.detailLogHead}>
                  <span className={css.detailLogVersion}>v{item.version}</span>
                  <span className={css.detailLogDate}>{item.date.slice(0, 10)}</span>
                </span>
                <span className={css.detailLogNote}>{item.note}</span>
              </span>
            ))}
          </span>
        )}
      </span>
    </div>
  )

  /**
   * 详情面板主体（三个视图共用）：「名称（大标题）+ 六项字段 + 可选补充行 + 底部操作」。
   * 六项字段的顺序在此统一且逐字固定 —— id / 版本 / 发布日期 / 作者 / 日志（名称即大标题），
   * 补充行（许可证 / 热度 / 分类 / 状态 / 主页 / 仓库 / 安装自 / 关键词 / 来源）一律排在
   * 「日志」之后，不插进六项之间；描述作为一句话简介落在这两块之后。
   */
  const renderDetailBody = (fields: DetailFields, actions: ReactNode): ReactNode => (
    <div className={css.detailBody}>
      <div className={css.detailMain}>
        <span className={css.detailName}>{fields.name}</span>
        <div className={css.detailMeta}>
          {metaRow('id', fields.moduleName, true)}
          {metaRow('版本', fields.version !== undefined && fields.version !== '' ? `v${fields.version}` : '—')}
          {metaRow('发布日期', fields.date !== undefined && fields.date !== '' ? fields.date.slice(0, 10) : '—')}
          {metaRow('作者', fields.author)}
          {changelogRow(fields.changelog)}
          {(fields.extras ?? []).map(([key, value]) => metaRow(key, value))}
        </div>
        {fields.description !== undefined && fields.description !== '' && (
          <p className={css.detailDesc}>{fields.description}</p>
        )}
        {fields.loading === true && <span className={css.detailSub}>加载中…</span>}
      </div>
      {actions}
    </div>
  )

  /** 市场态详情面板主体（hero 150 + body padding[16,18] + space-between）。 */
  let marketDetail: ReactNode = null
  if (tab === 'market' && selectedMarket !== null) {
    if (scope === 'public') {
      const row = selectedMarket as SearchResult
      const installed = row.installed || installedSet.has(row.name)
      const installedEntry = installed ? selectedEntry : null
      marketDetail = renderDetailBody({
        name: shortName(row.name),
        moduleName: row.name,
        version: row.version,
        date: row.date,
        author: authorOf(row.name, row.publisher),
        changelog: row.changelog,
        description: row.description ?? '—',
        extras: [
          ...extraRows(
            ['许可证', row.license],
            ['热度', row.weeklyDownloads !== undefined
              ? `周下载 ${heatLabel(row.weeklyDownloads) ?? String(row.weeklyDownloads)}`
              : undefined],
            ['状态', installedEntry !== null
              ? (pendingRemoval.has(installedEntry.entryId)
                  ? '已卸载，已停用（重启后从启动列表移除）'
                  : (installedEntry.enabled ? '已启用' : '已停用'))
              : undefined],
          ),
          ['分类', SECTIONS.find(s => s.id === sectionOf(row.name, row.description))?.label ?? '热门'],
        ],
      }, installedEntry !== null
        /* 最新版本 = 这一行自己的 `version`（市场详情的前提就是「这条检索结果」），
           比已装版本高 ⇒ renderInstalledActions 在前面加「更新至 {latest}」主按钮。 */
        ? renderInstalledActions(installedEntry, row.version)
        /* 已装但已装清单尚未就绪（对不回条目）时不给按钮：不再画禁用态的假「已安装」。 */
        : installed ? null : renderInstallAction(row.name))
    } else {
      const entry = selectedMarket as InstalledEntry
      marketDetail = renderDetailBody({
        name: shortName(entry.moduleName),
        moduleName: entry.moduleName,
        version: entry.version,
        author: authorOf(entry.moduleName),
        description: entry.description ?? '—',
        extras: [['来源', '本地/开发中'], ['状态', pendingRemoval.has(entry.entryId)
          ? '已卸载，已停用（重启后从启动列表移除）'
          : (entry.enabled ? '已启用' : '已停用')]],
        /* 个人范围是本机包，最新版本只能来自**已拿到的**目录检索结果（没有就不给）。 */
      }, renderInstalledActions(entry, latestByName.get(entry.moduleName)))
    }
  }

  /** 节标题（磁贴群内的分节头，不是 tab / 不是 chip）：flame + 文字（最热门节）或纯文字。 */
  const renderSectionHead = (label: string, withFlame: boolean): ReactNode => (
    <div className={css.sectionHead}>
      {withFlame && <span className={css.sectionHeadIcon}><Flame size={15} /></span>}
      <span className={css.sectionHeadText}>{label}</span>
    </div>
  )

  /**
   * 「建设中」占位磁贴（2026-10-06 用户定调）：在线插件市场暂未开放，
   * 市场 tab 整块收成这一张磁贴卡（big 尺寸 + glow，与其他磁贴同视觉语言）。
   * 插件只有「源码开发编译」与「市场下载」两条路，市场未开放 ⇒ 不提供任何
   * 自添加入口（与 Skill/MCP 不同——那两页保留「添加」磁贴）。
   */
  const renderWipTile = (title: string, desc: string): ReactNode => (
    <div className={css.wipWrap}>
      <div
        className={mosaicTileClass({ size: 'big', tint: 'violet', glow: true, className: css.wipTile })}
        data-tile-size="big"
        aria-label={title}
      >
        <MosaicTileBody
          icon={<Hammer size={34} />}
          name={title}
          sub={desc}
        />
      </div>
    </div>
  )

  /* ── 已装 tab 的详情栏（design.pen g0Dv2n / VkLsk / KRu20）──────────────────
   * 三种视图共用「hero(150, glow) + body(padding[16,18], gap 10)」骨架：
   *   - 普通插件：可操作（配置 / 卸载），meta 行给状态与来源。
   *   - 两张系统卡：**纯只读** —— 只读胶囊 + 说明行 + 只读列表 + 结尾声明，
   *     全视图没有任何 button（硬约束）。
   */

  /**
   * 详情栏 hero。两种材质：
   *   - `market`：市场态的氛围光（.detailHero::before 的径向光斑，历史形态不动）。
   *   - `installed`：已装态的**品牌色 glow**（120×120 radial、opacity .4、居中在
   *     图标身后）—— 设计稿 g0Dv2n 的 hero 只有这一颗光，漏了 hero 会显得很空。
   * `size: 'sm'` 是已装空态的 56×56 图标（比品牌徽章小一档）。
   */
  const renderHero = (icon: ReactNode, variant: 'market' | 'installed', size: 'sm' | 'lg' = 'lg'): ReactNode => (
    <div className={`${css.detailHero}${variant === 'installed' ? ' ' + css.detailHeroInstalled : ''}`}>
      {variant === 'installed' && <span className={css.detailGlow} aria-hidden="true" />}
      <span className={size === 'lg' ? css.detailHeroBadge : css.detailHeroBadgeSm}>{icon}</span>
    </div>
  )

  /** 版本胶囊（详情栏标题行右侧 / 只读胶囊共用形态）。 */
  const renderPill = (content: ReactNode, key?: string): ReactNode => (
    <span className={css.detailPill} key={key}>{content}</span>
  )

  /**
   * 普通已装插件的详情：标题行 + 作者 + 简介 + meta + foot（更新 / 配置 / 卸载）。
   *
   * 更新入口的**数据源 = 挂载时那一次市场目录检索**（`latestByName`，不为它另发请求）：
   * 目录里有该包且版本更高 ⇒ 作者行下面多一行「有新版本 vX」+ foot 多一颗主按钮
   * 「更新至 X」；目录里没有 ⇒ 这一行与按钮都不出现（不猜「大概有新版」）。
   * 与 `pendingRemoval`（正在卸载）/ `pendingUpdate`（已更新待重启）互斥。
   */
  const renderPluginDetail = (entry: InstalledEntry): ReactNode => {
    const d = detail
    const origin = d?.origin === 'official' ? '官方插件' : d?.origin === 'corum' ? '本项目内置' : '第三方插件'
    const packOwner = ownership.ownerOf('plugins', entry.moduleName)
    const latest = latestByName.get(entry.moduleName)
    /* **已卸载待重启**的条目（`pendingRemoval`）：这个面与 `renderInstalledActions` 同口径 ——
       一条即将消失的条目不再给任何操作（「配置」「卸载」都失去意义，启停开关也改不了什么），
       只在「状态」行与底行各留一句说明（与市场详情 :1509 的「状态」行同一句话，避免两个面
       自相矛盾）。**这个面原先没有接 `pendingRemoval`**（只抑制了更新按钮）⇒ 卸载后仍给一颗
       可点的「卸载」，见 `EVIDENCE/install-effect-wording.md` §7.1 ②。 */
    const pendingRemovalNow = pendingRemoval.has(entry.entryId)
    const updateTarget = latest !== undefined
      && !pendingRemovalNow
      && !pendingUpdate.has(entry.entryId)
      && isNewerVersion(latest, entry.version)
      ? latest
      : null
    return (
      <div className={css.detailBody}>
        <div className={css.detailMain}>
          <div className={css.detailTitleRow}>
            <span className={css.detailName}>{shortName(entry.moduleName)}</span>
            {renderPill(entry.version !== undefined && entry.version !== '' ? `v${entry.version}` : '版本未知')}
            {updateTarget !== null && renderPill(`有新版本 v${updateTarget}`)}
          </div>
          <span className={css.detailAuthor}>{`@${authorOf(entry.moduleName, d?.publisher)} · ${origin}`}</span>
          {updateTarget !== null && (
            <span className={css.detailUpdateHint} data-update-available="true">
              市场已有新版本 v{updateTarget}（当前 v{entry.version ?? '未知'}）
            </span>
          )}
          <p className={css.detailDesc}>{entry.description ?? d?.description ?? '—'}</p>
          <div className={css.detailMeta}>
            {metaRow('状态', pendingRemovalNow ? (
              /* 待移除：开关是「操作」，换一句说明（与市场详情的「状态」行同口径）。 */
              <span className={css.detailHint} data-pending-removal="true">
                已卸载，已停用（重启后从启动列表移除）
              </span>
            ) : (
              <span className={css.detailStatus}>
                {/* 启停开关放在详情面板（磁贴上不再放开关）。 */}
                <button
                  type="button"
                  role="switch"
                  aria-checked={entry.enabled}
                  aria-label={`${shortName(entry.moduleName)} 启用开关`}
                  className={mosaicStyles.tileSwitch}
                  data-off={!entry.enabled || undefined}
                  disabled={busy.has(`toggle:${entry.entryId}`)}
                  onClick={() => { void onToggleEnabled(entry) }}
                ><span className={mosaicStyles.tileSwitchKnob} /></button>
                <span>{entry.enabled ? '已启用' : '已停用'}</span>
              </span>
            ))}
            {metaRow('版本', entry.version !== undefined && entry.version !== '' ? `v${entry.version}` : '—')}
            {metaRow('作者', `@${authorOf(entry.moduleName, d?.publisher)}`)}
            {metaRow('分类', SECTIONS.find(s => s.id === sectionOf(entry.moduleName, entry.description))?.label ?? '热门')}
            {/* 来源（P5d）：扩展包拥有的插件标「扩展包 · <pack>」，其余保留既有口径。 */}
            {metaRow('来源', provenanceLabel(packOwner, origin))}
            {detailLoading && metaRow('信息', '加载中…')}
          </div>
        </div>
        {/* foot：更新（品牌实色，仅有新版时）+ 配置（$glass-2 底 + 描边）+ 卸载（$state-error 字，无底）。
            pack-owned 插件禁用卸载（只能整包卸载），停用开关保持可用。
            **已卸载待重启**的条目：一颗按钮都不给，只留一句说明（同 `renderInstalledActions`）。 */}
        <div className={css.detailFoot}>
          {pendingRemovalNow ? (
            <span className={css.detailHint} data-pending-removal="true">
              已卸载，已停用（重启后从启动列表移除）
            </span>
          ) : (
            <>
              {updateTarget !== null && (
                <button
                  type="button"
                  className={css.detailBtnUpdate}
                  data-action="update"
                  disabled={busy.has(`update:${entry.entryId}`)}
                  onClick={() => { void onUpdate(entry, updateTarget) }}
                >
                  {busy.has(`update:${entry.entryId}`) ? '更新中…' : `更新至 ${updateTarget}`}
                </button>
              )}
              {pendingUpdate.has(entry.entryId) && (
                <span className={css.detailHint} data-pending-update="true">已更新，待重启生效</span>
              )}
              <button type="button" className={css.detailBtnPrimary} onClick={() => { onConfigure(entry) }}>配置</button>
              <button
                type="button"
                className={css.detailBtnDanger}
                disabled={busy.has(`uninstall:${entry.entryId}`) || packOwner !== null}
                title={packOwner !== null ? packOwnedTitle(packOwner) : undefined}
                onClick={() => { void onUninstall(entry) }}
              >卸载</button>
            </>
          )}
        </div>
      </div>
    )
  }

  /**
   * 系统只读卡的详情（Corum 内置 / dsh 基座插件）。
   *
   * 光读列表两卡形态不同（与设计稿一致）：
   *   - Corum：名称（150 定宽）+ 描述。
   *   - dsh：**等宽包名（250 定宽）** + 版本 —— dsh 的条目没描述，包名本身才是信息。
   * 列表容器限高可滚动，不撑破详情栏。
   */
  const renderSystemDetail = (kind: 'corum' | 'dsh'): ReactNode => {
    const isCorum = kind === 'corum'
    const entries = isCorum ? corumBuiltins : systemPlugins
    const versionLine = isCorum
      ? `Corum v${appVersion ?? '未知'}`
      : `dsh ${dshVersion ?? '未知'} · ${entries.length} 个`
    const desc = isCorum
      ? 'Corum 自带的能力插件，随应用一起安装与升级，不可单独启停或卸载。'
      : 'dsh 基座提供的运行时插件，由底座统一装配与升级，不可单独启停或卸载。'
    return (
      <div className={`${css.detailBody} ${css.detailBodySystem}`}>
        <div className={css.detailTitleRow}>
          <span className={css.detailName}>{isCorum ? 'Corum 内置' : 'dsh 基座插件'}</span>
          {/* 只读胶囊：lock + 「只读」，说明这一面没有操作。 */}
          {renderPill(<><Lock size={10} className={css.detailPillIcon} />只读</>)}
        </div>
        <span className={css.detailAuthor}>{versionLine}</span>
        <p className={css.detailDesc}>{desc}</p>
        <div className={css.readOnlyList}>
          {entries.length === 0 && <span className={css.readOnlyEmpty}>清单尚未就绪。</span>}
          {entries.map(entry => (
            <div className={css.readOnlyRow} key={entry.entryId}>
              <span className={isCorum ? css.readOnlyName : css.readOnlyMono} title={entry.moduleName}>
                {isCorum ? shortName(entry.moduleName) : entry.moduleName}
              </span>
              <span className={isCorum ? css.readOnlyDesc : css.readOnlyVersion}>
                {isCorum
                  ? (entry.description !== undefined && entry.description !== '' ? entry.description : '未提供描述')
                  : (entry.version !== undefined && entry.version !== '' ? `v${entry.version}` : '版本未知')}
              </span>
            </div>
          ))}
        </div>
      </div>
    )
  }

  /** 已装 tab 的详情栏分派：普通插件 / 两张系统卡 / 未选中空态。 */
  let installedDetail: ReactNode = null
  let installedHero: ReactNode = null
  if (tab === 'installed') {
    if (installedSel?.kind === 'plugin' && selectedInstalled !== null) {
      installedHero = renderHero(pluginIcon(selectedInstalled.moduleName, 30), 'installed')
      installedDetail = renderPluginDetail(selectedInstalled)
    } else if (installedSel?.kind === 'corum') {
      installedHero = renderHero(systemCardIcon('corum'), 'installed')
      installedDetail = renderSystemDetail('corum')
    } else if (installedSel?.kind === 'dsh') {
      installedHero = renderHero(systemCardIcon('dsh'), 'installed')
      installedDetail = renderSystemDetail('dsh')
    } else {
      installedHero = renderHero(<MousePointerClick size={22} className={css.detailEmptyIcon} />, 'installed', 'sm')
      installedDetail = (
        <div className={css.detailEmptyBody}>
          <p className={css.detailEmptyTitle}>选择一个已装插件</p>
        </div>
      )
    }
  }

  /** 「全部插件」分类节头文字：全部 = 固定文案；具名分类 = 该分类名。 */
  const gridSectionLabel = filter === 'all'
    ? '全部插件'
    : (SECTIONS.find(s => s.id === filter)?.label ?? '全部插件')

  return (
    <div className={css.page}>
      {/* ── 1. 页头一行：tab pill ×2 + 搜索框 280×31 + 分类 chips（iYTAN o5WYjl）── */}
      <div className={css.header}>
        {([['installed', '已装']] as ReadonlyArray<readonly [Tab, string]>).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={`${css.tab}${tab === id ? ' ' + css.tabActive : ''}`}
            onClick={() => {
              setTab(id)
              // 切到公开市场时若检索结果尚未就绪（例如首检索失败后重进），补一次。
              if (id === 'market' && scope === 'public' && results === null && searchError === null) {
                void runSearch(query)
              }
            }}
          >{label}</button>
        ))}
        {/* 市场态：在线市场已占位「建设中」，搜索框与分类 chips 只服务在线检索，一并隐藏。 */}
        {tab !== 'market' && (
          <>
            <div className={css.searchBox}>
              <Search size={14} className={css.searchIcon} />
              <input
                className={css.searchInput}
                value={query}
                placeholder={searchPlaceholder}
                aria-label={searchPlaceholder}
                onChange={e => { onQueryChange(e.target.value) }}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter') return
                  cancelPending()
                  void runSearch(query)
                }}
              />
            </div>
            <div className={css.filterRow} role="group" aria-label="分类筛选">
              {filterChips.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={`${css.filterChip}${filter === id ? ' ' + css.filterChipActive : ''}`}
                  aria-pressed={filter === id}
                  onClick={() => { setFilter(id) }}
                >{label}</button>
              ))}
            </div>
          </>
        )}
      </div>
      <div className={css.headerDivider} />

      {/* ── 2. 内容区 ──
          市场态 = 左磁贴群 + 右详情；已装态 = 左卡片网格 + 右详情栏（另两套形态）；
          市场检索失败 = 内容区整体换成居中错误态（design.pen c0nBrl）。 */}
      {tab === 'market' && scope === 'public' && searchError !== null ? (
        <div className={css.errorState}>
          <span className={css.errorIconBig}><CloudOff size={28} /></span>
          <p className={css.errorTitle}>连接插件市场失败</p>
          <p className={css.errorDesc}>无法连接到 npm registry（registry.npmjs.org）。请检查网络或代理设置后重试。</p>
          <button type="button" className={css.errorRetry} onClick={() => { void runSearch(query) }}>
            <RefreshCw size={13} />
            重试
          </button>
        </div>
      ) : (
      <div className={css.body}>
        <div className={css.tiles} ref={tilesRef}>
          {tab === 'market' && renderWipTile(
            '插件市场建设中',
            '在线插件市场暂未开放。当前可通过源码开发编译安装插件；已安装插件请到「已装」tab 管理。',
          )}

          {tab === 'installed' && (
            <>
              {/* 启动时被跳过的插件：它们不在 entries 里（从未进 loader），必须单独一段，
                  否则用户只看到「装了但没生效」。每条给「原因 + 处理办法 + 移除入口」。 */}
              {skipped.length > 0 && (
                <div className={css.skippedBlock} role="alert">
                  <p className={css.skippedTitle}>
                    {skipped.length} 个插件在启动时被跳过（应用已跳过它们继续运行）
                  </p>
                  <ul className={css.skippedList}>
                    {skipped.map(item => (
                      <li key={item.packageName} className={css.skippedItem}>
                        <div className={css.skippedInfo}>
                          <code className={css.skippedName}>{item.packageName}</code>
                          <span className={css.skippedReason}>
                            {SKIP_REASON_TEXT[item.reason] ?? item.reason}
                          </span>
                          <span className={css.skippedDetail}>{item.detail}</span>
                        </div>
                        <button
                          type="button"
                          className={css.skippedRemove}
                          disabled={busy.has(item.packageName)}
                          onClick={() => { void removeSkipped(item.packageName) }}
                        >{busy.has(item.packageName) ? '移除中…' : '移除'}</button>
                      </li>
                    ))}
                  </ul>
                  <p className={css.skippedHint}>
                    移除后重启应用即可；若是版本不兼容，升级插件到支持的版本再重启。
                  </p>
                </div>
              )}
              {/* 装配失败的插件：它们**在** entries 里（所以下面清单也看得见），却从未生效。
                  旧宿主对此只说 `failed to import`（那时 import 其实成功了），必须单独说清真因。 */}
              {assemblyFailed.length > 0 && (
                <div className={css.skippedBlock} role="alert">
                  <p className={css.skippedTitle}>
                    {assemblyFailed.length} 个插件装配失败（不是 import 失败，应用已跳过它们继续运行）
                  </p>
                  <ul className={css.skippedList}>
                    {assemblyFailed.map(item => (
                      <li key={item.id} className={css.skippedItem}>
                        <div className={css.skippedInfo}>
                          <code className={css.skippedName}>{item.packageName}</code>
                          <span className={css.skippedReason}>{item.reason}</span>
                          <span className={css.skippedDetail}>
                            最可能的成因：{item.causes.join('；')}
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                  <p className={css.skippedHint}>
                    处理办法：按上面的成因清单改插件（最常见是宿主半缺 `export function apply`），
                    改好后重启应用；详情见 boot-diagnostics.json。
                  </p>
                </div>
              )}
              {error !== null && entries === null && <p className={css.errorText}>加载失败：{error}</p>}
              {entries === null && error === null && <p className={css.hintText}>加载中…</p>}
              {entries !== null && (
                <>
                  {/* 无已装插件：磁贴群换空态占位卡；两张系统只读卡与有无插件无关，始终保留。 */}
                  {visibleInstalled.length === 0 ? (
                    <div className={css.emptyCard}>
                      <PackageOpen size={26} className={css.emptyCardIcon} />
                      <p className={css.emptyCardTitle}>{keyword === '' ? '还没有安装第三方插件' : '没有符合条件的插件'}</p>
                      {/* 真有搜索词时不能说「到市场挑一个」——那是「一个都没装」的指引。 */}
                      <p className={css.emptyCardDesc}>
                        {keyword === '' ? '到「市场」页挑一个装上。Corum 内置与 dsh 基座插件见下方只读卡。' : '换个关键词试试，或清空搜索框看全部已装插件。'}
                      </p>
                    </div>
                  ) : (
                    /* 已装态磁贴墙：与市场/个人两视图同构（buildMosaic + MosaicWall）。
                       排布只有一个事实源（共享包 mosaic.ts），不再另持卡片网格。 */
                    renderMosaic(visibleInstalled, installedHints, renderInstalledTile)
                  )}
                  <div className={css.systemPair}>
                    {renderSystemCard('corum')}
                    {renderSystemCard('dsh')}
                  </div>
                </>
              )}
            </>
          )}

          {error !== null && entries !== null && <p className={css.errorText}>{error}</p>}
        </div>

        {/* 右侧详情栏：市场态点击磁贴就地展开；已装态见 installedHero / installedDetail。 */}
        <aside className={css.detail} aria-label="插件详情">
          {tab === 'market' && selectedMarket !== null && renderHero(pluginIcon('name' in selectedMarket ? selectedMarket.name : selectedMarket.moduleName, 30), 'market')}
          {tab === 'installed' && installedHero}
          {tab === 'market' && (marketDetail ?? <DetailEmpty title="选择一个插件" desc="" />)}
          {tab === 'installed' && installedDetail}
        </aside>
      </div>
      )}

      {/* ── 4. 操作反馈条（安装/卸载/启停后的提示 + 可选「立即重启」）── */}
      {notice !== null && (
        <div className={css.notice}>
          <span className={css.noticeText}>{notice}</span>
          {canRestart && notice.includes('重启') && (
            <button type="button" className={css.noticeAction} onClick={onRestart}>立即重启</button>
          )}
          <button
            type="button"
            className={css.noticeClose}
            aria-label="关闭提示"
            onClick={() => { setNotice(null) }}
          ><X size={14} /></button>
        </div>
      )}
    </div>
  )
}

/** 供后续「分类完整列表页」复用的分节口径（当前页只做概览分组）。 */
export { SECTIONS }
export type { Section, SearchResult }

/** 市场 tab 的详情栏空态（未选中任何磁贴）：产品 logo + glow + 引导文案。 */
function DetailEmpty({ title, desc }: { title: string; desc: string }) {
  return (
    <div className={css.detailEmpty}>
      <div className={css.detailEmptyHero}>
        <img className={css.detailEmptyLogo} src={CORUM_LOGO_SRC} alt="" draggable={false} />
      </div>
      <p className={css.detailEmptyTitle}>{title}</p>
      {desc !== '' && <p className={css.detailEmptyDesc}>{desc}</p>}
    </div>
  )
}
