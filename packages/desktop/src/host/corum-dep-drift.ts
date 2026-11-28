/**
 * 诊断：插件把**宿主提供的** `@corum/*` 声明在 `dependencies` 时，闭包里的实际版本是否
 * 还满足它声明的 range（`C.1-CORUM-DEP-SHOULD-BE-PEER` 的运行期那一半）。
 *
 * ## 为什么需要这一半
 *
 * 门禁（`scripts/verify-plugin-spec.mjs` 的 `C.1-CORUM-DEP-SHOULD-BE-PEER`，仅 `third-party`
 * 档）只能在**发布前**提醒作者；已经装到用户机器上的插件谁也不会再跑门禁。而这条风险的
 * 失败形态恰好是**零症状**：
 *
 *   ① 插件把 `@corum/plugin-sdk@^0.7.0` 写进 `dependencies` ⇒ pnpm 真把它装进
 *      `profiles/<p>/node_modules/@corum/plugin-sdk`（真机实测，见
 *      `docs/user-management/desktop/EVIDENCE/step7-11-realdep-e2e.md`）；
 *   ② 每次 boot 的 `pruneShadowingProfileModules()`（同目录 `boot.ts`）把这个实体副本当
 *      「遮住闭包的残留」**删掉**——这条 prune 必须保留：两份模块实例会把跨 bundle 单例
 *      切成两半（AGENTS 红线 1，kScope 事故）；
 *   ③ 删后插件回落到**闭包那一份**。闭包 0.8.0 遇上插件写的 `^0.7.0` ⇒ 插件在 0.8.0 上
 *      跑，**没有任何人说话**。这条诊断就是那个「说话的人」。
 *
 * ## 边界（只诊断，不改任何装载行为）
 *
 * - 只读 `profiles/<p>/node_modules/<包>/package.json` 与闭包里对应包的 `version`，
 *   不执行被诊断包的代码、不改文件、不抛错（调用方也会兜一层 try/catch）：诊断失败
 *   绝不许影响启动。
 * - **闭包里没有该包 ⇒ 不报**：那时 prune 不会删它（`closure.has()` 为假），插件用的是
 *   自己那份，不存在「被替换」。
 * - **range 不是合法 semver ⇒ 不报**（`workspace:*` / `link:` / `file:` 这类不是版本范围，
 *   判不了就别猜）。
 * - 宿主自己的包（`@corum/*` / `@deepseek-ai/*`）不当作「插件」扫：它们的 dependencies
 *   是闭包内部的事，与「第三方插件声明错位置」无关。
 *
 * @module corum-desktop/host/corum-dep-drift
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { satisfies, validRange } from 'semver'

/** 一条「插件声明的 range 与闭包实际版本不符」的记录（调用方只用来打 warn）。 */
export interface CorumDepDrift {
  /** profile 目录名（`web` / 自定义 `CORUM_DESKTOP_PROFILE`）。 */
  readonly profile: string
  /** 声明出错的插件包名。 */
  readonly plugin: string
  /** 被声明在 `dependencies` 里的宿主包名。 */
  readonly dependency: string
  /** 插件声明的 range（原样，不规范化）。 */
  readonly range: string
  /** 安装闭包里该包的实际版本（最终会被加载的那一份）。 */
  readonly actual: string
}

/** 读一个目录的 `package.json`（读不出来/解析失败一律 `undefined`：诊断不 fail loud）。 */
function readManifest(dir: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

/** 闭包里某包的实际版本（闭包表是「包名 → 包目录」，见 boot 的 fallback heal）。 */
function closureVersion(closure: Map<string, string>, packageName: string): string | undefined {
  const dir = closure.get(packageName)
  if (dir === undefined) return undefined
  const version = readManifest(dir)?.version
  return typeof version === 'string' ? version : undefined
}

/** 列出 `node_modules` 下的包目录（含 scope 成员），名字一律 `@scope/name` 归一形态。 */
function packageDirs(modulesDir: string): Array<{ name: string, dir: string }> {
  let entries: string[]
  try {
    entries = readdirSync(modulesDir)
  } catch {
    return []
  }
  const dirs: Array<{ name: string, dir: string }> = []
  for (const entry of entries) {
    const full = join(modulesDir, entry)
    if (!entry.startsWith('@')) {
      dirs.push({ name: entry, dir: full })
      continue
    }
    let members: string[]
    try {
      members = readdirSync(full)
    } catch {
      continue
    }
    for (const member of members) dirs.push({ name: `${entry}/${member}`, dir: join(full, member) })
  }
  return dirs
}

/**
 * 扫所有 profile，找出「插件在 `dependencies` 里声明了闭包已提供的 `@corum/*`，且闭包实际
 * 版本不满足该 range」的那些记录。空数组 = 没有静默失真风险（或没有这类声明）。
 *
 * @param profilesRoot `$DSH_HOME/profiles` 的绝对路径（由调用方给，避免本模块依赖基座常量）。
 * @param closure 安装闭包的「包名 → 包目录」表（boot 的 fallback heal 顺带算出）。
 * @returns 每条 drift 一条记录；同一插件/依赖/range/版本的组合只记一次。
 */
export function diagnoseCorumDepDrift(
  profilesRoot: string,
  closure: Map<string, string>,
): readonly CorumDepDrift[] {
  const drift: CorumDepDrift[] = []
  let profiles: string[]
  try {
    profiles = readdirSync(profilesRoot)
  } catch {
    return drift
  }
  const seen = new Set<string>()
  for (const profile of profiles) {
    // `profiles/node_modules` 是闭包软链层（不是 profile），与 prune 的跳过口径一致。
    if (profile === 'node_modules') continue
    const dirs = packageDirs(join(profilesRoot, profile, 'node_modules'))
    for (const { name, dir } of dirs) {
      // 宿主自己的包不是「插件」：它们的 dependencies 是闭包内部的事。
      if (name.startsWith('@corum/') || name.startsWith('@deepseek-ai/')) continue
      const dependencies = readManifest(dir)?.dependencies
      if (dependencies === null || typeof dependencies !== 'object') continue
      for (const [dependency, rawRange] of Object.entries(dependencies as Record<string, unknown>)) {
        if (!dependency.startsWith('@corum/')) continue
        if (typeof rawRange !== 'string' || rawRange === '') continue
        const actual = closureVersion(closure, dependency)
        // 闭包里没有它 ⇒ prune 不会删，插件用自己那份，不存在「被静默替换」。
        if (actual === undefined) continue
        // `workspace:*` / `link:` / `file:` 这类不是版本范围：判不了就不猜。
        if (validRange(rawRange) === null) continue
        if (satisfies(actual, rawRange)) continue
        const key = `${name}|${dependency}|${rawRange}|${actual}`
        if (seen.has(key)) continue
        seen.add(key)
        drift.push({ profile, plugin: name, dependency, range: rawRange, actual })
      }
    }
  }
  return drift
}
