/**
 * 启动后自查：**可选条目装配失败**的真因诊断。
 *
 * ## 为什么需要这一层（2026-11-28 实测，证据 `docs/user-management/server/EVIDENCE/third-party-import-failure.md`）
 *
 * 第三方 bundle 的宿主半若没有 `inject` / `apply`（例如全文只有
 * `export const name = '…'`），`import()` 是**成功**的 —— 失败发生在随后的**装配**：
 * cordis `registry.plugin()` 抛 `invalid plugin, expect function or object with an
 * "apply" method, received object`。但这条真实错误被吞掉：
 *
 * 1. `@deepseek-ai/cordis-plugin-loader` `config/entry.ts::_init()` 只把
 *    `tree.import()` 包在 try 里，紧随其后的 `registry.plugin(...)`（装配）**在 try 之外**；
 * 2. `config/group.ts` 用 `logger.error` 接住它 → `@deepseek-ai/dsh-app-boot::boot()`
 *    收进 `startupLogs`，而 `startupLogs` **只挂在 `StartupError` 上**（只有**必需**条目
 *    失败才抛）⇒ **可选条目**的真实错误被丢弃；
 * 3. 随后 `inactiveEntries()` 对 `fiber === undefined` 的条目**再 import 一次**；
 *    import 本来就成功 ⇒ 打印字面量 `failed to import`（无阶段、无栈）。
 *
 * ⇒ 「缺 apply」「Config schema 抛错」「apply 内同步抛错」全都得到同一条**指错方向**的提示，
 * 作者会去查网络 / registry / 包能不能解析。本模块在 boot 完成后**自己**复现一次判定，
 * 把「import 成功但装配失败」这件事直接点名。
 *
 * ## 边界（红线）
 *
 * - **不改 vendor**（`@deepseek-ai/*` / dsh checkout）；本模块只读不写。
 * - **绝不调用第三方 `apply`** —— 那会有副作用（注册服务、开端口、写盘）。这里只做
 *   **静态判定**：拿到模块命名空间 → 复刻 loader 的 `unwrapExports` → 按 cordis
 *   `registry.resolve` 同口径看有没有可调用的 `apply`。
 * - **不改 `disabled` 行的过滤语义**：`entry.disabled` 为真的条目一律跳过（它们本来就不该装载）。
 * - **不改必需条目的失败语义**：必需条目失败时 `boot()` 自己就抛 `StartupError`，
 *   根本走不到这里；本模块的所有失败也只落日志 / 诊断文件，**绝不抛**到启动路径。
 *
 * @module corum-desktop/host/assembly-diagnose
 */

/** 失败成因的分类。 */
export type AssemblyCause =
  /** 模块能 import，但 cordis 拿不到可调用的 `apply`（最常见：宿主半缺 `export function apply`）。 */
  | 'no-apply'
  /** 模块**有** `apply`，装配仍失败（inject / Config schema / apply 内同步抛错）。 */
  | 'assembly-other'
  /** 复现 import 时就抛错 —— 这条是**真** import 失败，与装配无关。 */
  | 'import-failed'

/** 一条被诊断出来的失败条目（同时用于日志与 `boot-diagnostics.json`）。 */
export interface AssemblyFailure {
  /** Loader 条目 id（`entry.options.id`）。 */
  readonly id: string
  /** 条目 import 的模块名（包名）。 */
  readonly packageName: string
  readonly cause: AssemblyCause
  /** 一句话原因（人读，含「装配失败而不是 import 失败」这个关键区分）。 */
  readonly reason: string
  /** 最可能的成因清单（人读、可行动）。 */
  readonly causes: readonly string[]
  /** 模块命名空间的键（静态取证：缺 apply 时这里通常只有 `name`）。 */
  readonly namespaceKeys: readonly string[]
  /** 静态判定结果：cordis 是否拿到了可调用的 `apply`。 */
  readonly hasApply: boolean
  /** 模块自己声明的 `inject`（字符串化；未声明则缺省）。 */
  readonly inject?: string
}

/** 本模块只依赖 Loader 条目这几个面（便于测试注入，也避免耦合 vendor 类型）。 */
export interface LoaderEntryLike {
  /** `disabled: true` 的条目跳过；表达式抛错时也跳过（vendor 会把它报成失败）。 */
  readonly disabled: boolean
  readonly options: { readonly id?: unknown; readonly name?: unknown }
  /** `undefined` = 从未装配成功（import 失败或装配被拒）。 */
  readonly fiber?: unknown
  /** Loader tree（`entry.parent.tree.import` 与 vendor `importFailure` 同一条路径）。 */
  readonly parent?: { readonly tree?: { readonly import?: (name: string) => Promise<unknown> } }
}

export interface DiagnoseAssemblyOptions {
  /**
   * 该包是否属于「第三方」（宿主自己的包不在此列：它们的失败有 vendor 的必需条目语义与
   * 各自的诊断通道）。默认实现见 {@link defaultIsThirdParty}。
   */
  readonly isThirdParty?: (packageName: string) => boolean
  /** import 实现覆盖（测试注入；默认走 loader tree，与 vendor 同一条路径）。 */
  readonly importModule?: (packageName: string, entry: LoaderEntryLike) => Promise<unknown>
}

/**
 * 默认的「第三方」判据：既不是官方 `@deepseek-ai/*`，也不是本仓 `@corum/*`。
 *
 * 为什么把宿主自己的包排除在外：`@deepseek-ai/*` 条目失败属于 upstream 装配/版本问题，
 * `@corum/*` 是宿主编译进闭包的一部分（真正的装载失败在启动期就已经 fail loud）；
 * 对它们做同一套「成因清单」只会把用户的注意力从真正的第三方插件上引开。
 * @param packageName - 条目 import 的模块名。
 * @returns true = 按第三方第三方插件诊断。
 */
export function defaultIsThirdParty(packageName: string): boolean {
  return !packageName.startsWith('@deepseek-ai/') && !packageName.startsWith('@corum/')
}

/**
 * 复刻 `cordis-plugin-loader` 的 `unwrapExports`（ESM/CJS/default 三种形态归一）。
 * @param namespace - `import()` 返回的模块命名空间。
 * @returns 交给 `registry.plugin()` 的那个值。
 */
export function unwrapModuleExports(namespace: unknown): unknown {
  if (namespace === null || namespace === undefined) return namespace
  const first = (namespace as { default?: unknown }).default ?? namespace
  if (typeof first !== 'object' && typeof first !== 'function') return first
  if (!(first as { __esModule?: unknown }).__esModule) return first
  return (first as { default?: unknown }).default ?? first
}

/**
 * cordis `registry.resolve()` 的静态同口径判定：函数，或带 `apply` 方法的对象。
 *
 * 与 vendor 的差别只有一处、且只影响诊断：这里**不调用** `apply`，只判形状。
 * @param plugin - `unwrapModuleExports` 的结果。
 * @returns 可调用的 `apply`（找不到返回 undefined）。
 */
export function resolveApply(plugin: unknown): unknown | undefined {
  if (typeof plugin === 'function') return plugin
  if (plugin !== null && typeof plugin === 'object') {
    const apply = (plugin as { apply?: unknown }).apply
    if (typeof apply === 'function') return apply
  }
  return undefined
}

/** cordis 会不会接受这个插件形状。 */
export function hasCordisApply(plugin: unknown): boolean {
  return resolveApply(plugin) !== undefined
}

/** 模块命名空间里可读的键（含自有字符串键 + 是否有 default）；取证用。 */
export function describeNamespaceKeys(namespace: unknown): readonly string[] {
  if (namespace === null || typeof namespace !== 'object') return []
  const keys = Object.keys(namespace)
  return keys
}

/** 缺 `apply` 时的成因清单（模板化，日志与诊断文件共用同一份文字）。 */
const CAUSES_NO_APPLY: readonly string[] = [
  '宿主半没有 `export function apply`，也没有对象形态 `{ apply }` —— 模块**能** import，所以这不是包坏了 / registry / 网络问题',
  '对照 `examples/hello-plugin/src/index.ts` 的三件套：`export const name` + `export const inject` + `export function apply(ctx)`',
  '若用默认导出，必须是 `export default { name, inject, apply }`（或一个函数）；只写 `export const name = \'…\'` 不是合法 cordis 插件',
]

/** 有 `apply` 但装配仍失败时的成因清单。 */
const CAUSES_ASSEMBLY_OTHER: readonly string[] = [
  '`inject` 声明了宿主不提供的服务 —— 条目会停在 pending（宿主日志上方应有 pending 提示）',
  '`Config` schema 校验抛错（row 里给的 config 与插件声明的 schema 不匹配）',
  '`apply` 内部同步抛错（栈见宿主日志里那条 `logger.error` 记录）',
]

/** 复现 import 就失败时的成因清单。 */
const CAUSES_IMPORT_FAILED: readonly string[] = [
  '模块本身 import 就抛错（依赖解析失败 / 顶层代码抛错）—— 这条与插件形状无关',
  '检查包的 dependencies 是否装齐、`main`/`exports` 是否指向存在的文件',
]

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function formatInject(plugin: unknown): string | undefined {
  if (plugin === null || typeof plugin !== 'object') return undefined
  const inject = (plugin as { inject?: unknown }).inject
  if (inject === undefined) return undefined
  try {
    return JSON.stringify(inject)
  } catch {
    return String(inject)
  }
}

/**
 * 逐条目诊断「enabled 但从未装配成功」的第三方条目。
 *
 * 判据与 vendor `inactiveEntries()` 的 `fiber === undefined` 分支**同一口径**，
 * 但把「再 import 一次」升级成「import + 静态装配判定」，从而能点名缺 `apply`。
 * @param entries - `ctx.loader.entries()` 的结果。
 * @param options - 第三方判据 / import 实现覆盖（测试用）。
 * @returns 诊断记录（空数组 = 没有可疑条目）。
 */
export async function diagnoseAssemblyFailures(
  entries: Iterable<LoaderEntryLike>,
  options: DiagnoseAssemblyOptions = {},
): Promise<AssemblyFailure[]> {
  const isThirdParty = options.isThirdParty ?? defaultIsThirdParty
  const importModule = options.importModule ?? defaultImportModule
  const failures: AssemblyFailure[] = []

  for (const entry of entries) {
    const packageName = entry.options?.name
    if (typeof packageName !== 'string' || packageName === '') continue
    // disabled 表达式可能抛错（vendor 把它记成失败）；这里静默跳过，不在诊断里重复报。
    try {
      if (entry.disabled) continue
    } catch {
      continue
    }
    // fiber 存在 ⇒ 已经过装配（active / pending / failed 都由 vendor 报真实错误，不重复）。
    if (entry.fiber !== undefined) continue
    if (!isThirdParty(packageName)) continue

    const id = typeof entry.options.id === 'string' && entry.options.id !== '' ? entry.options.id : packageName

    let namespace: unknown
    try {
      namespace = await importModule(packageName, entry)
    } catch (error) {
      failures.push({
        id,
        packageName,
        cause: 'import-failed',
        reason: `复现 import 时就抛错（这是**真** import 失败，不是装配失败）：${describeError(error)}`,
        causes: CAUSES_IMPORT_FAILED,
        namespaceKeys: [],
        hasApply: false,
      })
      continue
    }

    const plugin = unwrapModuleExports(namespace)
    const hasApply = hasCordisApply(plugin)
    const namespaceKeys = describeNamespaceKeys(namespace)
    const inject = formatInject(plugin)
    failures.push({
      id,
      packageName,
      cause: hasApply ? 'assembly-other' : 'no-apply',
      reason: hasApply
        ? '装配失败（**不是** import 失败）：模块能 import、也有可调用的 apply，但 cordis 装配时抛错'
        : '装配失败（**不是** import 失败）：模块能 import，但它是 object 且没有 apply —— cordis 拒绝装配它',
      causes: hasApply ? CAUSES_ASSEMBLY_OTHER : CAUSES_NO_APPLY,
      namespaceKeys,
      hasApply,
      ...(inject === undefined ? {} : { inject }),
    })
  }

  return failures
}

/** 默认 import：与 vendor `inactiveEntries()` 的 `importFailure` 走同一条 loader tree。 */
async function defaultImportModule(packageName: string, entry: LoaderEntryLike): Promise<unknown> {
  const tree = entry.parent?.tree
  if (tree === undefined || typeof tree.import !== 'function') {
    throw new Error('loader tree 不可用（诊断探针无法复现 import）')
  }
  return await tree.import(packageName)
}

/**
 * 把一个失败记录渲染成**可行动**的多行诊断（宿主日志 / `ctx.logger.warn` 用）。
 * @param binName - 日志前缀（`corum-desktop`）。
 * @param failure - {@link AssemblyFailure}。
 * @returns 多行文本。
 */
export function formatAssemblyFailure(binName: string, failure: AssemblyFailure): string {
  const keys = failure.namespaceKeys.length > 0 ? failure.namespaceKeys.join(', ') : '（无）'
  return [
    `${binName}: ⚠️ 插件装配失败（不是 import 失败）：${failure.packageName}（条目 ${failure.id}）`,
    `    原因：${failure.reason}`,
    `    模块命名空间键：${keys}${failure.inject === undefined ? '' : `；inject = ${failure.inject}`}`,
    '    最可能的成因：',
    ...failure.causes.map(cause => `      · ${cause}`),
    '    （vendor 对可选条目只说 "failed to import" —— 那时 import 其实是成功的；本行由 corum 启动后自查给出。）',
  ].join('\n')
}
