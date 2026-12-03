/**
 * corum-desktop/plugin-manager — 桌面插件中心 Host 半（Typert Remote）。
 *
 * 仿官方 PluginInventoryGateway（dsh/packages/host/plugin-inventory）的 SRC
 * 模式：TypertRemoteService + @Remote 装饰器，api-gateway 的 SRC 发现自动
 * 把 `pluginManager/*` 端点挂进 /api 拦截器（与 pluginInventory 同理，桌面
 * IPC 传输无需任何额外路由）。
 *
 * 方法面：
 *   list()                              全部非 group 条目（含 hasUi 判定）
 *   setEnabled(entryId, enabled)        loader entry.update({disabled}) 热启停
 *                                       + 禁用清单持久化（boot 时作 patch 层叠加）
 *   install(spec) / update(spec)        pnpm add/update（cwd=profile 目录）+ reconcile
 *   uninstall(entryId)                  pnpm remove + reconcile + 清禁用记录 + 停 fiber
 *   search(query)                       **自建市场源**（`{CORUM_CLOUD_BASE_URL}/api/v1/market/search`）检索
 *
 * ## 两条安全/数据纪律（Step 7）
 *
 * 1. **SEC‑9（F‑1 critical）**：`spawnPnpm` 是 add/remove/update 的**唯一**出口，它给
 *    每一次 pnpm 调用前置注入 `--config.ignore-scripts=true`（**不用**裸 `--ignore-scripts`：
 *    pnpm 11 的 `remove` 把它当未知选项直接报错，会把卸载拉成 fail）。第二层保险写进
 *    profile 的 `pnpm-workspace.yaml`（`ignoreScripts: true`），覆盖「不经本模块也在该目录
 *    装包」的路径。落法与实测见 `docs/user-management/steps/EVIDENCE/step0-sp1.md`。
 * 2. **市场源**：`search` 打自建源、`install` 显式带 `--registry`（SP‑3：profile 目录没有
 *    自己的 `.npmrc`，不显式给就会打到用户默认 registry）；`remove`/`update` 在 profile 里
 *    有本源 registry 依赖时**按需**追加 `--config.registry`（MK‑UP 的上游透传落地后，
 *    换源不再把年龄策略打成硬错，见 {@link mutationRegistryFlags}）。安装成功后 best-effort
 *    上报 `POST /market/install-events`（MK‑9，失败静默、绝不让安装失败）。
 *
 * 安装/更新/卸载这一期不做免重启热载：包元数据缓存永不过期、组合在 boot 时
 * 定死，所以返回 restartRequired 提示，由 UI 引导重启（restartHost bridge）。
 * @module corum-desktop/plugin-manager
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { delimiter } from 'node:path'
import { dirname, join } from 'node:path'
import type { Context, FiberState } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type { Loader } from '@deepseek-ai/cordis-plugin-loader'
import { TypertRemoteService, Remote } from '@deepseek-ai/dsh-typert-protocol'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { PROFILES_DIR, loadOverlayPatches, readProfileManifest, writeProfileManifest } from '@deepseek-ai/dsh-app-boot'
import { readRegistry, type ExtensionPackRecord } from '@corum/corum-extension-registry'
import { removeBundleFromManifest } from './profile-precheck.ts'
import { linkInstallLocalPlugin, linkUninstallLocalPlugin, localDirFromSpec, packageNameOfDir } from './plugin-link-install.ts'
import { resolveDesktopHome } from './home.ts'
import { childResolverEnv } from './host-map.ts'

/** 禁用清单文件名（$CORUM_HOME/plugins.disabled.json），boot 时作 patch 层叠加。 */
export const DISABLED_FILENAME = 'plugins.disabled.json'

/**
 * 市场源基址：`CORUM_CLOUD_BASE_URL` 优先，其次联调默认值。
 *
 * **每次调用现取 env**（不在模块加载时冻结）——dev 态可以用
 * `CORUM_CLOUD_BASE_URL=…` 起进程后换指向，测试也能直接改 `process.env` 断言。
 *
 * 与 `@corum/corum-account` 的 `resolveCloudBaseUrl()` 读**同一个环境变量、同一个默认值**
 * （不是第二套配置口：本模块是桌面壳自有代码，不该为了三个字符串去依赖一个插件包）。
 *
 * @param env - 取 env 的来源；默认 `process.env`。
 * @returns 去掉尾部 `/` 的基址。
 */
export function resolveMarketBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.CORUM_CLOUD_BASE_URL?.trim() ?? ''
  const base = raw === '' ? 'http://127.0.0.1:8787' : raw
  return base.replace(/\/+$/, '')
}

/** 自建市场的三条端点（`reference/api.md` §5.4 的 M‑e / M‑i / M‑j）。 */
export const MARKET_PATHS = {
  /** M‑e `GET /market/search`（出参 `{results,total}`，`installed` 服务端恒 false）。 */
  search: '/api/v1/market/search',
  /** M‑i 包 registry 前缀（`pnpm --registry=<base>+本路径`）。 */
  registry: '/api/v1/registry',
  /** M‑j `POST /market/install-events`（客户端侧安装上报）。 */
  installEvents: '/api/v1/market/install-events',
} as const

/** 安装事件 id 的持久化文件名（`$CORUM_HOME/market-install-id`，设备级一次性 UUID）。 */
export const INSTALL_ID_FILENAME = 'market-install-id'

/**
 * SEC‑9 参数层的注入项（pnpm 11 的**通用**配置透传写法）。
 *
 * ⚠️ 为什么不是裸 `--ignore-scripts`（改写前实测，pnpm 11.7.0）：
 *
 * ```
 * $ pnpm --ignore-scripts add is-number@7.0.0        → exit 0（add 认这个选项）
 * $ pnpm remove is-number --ignore-scripts           → [ERROR] Unknown option: 'ignore-scripts'
 * $ pnpm --config.ignore-scripts=true remove is-number → exit 0（通用配置透传，三条路径都认）
 * ```
 *
 * `pnpm remove` 不认裸 flag，一旦注入它，**卸载/扩展包卸载全部变成「安装失败」**
 * —— 那正是 SP‑1 警告过的失败模式（默认拦把退出码拉成 1 ⇒ 正常操作误报失败）。
 * `--config.*` 形式的阻断效果与裸 flag **逐格等价**（关缓存 + 显式授权下仍 ABSENT，
 * 见 `docs/user-management/desktop/EVIDENCE/step7-market.md` §SEC‑9）。
 */
export const IGNORE_SCRIPTS_FLAG = '--config.ignore-scripts=true'

/**
 * 市场 registry 的 URL（**两种形态**：`add` 的裸 `--registry`、`remove`/`update` 的
 * `--config.registry`）。
 *
 * ## 形态为什么分两种（真机实测反证，2026-11-27）
 *
 * 1. **裸 `--registry` 只有 `add` 认**：`pnpm remove x --registry=…`
 *    → `[ERROR] Unknown option: 'registry'`。所以 `remove`/`update` 只能走
 *    `--config.registry=<…>` 这个**通用配置透传**形态（三条子命令都认）。
 * 2. **`--config.registry` 会改变整棵树的解析上下文**：指向自建源之后，pnpm 的
 *    `minimumReleaseAge` 策略要对 lockfile 里每个条目取 packument —— 那正是它当初
 *    被打成「必现硬错」的原因：**当时后端 registry 没有 npm uplink**，非本源条目取不到
 *    packument ⇒ `ERR_PNPM_RESOLUTION_POLICY_VIOLATIONS_UNHANDLED` / 404。
 *
 * ## MK‑UP 落地之后（2026-11 现状）
 *
 * 后端 `http/registry-upstream.ts` 已经把 npm 上游**透传**接通（packument + tarball，
 * `time` 原样透传 ⇒ 年龄策略在透传链路上仍然按真实发布时间判定），所以第 2 条的根因
 * 已经消失：`--config.registry` 指到自建源后，非本源条目由后端向上游取。于是
 * `remove`/`update` 可以也用自建源 —— 但**按需**给（见 {@link mutationRegistryFlags}）：
 * profile 里没有任何本源 registry 依赖时（全新 profile / 只有 `link:` 扩展包）不必换源，
 * 免得把一次本地卸载押在「后端此刻可达」这件事上。
 *
 * @param baseUrl - 市场基址（`resolveMarketBaseUrl()`）。
 * @returns 形如 `--registry=https://…/api/v1/registry` 的开关（**只给 `add`**）。
 */
export function marketRegistryFlag(baseUrl: string = resolveMarketBaseUrl()): string {
  return `--registry=${baseUrl}${MARKET_PATHS.registry}`
}

/**
 * `remove`/`update` 的**按需** registry 开关（`--config.registry=<市场源>`）。
 *
 * 「按需」= profile 的 `dependencies` 里**真有本源 registry 解析的依赖**：
 *  · `link:` / `file:` 是本地目录依赖（扩展包自带装/卸载台账），不经过 registry 解析；
 *  · 其余形态（`1.0.1` / `^0.3.0` / `@scope/pkg@2` …）才是 registry 依赖 —— profile 里
 *    只要有一个，`remove`/`update` 就会去解析整棵树，其中本源包只存在于自建 registry。
 *
 * 判据只看参数与依赖表（纯函数，便于单测）：不探测网络、不猜「这个包是不是本源包」
 * （那需要一次 packument 请求，成本与失败面都更大）。
 *
 * @param args - 原始 pnpm 参数（`args[0]` 是子命令）。
 * @param deps - profile manifest 的 `dependencies`。
 * @param baseUrl - 市场基址。
 * @returns 要追加的开关数组（空数组 = 不注入）。
 */
export function mutationRegistryFlags(
  args: readonly string[],
  deps: Readonly<Record<string, string>>,
  baseUrl: string = resolveMarketBaseUrl(),
): string[] {
  const subcommand = args[0]
  // add 已经有裸 `--registry`（{@link marketRegistryFlag}），这里只管 remove/update。
  if (subcommand !== 'remove' && subcommand !== 'update') return []
  if (!hasRegistryDependency(deps)) return []
  return [`--config.registry=${baseUrl}${MARKET_PATHS.registry}`]
}

/** `link:` / `file:` 是本地目录依赖，不经 registry 解析。 */
export function isLocalDependencySpec(spec: string): boolean {
  return spec.startsWith('link:') || spec.startsWith('file:')
}

/** profile 的 dependencies 里是否有任何 registry 解析的依赖（非 `link:`/`file:`）。 */
export function hasRegistryDependency(deps: Readonly<Record<string, string>>): boolean {
  return Object.values(deps).some(
    (spec) => typeof spec === 'string' && spec !== '' && !isLocalDependencySpec(spec),
  )
}

/**
 * corum 框架的基础能力插件（按包名）：对用户是产品功能的一部分，不可在
 * 插件中心停用/卸载。这些条目的分类强制为 runtime（UI 只读、无操作按钮），
 * setEnabled/uninstall 对它们直接拒绝，boot 时禁用清单中的残留记录也会被
 * 过滤（见 boot.ts 的 loadDisabledPatches）。
 */
export const CORE_PLUGIN_PACKAGES: ReadonlySet<string> = new Set([
  '@corum/corum-ui-model-selection',
  // 统一标题栏（2026-09-30）：它是窗口顶部 40px 带子的**唯一 owner**（拖拽命中区 +
  // 窗口控制按钮 + 会话段）。停用它 = 没有窗口按钮、没有会话标题、没有折叠入口。
  '@corum/corum-ui-titlebar',
  // git 管理机制的宿主（不变式①创建前置门禁等）：停用它 = 创建入口不再强制 git 参考。
  // （2026-10-08 收口：包内注释与 cordis.patch.yml 一直自述「不可卸载」，本白名单
  // 此前漏登记——那时它在插件中心实际可被停用/卸载。）
  '@corum/corum-git-core',
  // 平台事实源（getPlatform() 的唯一权威，2026-10-08 P0）：停用它的瞬间，
  // host 侧平台实现选择与一致性断言的诊断面全部失去事实源。
  '@corum/corum-platform',
  // 更新检查（核心插件）：检测当前版本与 GitHub release、判断平台是否需要更新。
  // 停用它 = 用户菜单的「检查更新」入口失去数据源（占位红点永远不亮）。
  '@corum/corum-update-checker',
  // 联网搜索的宿主（2026-10-17，用户拍板的「聚合 provider」方案）：桌面 overlay
  // patch 把 dsh-web 的 `searchProvider` 钉在本插件注册的聚合 provider
  // （id `corum-web-search`）上，而 dsh 的 searchProvider **只在 WebRuntime 构造时
  // 读一次**（dsh-web/lib/index.js:57），没有任何运行时兜底。停用它 = pin 指向的
  // provider 不存在 = 整个 web 搜索能力失效（WEB_PROVIDER_CONFIGURED_MISSING），
  // 比「没装这个插件」更脆（那时 pin 还指向官方的 deepseek-official）。
  '@corum/corum-web-search',
])

/**
 * 这些插件在 cordis.patch.yml / cordis.ide.patch.yml 中的 Loader 条目 id
 * （禁用清单 persistDisabled 持久化的是 entryId，不是包名）。
 */
export const CORE_PLUGIN_ENTRIES: ReadonlySet<string> = new Set([
  'corum-ui-model-selection',
  'ide-titlebar',
  'corum-git-core',
  'corum-platform',
  'corum-update-checker',
  // 同上（联网搜索的宿主）：entry id = cordis.patch.yml 里那条 insert 行的 id。
  // ⚠️ 两个清单必须**同时**在册：`setEnabled` 只按包名拒绝，而 persistDisabled 持久化
  // 的是 entryId —— 只登记包名的话，禁用清单里以 entry id 记下的那条会绕过白名单，
  // 在 boot.ts:304 的 `isCorePluginEntry` 过滤里漏过，并被当作 `disabled: true` 的
  // 补丁行叠加进组合（结果同「被停用」）。
  'corum-web-search',
])

/** 判定包名是否为不可关闭的 corum 基础能力插件。 */
export function isCorePlugin(moduleName: string): boolean {
  return CORE_PLUGIN_PACKAGES.has(moduleName)
}

/** 判定 Loader 条目 id 是否为不可关闭的 corum 基础能力插件。 */
export function isCorePluginEntry(entryId: string): boolean {
  return CORE_PLUGIN_ENTRIES.has(entryId)
}

/** 一个非 group Loader 条目对插件中心的投影。 */
export interface PluginManagerEntry {
  readonly entryId: string
  /** Loader 条目 import 的模块名（包名）。 */
  readonly moduleName: string
  readonly enabled: boolean
  readonly fiberPhase: 'pending' | 'loading' | 'active' | 'failed' | 'unloading' | null
  /** 包是否声明 dsh.client（有浏览器半 = 有 UI 的插件）。 */
  readonly hasUi: boolean
  /** 包版本（读 package.json；读不到为 undefined）。 */
  readonly version?: string
  /** 包描述（package.json description；读不到为 undefined）。 */
  readonly description?: string
  /** 包分类：`plugin`（用户可插拔的功能插件）/ `runtime`（cordis/dsh 运行时基元）。 */
  readonly kind: 'plugin' | 'runtime'
}

/** 详情页投影：包元数据 + 运行态 + 来源。 */
export interface PluginDetail {
  readonly entryId: string
  readonly moduleName: string
  readonly enabled: boolean
  readonly fiberPhase: PluginManagerEntry['fiberPhase']
  readonly hasUi: boolean
  readonly kind: 'plugin' | 'runtime'
  readonly version?: string
  readonly description?: string
  /** 发布者/作者（package.json author/publisher/maintainers 的第一个名字）。 */
  readonly publisher?: string
  /** 主页 / 仓库链接。 */
  readonly homepage?: string
  readonly repository?: string
  /** 来源：`official`（@deepseek-ai 官方）/ `corum`（本项目 workspace）/ `third-party`。 */
  readonly origin: 'official' | 'corum' | 'third-party'
  /** 安装来源描述（workspace 链接 / npm registry 版本范围 / file 路径）。 */
  readonly installedFrom?: string
  readonly license?: string
  /** 包的关键字标签。 */
  readonly keywords?: readonly string[]
}

/** 安装/更新/卸载的结果：这一期装后一律提示重启。 */
export interface PluginManagerMutationResult {
  readonly ok: boolean
  readonly restartRequired: boolean
  /** 失败时的 pnpm/校验输出摘要。 */
  readonly log?: string
}

/**
 * 市场检索出的一条插件候选（wire 形状 = 契约 `searchResultSchema` 的 **12 字段**）。
 *
 * 前 7 个字段是换源前就有的（npm search 时代），后 5 个是 DT‑8 换到自建源后**只追加**
 * 的：`publisher` / `license` / `changelog` / `rating` / `reviewCount`。**任何字段都不改名**
 * —— 三处 UI（PluginManagerPanel / MarketPage / PluginsPage）各抄了一份同名 interface，
 * 改名会让其中一处静默失真（X‑3 红线）。
 *
 * `installed` 是**唯一由 host 覆盖**的字段（服务端恒 false，它不知道本机装了什么）。
 *
 * **VF‑2②（X‑3 的收口）**：本 interface 曾与 `@corum/corum-cloud-contract` 的 `SearchResult`
 * 双向可赋值，判据在 `tests/search-result.contract.spec.ts`（两条 `expectTypeOf(...).toExtend(...)`）。
 * ⚠️ 2026-12 仓库拆分：契约包已移出本仓（进私有仓），**那份判据文件已随私有侧迁走并删除**
 * —— 本仓不再有 `@corum/corum-cloud-contract` 依赖，无法再断言「与契约同源」。
 * 形状约束仍然成立，改动本 interface 时请去私有仓跑那条判据（同一个 VF‑2②）。两处细节
 * 是那条断言能成立的前提：
 *  · 可空字段写 `?: T | undefined`（与 `z.infer` 的产物逐字一致；`exactOptionalPropertyTypes`
 *    下少了 `| undefined` 时「契约 → 本 interface」不可赋值，TS2375）；
 *  · `changelog` 用**可变**数组（`readonly T[]` 不能赋给契约的 `T[]`，TS2322）。
 */
export interface PluginSearchResult {
  readonly name: string
  readonly version: string
  readonly description?: string | undefined
  readonly installed: boolean
  /** 发布/最后更新日期（ISO 字符串；自建源取自 `plugin_versions.created_at`）。 */
  readonly date?: string | undefined
  /** 周下载量（自建源：近 7 天 `kind='download'` 事件的周化值）。 */
  readonly weeklyDownloads?: number | undefined
  /** 综合评分 0-1（自建源：`0.7 × rating/5 + 0.3 × min(downloads,1000)/1000`）。 */
  readonly score?: number | undefined
  /** 发布者（自建源 `users.publisher_name` 真值；注销用户带后缀仍是真值）。 */
  readonly publisher?: string | undefined
  /** 许可证（`plugin_versions.license` 的原文）。 */
  readonly license?: string | undefined
  /** 更新日志（版本变更记录；自建源详情才有，检索结果可能缺省）。 */
  readonly changelog?: Array<{ readonly version: string; readonly date: string; readonly note: string }> | undefined
  /** 星级均值 0-5（与详情页 `rating.average` 同一语义；无评价时 0）。 */
  readonly rating?: number | undefined
  /** 可见评论数。 */
  readonly reviewCount?: number | undefined
}

/** Runtime mirror: FiberState is a cross-package const enum. */
const FIBER_STATE = {
  PENDING: 0 as FiberState.PENDING,
  LOADING: 1 as FiberState.LOADING,
  ACTIVE: 2 as FiberState.ACTIVE,
  FAILED: 3 as FiberState.FAILED,
  DISPOSED: 4 as FiberState.DISPOSED,
  UNLOADING: 5 as FiberState.UNLOADING,
} as const

const FIBER_PHASE = {
  [FIBER_STATE.PENDING]: 'pending',
  [FIBER_STATE.LOADING]: 'loading',
  [FIBER_STATE.ACTIVE]: 'active',
  [FIBER_STATE.FAILED]: 'failed',
  [FIBER_STATE.DISPOSED]: null,
  [FIBER_STATE.UNLOADING]: 'unloading',
} as const

/**
 * 自建市场 M‑e `GET /market/search` 响应里我们关心的最小形状（`searchResultSchema` 的子集）。
 *
 * 与 {@link PluginSearchResult} 的区别是**故意的**：这里描述的是 **wire 上不可信的 JSON**，
 * 所以每个字段都是 `?:` 且在 `search()` 里逐个 `typeof` 守卫 —— 服务端多给/少给字段都不该
 * 让 host 崩。于是它与契约的 `MarketSearchResponse` 只有**一个方向**可赋值：
 * 契约的产物（必填字段全在）能赋给本 interface，反过来不行（少了必填性）。
 * 判据原在 `tests/search-result.contract.spec.ts`：`toExtend`（契约 → 本 interface）+ 行字段
 * **键集相等**（`toEqualTypeOf`，双向「不许多、不许少」）。⚠️ 该判据文件已随契约包
 * 一起迁到私有仓（2026-12 仓库拆分），本仓只保留形状本身与上面的 `typeof` 守卫。
 *
 * 可空字段写 `?: T | undefined`：与契约 `z.infer` 的产物一致（`exactOptionalPropertyTypes`
 * 下「缺键」与「显式 undefined」是两个形状，少了 `| undefined` 时上面那条 `toExtend` 会红）。
 */
export interface MarketSearchResponse {
  results?: Array<{
    name?: string | undefined
    version?: string | undefined
    description?: string | undefined
    date?: string | undefined
    weeklyDownloads?: number | undefined
    score?: number | undefined
    publisher?: string | undefined
    license?: string | undefined
    changelog?: Array<{ version?: string | undefined; date?: string | undefined; note?: string | undefined }> | undefined
    rating?: number | undefined
    reviewCount?: number | undefined
  }> | undefined
  total?: number | undefined
}

/**
 * 桌面插件管理 Remote：直接读/写 Loader 活树，启停持久化走禁用清单文件
 * （boot.ts 每次启动重写根 cordis.yml，树写回不可用——持久层因此是独立的
 * overlay patch 行 {id, disabled:true}，见 boot.ts 的注入点）。
 */
export class CorumPluginManager extends TypertRemoteService {
  // 不走 fiber 的 static inject：本服务由 boot 回调在根 ctx 直 new（非 fiber
  // 挂载），`this.ctx.loader` 的 fiber 注入校验会抛 "cannot get property
  // 'loader' without inject"。改为延迟直读 ctx.get('loader')（根 ctx 可及）。

  /** hasUi 判定的包解析锚（config-tree 根，与 modules.ts 同一锚点）。 */
  private readonly resolvePkgJson: ((spec: string) => string) | undefined

  constructor(ctx: Context) {
    super(ctx, 'pluginManager')
    this.resolvePkgJson = ctx.baseUrl === undefined
      ? undefined
      : createRequire(ctx.baseUrl).resolve
  }

  /** 延迟直读 Loader 服务（绕过 fiber inject 校验；见上注）。 */
  private loader(): Loader {
    const loader = this.ctx.get('loader') as Loader | undefined
    if (loader === undefined) throw new Error('pluginManager: loader service unavailable')
    return loader
  }

  /** 当前全部非 group 条目（每次调用直读 Loader，不做二级缓存）。 */
  @Remote('list')
  list(): { entries: PluginManagerEntry[]; dshVersion?: string } {
    const entries: PluginManagerEntry[] = []
    for (const entry of this.loader().entries()) {
      if (entry.options.group) continue
      const name = entry.options.name
      const ui = this.hasUi(name)
      const pkg = this.readPackageJson(name)
      entries.push({
        entryId: entry.id,
        moduleName: name,
        enabled: !entry.disabled,
        fiberPhase: entry.fiber === undefined ? null : FIBER_PHASE[entry.fiber.state],
        hasUi: ui,
        ...(typeof pkg?.version === 'string' ? { version: pkg.version } : {}),
        ...(typeof pkg?.description === 'string' ? { description: pkg.description } : {}),
        kind: this.kindOf(name, ui),
      })
    }
    const dshVersion = this.readPackageJson('@deepseek-ai/dsh-base')?.version
    return { entries, ...(typeof dshVersion === 'string' ? { dshVersion } : {}) }
  }

  /** 单个插件的详情（元数据 + 来源 + 运行态），详情页数据源。 */
  @Remote('detail')
  detail(entryId: string): { detail: PluginDetail } {
    const entry = this.loader().resolve(entryId)
    const name = entry.options.name
    const ui = this.hasUi(name)
    const pkg = this.readPackageJson(name)
    const detail: PluginDetail = {
      entryId: entry.id,
      moduleName: name,
      enabled: !entry.disabled,
      fiberPhase: entry.fiber === undefined ? null : FIBER_PHASE[entry.fiber.state],
      hasUi: ui,
      kind: this.kindOf(name, ui),
      origin: this.originOf(name),
      ...(typeof pkg?.version === 'string' ? { version: pkg.version } : {}),
      ...(typeof pkg?.description === 'string' ? { description: pkg.description } : {}),
      ...(typeof pkg?.homepage === 'string' ? { homepage: pkg.homepage } : {}),
      ...(typeof pkg?.license === 'string' ? { license: pkg.license } : {}),
      ...(pkg !== undefined ? ((): { publisher?: string; repository?: string } => {
        const publisher = this.publisherOf(pkg)
        const repository = this.repositoryOf(pkg)
        return {
          ...(publisher !== undefined ? { publisher } : {}),
          ...(repository !== undefined ? { repository } : {}),
        }
      })() : {}),
      ...(Array.isArray(pkg?.keywords) ? { keywords: (pkg.keywords as unknown[]).filter((k): k is string => typeof k === 'string') } : {}),
    }
    return { detail }
  }

  /**
   * 启停一个条目：entry.update({disabled}) 带持久化与回滚（loader 内建），
   * 再写禁用清单文件让状态跨重启保留。
   */
  /**
   * 从 profile 的 bundle 列表里摘掉一个包装（**被跳过的 bundle 唯一可用的摘除通道**）。
   *
   * 背景（方案 §C.2.3）：启动预检会跳过装坏/不兼容的 bundle，让其余照常启动；被跳过的
   * 那个**从未进入 loader**，所以 `setEnabled` 那条 `loader.resolve(entryId)` 的路走不通。
   * 这里直接改 profile manifest 的 `dsh.profile.bundles` 数组 —— 下次启动它就不会再被装载。
   * @param packageName - profile manifest 里的包名（不是 entryId）。
   */
  @Remote('removeBundle')
  async removeBundle(packageName: string): Promise<{ ok: boolean; removed: boolean }> {
    // 与 `runPnpm` / `reconcilePlugins` **同一来源**（{@link profileDir}）：这里改的必须是
    // 装载通道读的那份 manifest，换 profile 后自拼路径会改到另一份（静默无效）。
    const profileDir = this.profileDir()
    const manifest = readProfileManifest('corum-desktop', profileDir) as Record<string, unknown>
    const result = removeBundleFromManifest(manifest, packageName)
    if (!result.removed) return { ok: true, removed: false }
    writeProfileManifest(profileDir, result.manifest as Parameters<typeof writeProfileManifest>[1])
    // 只改 manifest 的 dsh.profile.bundles（不动 node_modules 里的包内容），这里清缓存是
    // **保守**做法：保持「凡是改过 profile 状态的路径都不留旧读数」这一条不变式。
    this.invalidatePkgCache()
    return { ok: true, removed: true }
  }

  /**
   * 只清**内存里**的 `disabled` 标记（不写 `plugins.disabled.json`），用于「装」之后。
   *
   * ## 为什么装完必须清（2026-11-29 实测定位，证据
   * `docs/user-management/desktop/EVIDENCE/reinstall-client-half.md`）
   *
   * `uninstall()` 会 `entry.update({ disabled: true })` 把 loader 条目打成停用，并清空
   * `plugins.disabled.json`。而 `install()` **从来不把它清回来** ⇒ 「卸载后立刻重装」时：
   *
   * 1. 卸载与重装两次写盘被 chokidar 的 `awaitWriteFinish`（默认 2 s 稳定窗口）**合并成一帧**，
   *    且内容与上次逐字相同 ⇒ `dsh-hmr` 直接早退（`manifestOnly && bundles === lastBundles`）；
   * 2. 即便重组合真跑了，只要最终组合表逐字相同，cordis 的 `EntryGroup` 也不会重写该行 options；
   * 3. 而 client 侧的判据是 `entry.fiber !== undefined && !entry.disabled` ⇒ 该行**不进 client 图**
   *    ⇒ 不推 SSE 帧 ⇒ 页面无货可拉。
   *
   * 实测：间隔 300 ms 装 **13/13 卡死**（host 与 client 两半都不回来）；间隔 4 s **10/10 正常**。
   * 用户在插件中心「关掉再打开」能立刻救回来（= `setEnabled(true)` 那句
   * `entry.update({ disabled: null })`）—— **本方法就是把那个动作自动化**。
   *
   * 注意：**只对已在 loader 里的条目生效**。首次安装时该包还没有条目，`resolve` 会抛，
   * 这里必须吞掉——装一个新包是正常路径，不该因此失败。
   */
  private clearStaleDisabled(packageName: string): void {
    try {
      // **必须按 `entry.options.name` 找，不能拼 `include:<包名>`**（2026-11-29 真机验收抓出的错）：
      // loader 的 entryId 是「父 include id + ':' + **patch 行的 id**」，而行 id 与包名**不保证相等**。
      // 例：`examples/hello-plugin` 的 patch 行是 `id: hello-plugin`，包名是
      // `@corum-examples/hello-plugin` ⇒ 真实 entryId 是 `include:hello-plugin`，
      // 拼 `include:@corum-examples/hello-plugin` 会抛 `cannot resolve entry`，
      // 而这里 catch 掉 ⇒ **静默等于没修**（实测 `file:` 路径 10 轮只成 2 轮，registry 5/5 成功
      // 只是因为那个夹具的行 id 恰好等于包名）。
      // 活图上 `id ≠ 包名` 是常态（`include:llm` → `@deepseek-ai/dsh-llm`、
      // `include:typert-gateway` → `@deepseek-ai/dsh-api-gateway` …），按包名拼 id 必错。
      // `entries()` 返回的是 **Generator**（不是数组）⇒ 直接迭代，别去 cast 成数组。
      let cleared = 0
      for (const entry of this.loader().entries()) {
        if (entry.options?.name !== packageName) continue
        if (entry.disabled !== true) continue
        void entry.update({ disabled: null })
        cleared += 1
      }
      if (cleared > 0) {
        this.ctx.logger?.debug?.(
          `plugin-manager: ${packageName} 的 ${cleared} 个 loader 条目此前被卸载打成 disabled，已在安装后清回`,
        )
      }
    } catch {
      // 首次安装：loader 里还没有这个包（或 loader 还没建好）⇒ 无事可做，绝不能因此让安装失败。
    }
  }

  @Remote('setEnabled')
  async setEnabled(entryId: string, enabled: boolean): Promise<{ ok: boolean }> {
    const entry = this.loader().resolve(entryId)
    if (isCorePlugin(entry.options.name)) {
      throw new Error(`${entry.options.name} 是 corum 基础能力，不可停用`)
    }
    await entry.update(enabled ? { disabled: null } : { disabled: true })
    this.persistDisabled(entryId, !enabled)
    return { ok: true }
  }

  /**
   * 安装一个插件包。
   *
   * ## 两条路径（2026-11-04 定）
   *
   * - **本地目录**（扩展包插件，spec 形如 `file:<绝对目录>`）：走**符号链接**，
   *   不调 pnpm。理由见 `plugin-link-install.ts` 模块头：`pnpm add file:` 是**复制**
   *   语义，会让同一个包在磁盘上出现两份互不同步的副本（升级只更新一份 ⇒
   *   「装了但没生效」且不报错）；而且它依赖 pnpm 命令存在，而 GUI 启动的宿主
   *   PATH 里没有 pnpm（实测只有 `/usr/bin:/bin:/usr/sbin:/sbin`）。
   * - **registry 包**（`@scope/name@version` 之类）：仍走 `pnpm add`，那条路径
   *   本来就需要网络与依赖解析，符号链接无从谈起。
   *
   * 装后需重启 host 进程才进组合。
   *
   * ## 2026‑11‑29 修：本地目录支此前**不是**等价的（D1/D3，已实测定位）
   *
   * 本地目录支原先只建链接就返回，于是：
   *  - **D1**：从不调 `reconcilePlugins()` ⇒ 包名进不了 `dsh.profile.bundles`，而装载通道
   *    **只认**那个数组（见 {@link unloadableBundleReason} 的注释）⇒ 重启也永不加载，
   *    与 UI 的「已安装…（本地目录），重启后生效」直接矛盾；
   *  - **D3**：完全跳过安装期三条拒装判据（它们当时只在 pnpm 支调用）⇒「声明 `kind=bundle`
   *    但没有 `dsh.bundle.patch`」的本地目录会被判成功并留下链接（幽灵形态）。
   *
   * 现在两支同口径：链接前后抓 `beforeDeps` → `reconcilePlugins` → 同一套拒装判据；
   * 回滚走删链接（不是 `pnpm remove`，见 {@link unlinkLinkedPlugin}）。
   * 证据：`docs/user-management/desktop/EVIDENCE/file-spec-install.md` §5/§7/§8。
   */
  @Remote('install')
  async install(spec: string): Promise<PluginManagerMutationResult> {
    const localDir = localDirFromSpec(spec)
    if (localDir !== undefined) {
      // profile 目录与 pnpm 支**同一来源**（`runPnpm` / `rejectUnloadableBundle` 都走
      // {@link profileDir}）：reconcile 写的是这个目录的 manifest，写别处等于没写。
      const dir = this.profileDir()
      // `beforeDeps` 必须在**链接之前**抓：链接安装自己就会把包名写进 `dependencies`
      // （`plugin-link-install` 的 recordLinkDependency），抓晚了差分恒为空集。
      const beforeDeps = new Set(Object.keys(this.readProfileDeps(dir)))
      const linked = linkInstallLocalPlugin({ home: resolveDesktopHome(), profileDir: dir, dir: localDir })
      // 链接建立后 `resolvePkgJson` 才能解析到（或解析到新目录）⇒ 之前缓存下来的
      // undefined 必须丢掉，否则 list() 会一直当它「没有 package.json」。
      this.invalidatePkgCache()
      if (!linked.ok) return { ok: false, restartRequired: false, log: linked.log }
      // D1：与 pnpm 支同口径注册 bundle（这是「重启后生效」这句文案唯一的实现）。
      this.reconcilePlugins(dir, beforeDeps)
      // D3：链接成功后跑 pnpm 支**同一套**拒装判据（复用 {@link bundleRejection}，不另写判据）。
      // 命中 ⇒ 回滚**必须**删链接（`linkUninstallLocalPlugin`），不能用 `runPnpm(['remove'])`：
      // pnpm 从没登记过这条链接，它删不掉（那正是 D2 的机制）。
      const name = packageNameOfDir(localDir)
      if (name !== undefined) {
        const hit = this.bundleRejection(name, dir)
        if (hit !== undefined) {
          const rollback = this.unlinkLinkedPlugin(dir, name)
          if (!rollback.ok) {
            this.ctx.logger?.warn?.(`plugin-manager: 拒装 ${name} 后删链接失败：${rollback.log}`)
          }
          return { ok: false, restartRequired: false, log: `${hit.reason}。已回滚本次安装。${hit.advice}` }
        }
      }
      // 「卸载后立刻重装」时把上一次卸载打上的内存 disabled 标记清回来
      // （不清的话 host/client 两半都不回来，见 clearStaleDisabled 的注释）。
      if (name !== undefined) this.clearStaleDisabled(name)
      return { ok: true, restartRequired: true, log: linked.log }
    }
    // DT‑8：`--registry` **逐次显式给**（SP‑3 §4.2 实测：profile 目录没有自己的 `.npmrc`，
    // 继承到的是用户默认 registry ⇒ 不带这个参数就会去 npmjs 找自建源的包，必然 404）。
    // 包名后面的 `dist.tarball` 由后端 packument 给绝对 URL，所以 registry 只需指到前缀。
    const result = await this.runPnpm(['add', spec, marketRegistryFlag()])
    if (!result.ok) return result
    // 装了也永不加载（缺陷 B）/ 装了砖掉整个应用（缺陷 C）的形态 ⇒ 拒装 + best-effort 回滚
    // （两条都是安装期兜底；权威拦截在门禁，见 unloadableBundleReason / unhostableClientReason）。
    const rejected = await this.rejectUnloadableBundle(spec, { rollback: true })
    if (rejected !== undefined) return rejected
    // 「卸载后立刻重装」时同样要清内存里的 disabled 标记（与 `file:` 支一致；
    // 不叫这条的话 registry 包也会踩同一个坑，实测两条路径完全一致）。
    const installedName = this.installedPackageName(this.profileDir(), spec)
    if (installedName !== undefined) this.clearStaleDisabled(installedName)
    // MK‑9：安装成功后 best‑effort 上报（**不 await、不抛**——上报绝不能让安装失败）。
    this.reportInstallEvent(spec)
    return result
  }

  /**
   * 装完之后从 profile 的 `dependencies` 反查这次装的是哪个包。
   *
   * 为什么不直接从 spec 解析：spec 可能是 `name@1.2.3`、`name`、`@scope/name@range`、
   * `file:` 绝对路径、tarball URL —— 手写解析又容易漂。而 `pnpm add` 成功后
   * 包名一定在 `dependencies` 里，且相对 `beforeDeps` 的**新增键**就是本次装的
   * （更新已有包时新增键为空 ⇒ 返回 undefined，那时也不需要清 disabled：
   * 更新不经过卸载，条目不会被停用)。
   */
  private installedPackageName(profileDir: string, spec: string): string | undefined {
    const deps = this.readProfileDeps(profileDir)
    const names = Object.keys(deps)
    if (names.length === 0) return undefined
    // 优先按 spec 前缀匹配（最常见：spec 就是包名或包名@version）
    const hit = names.find(name => spec === name || spec.startsWith(`${name}@`))
    if (hit !== undefined) return hit
    // 兜底：本次新增的依赖（更新场景会返回 undefined，见上）
    return undefined
  }

  /**
   * 卸载：按 entryId 定位包名，pnpm remove + reconcile；清掉该条目的禁用
   * 记录，并停掉活 fiber（组合里的条目行是静态 patch 行，运行时摘除）。
   */
  @Remote('uninstall')
  async uninstall(entryId: string): Promise<PluginManagerMutationResult> {
    // P5 §5.2 双端强制：扩展包拥有的插件不能在插件中心单独卸载。
    // 守卫必须先于 loader.resolve：热应用/启动预检后，扩展包插件在 Loader 里的
    // entryId 可能带 include: 前缀（include:ext:<pack>:<name>），resolve 原样 id
    // 会先抛「cannot resolve entry」，守卫永远到不了。按 entryId 与 entryId 去掉
    // include: 前缀两种形态都查；查到归属但 loader 解析不到时，按台账包名拒绝。
    // entryId 可能是 include: 前缀形态；台账里记的是 ext: 形态，两种都查。
    const ownerEarly = findPackPluginOwner(entryId.replace(/^include:/, ''), '')
    let entry: ReturnType<ReturnType<typeof this.loader>['resolve']> | undefined
    try {
      entry = this.loader().resolve(entryId)
    } catch (error) {
      if (ownerEarly !== undefined) {
        const label = ownerEarly.pack.name !== undefined && ownerEarly.pack.name.trim() !== '' ? ownerEarly.pack.name : ownerEarly.packId
        return {
          ok: false,
          restartRequired: false,
          log: `该插件由扩展包「${label}」提供，请到 集成中心 › 扩展包 卸载整个扩展包。`,
        }
      }
      throw error
    }
    const packageName = entry.options.name
    if (isCorePlugin(packageName)) {
      throw new Error(`${packageName} 是 corum 基础能力，不可卸载`)
    }
    // 按 entryId 查归属；entryId 查不到时回退按 module name（packageName）查（兼容旧台账只记 name）。
    // 命中即返回 { ok:false, restartRequired:false, log }（plugin UI 展示 result.log）。
    const owner = ownerEarly ?? findPackPluginOwner(entryId, packageName)
    if (owner !== undefined) {
      const label = owner.pack.name !== undefined && owner.pack.name.trim() !== '' ? owner.pack.name : owner.packId
      return {
        ok: false,
        restartRequired: false,
        log: `该插件由扩展包「${label}」提供，请到 集成中心 › 扩展包 卸载整个扩展包。`,
      }
    }
    // D2（2026‑11‑29 修）：`file:`/`link:` 本地目录安装留下的是**符号链接**，而 pnpm 从没
    // 登记过它（只认自己的 `.modules.yaml` / lock）⇒ `pnpm remove` 会把 manifest 更新干净
    // 却**留着那条链接**（两次实测：卸载后 `lrwxr-xr-x … hello-plugin -> /tmp/…` 仍在）。
    // 先按 lstat 判「是不是链接」：是就走精确删链接（与 {@link removePackPlugin} 同一分派），
    // 否则才走 pnpm（registry 包）。判据必须是「盘上形态」，不是「manifest 里写了 link:」——
    // 后者在用户手工改过 manifest 后不可信。
    const profileDir = this.profileDir()
    let result: PluginManagerMutationResult
    if (this.isLinkedPlugin(profileDir, packageName)) {
      const unlinked = this.unlinkLinkedPlugin(profileDir, packageName)
      result = { ok: unlinked.ok, restartRequired: unlinked.ok, log: unlinked.log }
    } else {
      result = await this.runPnpm(['remove', packageName])
    }
    if (!result.ok) return result
    this.persistDisabled(entryId, false)
    if (entry.fiber !== undefined) {
      try {
        await entry.update({ disabled: true })
      } catch (error) {
        this.ctx.logger.warn('plugin-manager: failed to stop uninstalled entry fiber', error)
      }
    }
    return result
  }

  /**
   * 扩展包整包卸载时调用：按**包名**（不是 entryId）卸载插件，**绕过 PACK_OWNED 守卫**。
   *
   * 与 `uninstall(entryId)` 的区别：
   *   - `uninstall` 按 entryId 查归属，命中扩展包则拒绝（P5 §5.2 双端强制）。
   *   - `removePackPlugin` 由扩展包卸载流程调用——此时 registry 记录正在被删除，
   *     归属检查是多余的；且 caller 传的是 npm 包名（entries.json 的 name 字段），
   *     不一定是 Loader 里 entryId（client-only 插件的 entry id 是 ext: 前缀的）。
   *
   * 流程与 `uninstall` 一致：pnpm remove + reconcile + 清禁用记录。
   *
   * @param packageName - npm 包名（如 @corum/foo）。
   * @returns `{ ok, restartRequired, log? }`。
   */
  async removePackPlugin(packageName: string): Promise<PluginManagerMutationResult> {
    if (isCorePlugin(packageName)) {
      throw new Error(`${packageName} 是 corum 基础能力，不可卸载`)
    }
    // 符号链接形态的插件不走 pnpm：那条链接是本模块建的，用 pnpm remove 反而会
    // 触发它重算整个 node_modules（可能连带重排别的链接）。
    // **同一个** profile 目录来源（{@link profileDir}，与安装时一致），否则删的是另一条链接。
    const unlinked = linkUninstallLocalPlugin({ profileDir: this.profileDir(), packageName })
    const result: PluginManagerMutationResult = unlinked.changed
      ? { ok: unlinked.ok, restartRequired: true, log: unlinked.log }
      : await this.runPnpm(['remove', packageName])
    if (!result.ok) return result
    // 符号链接那条支没走 runPnpm（没有它自己的失效点），这里补一次；pnpm 支重复清空无副作用。
    this.invalidatePkgCache()
    // 清禁用清单里按包名能找到的条目（entryId 未知，按 name 匹配）。
    this.persistDisabledByPackageName(packageName, false)
    // 停掉活 fiber（如果能按 name 找到 entry 的话）。
    for (const entry of this.loader().entries()) {
      if (entry.options.name === packageName && entry.fiber !== undefined) {
        try {
          await entry.update({ disabled: true })
        } catch (error) {
          this.ctx.logger.warn('plugin-manager: failed to stop pack-plugin fiber', error)
        }
        break
      }
    }
    return result
  }

  /**
   * 清理扩展包卸载后残留的 broken 依赖。
   *
   * ## 由来（2026-11-03 交接 §2.4 待办）
   *
   * 旧版扩展包（1.9.0 之前）声明的 4 个插件（`corum-cdp-targets`、
   * `corum-cdp-targets-ui`、`corum-selftest`、`corum-selftest-ui`）后来从
   * `extension.json` 移除了。**升级安装新版时 registry record 被更新成只含新插件**，
   * 但旧插件名仍留在 profile manifest 的 `dependencies` 里、指向已删的
   * `extension-packs/<packId>/plugins-src/<old-name>/` 目录（因为新版扩展包不再带
   * 这些插件源码）。后果：`pnpm add` 新插件时失败（broken 依赖阻断 pnpm）。
   *
   * 本方法在扩展包卸载（packDir 已删）后扫描 profile dependencies，找出所有
   * `file:` spec 指向**已不存在目录**的依赖，逐个 `pnpm remove`。
   *
   * @param packDir - 刚被删除的 pack 目录绝对路径（用于精确匹配归属）。
   *   传 undefined 时只按「目录不存在」判 broken（清理所有 file: broken 依赖）。
   * @returns 每个被清理的包名 + 是否成功。
   */
  async cleanupBrokenPackDeps(packDir?: string): Promise<Array<{ name: string; ok: boolean; log?: string }>> {
    const profileDir = this.profileDir()
    const manifestPath = join(profileDir, 'package.json')
    if (!existsSync(manifestPath)) return []
    const deps = this.readProfileDeps(profileDir)
    const broken: string[] = []
    for (const [name, spec] of Object.entries(deps)) {
      // 只查 file: 依赖（registry 依赖的 broken 由 pnpm 自己管）。
      if (!spec.startsWith('file:')) continue
      const depPath = spec.slice('file:'.length)
      // packDir 给了就精确匹配归属（只清本包的），否则按目录不存在判 broken。
      const belongsToPack = packDir !== undefined && depPath.startsWith(packDir)
      const dirGone = !existsSync(depPath)
      if (belongsToPack || (packDir === undefined && dirGone)) {
        // 精确匹配时也要求目录确实不在了（packDir 已删）。
        if (belongsToPack && !dirGone) continue
        broken.push(name)
      }
    }
    if (broken.length === 0) return []
    const cleaned: Array<{ name: string; ok: boolean; log?: string }> = []
    for (const name of broken) {
      // removePackPlugin 不做归属检查（绕过 PACK_OWNED），正是本场景需要的。
      const result = await this.removePackPlugin(name)
      cleaned.push({ name, ok: result.ok, ...(result.log !== undefined ? { log: result.log } : {}) })
    }
    return cleaned
  }

  /** 更新一个插件包：pnpm update（+ reconcile），重启后生效。 */
  @Remote('update')
  async update(spec: string): Promise<PluginManagerMutationResult> {
    const result = await this.runPnpm(['update', spec])
    if (!result.ok) return result
    // 与 install 同判（缺陷 B + 缺陷 C）：更新成「声明 bundle 但没有 patch」的版本同样永不加载，
    // 更新成「client 半不是宿主形态」的版本则会把整个应用砖掉。
    // **不回滚**：更新前那个版本是用户已经在用的，把它删掉比「装坏了但还在盘上」更糟；
    // 用户要的是明确的失败说明，而不是插件无声消失。
    return (await this.rejectUnloadableBundle(spec, { rollback: false })) ?? result
  }

  /**
   * 检索**自建市场源**的插件候选，标注已安装状态（DT‑8）。
   *
   * ## 与换源前的关系
   *
   * - **入参不变**：仍是单标量 `query`（wire 上 `{args:{query}}`）。VF‑2 的 RPC 面契约
   *   因此不动（不加 `category` 入参：分类由 chips 继续映射成检索词，见 Panel 侧注释）。
   * - **出参只追加**：`{results}` 里的行按 {@link PluginSearchResult} 的 12 字段透传。
   * - **`installed` 覆盖逻辑一字未改**（原 `:492-502` 三行）：服务端恒 `false`，本机真相
   *   只来自 `loader().entries()`——那是 VF‑2④ 的保留断言点。
   *
   * ## 空查询不再短路
   *
   * 换源前 `trimmed === ''` 直接返回空；现在**空 q 也打后端**（M‑e 的 `q` 是可选的，
   * 缺省 = 默认排序），「推荐」chip 靠它拿到「全量默认排序」的结果。
   *
   * ## 失败语义
   *
   * 后端不可达 / 5xx ⇒ **抛错**（RPC error 冒到 UI），市场显示明确错误态而不是「空结果」
   * —— 空结果会让人以为「市场里没有插件」，那是隐形的假信息（DT‑8⑥）。
   */
  @Remote('search')
  async search(query: string): Promise<{ results: PluginSearchResult[] }> {
    const trimmed = query.trim()
    const suffix = trimmed === '' ? '' : `?q=${encodeURIComponent(trimmed)}`
    const url = `${resolveMarketBaseUrl()}${MARKET_PATHS.search}${suffix}`
    const response = await fetch(url, { headers: { accept: 'application/json' } })
    if (!response.ok) throw new Error(`market search failed: HTTP ${response.status}（${url}）`)
    const body = await response.json() as MarketSearchResponse
    const installed = new Set<string>()
    for (const entry of this.loader().entries()) installed.add(entry.options.name)
    const results: PluginSearchResult[] = []
    for (const row of body.results ?? []) {
      if (typeof row.name !== 'string' || typeof row.version !== 'string') continue
      const changelog = (row.changelog ?? [])
        .filter((item): item is { version: string; date: string; note: string } =>
          typeof item.version === 'string' && typeof item.date === 'string' && typeof item.note === 'string')
        .map(item => ({ version: item.version, date: item.date, note: item.note }))
      results.push({
        name: row.name,
        version: row.version,
        ...(typeof row.description === 'string' ? { description: row.description } : {}),
        installed: installed.has(row.name),
        ...(typeof row.date === 'string' ? { date: row.date } : {}),
        ...(typeof row.weeklyDownloads === 'number' ? { weeklyDownloads: row.weeklyDownloads } : {}),
        ...(typeof row.score === 'number' ? { score: row.score } : {}),
        ...(typeof row.publisher === 'string' ? { publisher: row.publisher } : {}),
        ...(typeof row.license === 'string' ? { license: row.license } : {}),
        ...(changelog.length > 0 ? { changelog } : {}),
        ...(typeof row.rating === 'number' ? { rating: row.rating } : {}),
        ...(typeof row.reviewCount === 'number' ? { reviewCount: row.reviewCount } : {}),
      })
    }
    return { results }
  }

  /** 包是否声明 dsh.client（= 有 UI）。判定同 modules.ts 的 dsh.client 扫描。 */
  private hasUi(packageName: string): boolean {
    const pkg = this.readPackageJson(packageName)
    if (pkg === undefined) return false
    const dsh = pkg.dsh
    return dsh !== null && typeof dsh === 'object'
      && (dsh as Record<string, unknown>).client !== undefined
  }

  /**
   * 读包的 package.json（解析不到返回 undefined）。解析锚是**当前** profile 的
   * node_modules（{@link resolvePkgJson}），结果按包名缓存——`list()` 每次要遍历全部条目、
   * 每条都要读一次 `package.json`（有 IO），没有缓存就是把每次列表请求变成 N 次磁盘读。
   *
   * ## 缓存假设：只在「包内容没变」期间成立
   *
   * 早先这里写着「包内容运行期不变」，那是**错的**：install / update / uninstall 恰恰是在
   * 运行期改包内容（改 `node_modules` + profile manifest），而 update 之后同一个包名会指向
   * **另一个版本目录** ⇒ 缓存里的旧 `package.json`（旧 `version`、旧 `dsh.client`）
   * 就与盘上事实不符。实测后果（`EVIDENCE/install-effect-wording.md` §7.1 ①）：
   * `pluginManager/list` 更新后仍报旧 version，「已装版本」显示失真；市场页据旧版本判定
   * 「已是最新」而不渲染「更新至」按钮（同一 host 进程内先装 1.0.2 再装 1.0.0 必现）。
   *
   * ⇒ 任何**改动包内容**的成功路径都必须调用 {@link invalidatePkgCache}：`runPnpm` 成功
   * （install / update / uninstall / 回滚 remove / 扩展包清理全走它）、符号链接安装/卸载、
   * 以及 `removeBundle`。判据是「盘上的 package.json 可能已经变了」，不是「缓存看起来脏了」。
   */
  private pkgCache = new Map<string, Record<string, unknown> | undefined>()

  /**
   * 清掉 {@link pkgCache}（包内容被改过之后必须调用）。
   *
   * 用**整表清空**而不是 `delete(name)`：改包内容的那几条路径（尤其是 `pnpm update`）
   * 可能连带重排 `node_modules` 里别的包（提升/去重、`file:` 符号链接重建），
   * 只删一个名字会留下同样失真的邻居；这张表通常几十到几百项，重建成本可忽略。
   */
  private invalidatePkgCache(): void {
    this.pkgCache.clear()
  }

  private readPackageJson(packageName: string): Record<string, unknown> | undefined {
    if (this.pkgCache.has(packageName)) return this.pkgCache.get(packageName)
    let pkg: Record<string, unknown> | undefined
    if (this.resolvePkgJson !== undefined) {
      try {
        pkg = JSON.parse(readFileSync(this.resolvePkgJson(`${packageName}/package.json`), 'utf8')) as Record<string, unknown>
      } catch {
        pkg = undefined
      }
    }
    this.pkgCache.set(packageName, pkg)
    return pkg
  }

  /** 包分类：cordis/dsh 运行时基元 vs 面向用户的功能插件（区域/功能面）。 */
  private kindOf(moduleName: string, hasUi: boolean): 'plugin' | 'runtime' {
    // corum 框架的基础能力插件（模型选择器等）：不可关闭，按运行时呈现（只读）。
    if (isCorePlugin(moduleName)) return 'runtime'
    // corum-desktop 自身及其 modules/connection 是壳运行时（非可插拔插件）。
    if (moduleName === 'corum-desktop' || moduleName.startsWith('corum-desktop/')) return 'runtime'
    // @corum/* 功能插件（ide-* / session-archive / ui-*-models/selection）。
    if (moduleName.startsWith('@corum/')) return 'plugin'
    // dsh-client-*/dsh-api-*/cordis-*/typert 等是运行时基元（模块加载/连接/
    // 主题/区域槽/RPC 注册机制），由壳拥有，非用户可插拔——即便有 client 半
    // 也算 runtime。session-log-export 是被桌面 session-archive 替换的旧下载面。
    if (/^(cordis|@deepseek-ai\/(dsh-client-|dsh-api-|dsh-cordis-|dsh-typert-|dsh-session-log-export))/.test(moduleName)) return 'runtime'
    // 其余 dsh host 工具/能力插件（dsh-tool-*/dsh-goal 等）：有 client 半的
    // 视为用户可感知的功能插件，无 client 半的纯 host 能力是运行时。
    return hasUi ? 'plugin' : 'runtime'
  }

  /** 来源判定：@deepseek-ai 官方 / @corum 本项目 / 其余第三方。 */
  private originOf(moduleName: string): PluginDetail['origin'] {
    if (moduleName.startsWith('@corum/') || moduleName.startsWith('corum-desktop')) return 'corum'
    if (moduleName.startsWith('@deepseek-ai/') || moduleName.startsWith('cordis')) return 'official'
    return 'third-party'
  }

  /** 发布者名（author/publisher/maintainers 第一个可用名）。 */
  private publisherOf(pkg: Record<string, unknown>): string | undefined {
    const name = (v: unknown): string | undefined =>
      typeof v === 'string' ? v
        : v !== null && typeof v === 'object' && typeof (v as { name?: unknown }).name === 'string'
          ? (v as { name: string }).name
          : undefined
    const author = name(pkg.author)
    if (author !== undefined) return author
    const publisher = name(pkg.publisher)
    if (publisher !== undefined) return publisher
    const maintainers = pkg.maintainers
    if (Array.isArray(maintainers)) {
      for (const m of maintainers) { const n = name(m); if (n !== undefined) return n }
    }
    return undefined
  }

  /** 仓库 URL（repository 可是 string 或 {url}）。 */
  private repositoryOf(pkg: Record<string, unknown>): string | undefined {
    const repo = pkg.repository
    if (typeof repo === 'string') return repo
    if (repo !== null && typeof repo === 'object' && typeof (repo as { url?: unknown }).url === 'string') {
      return (repo as { url: string }).url
    }
    return undefined
  }

  /** 禁用清单文件路径（$CORUM_HOME/plugins.disabled.json）。 */
  private disabledFile(): string {
    return join(resolveDesktopHome(), DISABLED_FILENAME)
  }

  /** 读取禁用清单（缺失/损坏视为空）。 */
  private readDisabled(): string[] {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.disabledFile(), 'utf8'))
      if (!Array.isArray(parsed)) return []
      return parsed.filter((id): id is string => typeof id === 'string')
    } catch {
      return []
    }
  }

  /** 增删一条禁用记录并落盘（不重复、不存在时移除是 no-op）。 */
  private persistDisabled(entryId: string, disabled: boolean): void {
    const ids = this.readDisabled()
    const at = ids.indexOf(entryId)
    if (disabled && at < 0) ids.push(entryId)
    if (!disabled && at >= 0) ids.splice(at, 1)
    const file = this.disabledFile()
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify(ids, null, 2)}\n`)
  }

  /**
   * 按**包名**清禁用记录（扩展包卸载时用——此时 entryId 可能是 ext: 前缀的，
   * 禁用清单存的是 Loader entry id，需按 Loader 里 name 匹配到 entryId 再清）。
   */
  private persistDisabledByPackageName(packageName: string, disabled: boolean): void {
    if (disabled) return // 只用于清除，不用于禁用
    const ids = this.readDisabled()
    // 找到该包对应的 Loader entry id（若已挂载），从禁用清单里移除。
    for (const entry of this.loader().entries()) {
      if (entry.options.name === packageName) {
        const at = ids.indexOf(entry.id)
        if (at >= 0) ids.splice(at, 1)
        break
      }
    }
    const file = this.disabledFile()
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify(ids, null, 2)}\n`)
  }

  /**
   * 设备级一次性安装事件 id（MK‑9）——`$CORUM_HOME/market-install-id`。
   *
   * 后端去重键是 `installId+name+version`（`install_event` 的部分唯一索引），所以这个 id
   * 必须是**设备级持久 UUID**而不是每次现生成的随机串：网络抖动导致的重试才能被去重，
   * 而不是各记一条。文件不存在就生成并落盘；读写失败一律降级为「现生成一个」——
   * 上报是 best‑effort，不能因为一个记账文件把安装拖下水。
   */
  private installEventId(): string {
    const file = join(resolveDesktopHome(), INSTALL_ID_FILENAME)
    try {
      const raw = readFileSync(file, 'utf8').trim()
      if (raw !== '') return raw
    } catch {
      // 不存在 / 读不到：下面生成。
    }
    const id = randomUUID()
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, `${id}\n`)
    } catch {
      // 写不进就算了：本次用一个一次性 id，下一轮会再生成（去重变弱，但不上报更糟）。
    }
    return id
  }

  /**
   * 把一个 install spec 折成 `{name, version?}`。
   *
   * 只处理 registry 形态：`name` / `name@1.2.3` / `@scope/name@1.2.3`（scoped 的名字本身
   * 带 `@`，所以按**最后一个** `@` 且位置 > 0 切）。范围（`@^1`）、tag（`@beta`）、
   * URL / 路径 / `file:` 一律返回 undefined —— 那些没有可信的「版本」可上报。
   */
  private parseRegistrySpec(spec: string): { name: string; version?: string } | undefined {
    if (/^(file:|git\+|https?:|\.{0,2}\/)/.test(spec)) return undefined
    const at = spec.lastIndexOf('@')
    const name = at > 0 ? spec.slice(0, at) : spec
    const version = at > 0 ? spec.slice(at + 1) : undefined
    if (name.trim() === '') return undefined
    // 版本只认「纯 semver 形态」：范围/标签/分支（`^1.0.0`、`beta`、`workspace:*`）不报。
    if (version !== undefined && !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) return undefined
    return { name, ...(version === undefined ? {} : { version }) }
  }

  /**
   * MK‑9：安装成功后 best‑effort 上报 `POST /market/install-events`。
   *
   * 三条纪律：
   * 1. **不 await**（调用方已返回安装成功；上报慢不该让 UI 等）；
   * 2. **全吞**（`catch` 里只 warn 一条 debug 日志，绝不冒成未捕获的 promise 拒绝，
   *    也绝不改安装结果）；
   * 3. **版本未知就不报**（拿不到纯 semver 时宁可少一条数据，不写编造的版本）。
   *
   * @param spec - 与交给 pnpm 的同一个 spec。
   */
  private reportInstallEvent(spec: string): void {
    const parsed = this.parseRegistrySpec(spec)
    // 版本可缺省：后端 schema 要求 `version` 非空，缺版本时退回 `0.0.0-unknown` 会污染统计，
    // 所以直接不报（只 warn），并留一条可诊断的日志。
    if (parsed?.version === undefined) {
      this.ctx.logger?.warn?.(`plugin-manager: 安装上报跳过（spec 里没有可信版本）：${spec}`)
      return
    }
    const body = JSON.stringify({
      installId: this.installEventId(),
      name: parsed.name,
      version: parsed.version,
      outcome: 'success',
    })
    void (async (): Promise<void> => {
      try {
        const response = await fetch(`${resolveMarketBaseUrl()}${MARKET_PATHS.installEvents}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body,
        })
        if (!response.ok) {
          this.ctx.logger?.warn?.(`plugin-manager: 安装上报返回 HTTP ${response.status}（不影响安装）`)
        }
      } catch (error) {
        // 后端不可达是**预期路径**（DT‑8⑥ / MK‑9②：安装仍必须成功）。
        this.ctx.logger?.debug?.('plugin-manager: 安装上报失败（已忽略）', error)
      }
    })()
  }

  /**
   * 在 profile 目录跑一次 pnpm 子命令（安装/更新/卸载共用），成功后对
   * dsh.profile.bundles 做 reconcile（声明 dsh.bundle 的依赖加入层栈）。
   * 参照 dsh apps/cli/src/plugin.ts 的 runPlugin + reconcilePlugins。
   */
  private async runPnpm(args: string[]): Promise<PluginManagerMutationResult> {
    const dir = this.profileDir()
    if (!existsSync(join(dir, 'package.json'))) {
      return { ok: false, restartRequired: false, log: `profile directory missing: ${dir}` }
    }
    // SEC‑9 第二层（保险）：把 `ignoreScripts: true` 补进 profile 的 pnpm-workspace.yaml。
    // 参数层已经挡住了本模块的每一次调用，这一层覆盖「不经本模块也在该目录装包」的路径
    // （手工 pnpm / 第三方脚本 / 未来的批量安装）。幂等：已经有这个键就一个字都不动。
    ensureProfileIgnoreScripts(dir)
    // 年龄策略白名单的**重复包名**收敛（pnpm 11.7.0 的实现缺陷：同名两条 ⇒ 豁免失效 ⇒
    // 任何 remove/update 在校验阶段硬错，用户看到的是「装了卸不掉」但报错讲的是发布时间）。
    // 幂等、只重写那一个列表块，见 {@link dedupeMinimumReleaseAgeExclude}。
    if (dedupeMinimumReleaseAgeExclude(dir)) {
      this.ctx.logger?.debug?.(
        'plugin-manager: 已收敛 pnpm-workspace.yaml 的 minimumReleaseAgeExclude 重复包名',
      )
    }
    const beforeDeps = new Set(Object.keys(this.readProfileDeps(dir)))
    const ran = await this.spawnPnpm(dir, args)
    if (!ran.ok) return { ok: false, restartRequired: false, log: ran.log }
    this.reconcilePlugins(dir, beforeDeps)
    // **唯一的集中失效点**：install / update / uninstall / 拒装回滚 remove / 扩展包 broken
    // 依赖清理全部经由这里 → 盘上的 package.json 可能已经换了版本目录（或整个没了），
    // 旧的读结果立刻作废（详见 {@link readPackageJson} 与 {@link invalidatePkgCache}）。
    this.invalidatePkgCache()
    return { ok: true, restartRequired: true }
  }

  /** 读 profile manifest 的 dependencies 键集（reconcile 的 before 快照）。 */
  private readProfileDeps(profileDir: string): Record<string, string> {
    try {
      const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as Record<string, unknown>
      const deps = manifest.dependencies
      return deps !== null && typeof deps === 'object' ? deps as Record<string, string> : {}
    } catch {
      return {}
    }
  }

  /**
   * 当前 profile 目录：`$CORUM_HOME/profiles/<CORUM_DESKTOP_PROFILE|web>`。
   *
   * **单一来源**：`runPnpm` / `rejectUnloadableBundle` / `install` 的本地目录支都必须用它。
   * 谁另写一份（尤其硬编码 `'web'`），在 `CORUM_DESKTOP_PROFILE` 换 profile 时就会把
   * reconcile 的结果写进**另一个** manifest —— 且不报错，表现为「装成功了但重启不加载」。
   */
  private profileDir(): string {
    return join(resolveDesktopHome(), PROFILES_DIR, process.env.CORUM_DESKTOP_PROFILE ?? 'web')
  }

  /**
   * 该包在 profile 的 `node_modules` 里是不是**符号链接**（= 本地目录安装的形态）。
   *
   * 只认盘上形态（`lstatSync().isSymbolicLink()`），不看 manifest 里写的 `link:`：manifest
   * 是用户/别的工具都能改的记录，盘上那条链接才决定了谁是「本模块建的」（D2 判据）。
   */
  private isLinkedPlugin(profileDir: string, packageName: string): boolean {
    try {
      return lstatSync(join(profileDir, 'node_modules', packageName)).isSymbolicLink()
    } catch {
      return false
    }
  }

  /**
   * 拆掉一个**符号链接形态**的包：链接 + profile `dependencies` 条目 + `dsh.profile.bundles`。
   *
   * 三条纪律：
   *  1. **不走 pnpm**：这条链接是本模块建的，pnpm 没登记过它（D2 的机制），`pnpm remove`
   *     会更新 manifest/lock 却把链接留在盘上；而且它会重算整个 `node_modules`，可能
   *     连带重排别的 `link:`。
   *  2. **不动源目录**：`linkUninstallLocalPlugin` 只删指过去的那条链接，包目录归
   *     扩展包/用户所有（删了就是删用户源码）。
   *  3. 与 pnpm 支**同口径**地清记账：删依赖条目 → `reconcilePlugins`（依赖没了 ⇒ 该包
   *     从 bundles 摘掉，见那里 `wasDependency` 分支）→ 清包缓存。
   */
  private unlinkLinkedPlugin(profileDir: string, packageName: string) {
    const beforeDeps = new Set(Object.keys(this.readProfileDeps(profileDir)))
    // 链接路径也必须来自**调用方给的 profileDir**（= `profileDir()`），不能在这里重算：
    // 重算就得再选一次 profile，那是这份路径第二次落地（硬编码 `web` 的那个坑）。
    const unlinked = linkUninstallLocalPlugin({ profileDir, packageName })
    this.forgetProfileDependency(profileDir, packageName)
    this.reconcilePlugins(profileDir, beforeDeps)
    this.invalidatePkgCache()
    return unlinked
  }

  /**
   * 删掉 profile `dependencies` 里的一个包键（**只删这个键**，别的字段一字不动）。
   *
   * 与 `plugin-link-install` 的 `recordLinkDependency` 配对：那是这种依赖唯一的写入点，
   * 这里是唯一的删除点。pnpm 不会替我们删它 —— 它只管自己装过的那部分，`link:` 那行
   * 是 `file:` 安装路径直接写进去的。
   */
  private forgetProfileDependency(profileDir: string, packageName: string): void {
    const manifestPath = join(profileDir, 'package.json')
    let manifest: Record<string, unknown>
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    } catch {
      return
    }
    const deps = manifest.dependencies
    if (deps === null || typeof deps !== 'object') return
    const record = deps as Record<string, string>
    if (!Object.hasOwn(record, packageName)) return
    delete record[packageName]
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  }

  /** 一个依赖是否声明 dsh.bundle（= 是 profile 层插件），解析锚为 profile 目录。 */
  private exportsPatch(packageName: string, profileDir: string): boolean {
    try {
      const require = createRequire(join(profileDir, 'package.json'))
      const pkgPath = require.resolve(`${packageName}/package.json`)
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>
      const dsh = pkg.dsh
      return dsh !== null && typeof dsh === 'object'
        && (dsh as Record<string, unknown>).bundle !== undefined
    } catch {
      return false
    }
  }

  /**
   * 装了也**永远不会被加载**的形态：`corum.plugin.kind === 'bundle'` 却没有可装载的
   * `dsh.bundle.patch`（缺陷 B，2026-11-28 修）。
   *
   * ## 为什么这必须由安装器判
   *
   * 装载通道只认 `dsh.profile.bundles`：boot 的 `precheckProfileBundles()`
   * （`profile-precheck.ts`）**只遍历这个数组**——不在数组里的包连「被跳过」的资格都没有
   * （不进 `skipped[]`，启动页零提示）；而数组由 `reconcilePlugins()` 维护，它的准入判据
   * {@link exportsPatch} 又**只看 `dsh.bundle` 键是否存在**。
   *
   * `corum.plugin.kind = "bundle"` 只是一张「声明卡」，与 `dsh.bundle.patch` 之间此前
   * 没有任何一处强制配对。于是这种包：`pnpm add` 成功 → 进 profile 的 `dependencies` →
   * reconcile 视而不见 → 不进 `bundles` ⇒ **永远不加载，且插件列表/启动页都没有诊断**
   * （用户看到的是「装成功了，但插件不见了」）。
   *
   * 权威拦截在门禁（`scripts/verify-plugin-spec.mjs` 的 `C.1-BUNDLE-NEEDS-PATCH` /
   * `C.1-BUNDLE-PATCH-MISSING`，作者本地预检与服务端上传拒收同源）；这里兜的是
   * **已上架的存量包**与绕过门禁的安装源（换 registry / 私有源 / 手工 tar）。
   *
   * 判据与门禁同口径：`patch` 是非空字符串或非空的非空字符串数组，且那些文件**真的在包里**。
   *
   * @returns 命中即返回给用户看的说明；`undefined` = 这个包可以装载。
   */
  private unloadableBundleReason(packageName: string, profileDir: string): string | undefined {
    let packageDir: string
    let pkg: Record<string, unknown>
    try {
      const require = createRequire(join(profileDir, 'package.json'))
      const pkgPath = require.resolve(`${packageName}/package.json`)
      packageDir = dirname(pkgPath)
      pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>
    } catch {
      // 解析不到（没装上 / exports 没给 package.json）⇒ 与 exportsPatch 同口径：不在这里判。
      return undefined
    }
    const kind = (pkg.corum as { plugin?: { kind?: unknown } } | undefined)?.plugin?.kind
    if (kind !== 'bundle') return undefined
    const rawPatch = (pkg.dsh as { bundle?: { patch?: unknown } } | undefined)?.bundle?.patch
    const declared = typeof rawPatch === 'string'
      ? [rawPatch]
      : Array.isArray(rawPatch) ? rawPatch : []
    const patchFiles = declared.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
    const loadable = patchFiles.length > 0
      && patchFiles.every((file) => !file.includes('..') && !file.startsWith('/') && existsSync(join(packageDir, file)))
    if (loadable) return undefined
    return patchFiles.length === 0
      ? '该包声明 corum.plugin.kind=bundle，但 package.json 里没有 dsh.bundle.patch，宿主无法装载它'
      : `该包声明 corum.plugin.kind=bundle，但 dsh.bundle.patch 声明的 ${patchFiles.join(' / ')} 不在包里，宿主无法装载它`
  }

  /**
   * 装了**永远进不了 composition**（幽灵安装）的形态：`corum.plugin.kind === 'bundle'`、
   * `dsh.bundle.patch` 也在包里，但 patch 里**一条 `insert:` 行都没有**。
   *
   * ## 为什么会这样（2026-11-28 staging 实测，证据
   * `docs/user-management/server/EVIDENCE/bundle-patch-privilege.md`）
   *
   * 宿主的 patch 语义（官方 `applyEntryPatches`）只认两种行：
   *   · `insert:` ⇒ 新增组件树行（不带 id 时追加到树根）；
   *   · `id` + `disabled`/`config`/`name` ⇒ **只改已存在**的行，**匹配不到就丢弃**。
   *
   * 只写 `- id: X / disabled: false` 的包：装了、进 `dependencies` 与 `dsh.profile.bundles`，
   * 但组合里多不出一行 ⇒ `__DSH_BOOT__.entries` 不变（实测 78→78）。而「已装」页读的是
   * **loader 条目** ⇒ 查无此包、**连「卸载」按钮都没有**：用户既不能用也卸不掉。
   *
   * 更糟的是同一形态还带**越权面**：id 定向覆盖行是有效的，第三方的包可以写
   * `- id: <宿主行 id> / disabled: true` 直接关掉宿主功能（实测一条行禁掉 `corum-ui-account`
   * ⇒ IDE 壳 17 个组件 pending、主界面 `Failed to load plugins`）。
   *
   * 权威拦截在门禁（`scripts/verify-plugin-spec.mjs` 的 `C.1-BUNDLE-PATCH-NO-INSERT` +
   * `C.1-BUNDLE-PATCH-OVERRIDE-DENIED`）；这里兜的是**已上架的存量包**与绕过门禁的安装源。
   *
   * 判据用真正的 `loadOverlayPatches()` 解析（与宿主组合同一份语义）。解析失败 ⇒ 不在这里判
   * （那是 `bad-patch`，预检会把它记进 `skipped[]`；这里再判一次只会给出错误的原因）。
   *
   * @returns 命中即返回给用户看的说明；`undefined` = patch 里确有 insert 行。
   */
  private patchWithoutInsertReason(packageName: string, profileDir: string): string | undefined {
    let packageDir: string
    let pkg: Record<string, unknown>
    try {
      const require = createRequire(join(profileDir, 'package.json'))
      const pkgPath = require.resolve(`${packageName}/package.json`)
      packageDir = dirname(pkgPath)
      pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>
    } catch {
      // 解析不到 ⇒ 与本模块其它判据同口径：不在这里判。
      return undefined
    }
    const kind = (pkg.corum as { plugin?: { kind?: unknown } } | undefined)?.plugin?.kind
    if (kind !== 'bundle') return undefined
    const rawPatch = (pkg.dsh as { bundle?: { patch?: unknown } } | undefined)?.bundle?.patch
    const declared = typeof rawPatch === 'string' ? [rawPatch] : Array.isArray(rawPatch) ? rawPatch : []
    const patchFiles = declared.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
    // 没声明 patch / 声明的文件不在包里 ⇒ 那是缺陷 B 的判据面（{@link unloadableBundleReason}
    // 已经先报过了）。这里再报一次只会给出错误的原因（「没有 insert」而不是「没有 patch」）。
    if (patchFiles.length === 0) return undefined
    let insertRows = 0
    let overrideRows = 0
    let readableFiles = 0
    for (const file of patchFiles) {
      if (file.includes('..') || file.startsWith('/')) continue
      const abs = join(packageDir, file)
      if (!existsSync(abs)) continue
      let patches: ReadonlyArray<{ insert?: readonly unknown[]; id?: unknown }>
      try {
        patches = loadOverlayPatches('corum-desktop', abs) as ReadonlyArray<{ insert?: readonly unknown[]; id?: unknown }>
      } catch {
        // 解析不了不是「没有 insert」，是「坏 patch」⇒ 交给预检的 bad-patch。
        return undefined
      }
      readableFiles += 1
      for (const patch of patches) {
        if (Array.isArray(patch.insert)) insertRows += patch.insert.length
        // 非 insert 的行是 **id 定向覆盖**（`- id: <宿主 row>` [+ disabled/config]）。
        else if (patch.id !== undefined) overrideRows += 1
      }
    }
    if (readableFiles === 0) return undefined
    // **覆盖行越权**（2026-11-28 实机坐实）：composition 顺序是
    // `[bundlePatches, profile.patches, homePatches, overlayRows, …]`，第三方安装的 bundle
    // 追加在 `bundles[]` 末尾 ⇒ 它的 patch 是 bundle 层里**最后应用**的一份，**高于**宿主行定义。
    // 实测：一条 `- id: corum-ui-account` + `disabled: true` 就让 entries 78→77、
    // 17 个壳层组件 pending、主界面「Failed to load plugins」。
    // 所以安装器必须**不依赖门禁**地拒掉：门禁只拦新上传，存量/直接安装仍是入口。
    // 判据面只覆盖「第三方」——`@deepseek-ai/*` 与仓内包不走这条（它们由 cordis.patch.yml 挂载）。
    if (overrideRows > 0 && !packageName.startsWith('@deepseek-ai/') && !packageName.startsWith('@corum/')) {
      return `该包的 patch 里有 ${overrideRows} 条 id 定向覆盖行（不是 insert）：第三方的 patch`
        + '在组合顺序里**高于**宿主行定义 ⇒ 它可以禁掉或改掉宿主自己的插件'
        + '（实测一条 `- id: corum-ui-account, disabled: true` 就能让主界面直接 Failed to load plugins）'
        + '；第三方插件只允许 insert 行'
        // 覆盖行-only 的包同时也有幽灵问题：作者要一次看到两件事，否则删完覆盖行还是装不上。
        + (insertRows === 0 ? '；而且它没有任何 insert 行 —— 即使删掉覆盖行也仍然进不了 composition（装不上、卸不掉）' : '')
    }
    if (insertRows > 0) return undefined
    return '该包的 patch 里没有任何 insert 行（只有 id 定向 override，匹配不到即丢弃）'
      + '——装了也永远不会进 composition：插件列表里看不到它，也没有可点的「卸载」'
  }

  /**
   * 装了会**把整个应用弄坏**的形态：有 client 半，但 `./client` 产物不是宿主可装载的
   * 模块形态（缺陷 C，2026-11-28 修）。
   *
   * ## 为什么这条比缺陷 B 更急、必须由安装器兜
   *
   * renderer 侧的装载器只认 `window.__ModuleLoader__.load({ id, factory })` 形态。写坏的
   * client 半（裸 ESM 的顶层 `export` / IIFE / CJS）在浏览器里是**语法级**不可装载：
   * `Uncaught SyntaxError: Unexpected token 'export'` ⇒ 该 entry 永不 active ⇒ 官方
   * `boot-client.ts` 的 `assertEntriesActive` 是**全有或全无**（任一 entry 未 active 就抛）
   * ⇒ **整个主界面加载超时、应用打不开**。用户侧没有恢复路径（插件中心也进不去）。
   *
   * 权威拦截在门禁（`scripts/verify-plugin-spec.mjs` 的 `C.2-CLIENT-NOT-MODULE-LOADER`，
   * 作者本地预检与服务端上传拒收同源）；这里兜的是**已上架的存量包**与绕过门禁的安装源
   * （换 registry / 私有源 / 手工 tar）——与 {@link unloadableBundleReason} 同一分工。
   *
   * 判据是**门禁那条的第二份实现**（那边是 .mjs、本包是 TS，不能 import 脚本；与
   * `bundlePatchPaths` ↔ `unloadableBundleReason` 同一纪律）：产物里必须出现
   * `__ModuleLoader__.load(` 调用。
   * 产物**不在包里**时不判（那是「没构建」/ `files` 没带 lib，门禁侧同样只 warn）。
   *
   * @returns 命中即返回给用户看的说明；`undefined` = 这个包的 client 半不构成砖机风险。
   */
  private unhostableClientReason(packageName: string, profileDir: string): string | undefined {
    let packageDir: string
    let pkg: Record<string, unknown>
    try {
      const require = createRequire(join(profileDir, 'package.json'))
      const pkgPath = require.resolve(`${packageName}/package.json`)
      packageDir = dirname(pkgPath)
      pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>
    } catch {
      // 解析不到 ⇒ 与本模块其它判据同口径：不在这里判（不是「形态错」）。
      return undefined
    }
    if ((pkg.dsh as { client?: unknown } | undefined)?.client === undefined) return undefined
    const exportsField = pkg.exports as Record<string, unknown> | undefined
    const rawTarget = exportsField?.['./client']
    const target = typeof rawTarget === 'string'
      ? rawTarget
      : (rawTarget as { default?: unknown } | undefined)?.default
    if (typeof target !== 'string' || target === '') return undefined
    const clientFile = join(packageDir, target.replace(/^\.\//, ''))
    if (!existsSync(clientFile)) return undefined
    let source: string
    try {
      source = readFileSync(clientFile, 'utf8')
    } catch {
      // 读不出来不是「形态错」（权限/编码）⇒ 交给运行期报错，不误拒。
      return undefined
    }
    if (/__ModuleLoader__\s*\.\s*load\s*\(/.test(source)) return undefined
    return `该插件的 client 半不是宿主可加载的形态（${target} 里没有 window.__ModuleLoader__.load({ id, factory }) 调用），装上会导致应用无法启动`
  }

  /**
   * 三条拒装判据（互斥取第一条命中）+ 对应的修法提示。
   *
   * **唯一实现**：registry 支（{@link rejectUnloadableBundle}）与本地目录支（`install` 的
   * `file:` 分支）共用。D3 就是这么漏出来的 —— 判据只写在 pnpm 支里，本地目录支完全跳过，
   * 于是「声明 `kind=bundle` 却没有 `dsh.bundle.patch`」的本地目录被当成安装成功。
   *
   * 顺序有语义：先说「装了也白装」（缺陷 B），再说「装了是幽灵安装」（patch 无 insert），
   * 最后说「装了会砖」（缺陷 C）。
   *
   * @returns 命中时 `reason`（给用户看的现象）+ `advice`（给作者的修法）；未命中 undefined。
   */
  private bundleRejection(
    packageName: string,
    profileDir: string,
  ): { reason: string; advice: string } | undefined {
    const bundleReason = this.unloadableBundleReason(packageName, profileDir)
    const ghostReason = bundleReason === undefined
      ? this.patchWithoutInsertReason(packageName, profileDir)
      : undefined
    const clientReason = bundleReason === undefined && ghostReason === undefined
      ? this.unhostableClientReason(packageName, profileDir)
      : undefined
    const reason = bundleReason ?? ghostReason ?? clientReason
    if (reason === undefined) return undefined
    // 修法提示按命中的判据给（三条判据要改的是完全不同的东西，给错提示等于没提示）。
    let advice: string
    // 幽灵安装这条判据有两种形态，改法完全不同（补挂载行 vs 删覆盖行），提示必须分开给。
    // 用消息内容判别而不是再加一个返回值：两者的唯一分叉就在这里，改判据时这段必然一起改。
    if (ghostReason !== undefined && ghostReason.includes('覆盖行')) {
      advice = '请作者删掉这些 id 定向覆盖行，只保留挂载用的 `- insert:` 行后重新发布'
        + '（第三方插件不能改宿主的行：它在组合顺序里高于宿主定义，能禁掉/改掉宿主自己的插件）。'
    } else if (ghostReason !== undefined) {
      advice = '请作者在 patch 里补一条挂载行（`- insert:` + `    - id: <插件 id>` + `      name: \'<包名>\'`；'
        + '不带 id 的 insert 追加到组件树根，不需要知道宿主任何 row id）后重新发布。'
    } else if (clientReason !== undefined) {
      advice = '请作者把 client 半构建成宿主形态（window.__ModuleLoader__.load({ id: "<包名>", factory: (require) => { … } })）后重新发布。'
    } else {
      advice = '请作者在 package.json 里补 dsh.bundle.patch（并把 patch 文件放进 files）后重新发布。'
    }
    return { reason, advice }
  }

  /**
   * install/update 的 registry 支：装后发现「永不加载」（缺陷 B）／「装了也是幽灵安装」
   * （patch 无 insert，2026-11-28）／「装上砖掉应用」（缺陷 C）⇒ 返回失败结果
   * （install 另做 best-effort 回滚）。
   *
   * 判据本体在 {@link bundleRejection}（与本地目录支共用）。本地目录支的回滚是**删链接**
   * 而不是这里的 `pnpm remove`（见 `install` 与 {@link unlinkLinkedPlugin}）。
   */
  private async rejectUnloadableBundle(
    spec: string,
    options: { rollback: boolean },
  ): Promise<PluginManagerMutationResult | undefined> {
    const parsed = this.parseRegistrySpec(spec)
    if (parsed === undefined) return undefined
    const hit = this.bundleRejection(parsed.name, this.profileDir())
    if (hit === undefined) return undefined
    if (options.rollback) {
      // 回滚失败不改结论：用户要的是「为什么装不上」，而不是把半装状态留在盘上。
      const removed = await this.runPnpm(['remove', parsed.name])
      if (!removed.ok) {
        this.ctx.logger?.warn?.(`plugin-manager: 拒装回滚 ${parsed.name} 失败：${removed.log ?? '（无输出）'}`)
      }
    }
    return {
      ok: false,
      restartRequired: false,
      log: `${hit.reason}。${options.rollback ? '已回滚本次安装。' : ''}${hit.advice}`,
    }
  }

  /**
   * reconcile dsh.profile.bundles：pnpm 已写真安装名，声明 dsh.bundle 的依赖
   * 加入层栈（依赖序追加）；不再声明/已移除的依赖离开层栈。模板自带 bundle
   * （非依赖）从不动。逐行参照 dsh apps/cli plugin.ts 的 reconcilePlugins。
   */
  private reconcilePlugins(profileDir: string, beforeDeps: ReadonlySet<string>): void {
    const manifestPath = join(profileDir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      dependencies?: Record<string, string>
      dsh?: { profile?: { bundles?: string[] } } & Record<string, unknown>
    } & Record<string, unknown>
    const dependencies = Object.keys(manifest.dependencies ?? {})
    const dsh = (manifest.dsh ?? {}) as { profile?: { bundles?: string[] } } & Record<string, unknown>
    const profile = (dsh.profile ?? {}) as { bundles?: string[] } & Record<string, unknown>
    const bundles = profile.bundles ?? []
    let changed = false
    for (const packageName of dependencies) {
      if (this.exportsPatch(packageName, profileDir) && !bundles.includes(packageName)) {
        bundles.push(packageName)
        changed = true
      }
    }
    const dependencySet = new Set(dependencies)
    for (const packageName of [...bundles]) {
      const wasDependency = beforeDeps.has(packageName) || dependencySet.has(packageName)
      const stillBundle = dependencySet.has(packageName) && this.exportsPatch(packageName, profileDir)
      if (wasDependency && !stillBundle) {
        bundles.splice(bundles.indexOf(packageName), 1)
        changed = true
      }
    }
    if (!changed) return
    manifest.dsh = { ...dsh, profile: { ...profile, bundles } }
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  }

  /**
   * 异步跑 pnpm，收集输出（stdio 不能 inherit——bridge 的 stdout 是 JSON 协议线）。
   *
   * ## 为什么需要补 PATH（2026-10-29 实测阻塞）
   *
   * macOS 从 Finder / Dock 启动的应用**不读 shell 配置**（`.zshrc` / `.zprofile`），
   * 宿主进程拿到的是系统最小 PATH：
   *
   *     /usr/bin:/bin:/usr/sbin:/sbin
   *
   * 而 pnpm 装在 `/opt/homebrew/bin`（Apple Silicon Homebrew）或 `/usr/local/bin`
   * （Intel Homebrew / 官方安装脚本）—— 都不在里面。于是用户点「导入本地扩展包」时：
   *
   *     corum-extension-pack: 插件 "corum-test-suite" 安装失败：
   *     pnpm not found on PATH — install pnpm to manage profile plugins
   *
   * 用户明明装了 pnpm（终端里 `pnpm -v` 正常），只是 GUI 进程看不见。
   *
   * ⚠️ **只找到 pnpm 的绝对路径还不够**：pnpm 是 `#!/usr/bin/env node` 脚本，
   * 它自己还要在 PATH 里找 `node`。所以必须把「pnpm 所在目录」补进 PATH，
   * 而不是只拼一个绝对路径去 spawn（那样会报 `env: node: No such file or directory`）。
   *
   * ## 三平台口径
   *
   *  - **darwin**：Homebrew（arm64 `/opt/homebrew/bin`、x64 `/usr/local/bin`）、
   *    官方安装脚本（`~/.local/share/pnpm`、`~/Library/pnpm`）
   *  - **linux**：`/usr/local/bin`、`~/.local/share/pnpm`、`~/.pnpm`
   *  - **win32**：`%LOCALAPPDATA%\pnpm`、`%APPDATA%\npm`（pnpm.cmd shim 在那里）；
   *    且靠 `shell: true` 解析 `.cmd`，PATH 由同一个 env 传入
   *
   * 补完 PATH 后仍 spawn 裸名 `pnpm`（不是绝对路径）—— 这样 Windows 的 `.cmd`
   * shim 解析、以及用户自己 PATH 上的更高优先级版本都仍然生效。
   */
  private spawnPnpm(cwd: string, args: string[]): Promise<{ ok: boolean; log: string }> {
    return new Promise((resolvePromise) => {
      // SEC‑9 参数层（权威）：**每一次** pnpm 调用都前置注入忽略 lifecycle 脚本的配置，
      // 且用三条子命令都认的 `--config.*` 透传形态（裸 `--ignore-scripts` 会被
      // `pnpm remove` 判成未知选项，见 {@link IGNORE_SCRIPTS_FLAG}）。
      //
      // 注入点在 args 数组里（不碰 env、不碰 shell、不碰 cwd），因此：
      //  · win32 的 `shell: true` + `.cmd` shim 解析不受影响（仍是裸名 + 一个开关字符串）；
      //  · `pnpmEnv()` 的 PATH 补全不受影响（GUI 最小 PATH 下仍能找到 pnpm/node）。
      // 三条调用路径（add / remove / update）共用本函数 ⇒ 一处注入全覆盖。
      const baseArgs = args.includes(IGNORE_SCRIPTS_FLAG) ? [...args] : [IGNORE_SCRIPTS_FLAG, ...args]
      // 市场源（按需）：`add` 在调用点已带裸 `--registry`；`remove`/`update` 只有在
      // profile 里**真有本源 registry 依赖**时才追加 `--config.registry`（见
      // {@link mutationRegistryFlags}）。判据纯函数在下方，注入点仍然只有这一处。
      const spawnArgs = [...baseArgs, ...mutationRegistryFlags(args, this.readProfileDeps(cwd))]
      // Windows resolves pnpm through its .cmd shim, which spawn() refuses
      // without a shell since the CVE-2024-27980 hardening. windowsHide 让
      // cmd 中转也不闪黑框（stdio 已管道化，不需要控制台）。
      const child = spawn('pnpm', spawnArgs, {
        cwd,
        shell: process.platform === 'win32',
        windowsHide: true,
        // `CORUM_HOST_MAP` 内测覆盖：pnpm 是**独立进程**（tarball 下载在它里面出网），
        // host 进程的 `dns.lookup` 覆盖管不到它 ⇒ 这里把同一条映射以
        // `NODE_OPTIONS=--require <shim>` 注入**只这一个 spawn**（见 host-map.ts 的
        // `childResolverEnv`）。未设置该 env 时原样返回 `pnpmEnv()`，行为零变化。
        env: childResolverEnv(pnpmEnv()),
      })
      let log = ''
      child.stdout.on('data', (chunk: Buffer) => { log += chunk.toString() })
      child.stderr.on('data', (chunk: Buffer) => { log += chunk.toString() })
      child.on('error', (error) => {
        const code = (error as NodeJS.ErrnoException).code
        resolvePromise({
          ok: false,
          log: code === 'ENOENT'
            // 把实际试过的目录写进错误里 —— 否则用户无法判断「该往哪装」。
            ? `pnpm not found on PATH — install pnpm to manage profile plugins`
              + `（已尝试 PATH：${(pnpmEnv().PATH ?? '').split(delimiter).join(' / ')}）`
            : String(error),
        })
      })
      child.on('close', (status) => {
        resolvePromise({ ok: status === 0, log: log.slice(-4000) })
      })
    })
  }
}

/**
 * pnpm 可能所在的目录（按平台），以及把它们补进 PATH 后的环境变量。
 *
 * 抽成模块级函数是为了**可单测**：`spawnPnpm` 本身要真起进程，没法断言
 * 「PATH 被正确补齐」这件事；而这个函数是纯函数（只读 env + os.homedir）。
 *
 * @returns 补齐 PATH 后的 env（不修改 `process.env`——那是跨模块共享状态，红线 1）
 */
export function pnpmEnv(platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const home = homedir()
  const candidates: string[] = []
  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA
    const appData = process.env.APPDATA
    if (localAppData !== undefined && localAppData !== '') candidates.push(join(localAppData, 'pnpm'))
    if (appData !== undefined && appData !== '') candidates.push(join(appData, 'npm'))
  } else {
    if (platform === 'darwin') {
      candidates.push('/opt/homebrew/bin')   // Apple Silicon Homebrew
      candidates.push('/usr/local/bin')      // Intel Homebrew / 官方脚本
      candidates.push(join(home, 'Library', 'pnpm'))
    } else {
      candidates.push('/usr/local/bin')
      candidates.push('/usr/bin')
    }
    candidates.push(join(home, '.local', 'share', 'pnpm'))
    candidates.push(join(home, '.pnpm'))
  }

  const current = process.env.PATH ?? ''
  /**
   * 去重同时**保留首次出现的顺序**（用户自己 PATH 上的版本仍然优先）。
   *
   * 为什么原 PATH 也要去重：CI 的 PATH 本身就带重复项（实测 Windows runner 上
   * 77 个唯一条目却有 78 项），若只对新加的目录判重，结果里仍有重复。
   * 对子进程来说重复项无害，但「幂等/无重复」是本函数的对外契约，测试也钉住了它
   * —— 契约要么实现、要么改掉，不能一边声称无重复一边留着。
   */
  const parts: string[] = []
  const seen = new Set<string>()
  for (const part of current.split(delimiter)) {
    if (part === '') continue
    if (seen.has(part)) continue
    seen.add(part)
    parts.push(part)
  }
  // 只追加**已存在且尚未在 PATH 里**的目录（补上 GUI 场景缺的那些）。
  for (const dir of candidates) {
    if (seen.has(dir)) continue
    if (!existsSync(dir)) continue
    seen.add(dir)
    parts.push(dir)
  }
  return { ...process.env, PATH: parts.join(delimiter) }
}

/**
 * SEC‑9 第二层（保险）：确保 profile 的 `pnpm-workspace.yaml` 带 `ignoreScripts: true`。
 *
 * ## 为什么是 `pnpm-workspace.yaml` 而不是 `.npmrc`（SP‑1 裁决，实测过）
 *
 * pnpm 11 起配置从 `.npmrc` / `package.json` 的 `pnpm` 字段迁到 `pnpm-workspace.yaml`。
 * 同一个 `ignore-scripts=true` 写进项目 `.npmrc` 实测是**空操作**（`pnpm config get
 * ignore-scripts` → `undefined`，脚本照跑）；写成 yaml 的 `ignoreScripts: true` 后
 * `config get` → `true`，且在**已显式授权执行**（`--config.dangerously-allow-all-builds=true`）
 * 时仍然拦得住、且**不改退出码**（`step0-sp1.md` §3.3 的 Z3/Z4）。
 *
 * ## 为什么用文本追加而不是 yaml 解析/重写
 *
 * 这个文件是**双写方**：pnpm 自己也会往它写 `minimumReleaseAgeExclude`（SP‑3 §4.3）。
 * 我们只做「没有这个键就追加一行」的最小编辑，其余字节一概不动 —— 任何 yaml 反序列化
 * + 重写都会顺手改格式/丢注释/丢掉 pnpm 自己刚写的键。
 *
 * ## 幂等与容错
 *
 * - 已含 `ignoreScripts` 键 ⇒ 不写、返回 `false`；
 * - 目录/文件不存在 ⇒ 不创建（profile 由 dsh profile init 负责；本函数只管补一个键），
 *   返回 `false`。缺 yaml 时参数层仍然挡住了本模块的全部 pnpm 调用；
 * - 写入失败（只读盘等）⇒ 吞掉异常返回 `false`。**安全层不能用「失败就抛」的方式
 *   让正常安装炸掉**，参数层已独立成立（两法各自单独有效，SP‑1 §4）。
 *
 * @param profileDir - profile 目录绝对路径。
 * @returns 是否真的写了文件（true = 本次补上了这个键）。
 */
export function ensureProfileIgnoreScripts(profileDir: string): boolean {
  const file = join(profileDir, 'pnpm-workspace.yaml')
  let text: string
  try {
    if (!existsSync(file)) return false
    text = readFileSync(file, 'utf8')
  } catch {
    return false
  }
  // 顶层键匹配（行首无缩进）。`^` + `m` 让它不误判嵌套在别处的同名键。
  if (/^ignoreScripts\s*:/m.test(text)) return false
  const head = text.endsWith('\n') || text === '' ? text : `${text}\n`
  const appended = `${head}\n# SEC-9（F-1）：第三方包的 lifecycle 脚本在客户端一律不执行。\n`
    + `# 参数层已由 plugin-manager 的 spawnPnpm 注入；这一层覆盖「不经宿主也在本目录装包」的路径。\n`
    + 'ignoreScripts: true\n'
  try {
    writeFileSync(file, appended)
    return true
  } catch {
    return false
  }
}

/**
 * 把 profile 的 `minimumReleaseAgeExclude` 收敛成「**每个包名一条**」（实测缺陷的修复）。
 *
 * ## 为什么需要这一步（2026-11 真机实测，pnpm 11.7.0）
 *
 * pnpm 的年龄策略（`minimumReleaseAge`）在**锁文件校验**阶段会逐条检查 lockfile 里的包，
 * `minimumReleaseAgeExclude` 是它自己的白名单。但这个白名单的实现有缺陷：**同一个包名
 * 出现两条**（例如 `corum-market-probe@1.0.0` 和 `corum-market-probe@1.0.1`）时，判定
 * 退化成「只有其中一条生效」，于是**已在白名单里的版本仍被判违规**：
 *
 * ```
 * # 只保留一条 ⇒ 通过
 * minimumReleaseAgeExclude: [corum-market-probe@1.0.1]                       → ✓ Done
 * # 同一包名两条 ⇒ 违规（其余 7 条白名单条目与此无关）
 * minimumReleaseAgeExclude: [corum-market-probe@1.0.0, corum-market-probe@1.0.1]
 *   → [ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] corum-market-probe@1.0.1
 *      was published at … within the minimumReleaseAge cutoff
 * ```
 *
 * 这个状态是 pnpm **自己写出来的**（每次安装它都会「Added N entries to
 * minimumReleaseAgeExclude」，升级过的包就留下两条），后果是**装完插件卸不掉**：
 * 任何一次 `remove`/`update` 都会在校验阶段失败，用户看到的是与卸载毫无关系的
 * 年龄策略报错。所以宿主在跑 pnpm 前把这份白名单收敛一次 —— 语义不变（该包该版本
 * 仍被豁免），只是让 pnpm 的判定能落地。
 *
 * ## 保留哪一条
 *
 * 优先保留**锁文件里确实解析到的那个版本**（那正是校验阶段要检查的条目）；锁文件里
 * 没有该名字（或读不到）时保留版本号最大的那条。两条都不如原来时退回「保留第一条」
 * —— 宁可什么都不改，也不把用户的意图改错。
 *
 * ## 编辑纪律
 *
 * 与 {@link ensureProfileIgnoreScripts} 同一套：**只重写这一个列表块**（缩进/引号沿用
 * 首条的形态），其余字节（注释、`ignoreScripts`、`nodeLinker`…）一概不动 —— 这个文件
 * 是 pnpm 与本模块的双写方，任何全量 yaml 重写都会丢注释与别的键。
 *
 * @param profileDir - profile 目录绝对路径。
 * @returns 是否真的写了文件（true = 本次收敛掉过重复包名）。
 */
export function dedupeMinimumReleaseAgeExclude(profileDir: string): boolean {
  const file = join(profileDir, 'pnpm-workspace.yaml')
  let text: string
  try {
    if (!existsSync(file)) return false
    text = readFileSync(file, 'utf8')
  } catch {
    return false
  }

  const lines = text.split('\n')
  const keyIndex = lines.findIndex((line) => /^minimumReleaseAgeExclude\s*:/.test(line))
  if (keyIndex < 0) return false

  // 列表项 = key 之后连续的「缩进 + `- `」行
  const itemPattern = /^(\s*)-\s+(.+?)\s*$/
  const entries: { index: number; raw: string; indent: string; value: string }[] = []
  for (let index = keyIndex + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const match = itemPattern.exec(line)
    if (match === null) break
    // 去掉行内注释与引号（pnpm 自己写的是裸串，手写的常见单引号）
    const value = (match[2] ?? '').replace(/\s+#.*$/, '').replace(/^['"]|['"]$/g, '')
    entries.push({ index, raw: line, indent: match[1] ?? '  ', value })
  }
  if (entries.length === 0) return false

  const byName = new Map<string, { index: number; raw: string; indent: string; value: string }[]>()
  for (const entry of entries) {
    const parsed = splitExcludeEntry(entry.value)
    if (parsed === null) continue
    const list = byName.get(parsed.name) ?? []
    list.push(entry)
    byName.set(parsed.name, list)
  }
  const hasDuplicates = [...byName.values()].some((list) => list.length > 1)
  if (!hasDuplicates) return false

  const lockfileVersions = readLockfileVersions(profileDir)
  const kept = new Set<string>()
  for (const [name, list] of byName) {
    if (list.length === 1) {
      kept.add(list[0]?.raw ?? '')
      continue
    }
    const resolved = lockfileVersions.get(name.toLowerCase())
    const versions = list
      .map((entry) => splitExcludeEntry(entry.value)?.version ?? '')
      .filter((version) => version !== '')
    const fromLockfile = resolved === undefined
      ? undefined
      : versions.find((version) => version === resolved)
    const chosen = fromLockfile ?? versions.reduce((best, current) =>
      compareVersionStrings(current, best) > 0 ? current : best, versions[0] ?? '')
    const template = list[0]
    const value = chosen === '' ? (template?.value ?? '') : `${name}@${chosen}`
    const quoted = template?.value !== undefined && /^['"]/.test(template.raw.split('- ')[1] ?? '')
    kept.add(`${template?.indent ?? '  '}- ${quoted ? `'${value}'` : value}`)
  }

  const firstIndex = entries[0]?.index ?? -1
  const lastIndex = entries[entries.length - 1]?.index ?? -1
  if (firstIndex < 0 || lastIndex < 0) return false
  const rewritten = lines.slice(0, firstIndex).concat([...kept], lines.slice(lastIndex + 1))
  const next = rewritten.join('\n')
  if (next === text) return false
  try {
    writeFileSync(file, next)
    return true
  } catch {
    return false
  }
}

/** 拆 `name@version`（scoped 名的 `@` 在中间 ⇒ 以最后一个 `@` 分割）。 */
function splitExcludeEntry(entry: string): { name: string; version: string } | null {
  const at = entry.lastIndexOf('@')
  if (at <= 0) return null
  const name = entry.slice(0, at)
  const version = entry.slice(at + 1)
  if (name === '' || version === '') return null
  return { name, version }
}

/** 版本号粗比较（只用于「同一包名的两条白名单里保留哪条」；非 semver 时按字符串比）。 */
function compareVersionStrings(left: string, right: string): number {
  const parse = (value: string): number[] | null => {
    const core = value.split(/[-+]/)[0] ?? ''
    const parts = core.split('.')
    if (parts.length === 0 || parts.some((part) => !/^\d+$/.test(part))) return null
    return parts.map((part) => Number(part))
  }
  const a = parse(left)
  const b = parse(right)
  if (a === null || b === null) return left.localeCompare(right)
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0)
    if (diff !== 0) return diff
  }
  return left.localeCompare(right)
}

/** 从 `pnpm-lock.yaml` 里读「包名 → 已解析版本」（读不到就是空表，不影响修复）。 */
function readLockfileVersions(profileDir: string): Map<string, string> {
  const out = new Map<string, string>()
  let text: string
  try {
    text = readFileSync(join(profileDir, 'pnpm-lock.yaml'), 'utf8')
  } catch {
    return out
  }
  for (const line of text.split('\n')) {
    // `  name@1.2.3:` / `  '@scope/name@1.2.3':`（裸版本键，不含 peer 后缀）
    const match = /^\s{2}'?(@?[^@\s'][^@\s]*)@([^@\s()]+)'?:\s*$/.exec(line)
    if (match === null) continue
    const name = (match[1] ?? '').toLowerCase()
    const version = match[2] ?? ''
    if (name === '' || version === '') continue
    const current = out.get(name)
    if (current === undefined || compareVersionStrings(version, current) > 0) {
      out.set(name, version)
    }
  }
  return out
}

export default CorumPluginManager

// ── 扩展包归属查询（P5a）─────────────────────────────────────────────────

/**
 * 按 entryId / packageName 查扩展包插件归属。
 *
 * P5 §5.2：插件卸载前查归属。registry 的 plugins 条目带 entryId
 * （形如 `ext:<packId>:<pluginName>`），优先按 entryId 精确匹配；
 * 旧台账若只记 name（无 entryId），回退按 module name（packageName）匹配。
 *
 * 用 `readRegistry(resolveDesktopHome())`：plugin-manager 跑在桌面壳下，
 * `resolveDesktopHome()` 已把 DSH_HOME 指向 CORUM_HOME（与 extension-manager 同 home）。
 *
 * registry 损坏时（readRegistry fail-loud 抛错）容错放行——归属查询失败不该
 * 让 uninstall 整体崩；损坏的 registry 会在 list/detail 端点 fail loud 报给用户
 * （P5 §8 风险 3：registry 与磁盘漂移时卸载要容错）。
 *
 * @param entryId - Loader 条目 id。
 * @param packageName - 插件包名（module name）。
 * @returns `{ packId, pack }` 或 `undefined`。
 */
function findPackPluginOwner(
  entryId: string,
  packageName: string,
): { packId: string; pack: ExtensionPackRecord } | undefined {
  let registry
  try {
    registry = readRegistry(resolveDesktopHome())
  } catch {
    // registry 损坏：放行卸载，损坏由 list/detail 端点报。
    return undefined
  }
  for (const [packId, pack] of Object.entries(registry.packs)) {
    const plugins = pack.items?.plugins
    if (plugins === undefined) continue
    // 优先按 entryId 精确匹配。
    if (plugins.some(item => item.entryId !== undefined && item.entryId === entryId)) {
      return { packId, pack }
    }
    // 回退按 module name 匹配（entryId 缺失或不匹配时）。
    if (plugins.some(item => item.name === packageName)) {
      return { packId, pack }
    }
  }
  return undefined
}
