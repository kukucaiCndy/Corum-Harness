import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

import { PKG_ROOT, type GateProfile } from '../config.js'
import type { UnpackedFile } from './unpack.js'

/**
 * MK‑3：**服务端门禁适配层**（把仓内脚本 `scripts/verify-plugin-spec.mjs` 搬进请求路径）。
 *
 * 事实源：`docs/user-management/steps/step-04-market-core.md` 的 MK‑3、`docs/PLUGIN-SPEC.md`
 * （判据正文）、`docs/user-management/reference/api.md` M‑a/M‑b（`gate:{errors,warnings}`）。
 *
 * ## 为什么是「进程内 import 脚本」而不是「再写一份判据」
 *
 * 门禁的判据集合（exports 形状 / 构建链路 / lifecycle 脚本 / 兼容声明 / 版本形态 …）是
 * **仓内脚本已经定稿的那一份**，`scripts/verify-plugin-spec.mjs` 每天在 CI 与发布流水线里跑。
 * 在服务端重写一份等于把「同一个包在一次发布里两种结论」接进来 —— 而这两份判据的漂移
 * **不会报错**，只会让某个包在仓库里过、在市场上被拒（或反过来，那更糟）。
 * 所以本模块的全部职责是**搬运**：解包结果 → 临时目录 → `verifyPackage(dir)` → 透传。
 *
 * ## 四个已查明的坑（以及这里的对策）
 *
 * ① **路径锚点**：脚本住在仓库根的 `scripts/`，而本包在 `packages/server/corum-cloud`。
 *    用 `PKG_ROOT` + `../../../` 解析成绝对路径，再 `pathToFileURL()` —— **不用相对路径
 *    import**（`tsx` 与打包后的 `dist/` 起点不同，相对路径会在其中一种启动方式下解析错）。
 *    `assertVerifierScriptPresent()` 在**装配期**（`registerMarketUploadRoutes`）做存在性检查：
 *    部署漏带 `scripts/` 时启动就炸，而不是等第一个作者上传才 500。
 * ② **类型面**：脚本是 `.mjs`、在本包 `tsconfig` 的 `rootDir`（`.`）**之外**，静态 import 会被
 *    TS6059 拒（且 `nodenext` 下把 `.mjs` 拉进服务端编译图是 X‑1 硬隔离面的例外）。
 *    故采用「窄接口 + 运行时断言」：`VerifierModule` 只声明**本适配层真的用**的两个符号，
 *    加载后逐项断言，形状不符立即抛（绝不在类型层面假装它是真的）。
 * ③ **`verifyPackage` 按目录读**：解包结果是内存里的 `files` 表 ⇒ 落一个临时目录再喂它，
 *    `try/finally` 保证删掉，并在删除后**断言目录确实不存在**（泄漏要当场知道，不是攒到磁盘满）。
 * ④ **第三方档**：`profile='third-party'`（`src/config.ts` 的 `gate.profile`，默认即这一档）。
 *    lifecycle 脚本规则（脚本里的 `SEC-9` 那一条）两档都判，适配层**不另加判据**，只透传。
 * ⑤ **宿主版本要显式透传**（`config.gate.hostVersion` → `opts.hostVersion`）：脚本的
 *    `hostVersion()` 读本仓 `packages/desktop/package.json`，服务端容器里没有它 ⇒ 返回 `null`
 *    ⇒ `C.1-HOST-UNSATISFIED` **恒跳过** ⇒ 作者上传不覆盖当前宿主的 range 也能过门禁、
 *    被 approve，用户装上后 `checkCompat()` 判 incompatible、永不加载（缺陷 B/C 的同构漏洞）。
 *    服务端必须把「市场目标宿主版本」传进来，判据才在两边同时生效。未配 ⇒ 不传 ⇒ 保持
 *    原有降级（见 `verifyPluginDirectory()` 的 `hostVersion` 参数说明）。
 *
 * ## 本文件的一条纪律：规则码只透传，不出现字面量
 *
 * 门禁的规则 id（各类 `B.*` / `SEC-9-*` …）是**脚本的**事实源。适配层若也写一遍，
 * 就多出一份会漂移的名单（而且会让人以为这里能改判据）。`test/gate/rule-codes.spec.ts`
 * 把这条纪律做成守卫：`src/` 下除本文件外不得出现规则码形态的字符串。
 *
 * @module src/gate/verify-plugin
 */

/**
 * 门禁脚本的绝对路径（`PKG_ROOT` → 仓库根 → `scripts/`）。
 *
 * `<repo>/packages/server/corum-cloud` 上溯三级即仓库根，与 `src/index.ts` 的启动方式无关。
 */
export const VERIFIER_SCRIPT_PATH = resolve(PKG_ROOT, '../../../scripts/verify-plugin-spec.mjs')

/** 门禁脚本缺失（部署漏带 `scripts/`）⇒ 装配期 fail-loud。 */
export class GateVerifierMissingError extends Error {
  readonly code = 'GATE_VERIFIER_MISSING'
  readonly scriptPath: string

  constructor(scriptPath: string) {
    super(
      `门禁脚本不存在：${scriptPath}（MK‑3 依赖仓内 scripts/verify-plugin-spec.mjs；` +
        '部署产物必须带上它，否则上传门禁无法判定）',
    )
    this.name = 'GateVerifierMissingError'
    this.scriptPath = scriptPath
  }
}

/** 门禁脚本的形状与预期不符（被改名 / 被改成 default 导出）。 */
export class GateVerifierShapeError extends Error {
  readonly code = 'GATE_VERIFIER_SHAPE'

  constructor(reason: string) {
    super(`门禁脚本形状不符：${reason}`)
    this.name = 'GateVerifierShapeError'
  }
}

/** 一条门禁记录（**脚本的形状**：`{pkg, rule, message}`）。 */
export interface ScriptGateIssue {
  pkg: string
  rule: string
  message: string
}

/** `verifyPackage()` 的返回值里本适配层用到的部分（脚本的其余字段不承诺）。 */
export interface ScriptVerifyResult {
  pkg: string
  errors: ScriptGateIssue[]
  /** 脚本叫 `warns`；wire 上（契约 `gateReportSchema`）叫 `warnings` —— 见 `toGateWarning()`。 */
  warns: ScriptGateIssue[]
}

/** 门禁模块的**窄接口**（只声明真的用到的符号）。 */
export interface VerifierModule {
  verifyPackage(
    dir: string,
    opts?: { profile?: string; rel?: string; hostVersion?: string },
  ): ScriptVerifyResult
}

/** 对外（wire）的门禁记录 —— 与契约 `gateIssueSchema` 逐字段一致。 */
export interface GateIssue {
  pkg: string
  rule: string
  message: string
}

/** 门禁报告（契约 `gateReportSchema`）。`errors` 非空 ⇒ 上传端点给 `422` 且**不落对象**。 */
export interface PluginGateReport {
  errors: GateIssue[]
  warnings: GateIssue[]
}

/** 装配期存在性检查（`registerMarketUploadRoutes` 调用它 —— 漏带脚本时启动即炸）。 */
export function assertVerifierScriptPresent(): void {
  if (!existsSync(VERIFIER_SCRIPT_PATH)) {
    throw new GateVerifierMissingError(VERIFIER_SCRIPT_PATH)
  }
}

/**
 * 运行时形状断言（`VerifierModule` 是**声明**，不是事实）。
 *
 * 只有两件事要成立：导出存在、`verifyPackage` 是函数。返回值的形状由 `toGateIssue()`
 * 在逐条映射时兜（缺字段会得到 `undefined` → 序列化成 `null` 之前先靠断言挡住）。
 */
export function assertVerifierModule(value: unknown): asserts value is VerifierModule {
  if (typeof value !== 'object' || value === null) {
    throw new GateVerifierShapeError('模块命名空间不是对象')
  }
  const candidate = value as { verifyPackage?: unknown }
  if (typeof candidate.verifyPackage !== 'function') {
    throw new GateVerifierShapeError('缺少具名导出 verifyPackage()')
  }
}

/** 已加载的模块（进程内缓存；**不是跨 bundle 共享状态**，只是「同一个脚本只 import 一次」）。 */
let cached: Promise<VerifierModule> | null = null

/**
 * 加载门禁脚本（幂等）。
 *
 * 失败**不缓存**：一次性失败（文件被临时移走 / import 抛错）不应粘住进程，
 * 下一次上传重新尝试（与 `test/helpers/factory.ts` 的密码哈希缓存同一纪律）。
 */
export function loadVerifier(): Promise<VerifierModule> {
  if (cached !== null) return cached
  assertVerifierScriptPresent()
  const pending = import(pathToFileURL(VERIFIER_SCRIPT_PATH).href).then((namespace) => {
    assertVerifierModule(namespace)
    return namespace
  })
  cached = pending
  void pending.catch(() => {
    if (cached === pending) cached = null
  })
  return pending
}

/** 一条脚本记录 ⇒ wire 记录（缺字段即抛：宁可 500 也不发出形状残缺的门禁报告）。 */
function toGateIssue(source: unknown): GateIssue {
  if (typeof source !== 'object' || source === null) {
    throw new GateVerifierShapeError(`门禁记录不是对象：${JSON.stringify(source)}`)
  }
  const record = source as Partial<Record<keyof GateIssue, unknown>>
  const { pkg, rule, message } = record
  if (typeof pkg !== 'string' || typeof rule !== 'string' || typeof message !== 'string') {
    throw new GateVerifierShapeError(`门禁记录缺 pkg/rule/message：${JSON.stringify(record)}`)
  }
  return { pkg, rule, message }
}

/**
 * 验**一个已落盘的包目录**（解包后的临时目录 / 将来的 dist 目录）。
 *
 * `rel` 不传：脚本会自己按「是否在仓内」决定报告里的路径（临时目录在仓外 ⇒ 给绝对路径）。
 *
 * `hostVersion` 是 `C.1-HOST-UNSATISFIED` 的比对基准（`config.gate.hostVersion`，
 * env `PLUGIN_HOST_VERSION`）。**`null`/省略 ⇒ 不传该 opts**，脚本回落到自己的
 * `hostVersion()`（读本仓 `packages/desktop/package.json`）——在服务端容器里读不到 ⇒ 该判据
 * 降级跳过（不假红，与加这个参数之前逐字一致）。**有值才传**是刻意的：
 * `exactOptionalPropertyTypes` 下 `{ hostVersion: undefined }` 与「没有这个键」不是一回事，
 * 而脚本正是用 `=== undefined` 区分「没传」与「显式给了 null」。
 */
export async function verifyPluginDirectory(
  dir: string,
  profile: GateProfile,
  hostVersion: string | null = null,
): Promise<PluginGateReport> {
  const verifier = await loadVerifier()
  const result = verifier.verifyPackage(dir, {
    profile,
    ...(hostVersion === null ? {} : { hostVersion }),
  })
  return {
    errors: result.errors.map(toGateIssue),
    warnings: result.warns.map(toGateIssue),
  }
}

/**
 * 解包结果 ⇒ 临时目录 ⇒ 门禁 ⇒ 报告（**主入口**，MK‑2 的上传链调这一个）。
 *
 * 临时目录的生命周期严格包在 `try/finally` 里：无论门禁抛错、还是报告里有 error，
 * 目录都会被删掉并断言已删（`removeTempDir`）。
 */
export async function verifyPluginFiles(
  files: readonly UnpackedFile[],
  profile: GateProfile,
  hostVersion: string | null = null,
): Promise<PluginGateReport> {
  const dir = await materializePackage(files)
  try {
    return await verifyPluginDirectory(dir, profile, hostVersion)
  } finally {
    await removeTempDir(dir)
  }
}

/**
 * 把 `files` 表落到一个临时目录（**逐段 `path.join`**，与 `src/storage` 的键→路径同一纪律）。
 *
 * 解包层已经保证 `path` 不含 `..`/绝对路径/反斜杠，这里仍再判一次并断言解析结果仍在根内：
 * 写盘是本模块唯一有副作用的一步，「上游保证」不该是唯一一道腿。
 */
async function materializePackage(files: readonly UnpackedFile[]): Promise<string> {
  if (files.length === 0) throw new Error('门禁需要至少一个文件（解包结果为空）')
  const root = await mkdtemp(join(tmpdir(), 'corum-plugin-gate-'))
  try {
    for (const file of files) {
      if (file.path === '' || file.path.includes('\\')) {
        throw new Error(`非法的包内路径：${JSON.stringify(file.path)}`)
      }
      const target = join(root, ...file.path.split('/'))
      // 包含判定用**相对路径 + 首段**（不用前缀比较：根目录本身与名为 `..foo` 的文件都会被骗）
      const containment = relative(root, target)
      if (
        containment === '' ||
        isAbsolute(containment) ||
        containment.split(sep)[0] === '..'
      ) {
        throw new Error(`包内路径逃出临时目录：${JSON.stringify(file.path)}`)
      }
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, file.data)
    }
  } catch (error) {
    await removeTempDir(root)
    throw error
  }
  return root
}

/**
 * 删除临时目录并**断言已删**。
 *
 * `maxRetries` 是给 Windows 的：句柄释放略滞后时 `rm` 会 `EBUSY`/`EPERM`，
 * 重试几次即可（三平台红线：不重试的写法只在 POSIX 上稳）。删不掉就抛 ——
 * 静默留下临时目录是「磁盘慢漏」，症状（磁盘满）离真因太远。
 */
async function removeTempDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  if (existsSync(dir)) {
    throw new Error(`门禁临时目录未被删除（泄漏）：${dir}`)
  }
}