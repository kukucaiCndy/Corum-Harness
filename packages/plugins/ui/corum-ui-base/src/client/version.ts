/**
 * 版本号比较（插件「更新」入口的判定依据）。
 *
 * 住在**共享基座**而不是某个页面包里：用到它的两个页面（市场页
 * `corum-ide-integrations-pages-ui`、插件页 `corum-ide-integrations-ui`）是两个独立
 * bundle，跨包 value-import 会把实现各内联一份（两处判定会漂移）；本包是两个 UI 包
 * **已经**共同依赖的共享层（与 `mosaic.ts` 同法），故判定只在这里写一份。
 *
 * 本仓没有 semver 依赖，而「已装版本 vs 市场最新版本」这个判定只需要**有序**，
 * 不需要全量 semver 语义（`1.0.0` ⇔ `v1.0.0` 之类）—— 故收成这一个纯函数，不引新依赖。
 *
 * 判据（刻意保守：**不确定就不比**，返回 0）：
 *  1. 按 `.` 切数字段逐段比**数值**（不是字符串字典序：「1.10.0」>「1.9.0」是对的）。
 *  2. 缺段按 0：「1.2」⇔「1.2.0」。
 *  3. `-` 之后是 prerelease 后缀（`+` 之后的 build metadata 按 semver 规定忽略）。
 *     核心段相同时，**带 prerelease 的一律更低**（`1.0.1-beta` < `1.0.1`）。
 *     两侧都带 prerelease 且核心段相同时**不比**（返回 0）—— 不走 PRERELEASE 的
 *     字典序规则：本函数只服务「要不要给用户一个更新按钮」，把 `-alpha` / `-beta`
 *     的相对次序猜错就会给出一个错误的更新动作，宁可不出按钮。
 *  4. 解析失败（空串 / 非数字段 / 只有后缀……）一律返回 0 = 不比。
 *
 * @module corum-ui-base/client/version
 */

/** 解析后的版本号：核心数字段（去掉前导 0 的语义靠数值比较）+ 是否带 prerelease。 */
interface ParsedVersion {
  readonly core: readonly number[]
  readonly prerelease: boolean
}

/**
 * 把一个版本串拆成「核心数字段 + 是否带 prerelease」；解析不出来返回 `null`。
 * @param raw - 原始版本串。
 * @returns 解析结果，或 `null`（= 不比）。
 */
function parseVersion(raw: string): ParsedVersion | null {
  if (typeof raw !== 'string') return null
  // 前缀 `v` / `V` / `=` 与首尾空白是展示习惯，不是语义（`v1.0.1` ⇔ `1.0.1`）。
  const withoutPrefix = raw.trim().replace(/^[vV=]/, '')
  // build metadata（`+sha.1`）按 semver 规定不参与次序比较（`1.0.0+a+b` 仍是 `1.0.0`）。
  const main = withoutPrefix.split('+')[0] ?? ''
  const dashAt = main.indexOf('-')
  const coreText = dashAt === -1 ? main : main.slice(0, dashAt)
  const prerelease = dashAt !== -1
  // 核心段必须是纯数字：`1.0.x` / `master` / `''` 都算解析失败（不比）。
  if (!/^\d+(?:\.\d+)*$/.test(coreText)) return null
  const core = coreText.split('.').map(segment => Number.parseInt(segment, 10))
  if (core.some(segment => !Number.isFinite(segment))) return null
  return { core, prerelease }
}

/**
 * 比较两个版本号（语义见模块头注释）。
 * @param a - 左版本号。
 * @param b - 右版本号。
 * @returns -1 / 0 / 1（任一解析失败时恒 0）。
 */
export function compareSemver(a: string, b: string): number {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (left === null || right === null) return 0
  const width = Math.max(left.core.length, right.core.length)
  for (let i = 0; i < width; i += 1) {
    const l = left.core[i] ?? 0
    const r = right.core[i] ?? 0
    if (l !== r) return l < r ? -1 : 1
  }
  if (left.prerelease === right.prerelease) return 0
  return left.prerelease ? -1 : 1
}

/**
 * 「市场最新版本比已装版本更新」的唯一判据（更新按钮的显示条件）。
 *
 * 三条缺一不可：两个版本串都**有真值**（已装条目可能不带 version）且
 * `compareSemver` 明确给出「更高」。任一条件不成立 ⇒ 不出更新按钮
 * （`compareSemver` 的「猜不准就 0」在这里落成「宁可不给入口」）。
 *
 * @param latest - 市场最新版本（检索结果的 `version`）。
 * @param installed - 已装版本（`pluginManager/list` 的 `entry.version`）。
 * @returns 是否应当提供更新入口。
 */
export function isNewerVersion(latest: string | undefined, installed: string | undefined): boolean {
  if (latest === undefined || latest.trim() === '') return false
  if (installed === undefined || installed.trim() === '') return false
  return compareSemver(latest, installed) > 0
}
