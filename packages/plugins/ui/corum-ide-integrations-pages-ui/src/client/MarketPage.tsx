/**
 * MarketPage — 集成中心 · 市场页（P5e 统一市场）。
 *
 * 对应 design.pen F5 · 市场（统一）· 磁贴版 · 2026-10-24。
 *
 * 四类资源统一发现：插件 / 技能 / MCP / 扩展包。磁贴群沿用 Metro bento
 * 几何（buildMosaic/MosaicWall，与 ExtensionsPage 同骨架），每张贴带
 * **按类型着色的类型徽标**（紫/青/绿/琥珀）；右侧 510 详情面板。
 *
 * ## 数据源（诚实骨架，不假造）
 *   - 插件：真实 `pluginManager.search`（npm registry 检索），搜索框驱动 +
 *     防抖；空查询不检索，显示搜索提示态而非假数据。安装走 `pluginManager.install`，
 *     与 PluginsPage 同链路；装后刷新并标注 `installed`。
 *   - 技能 / MCP / 扩展包：**当前没有市场源**（§2.3 Q6）。选中这三类筛选时
 *     显示「建设中」空态；在「全部」下它们不出现（不假造条目）。脚注说明
 *     三类后续接入目录源。
 *
 * ## 约束
 *   - 本包不 value-import corum-ide-integrations-ui（跨 bundle）；搜索/安装
 *     逻辑就地投影，经 `useIntegrationsRpc()` → `pluginManager/search`、`install`。
 *   - **更新**（`pluginManager/update`）在此提供：已装版本读一次 `pluginManager/list`
 *     （检索结果只带 `installed: boolean`，比不出「市场版本 > 已装版本」），
 *     版本判定走共享基座 `@corum/corum-ui-base/client` 的 `isNewerVersion`（与插件页同一份）。
 *   - 不在此卸载（卸载在各自已装页）；详情面板的操作按类型分派。
 *
 * @module corum-ide-integrations-pages-ui/client/MarketPage
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Blocks, BrainCircuit, Cpu, FlaskConical, KeyRound, LoaderCircle, Package,
  Palette, Puzzle, RefreshCw, Route, Search, Server, ServerCog, SquareTerminal, WandSparkles, X,
} from 'lucide-react'
import { useIntegrationsRpc } from './face.tsx'
import type { CorumRpcCall } from '@corum/corum-rpc-client/client'
import {
  buildMosaic, isNewerVersion, MosaicTileBody, MosaicWall, mosaicStyles, mosaicTileClass, useMosaicColumns, tintForName,
  type MosaicItemHint, type MosaicSize,
} from '@corum/corum-ui-base/client'
import { ReviewsPanel } from './ReviewsPanel.tsx'
import css from './MarketPage.module.css'

/* ── 数据投影（与 host plugin-manager.ts 的 wire 形状对齐）────────────────── */

/**
 * pluginManager.search 的一条结果（**自建市场源**候选；契约 `searchResultSchema` 的 12 字段）。
 *
 * 前 7 个字段自 npm search 时代就有，后 5 个是 DT‑8 换源后**只追加**的。
 * 字段名一个都不许改：三处 UI 各有一份同名 interface（X‑3）。
 *
 * **VF‑2②（X‑3 的收口）**：本 interface 与 `@corum/corum-cloud-contract` 的 `SearchResult`
 * 必须**双向可赋值**，判据在本包 `tests/search-result.contract.spec.ts`（两条
 * `expectTypeOf(...).toExtend(...)`）。两处细节是那条断言能成立的前提：
 *  · 可空字段写 `?: T | undefined`（与 `z.infer` 的产物逐字一致；`exactOptionalPropertyTypes`
 *    下少了 `| undefined` 时「契约 → 本页」不可赋值，TS2375）；
 *  · `changelog` 用**可变**数组（`readonly T[]` 不能赋给契约的 `T[]`，TS2322）。
 */
export interface SearchResult {
  readonly name: string
  readonly version: string
  readonly description?: string | undefined
  readonly installed: boolean
  readonly date?: string | undefined
  readonly weeklyDownloads?: number | undefined
  readonly score?: number | undefined
  /** 发布者真值（自建源 `users.publisher_name`；缺省时按包域反推）。 */
  readonly publisher?: string | undefined
  readonly license?: string | undefined
  readonly changelog?: Array<{ readonly version: string; readonly date: string; readonly note: string }> | undefined
  /** 星级均值 0-5。 */
  readonly rating?: number | undefined
  /** 可见评论数。 */
  readonly reviewCount?: number | undefined
}

/** pluginManager.install / update 的结果。`restartRequired` 见 PluginsPage 同名注释：
 * 它是「建议重启以刷新静态启动表」，不是「不重启就不生效」。 */
interface InstallResult {
  readonly ok: boolean
  readonly restartRequired: boolean
  readonly log?: string
}

/** 市场条目的统一展示口径（只有插件这一类有真值来源）。 */
type MarketKind = 'plugin' | 'skill' | 'mcp' | 'pack'

/** 市场磁贴数据：插件检索结果 + 类型标签。 */
interface MarketTile {
  readonly kind: MarketKind
  readonly name: string
  readonly version: string
  readonly description?: string
  /** 作者：自建源 `publisher` 真值优先（缺省按包域反推）。 */
  readonly author: string
  readonly installed: boolean
  readonly weeklyDownloads?: number
  readonly date?: string
  /** 许可证（自建源真值；缺省不渲染）。 */
  readonly license?: string
}

/* ── 展示常量 ─────────────────────────────────────────────────────────────── */

/** 排序 pill tab：推荐 = 来源序；最新 = 按日期降序。 */
type SortTab = 'recommended' | 'latest'

/** 类型筛选 chips：全部 / 插件 / 技能 / MCP / 扩展包。 */
type TypeFilter = 'all' | 'plugin' | 'skill' | 'mcp' | 'pack'

const TYPE_FILTERS: Array<{ id: TypeFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'plugin', label: '插件' },
  { id: 'skill', label: '技能' },
  { id: 'mcp', label: 'MCP' },
  { id: 'pack', label: '扩展包' },
]

/** 没有市场源的三类（技能/MCP/扩展包）。 */
const NO_SOURCE_KINDS: ReadonlySet<MarketKind> = new Set(['skill', 'mcp', 'pack'])

/** 搜索防抖时长（毫秒）。 */
const SEARCH_DEBOUNCE_MS = 350

/** 作者名兜底：结果行没有 `publisher` 真值时按包域反推（换源前的老口径）。 */
function authorOf(moduleName: string): string {
  if (moduleName.startsWith('@corum/')) return 'corum'
  if (moduleName.startsWith('@deepseek-ai/')) return 'deepseek-ai'
  if (moduleName.startsWith('@')) return moduleName.slice(1).split('/')[0] ?? 'community'
  return 'community'
}

/** 展示名：包名末段（去 scope）。 */
function shortName(moduleName: string): string {
  return moduleName.split('/').pop() ?? moduleName
}

/** 周下载量展示形（12.4k / 876）。 */
function heatLabel(weeklyDownloads?: number): string | null {
  if (weeklyDownloads === undefined) return null
  if (weeklyDownloads >= 1000) return `${(weeklyDownloads / 1000).toFixed(1)}k`
  return String(weeklyDownloads)
}

/** 磁贴图标（lucide glyph，按包名语义映射）。 */
function pluginIcon(name: string, size: number): ReactNode {
  const n = name.toLowerCase()
  if (/memory|记忆/.test(n)) return <BrainCircuit size={size} />
  if (/skill|技能|wand/.test(n)) return <WandSparkles size={size} />
  if (/mcp/.test(n)) return <ServerCog size={size} />
  if (/theme|palette|color|主题/.test(n)) return <Palette size={size} />
  if (/route|router|路由/.test(n)) return <Route size={size} />
  if (/terminal|shell|pty/.test(n)) return <SquareTerminal size={size} />
  if (/ssh|sftp|key|credential/.test(n)) return <KeyRound size={size} />
  if (/model|llm|ollama/.test(n)) return <Cpu size={size} />
  if (/agent|orchestrat|subagent|goal/.test(n)) return <Puzzle size={size} />
  if (/search|find|grep|server|api/.test(n)) return <Server size={size} />
  if (/ui|ide-|panel|sidebar|explorer|conversation|chat/.test(n)) return <Blocks size={size} />
  return <Puzzle size={size} />
}

/** 类型标签的文案。 */
function typeLabelOf(kind: MarketKind): string {
  switch (kind) {
    case 'plugin': return '插件'
    case 'skill': return '技能'
    case 'mcp': return 'MCP'
    case 'pack': return '扩展包'
  }
}

/* ── 主组件 ───────────────────────────────────────────────────────── */

/**
 * @param props.onOpenAccount - 「去登录」的能力（打开设置中心账户页）。缺席时评分区只显示
 *   文字引导（`设置 → 账户`），不静默失败（DT‑9③）。
 */
export function MarketPage({ onOpenAccount }: { onOpenAccount?: () => boolean } = {}) {
  const rpc = useIntegrationsRpc()
  if (rpc === null) return <p className={css.hintText}>RPC 服务未就绪。</p>
  return <MarketView rpc={rpc} {...(onOpenAccount === undefined ? {} : { onOpenAccount })} />
}

function MarketView({ rpc, onOpenAccount }: { rpc: CorumRpcCall; onOpenAccount?: () => boolean }) {
  const [sortTab, setSortTab] = useState<SortTab>('recommended')
  const [query, setQuery] = useState('')
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all')

  // 插件检索态：null = 尚未检索/正在防抖；数组 = 已检索（含空数组）。
  const [results, setResults] = useState<readonly SearchResult[] | null>(null)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [searching, setSearching] = useState(false)

  // 安装/更新态：按包名记 busy；notice 为结果提示。
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set())
  const [notice, setNotice] = useState<string | null>(null)

  /**
   * 已装版本（包名 → version）：来自 `pluginManager/list`。
   *
   * 为什么市场页要读已装清单：检索结果只带一个 `installed: boolean`，**没有已装版本**
   * —— 而「更新至 X」这个入口必须比出「市场版本 > 已装版本」。没有它就无从判断，
   * 故挂载读一次本机清单（本机 RPC，不打 registry）；读不到 ⇒ 不出更新入口
   * （fail-closed，不猜版本、不给错误的更新动作）。
   */
  const [installedVersions, setInstalledVersions] = useState<ReadonlyMap<string, string>>(() => new Map())
  /**
   * 本会话里**已点过更新、还没重启**的包（按包名）。重启前 loader 里仍是旧版本，
   * 不给这一个就不算「已更新」—— 再给按钮只会让用户重复点（同 PluginsPage 的 pendingUpdate）。
   */
  const [pendingUpdate, setPendingUpdate] = useState<ReadonlySet<string>>(() => new Set())

  // 选中态：null = 未选中（详情栏走空态引导）。
  const [selectedName, setSelectedName] = useState<string | null>(null)

  /* ── 检索 ── */

  const runSearch = useCallback(async (text: string) => {
    const trimmed = text.trim()
    setSearchError(null)
    if (trimmed === '') {
      setResults(null)
      setSearching(false)
      return
    }
    setSearching(true)
    try {
      const r = await rpc<{ results: SearchResult[] }>('pluginManager', 'search', { query: trimmed })
      setResults(r.results)
    } catch (e) {
      setSearchError(e instanceof Error ? e.message : String(e))
      setResults(null)
    } finally {
      setSearching(false)
    }
  }, [rpc])

  // 防抖 350ms（Enter 先取消挂起再立即检索）。
  const timerRef = useRef<number | null>(null)
  const cancelPending = useCallback(() => {
    if (timerRef.current === null) return
    window.clearTimeout(timerRef.current)
    timerRef.current = null
  }, [])
  useEffect(() => cancelPending, [cancelPending])

  const onQueryChange = useCallback((text: string) => {
    setQuery(text)
    cancelPending()
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      void runSearch(text)
    }, SEARCH_DEBOUNCE_MS)
  }, [cancelPending, runSearch])

  /** Enter 立即检索。 */
  const onSearchSubmit = useCallback(() => {
    cancelPending()
    void runSearch(query)
  }, [cancelPending, runSearch, query])

  /* ── 安装 / 更新 ── */

  /** 读本机已装清单的版本（更新入口的比对基准；失败静默，等价于「没有可更新版本」）。 */
  const refreshInstalled = useCallback(async () => {
    try {
      const snapshot = await rpc<{ entries: ReadonlyArray<{ moduleName: string; version?: string }> }>(
        'pluginManager', 'list', {},
      )
      const map = new Map<string, string>()
      for (const entry of snapshot.entries) {
        if (entry.version !== undefined && entry.version.trim() !== '') map.set(entry.moduleName, entry.version)
      }
      setInstalledVersions(map)
    } catch {
      // 已装版本读不到 ⇒ 不出更新入口（宁可少一个按钮，也不给错误的更新动作）。
    }
  }, [rpc])

  // 挂载读一次已装版本（与检索同批，不额外打 registry）。
  useEffect(() => { void refreshInstalled() }, [refreshInstalled])

  const onInstall = useCallback((tile: MarketTile) => {
    void (async () => {
      setBusy(prev => new Set(prev).add(tile.name))
      setNotice(null)
      try {
        // DT‑8⑤：装 `name@version`（用户点的是哪一版就装哪一版；裸名会装 dist-tags.latest，
        // 而市场磁贴上显示的是结果行给的版本 —— 两处不一致就是静默装错版本）。
        // registry 由 host 侧 `install` 显式带 `--registry`（SP‑3：profile 目录无自己的 .npmrc）。
        const result = await rpc<InstallResult>('pluginManager', 'install', { spec: `${tile.name}@${tile.version}` })
        if (!result.ok) {
          setNotice(`安装失败：${result.log ?? '未知错误'}`)
          return
        }
        // 措辞按实测（EVIDENCE/install-effect-wording.md）：装完约 2.2 s 内 host 半与 client 半
        // 就自动热生效、**不需要重启**；唯一真的要重启的只有静态启动表（`__DSH_BOOT__.entries`）。
        // 故只说「重启后出现在启动列表」，不说「重启后生效」——后者会让用户以为插件现在没在工作。
        setNotice(`已安装 ${shortName(tile.name)}。重启后出现在启动列表。`)
        // 标记已安装 + 刷新 results。
        setResults(prev => prev?.map(r => (r.name === tile.name ? { ...r, installed: true } : r)) ?? prev)
      } catch (e) {
        setNotice(`安装失败：${e instanceof Error ? e.message : String(e)}`)
      } finally {
        setBusy(prev => { const next = new Set(prev); next.delete(tile.name); return next })
      }
    })()
  }, [rpc])

  /**
   * 更新（市场详情的「更新至 {latest}」主按钮）：`pluginManager/update` 的形参是
   * **单标量 spec**（`<name>@<version>`），与 install 同形。
   * 失败**不静默**：把 host 的 `log`（pnpm 的真实原因 / 「产物不可加载」的判据）原样显示。
   * 成功**不伪造已生效**：记 `pendingUpdate`，按钮转「已更新 · 待重启生效」。
   */
  const onUpdate = useCallback((tile: MarketTile) => {
    void (async () => {
      setBusy(prev => new Set(prev).add(tile.name))
      setNotice(null)
      try {
        const result = await rpc<InstallResult>('pluginManager', 'update', { spec: `${tile.name}@${tile.version}` })
        if (!result.ok) {
          setNotice(`更新失败：${result.log ?? '未知错误'}`)
          return
        }
        // 更新与安装**不同**（实测：同目录 §更新时序）：client 半在 ~113 ms 内就换成新产物，
        // 但 host 半的 fiber 一次都没重建（5 s @30 ms 采样零状态变化）⇒ 运行中的宿主仍是旧代码。
        // 两句分开说，避免把「界面已换新」说成矛盾的两头。
        setNotice(`已更新到 ${tile.version}。界面已换新，宿主侧重启后生效。`)
        setPendingUpdate(prev => new Set(prev).add(tile.name))
        // 刷新读到的**是**新版本：host 侧 `update` 成功后会清掉 `pkgCache`（plugin-manager.ts
        // 的 `invalidatePkgCache`，2026-11-28 修）⇒ `list.version` 即刻变成新值，这一行不再
        // 读到旧版本。`pendingUpdate` 与它不冲突：它挡的是「同一会话里再点一次更新」，
        // 因为宿主半要重启才换代码，重复点没有意义。
        await refreshInstalled()
      } catch (e) {
        setNotice(`更新失败：${e instanceof Error ? e.message : String(e)}`)
      } finally {
        setBusy(prev => { const next = new Set(prev); next.delete(tile.name); return next })
      }
    })()
  }, [rpc, refreshInstalled])

  /* ── 视图投影 ── */

  /** 把检索结果映射成市场磁贴（全部是插件类）。 */
  const tiles: MarketTile[] = useMemo(() => {
    const rows = results ?? []
    return rows.map(r => ({
      kind: 'plugin' as const,
      name: r.name,
      version: r.version,
      ...(r.description !== undefined ? { description: r.description } : {}),
      // 作者：自建源给了 `publisher` 真值就优先用它；缺省才按包域反推（不编造）。
      author: r.publisher !== undefined && r.publisher !== '' ? r.publisher : authorOf(r.name),
      installed: r.installed,
      ...(r.weeklyDownloads !== undefined ? { weeklyDownloads: r.weeklyDownloads } : {}),
      ...(r.date !== undefined ? { date: r.date } : {}),
      ...(r.license !== undefined ? { license: r.license } : {}),
    }))
  }, [results])

  /** 排序：推荐 = 来源序；最新 = 按日期降序。 */
  const sortedTiles = useMemo(() => {
    if (sortTab === 'recommended') return tiles
    return [...tiles].sort((a, b) => {
      const da = a.date ?? ''
      const db = b.date ?? ''
      return db.localeCompare(da)
    })
  }, [tiles, sortTab])

  /** 类型筛选：「全部」显示插件（唯一有源的类）；技能/MCP/扩展包 → 空态。 */
  const filteredTiles = useMemo(() => {
    if (typeFilter === 'all' || typeFilter === 'plugin') return sortedTiles
    return []
  }, [sortedTiles, typeFilter])

  /** 当前筛选是否落在「无市场源」的三类上。 */
  const isNoSourceFilter = typeFilter === 'skill' || typeFilter === 'mcp' || typeFilter === 'pack'

  /** 磁贴群列数（窄窗降 3 列）。 */
  const tilesRef = useRef<HTMLDivElement>(null)
  const columns = useMosaicColumns(tilesRef)

  /** 排布提示（长名字优先给宽槽）。 */
  const hints = useMemo<MosaicItemHint[]>(
    () => filteredTiles.map(t => ({
      nameLength: shortName(t.name).length,
      hasDescription: t.description !== undefined && t.description !== '',
    })),
    [filteredTiles],
  )

  const layoutSeed = useRef(Math.floor(Math.random() * 0xffffffff)).current
  const mosaic = useMemo(
    () => buildMosaic(filteredTiles, { pinFirstTwoSmalls: false, columns, hints, seed: layoutSeed }),
    [filteredTiles, columns, hints, layoutSeed],
  )

  /** 选中项（默认选第一个；筛选/搜索变化后回落）。 */
  const selected = useMemo<MarketTile | null>(() => {
    if (filteredTiles.length === 0) return null
    if (selectedName === null) return filteredTiles[0] ?? null
    return filteredTiles.find(t => t.name === selectedName) ?? filteredTiles[0] ?? null
  }, [filteredTiles, selectedName])

  /** 筛选切换时清空选中态。 */
  useEffect(() => { setSelectedName(null) }, [typeFilter, sortTab])

  /* ── 渲染 ── */

  /** 单张磁贴。 */
  const renderTile = (tile: MarketTile, size: MosaicSize): ReactNode => {
    const active = selected !== null && selected.name === tile.name
    const heat = heatLabel(tile.weeklyDownloads)
    return (
      <button
        key={tile.name}
        type="button"
        className={mosaicTileClass({ size, tint: tintForName(tile.name), active, glow: size === 'big' })}
        data-tile-size={size}
        aria-pressed={active}
        title={tile.name}
        onClick={() => { setSelectedName(tile.name); setNotice(null) }}
      >
        <MosaicTileBody
          icon={pluginIcon(tile.name, size === 'big' ? 34 : 24)}
          name={shortName(tile.name)}
          version={`v${tile.version}`}
          sub={`${typeLabelOf(tile.kind)} · ${tile.author}`}
          corner={
            <span className={css.tileTypeBadge} data-type-kind={tile.kind}>
              {typeLabelOf(tile.kind)}
            </span>
          }
        />
        {heat !== null && (
          <span className={css.tileHeat}>
            <FlaskConical size={10} className={css.tileHeatIcon} />
            <span className={css.tileHeatValue}>{heat}</span>
          </span>
        )}
      </button>
    )
  }

  /** 单张磁贴时的 fallback（buildMosaic 单条会落到 128 小贴）。 */
  const renderSingleTile = (tile: MarketTile): ReactNode => (
    <div className={css.singleTileRow}>
      <button
        type="button"
        data-tile-size="big"
        style={{
          width: 'calc(264px * var(--corum-density-scale, 1))',
          height: 'calc(264px * var(--corum-density-scale, 1))',
        }}
        className={mosaicTileClass({ size: 'big', tint: tintForName(tile.name), active: true, glow: true })}
        aria-pressed
        title={tile.name}
        onClick={() => { setSelectedName(tile.name); setNotice(null) }}
      >
        <MosaicTileBody
          icon={pluginIcon(tile.name, 30)}
          name={shortName(tile.name)}
          version={`v${tile.version}`}
          sub={`${typeLabelOf(tile.kind)} · ${tile.author}`}
          corner={
            <span className={css.tileTypeBadge} data-type-kind={tile.kind}>
              {typeLabelOf(tile.kind)}
            </span>
          }
        />
      </button>
    </div>
  )

  return (
    <div className={css.page}>
      {/* 页头：pill tabs 推荐/最新 + 搜索框 + 类型 chips */}
      <div className={css.headerRow}>
        <div className={css.tabGroup} role="tablist" aria-label="市场排序">
          <button
            type="button"
            role="tab"
            aria-selected={sortTab === 'recommended'}
            className={`${css.tab}${sortTab === 'recommended' ? ' ' + css.tabActive : ''}`}
            onClick={() => setSortTab('recommended')}
          >推荐</button>
          <button
            type="button"
            role="tab"
            aria-selected={sortTab === 'latest'}
            className={`${css.tab}${sortTab === 'latest' ? ' ' + css.tabActive : ''}`}
            onClick={() => setSortTab('latest')}
          >最新</button>
        </div>
        <div className={css.searchBox}>
          <Search size={14} className={css.searchIcon} />
          <input
            className={css.searchInput}
            value={query}
            onChange={e => onQueryChange(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') onSearchSubmit() }}
            placeholder="搜索插件 / 技能 / MCP / 扩展包"
          />
          {searching && <LoaderCircle size={13} className={css.searchSpin} />}
        </div>
        <div className={css.filterGroup} role="group" aria-label="类型筛选">
          {TYPE_FILTERS.map(f => (
            <button
              key={f.id}
              type="button"
              className={`${css.filterChip}${typeFilter === f.id ? ' ' + css.filterChipActive : ''}`}
              onClick={() => setTypeFilter(f.id)}
            >{f.label}</button>
          ))}
        </div>
      </div>

      <div className={css.divider} />

      <div className={css.body}>
        {/* 左：磁贴群 */}
        <div className={css.tiles} ref={tilesRef}>
          {/* 错误态 */}
          {searchError !== null && typeFilter !== 'all' && typeFilter !== 'plugin' && null}
          {searchError !== null && (typeFilter === 'all' || typeFilter === 'plugin') && (
            <div className={css.errorState}>
              <div className={css.errorHero}><X size={36} /></div>
              <p className={css.errorTitle}>市场检索失败</p>
              <p className={css.errorDesc}>{searchError}</p>
            </div>
          )}

          {/* 无市场源的三类：诚实空态「建设中」 */}
          {isNoSourceFilter && (
            <div className={css.emptyState}>
              <div className={css.emptyHero}>
                {typeFilter === 'skill' && <WandSparkles size={40} />}
                {typeFilter === 'mcp' && <ServerCog size={40} />}
                {typeFilter === 'pack' && <Package size={40} />}
              </div>
              <p className={css.emptyTitle}>建设中</p>
            </div>
          )}

          {/* 插件/全部：有查询但无结果 */}
          {!isNoSourceFilter && searchError === null && results !== null && results.length === 0 && query.trim() !== '' && (
            <div className={css.emptyState}>
              <div className={css.emptyHero}><Search size={36} /></div>
              <p className={css.emptyTitle}>没有找到匹配的插件</p>
              <p className={css.emptyDesc}>试试换一个关键词，或检查拼写。</p>
            </div>
          )}

          {/* 插件/全部：尚未搜索（空查询）→ 搜索提示态，不假造内容 */}
          {!isNoSourceFilter && searchError === null && results === null && !searching && (
            <div className={css.emptyState}>
              <div className={css.emptyHero}><Search size={36} /></div>
              <p className={css.emptyTitle}>输入关键词搜索插件</p>
            </div>
          )}

          {/* 检索中 */}
          {!isNoSourceFilter && searching && (results === null || results.length === 0) && (
            <div className={css.emptyState}>
              <div className={css.emptyHero}><LoaderCircle size={36} className={css.spin} /></div>
              <p className={css.emptyTitle}>检索中…</p>
            </div>
          )}

          {/* 磁贴群：有结果时 */}
          {!isNoSourceFilter && searchError === null && filteredTiles.length === 1 && renderSingleTile(filteredTiles[0]!)}
          {!isNoSourceFilter && searchError === null && filteredTiles.length > 1 && (
            <MosaicWall
              items={filteredTiles}
              blocks={mosaic}
              columns={columns}
              renderTile={renderTile}
            />
          )}
        </div>

        {/* 右：详情面板 510 */}
        <aside className={css.detail} aria-label="市场详情">
          {selected === null
            ? <DetailEmpty />
            : (
              <MarketDetail
                tile={selected}
                busy={busy.has(selected.name)}
                notice={notice}
                rpc={rpc}
                installedVersion={installedVersions.get(selected.name)}
                updatePending={pendingUpdate.has(selected.name)}
                {...(onOpenAccount === undefined ? {} : { onOpenAccount })}
                onInstall={() => onInstall(selected)}
                onUpdate={() => onUpdate(selected)}
                onDismissNotice={() => setNotice(null)}
              />
            )}
        </aside>
      </div>
    </div>
  )
}

/* ── 磁贴底色 tint（按类型语义映射到共享档位）── */


/* ── 详情面板空态（未选中）── */

function DetailEmpty() {
  return (
    <div className={css.detailEmpty}>
      <div className={css.detailEmptyHero}>
        <img className={css.detailEmptyLogo} src="corumapp://app/assets/icon.png" alt="" draggable={false} />
      </div>
      <p className={css.detailEmptyTitle}>选择一个市场条目</p>
    </div>
  )
}

/* ── 详情面板 ── */

/**
 * 更新提示的标题（inline 结果块的表头）：安装与更新共用这一块，标题必须说实话
 * —— 「已更新到 1.0.1」却写「安装结果」会让用户以为是刚装的（DT‑8 同一纪律）。
 * @param notice - 结果提示原文。
 * @returns 表头文案。
 */
function noticeTitle(notice: string): string {
  if (notice.includes('更新失败')) return '更新失败'
  if (notice.includes('安装失败')) return '安装失败'
  if (notice.includes('已更新')) return '更新结果'
  return '安装结果'
}

function MarketDetail({
  tile, busy, notice, rpc, installedVersion, updatePending, onOpenAccount, onInstall, onUpdate, onDismissNotice,
}: {
  tile: MarketTile
  busy: boolean
  notice: string | null
  rpc: CorumRpcCall
  /** 本机已装版本（`pluginManager/list`）；缺省 = 对不上条目 ⇒ 不给更新入口。 */
  installedVersion?: string | undefined
  /** 本会话已点过更新、待重启生效。 */
  updatePending: boolean
  /** 「去登录」的能力（设置中心账户页）；返回 false = 壳没有该导航能力。 */
  onOpenAccount?: () => boolean
  onInstall: () => void
  onUpdate: () => void
  onDismissNotice: () => void
}) {
  /* 更新入口的判据只有一条：市场版本 > 已装版本（`isNewerVersion` 比不清时恒 false）。
     版本比不出来 / 已更新待重启 ⇒ 退回原来的「已安装」态，绝不显示一个会比出错的按钮。 */
  const updateTarget = tile.kind === 'plugin' && !updatePending && isNewerVersion(tile.version, installedVersion)
    ? tile.version
    : null
  const heat = heatLabel(tile.weeklyDownloads)
  return (
    <>
      <div className={css.detailHero}>
        <span className={css.detailHeroBadge}>{pluginIcon(tile.name, 30)}</span>
        <span className={css.detailTypeBadge} data-type-kind={tile.kind}>
          {typeLabelOf(tile.kind)}
        </span>
      </div>
      <div className={css.detailBody}>
        <div>
          {/* 安装/更新结果 inline 提示 */}
          {notice !== null && (
            <div data-outcome={notice.includes('失败') ? 'error' : 'ok'}
              className={notice.includes('失败') ? css.outcomeError : css.outcomeOk}>
              <div className={css.outcomeHead}>
                <span className={css.outcomeTitle}>{noticeTitle(notice)}</span>
                <button type="button" className={css.outcomeClose} onClick={onDismissNotice} aria-label="关闭提示">
                  <X size={13} />
                </button>
              </div>
              <p className={css.hintText}>{notice}</p>
            </div>
          )}

          <div className={css.detailTitleRow}>
            <span className={css.detailName}>{shortName(tile.name)}</span>
            <span className={css.detailVersion}>{tile.version}</span>
          </div>
          <p className={css.detailDesc}>
            {tile.description !== undefined && tile.description !== ''
              ? tile.description
              : '—'}
          </p>

          <div className={css.detailMeta}>
            <div className={css.detailMetaRow}>
              <span className={css.detailMetaKey}>类型</span>
              <span className={css.detailMetaValue}>{typeLabelOf(tile.kind)}</span>
            </div>
            <div className={css.detailMetaRow}>
              <span className={css.detailMetaKey}>作者</span>
              <span className={css.detailMetaValue}>{tile.author}</span>
            </div>
            {heat !== null && (
              <div className={css.detailMetaRow}>
                <span className={css.detailMetaKey}>热度</span>
                <span className={css.detailMetaValue}>{heat}</span>
              </div>
            )}
            {tile.date !== undefined && (
              <div className={css.detailMetaRow}>
                <span className={css.detailMetaKey}>更新</span>
                <span className={css.detailMetaValue}>{tile.date.slice(0, 10)}</span>
              </div>
            )}
            <div className={css.detailMetaRow}>
              <span className={css.detailMetaKey}>包名</span>
              <span className={`${css.detailMetaValue} ${css.detailMetaMono}`}>{tile.name}</span>
            </div>
          </div>
        </div>

        <div>
          <div className={css.detailActions}>
            {/* 插件类三态：可更新（主按钮「更新至 X」）/ 已更新待重启 / 未装或已装（原件）。
                更新态**取代**「已安装」那枚禁用按钮 —— 已安装不是用户此刻要的动作。 */}
            {tile.kind === 'plugin' && updateTarget !== null && (
              <button
                type="button"
                className={`${css.actionBtn} ${css.actionPrimary}`}
                data-action="update"
                disabled={busy}
                title={busy ? '更新中…' : `更新到 ${updateTarget}`}
                onClick={onUpdate}
              >
                {busy ? <LoaderCircle size={13} className={css.spin} /> : <RefreshCw size={13} />}
                {busy ? '更新中…' : `更新至 ${updateTarget}`}
              </button>
            )}
            {tile.kind === 'plugin' && updateTarget === null && updatePending && (
              <span className={css.hintText} data-pending-update="true">
                已更新，待重启生效
              </span>
            )}
            {tile.kind === 'plugin' && updateTarget === null && !updatePending && (
              <button
                type="button"
                className={`${css.actionBtn} ${tile.installed ? '' : css.actionPrimary}`}
                disabled={tile.installed || busy}
                title={tile.installed ? '已安装' : busy ? '安装中…' : '安装此插件'}
                onClick={onInstall}
              >
                {busy ? <LoaderCircle size={13} className={css.spin} /> : <Package size={13} />}
                {tile.installed ? '已安装' : busy ? '安装中…' : '安装'}
              </button>
            )}
            {tile.kind === 'pack' && (
              <button
                type="button"
                className={css.actionBtn}
                disabled
                title="市场源未接入（建设中）"
              >
                <Package size={13} />导入
              </button>
            )}
            {(tile.kind === 'skill' || tile.kind === 'mcp') && (
              <button
                type="button"
                className={css.actionBtn}
                disabled
                title="市场源未接入（建设中）"
              >
                {tile.kind === 'skill' ? <WandSparkles size={13} /> : <ServerCog size={13} />}
                建设中
              </button>
            )}
          </div>
        </div>
      </div>

      {/* DT‑9：评分与评论（只有插件类有评论：另外三类没有市场源，也就没有插件行可评） */}
      {tile.kind === 'plugin' && (
        <ReviewsPanel
          rpc={rpc}
          pluginName={tile.name}
          {...(onOpenAccount === undefined ? {} : { onOpenAccount })}
        />
      )}
    </>
  )
}
