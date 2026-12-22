/**
 * Desktop profile composition: boots an existing dsh profile (`web` by
 * default, override with `CORUM_DESKTOP_PROFILE`) with the desktop transport
 * overlay applied as the highest patch layer. Layer order mirrors the dsh
 * CLI: bundle layers, the profile's own cordis.patch.yml, the home-level
 * patch, the desktop overlay, then the telemetry switch.
 * @module corum-desktop/host/boot
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import {
  boot,
  composeEntries,
  installFailLoud,
  loadLayeredEnv,
  loadOptionalPatches,
  loadOverlayPatches,
  loadProfile,
  PROFILE_PATCH_FILENAME,
  PROFILES_DIR,
} from '@deepseek-ai/dsh-app-boot'
import type { Context } from '@deepseek-ai/cordis'
import { provideCmdline } from '@deepseek-ai/dsh-cmdline'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'
import type {} from '@deepseek-ai/dsh-settings'

const NAME = 'corum-desktop'

export { resolveDesktopHome } from './home.ts'
import { resolveDesktopHome } from './home.ts'
import { startBootHeartbeat } from './boot-progress.ts'
import { composeDesktopOverlays, pickOverrideRows } from './desktop-overlays.ts'
export { composeDesktopOverlays, pickOverrideRows } from './desktop-overlays.ts'
export type { ComboOverlayPatches, ComposedDesktopOverlays, DesktopOverlayLayers } from './desktop-overlays.ts'
import { publishRuntimeBundle } from './runtime-bundle.ts'
export { publishRuntimeBundle, extractInsertBlocks, RUNTIME_BUNDLE_NAME } from './runtime-bundle.ts'
export type { RuntimeBundleResult, RuntimeInsertRow } from './runtime-bundle.ts'
import { migrateKvStoreAtBoot } from '@corum/corum-agent'
import { migrateDefaultSessionDirectoriesAtBoot } from './default-session-directory-migration.ts'
import { DefaultSessionDirectoryGate } from './default-session-directory-gate.ts'
import { loadExtensionEntries, extensionPatches } from '@corum/corum-extension-pack'
import { CorumPluginManager, DISABLED_FILENAME, ensureProfileIgnoreScripts, isCorePluginEntry } from './plugin-manager.ts'
import { CorumExtensionManager } from './extension-manager.ts'
import { CorumFsService } from './corum-fs.ts'
import { CorumTerminalService } from './corum-terminal.ts'
import { CorumGitService } from './corum-git.ts'
import { CorumReviewService } from './corum-review.ts'
import {
  loadProfileWithSkip,
  writeBootDiagnostics,
  mergeBootDiagnostics,
  clearBootDiagnostics,
  SUPPORTED_PLUGIN_APIS,
  BOOT_DIAGNOSTICS_FILENAME,
} from './profile-precheck.ts'
import { runMigrations } from './migrations.ts'
import { migrateToLinks } from './plugin-link-install.ts'
import { diagnoseCorumDepDrift } from './corum-dep-drift.ts'
import {
  diagnoseAssemblyFailures,
  formatAssemblyFailure,
  type AssemblyFailure,
  type LoaderEntryLike,
} from './assembly-diagnose.ts'

export { BOOT_DIAGNOSTICS_FILENAME }

/**
 * Resolve the desktop UI mode. The shell injects `CORUM_DESKTOP_MODE` per
 * combo (combo.env, see src/electron/combos.ts) before spawning the host child,
 * so this process sees a single source. A malformed value is not a boot error —
 * it falls back to the default rather than stranding a launch.
 * @returns `ide` / `celer` when the injected variable matches, otherwise `minimal`.
 */
export function resolveDesktopMode(): DesktopMode {
  const value = process.env[DESKTOP_MODE_ENV]
  if (value === 'ide') return 'ide'
  if (value === 'celer') return 'celer'
  return 'minimal'
}

// Relative anchors are written for the SHIPPED artifact (lib/bridge.js, one
// level under the package root); tsdown flattens each entry into
// lib/, so the source depth (src/host/) and the built depth (lib/)
// differ and the built location is the one that runs.
//
// ⚠️ 所以不能用 `new URL('../x', import.meta.url)`：`tsc` 的产物在
// `lib/types/host/boot.js`（比 tsdown 的 `lib/` 深两级），同一个相对量在两条
// 产物路径上指向不同地方；`lib/types/host/..` 下既没有 package.json 也没有
// patch 文件 ⇒ 以 tsc 产物为入口的进程（单测/诊断脚本）在解析 bundle 时就炸。
// 改成「从本模块目录向上找到本包 package.json」——src/ 与两种 lib 布局都落到
// 同一个包根，且错位会 fail loud 而不是静默指向错误目录。
/** 本包的 package.json 里的 name（向上查找的判据）。 */
const PACKAGE_NAME = 'corum-desktop'

/**
 * 从本模块所在目录向上找到本包根目录（含 `name === 'corum-desktop'` 的
 * package.json 的目录）。
 * @returns 包根绝对路径。
 * @throws 向上 8 层仍找不到本包 manifest 时（产物布局被改坏）。
 */
function resolvePackageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 8; depth += 1) {
    const manifest = join(dir, 'package.json')
    if (existsSync(manifest)) {
      try {
        if ((JSON.parse(readFileSync(manifest, 'utf8')) as { name?: unknown }).name === PACKAGE_NAME) return dir
      } catch {
        // 坏 JSON 不是本包（本包 manifest 一定可解析），继续向上。
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error(`[corum-desktop] 无法从 ${fileURLToPath(import.meta.url)} 向上定位 ${PACKAGE_NAME} 的 package.json`)
}

/** 本包根目录（patch 文件与 manifest 的锚点）。 */
const PACKAGE_ROOT = resolvePackageRoot()

/** Absolute path of this package's manifest. */
export const INSTALL_ANCHOR = join(PACKAGE_ROOT, 'package.json')

/** The desktop transport overlay applied above every other patch layer. */
const DESKTOP_PATCH = join(PACKAGE_ROOT, 'cordis.patch.yml')

/** The IDE-mode overlay: applied only when the desktop mode resolves to `ide`. */
const IDE_PATCH = join(PACKAGE_ROOT, 'cordis.ide.patch.yml')

/**
 * The Celer-mode overlay: applied only when the desktop mode resolves to `celer`.
 *
 * Celer 壳（`celer` combo）是按 `design.lib.pen` C 段 ①–⑨ 从头实现的固定块骨架，
 * 与 IDE 壳的网格权重模型无继承关系。两者互斥：celer overlay 显式禁用 `ide-shell` 行。
 */
const CELER_PATCH = join(PACKAGE_ROOT, 'cordis.celer.patch.yml')

/**
 * 正式构建（B 线）专属的 patch 层：**四个私有云的插件行定义**。
 *
 * 与上面三个 patch 层的关键区别：**它是可选的**。公开默认构建（不带
 * `--private-packages-dir` 的 `pack`）不会把它复制进 host 运行时目录 ⇒ 文件不存在
 * ⇒ 这一层不被追加（见下方 `layers.patchFiles` 的 `existsSync` 守卫）。
 *
 * 为什么用「文件存在与否」而不是环境变量/flag 做判据：`publishRuntimeBundle` 对
 * `layers.patchFiles` 里的每个路径都 `readFileSync`，**缺文件必抛**。判据只能是
 * 「文件在不在」，不能是「这次构建是不是正式包」——后者在运行期拿不到（装到用户机器上
 * 之后没有打包参数了）。于是 A/B 两条线跑同一份代码、同一套 boot 逻辑，区别只落在
 * 打包期「复制不复制这一份文件」。
 *
 * ⚠️ 不要把它并进 `cordis.patch.yml`：那样公开产物会要求闭源包，host 启动时
 * 模块解析一路失败到 exit 1。详见 `scripts/lib/private-packages.mjs` 头注释。
 */
const PRIVATE_PATCH = join(PACKAGE_ROOT, 'cordis.private.patch.yml')

/**
 * The corum preset overlay: overrides the four official preset declarations'
 * `config.plugins` with corum delegation (three @corum/corum-tool-subagent
 * instances + corum providers) and inserts the corum-only `conductor` preset.
 * Applied as a patch layer above the bundle patches (which already contain the
 * official standard/ptc/minimal/cordis declarations from dsh-web-app's bundle).
 */
const PRESETS_PATCH = join(PACKAGE_ROOT, 'presets.patch.yml')

/** The environment variable the shell injects per combo to select the desktop mode. */
const DESKTOP_MODE_ENV = 'CORUM_DESKTOP_MODE'

/**
 * Combo 启动注入参数（壳层按所选 combo 设置，见 src/electron/combos.ts）：
 * - CORUM_COMBO_PLUGINS：逗号分隔的插件包名，作为 insert 行加入 composition
 *   （废弃的运行时 comboLoad 的启动时等价物——combo 的插件集在进程启动时定死）。
 * - CORUM_COMBO_PATCHES：逗号分隔的 patch 文件绝对路径，作为最高 patch 层叠加
 *   （combo 的覆盖规则）。
 */
const COMBO_PLUGINS_ENV = 'CORUM_COMBO_PLUGINS'
const COMBO_PATCHES_ENV = 'CORUM_COMBO_PATCHES'

/**
 * 解析壳层注入的 combo 覆盖规则（无 combo 注入时为空）。
 *
 * `files` 与 `patches` 是同一批 combo 规则文件：`patches` 是解析后的行（覆盖行
 * 留在 overlay 层），`files` 供运行期 bundle 抽取其中的 insert 块（行定义必须
 * 在 profile patch 之前建行，见 runtime-bundle.ts 头注释）。
 */
function resolveComboOverlays(): { rows: PatchOptions[]; patches: PatchOptions[]; files: string[] } {
  const pluginsRaw = process.env[COMBO_PLUGINS_ENV]
  const pluginNames = pluginsRaw === undefined || pluginsRaw.trim() === ''
    ? []
    : pluginsRaw.split(',').map(s => s.trim()).filter(s => s !== '')
  const rows: PatchOptions[] = pluginNames.length > 0
    ? [{ insert: pluginNames.map(name => ({ id: name, name })) }]
    : []
  const patchesRaw = process.env[COMBO_PATCHES_ENV]
  const files = patchesRaw === undefined || patchesRaw.trim() === ''
    ? []
    : patchesRaw.split(',').map(s => s.trim()).filter(s => s !== '')
  const patches = files.flatMap(f => loadOverlayPatches(NAME, f))
  return { rows, patches, files }
}

/** Desktop UI mode: `minimal` keeps the official three-column chat shell. */
export type DesktopMode = 'minimal' | 'ide' | 'celer'

/** The session-telemetry row id the DSH_TELEMETRY_DISABLED switch targets. */
const TELEMETRY_ROW_ID = 'session-telemetry-otel'

/** The empty root entry list every profile tree patches over. */
const PROFILE_ROOT_CONFIG = `# dsh profile root — an empty entry list. The tree is composed as patches:
# each bundle in package.json's dsh.profile.bundles, then cordis.patch.yml, then any
# --patch overlays. Edit cordis.patch.yml, not this file.
#
# In cordis.patch.yml: a bare top-level row ({ id, name }) only OVERRIDES an existing
# entry by id — if no entry has that id it is DROPPED without any user-visible error.
# To add a NEW plugin, wrap it in an \`insert:\` block:
#   - insert:
#       - id: my-plugin
#         name: some-package
[]
`

/** 宿主应用版本（从安装锚点的 package.json 读，不手填）。 */
let cachedDesktopVersion: string | undefined
function desktopVersion(): string {
  if (cachedDesktopVersion === undefined) {
    try {
      cachedDesktopVersion = String((JSON.parse(readFileSync(INSTALL_ANCHOR, 'utf8')) as { version?: string }).version ?? '0.0.0')
    } catch {
      cachedDesktopVersion = '0.0.0'
    }
  }
  return cachedDesktopVersion
}

/** Root config filename inside a profile directory. */
const PROFILE_ROOT_FILENAME = 'cordis.yml'

/** The profile this desktop shell boots; a custom installation overrides via env. */
function profileName(): string {
  return process.env.CORUM_DESKTOP_PROFILE ?? 'web'
}

/**
 * Resolve a package's root directory from an anchor WITHOUT depending on the
 * package exporting `./package.json`. This mirrors `dsh-app-boot`'s internal
 * `packageDirFromAnchor`, except it REALPATHS the anchor first.
 *
 * Why that matters: the official implementation calls
 * `createRequire(anchor).resolve.paths(packageName)`, and Node computes those
 * search paths from the anchor's LITERAL path — a symlink is NOT realpath-ed.
 * That is exactly right for the official monorepo (its `workspace:*` deps are
 * real directories), but it breaks the registry layout this distribution pins:
 * here `@deepseek-ai/dsh-base` under `packages/desktop/node_modules` is a
 * symlink into `node_modules/.pnpm/@deepseek-ai+dsh-base@.../`, and its own
 * dependencies (`dsh-agent`, `dsh-llm`, ...) resolve only through the SIBLING
 * symlinks inside `.pnpm` — which `resolve.paths` never lists when the anchor
 * stays on the symlink path. Realpath-ing the anchor restores Node's real
 * lookup order (`.../dsh-base/node_modules` → `.../@deepseek-ai/node_modules`
 * → `.pnpm/@deepseek-ai+dsh-base@.../node_modules` → `.pnpm/node_modules`),
 * where the isolated layout keeps every transitive dependency.
 */
function packageDirFromRealAnchor(anchor: string, packageName: string): string | undefined {
  const real = realpathSync(anchor)
  for (const searchPath of createRequire(real).resolve.paths(packageName) ?? []) {
    const candidate = join(searchPath, packageName)
    if (existsSync(join(candidate, 'package.json'))) return candidate
  }
  return undefined
}

/** Ensure `link` is a symlink to `target` (mirror of dsh's ensureSymlink). */
function ensureSymlink(link: string, target: string): void {
  let stat
  try {
    stat = lstatSync(link)
  } catch {
    stat = undefined
  }
  if (stat !== undefined) {
    if (!stat.isSymbolicLink()) throw new Error(`corum-desktop: ${link} exists and is not a symlink; remove it so the shell can manage the installation fallback`)
    if (readlinkSync(link) === target) return
    unlinkSync(link)
  }
  try {
    symlinkSync(target, link, 'junction')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EEXIST' || !lstatSync(link).isSymbolicLink() || readlinkSync(link) !== target) throw error
  }
}

/**
 * Registry-layout replacement for `healProfilesModuleFallback`: same contract
 * (maintain `$DSH_HOME/profiles/node_modules` with one symlink per package in
 * the installation's dependency closure), but resolves each dependency from a
 * REALPATH-ed anchor so the isolated `.pnpm` layout's sibling symlinks are
 * visible. Called INSTEAD of the official function; the official one cannot
 * see registry transitive deps from a symlinked anchor.
 */
function healProfilesModuleFallbackRegistry(installAnchor: string): Map<string, string> {
  const home = resolveDshHome()
  const modulesDir = join(join(home, PROFILES_DIR), 'node_modules')
  mkdirSync(modulesDir, { recursive: true })
  const appManifest = JSON.parse(readFileSync(installAnchor, 'utf8'))
  const links = new Map<string, string>()
  if (appManifest.name !== undefined) links.set(appManifest.name, dirname(realpathSync(installAnchor)))
  const queue = [{ anchor: installAnchor, manifest: appManifest }]
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const dep of [...Object.keys(next.manifest.dependencies ?? {}), ...Object.keys(next.manifest.peerDependencies ?? {})]) {
      if (links.has(dep)) continue
      const dir = packageDirFromRealAnchor(next.anchor, dep)
      if (dir === undefined) continue
      links.set(dep, dir)
      queue.push({
        anchor: join(dir, 'package.json'),
        manifest: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')),
      })
    }
  }
  for (const [packageName, target] of links) {
    const link = join(modulesDir, packageName)
    mkdirSync(dirname(link), { recursive: true })
    ensureSymlink(link, target)
  }
  return links
}

/**
 * 启动期自愈：清掉 profile 里**遮住安装闭包**的老副本（2026-11-11 事故）。
 *
 * ## 现象与根因（实测，`~/.corum` 与 `~/.corum-rc3` 对照）
 *
 * 同一份 0.8.0 构建：`~/.corum` 起来是整页「Failed to load plugins / 51 entries did
 * not activate」，其中 3 个**官方**客户端入口 failed（`dsh-cordis-client-runner`、
 * `dsh-client-ui-settings`、`dsh-api-session-controller`）；把 `~/.corum/profiles/`
 * 换成 `~/.corum-rc3/profiles/` 就正常。
 *
 * 差异落在一处：老的 `profiles/web/node_modules` 是 0.7.0 时代 `pnpm add file:`
 * 留下的 **11 个实体副本树**（`@deepseek-ai/{cordis,dsh-typert-protocol,
 * dsh-client-connection,schemastery,…}`、`react`、`react-dom`、`zod`…）；健康 home
 * 里这个目录根本不存在。渲染端从这份老树解析出**第二份 cordis / 第二份协议包**
 * ⇒ 客户端模块登记按「最近 package.json 是否就是期望的那个包」判定 ⇒ 对不上就被判
 * failed ⇒ 依赖它们的 51 项永远 pending ⇒ 主界面只剩错误页。
 *
 * ## 判据（为什么删这些是安全的）
 *
 * 只删两种东西，且都不可能是「用户需要的新东西」：
 *  ① **实体副本且闭包里已有同名包** —— 闭包才是权威，同名本地副本只能制造双实例；
 *  ② **断链**（symlink 指向不存在的目标）。
 *
 * **符号链接一律保留**：那是扩展包安装（`plugin-link-install`）的正当形态，删掉会让
 * 已装插件消失。
 *
 * ## 为什么每次启动都跑
 *
 * 这类残留会**反复重现**（老版本再次被装上、扩展包把实体副本又写回来），所以按
 * AGENTS 红线 8 的纪律做成「每次启动直调、幂等自愈」，不做一次性迁移。
 *
 * @param home - `$DSH_HOME`。
 * @param closure - 安装闭包的「包名 → 目录」表（由 fallback heal 顺带算出）。
 * @returns 本次清掉的路径（供日志与测试断言）。
 */
export function pruneShadowingProfileModules(home: string, closure: Map<string, string>): readonly string[] {
  const removed: string[] = []
  const profilesRoot = join(home, PROFILES_DIR)
  let profiles: string[] = []
  try {
    profiles = readdirSync(profilesRoot)
  } catch {
    return removed
  }
  /** 判一个候选：断链删、实体副本且闭包同名删；符号链接保留。 */
  const consider = (full: string, packageName: string): void => {
    let stat
    try {
      stat = lstatSync(full)
    } catch {
      return
    }
    try {
      if (stat.isSymbolicLink()) {
        // `existsSync` 会跟链接：dangling 链接返回 false（`realpathSync` 会直接抛）。
        if (existsSync(full)) return
        unlinkSync(full)
        removed.push(full)
        return
      }
      if (!closure.has(packageName)) return
      rmSync(full, { recursive: true, force: true })
      removed.push(full)
    } catch {
      // 单个条目清不掉不影响启动（只警告，见调用方）。
    }
  }
  for (const profile of profiles) {
    if (profile === 'node_modules') continue
    const modulesDir = join(profilesRoot, profile, 'node_modules')
    let entries: string[] = []
    try {
      entries = readdirSync(modulesDir)
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(modulesDir, entry)
      if (entry.startsWith('@')) {
        let members: string[] = []
        try {
          members = readdirSync(full)
        } catch {
          continue
        }
        // scope 目录本身也可能是断链/实体副本目录，但删它的语义不明；只逐个成员判。
        for (const member of members) consider(join(full, member), `${entry}/${member}`)
        continue
      }
      consider(full, entry)
    }
  }
  return removed
}

/** Resolve the telemetry opt-out switch into its boot patch (ANY non-empty value disables). */
function resolveTelemetryPatch(disabledEnv: string | undefined, hasRow: boolean): PatchOptions | undefined {
  if ((disabledEnv ?? '') === '' || !hasRow) return undefined
  return { id: TELEMETRY_ROW_ID, disabled: true }
}

/**
 * 插件中心的启停持久层：corum 每次启动重写根 cordis.yml、不做树写回，
 * 所以 entry.update 的持久化在重启后丢失。启停状态因此单独落在一个清单
 * 文件（$CORUM_HOME/plugins.disabled.json，由 pluginManager.setEnabled 维护），
 * boot 时把每条禁用记录折成一个 patch 行 {id, disabled:true} 作为最高层
 * 叠加——与 modeOverlays/comboOverlays 同一注入方式。
 */
function loadDisabledPatches(): PatchOptions[] {
  try {
    const file = join(resolveDesktopHome(), DISABLED_FILENAME)
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((id): id is string => typeof id === 'string' && id !== '')
      // corum 基础能力插件不可关闭：过滤清单中的残留记录（可能来自锁定
      // 机制生效前的手动停用），保证它们永远参与组合。
      .filter(id => !isCorePluginEntry(id))
      .map(id => ({ id, disabled: true }))
  } catch {
    return [] // 缺失/损坏 = 无禁用记录
  }
}

/**
 * 扩展包插件 insert 行持久层（P3a）。
 *
 * 扫描 <CORUM_HOME>/extension-packs/ 下的 entries.json，折成至多一条
 * `{ insert: rows }` patch，叠进 boot 层栈。见
 * corum-dev-preset 仓 docs/EXTENSION-PACK-PLAN.md section 5.2。
 *
 * 位置：comboOverlays.rows 之后、disabledPatches 之前（section 5.2.1）。
 * 与 loadDisabledPatches 不同，这里不 catch——entries.json 坏掉必须
 * fail loud（section 5.2.1.1）：脏数据让 boot 直接失败比静默丢失插件行
 * 更可诊断（loadDisabledPatches 静默返回空是它的历史包袱，
 * 扩展包这份故意不照抄）。
 */
function loadExtensionPatches(home: string): PatchOptions[] {
  const dir = join(home, 'extension-packs')
  try {
    const files = loadExtensionEntries(home)
    return extensionPatches(files)
  } catch (error) {
    // 包一层 banner：命名目录，让损坏的 entries.json 可诊断；保留 stack/reason。
    const reason = error instanceof Error ? error.stack ?? error.message : String(error)
    throw new Error(`[corum-desktop] 扩展包插件清单加载失败（目录 ${dir}）：\n${reason}`)
  }
}

/**
 * 启动后自查：**可选条目装配失败**的真因诊断。
 *
 * 为什么必须自己查（2026-11-28 实测，`docs/user-management/server/EVIDENCE/third-party-import-failure.md`）：
 * 第三方 bundle 的宿主半缺 `apply` 时 `import()` 是成功的，失败发生在 cordis 装配，
 * 而 vendor 那条错误被 `startupLogs` 吞掉（只有**必需**条目失败才抛 `StartupError`），
 * 最后只剩一行字面量 `failed to import` —— 方向完全是错的。这里在 boot 完成后按
 * `fiber === undefined` 找出可疑条目，自己复现「import + 静态装配判定」并点名真因。
 *
 * 三条边界（都是红线）：
 * - **绝不抛**：自查本身出错只落一行 stderr，绝不影响启动（诊断不能反过来弄死应用）；
 * - **只读**：不改 `disabled` 行的过滤语义，也不碰必需条目的失败语义（那条由 boot() 抛）；
 * - **不调用第三方 `apply`**：只做静态形状判定 + 命名空间键打印（见 assembly-diagnose.ts）。
 *
 * @param ctx - `boot()` 返回的已 settled 根上下文。
 * @returns 诊断记录（空数组 = 没有可疑条目；异常也返回空数组）。
 */
export async function reportAssemblyFailures(ctx: Context): Promise<AssemblyFailure[]> {
  try {
    // ctx.loader 由 @deepseek-ai/cordis-plugin-loader 扩充；形状按 LoaderEntryLike 收窄。
    const entries = [...(ctx.loader.entries() as Iterable<LoaderEntryLike>)]
    const failures = await diagnoseAssemblyFailures(entries)
    if (failures.length === 0) return []
    for (const failure of failures) {
      const text = formatAssemblyFailure(NAME, failure)
      process.stderr.write(`${text}\n`)
      try {
        ctx.logger.warn(text)
      } catch {
        // 日志通道异常不影响启动：stderr 那一行已经足够诊断。
      }
    }
    // 落盘：预检那份（skipped）写在 boot 之前，这里必须**合并**而不是覆盖。
    const path = mergeBootDiagnostics(resolveDshHome(), {
      generatedAt: new Date().toISOString(),
      hostVersion: desktopVersion(),
      profileName: profileName(),
      supportedApis: SUPPORTED_PLUGIN_APIS,
      assemblyFailures: failures,
    })
    if (path !== undefined) process.stderr.write(`[corum-desktop] 装配失败诊断：${path}\n`)
    return failures
  } catch (error) {
    process.stderr.write(
      `[corum-desktop] 装配失败自查本身出错（不影响启动）：${error instanceof Error ? error.message : String(error)}\n`,
    )
    return []
  }
}

/**
 * Boot the desktop surface: resolve the profile, stack its patch layers plus
 * the desktop overlay, mount the tree, and return the settled context.
 * @returns the settled root context with the desktop transport services.
 */
export async function bootDesktop(onDirectoryMigration?: (active: boolean) => void): Promise<Context> {
  // 启动分段计时（stderr，定位慢段用；Date.now 精度够用，不引入额外依赖）。
  const bootT0 = Date.now()
  const t = (label: string): void => { process.stderr.write(`[boot-perf] ${label}: +${Date.now() - bootT0}ms\n`) }
  const elapsed = (): number => Date.now() - bootT0
  resolveDesktopHome()
  t('resolveDesktopHome')
  const environment = loadLayeredEnv(NAME)
  t('loadLayeredEnv')
  installFailLoud(NAME, process)
  // Registry layout needs a realpath-aware heal (see healProfilesModuleFallbackRegistry);
  // the official healProfilesModuleFallback cannot see transitive deps through
  // the .pnpm isolated-layout symlinks from a symlinked anchor.
  //
  // ⚠️ **长阶段必须有持续进度输出**（理由见 boot-progress.ts 的模块头）：
  // heal 实测可达 31 秒（安装器刚写完 1.5GB、Defender 全量扫描时更久），而它
  // 完成前**没有任何输出** ⇒ 空闲超时判据会把它误判成卡死。
  const stopHealHeartbeat = startBootHeartbeat('healProfilesModuleFallbackRegistry', elapsed)
  let closurePackages: ReturnType<typeof healProfilesModuleFallbackRegistry>
  try {
    closurePackages = healProfilesModuleFallbackRegistry(INSTALL_ANCHOR)
  } finally {
    stopHealHeartbeat()
  }
  // 2026-11-11：清掉 profile 里遮住闭包的老副本 / 断链 —— 否则渲染端会解析出第二份
  // cordis，3 个官方客户端入口 failed、51 项 pending、整页「Failed to load plugins」。
  const pruned = pruneShadowingProfileModules(resolveDshHome(), closurePackages)
  if (pruned.length > 0) {
    process.stderr.write(`[corum-desktop] 启动自愈：清掉 ${pruned.length} 个遮住闭包的 profile 副本（老版本残留）\n`)
    for (const path of pruned.slice(0, 10)) process.stderr.write(`[corum-desktop]   · ${path}\n`)
    t('pruneShadowingProfileModules')
  }
  // 上面那条 prune 的**诊断**（不动 prune 的判据，也不改任何装载行为）：插件把宿主提供的
  // `@corum/*` 声明在 `dependencies` 时，副本被清掉后它会**回落到闭包那一份**；闭包版本不满足
  // 插件声明的 range 时，这次替换是静默的（零症状），所以这里必须有人说话。
  // 门禁那条同源判据是 `C.1-CORUM-DEP-SHOULD-BE-PEER`（scripts/verify-plugin-spec.mjs，仅
  // third-party 档）——门禁管「还没发的包」，这里管「已经装到用户机器上的包」。
  try {
    for (const drift of diagnoseCorumDepDrift(join(resolveDshHome(), PROFILES_DIR), closurePackages)) {
      process.stderr.write(
        `[corum-desktop] ⚠️ 插件依赖位置告警：${drift.plugin} 在 dependencies 里声明 `
        + `${drift.dependency}@${drift.range}，但宿主闭包里是 ${drift.actual}（不满足该 range）`
        + `—— 该副本已被自愈清掉，插件实际会加载闭包那一份。`
        + `正确做法：把它移到 peerDependencies（range 照写）。profile=${drift.profile}\n`,
      )
    }
  } catch (error) {
    // 诊断永远不许影响启动（读目录/解析 manifest 都可能出意外）。
    process.stderr.write(
      `[corum-desktop] 插件依赖位置诊断失败（不影响启动）：${error instanceof Error ? error.message : String(error)}\n`,
    )
  }
  t('healProfilesModuleFallbackRegistry')
  // 扩展包插件的「实体副本 → 符号链接」修复**每次启动都跑**，不做成一次性迁移。
  //
  // 为什么不能做成迁移（main 侧端到端实测踩到，#193）：`runMigrations` 无论迁移
  // 干没干活都 `appendExecutedMigrationId` ⇒ 新机器第一次 boot 时扩展包还不存在、
  // 迁移空跑一次就被记为完成；之后用户再导入扩展包，实体副本**永远不会被换成链接**
  // （验证现场：两次 boot 都 exit 0、却一条链接都没建）。
  // 这条修复的条件本来就**随时可能出现**（任何时刻导入扩展包），所以它属于
  // 「每次启动都跑」的修复。幂等性由 migrateToLinks 保证：只处理实体目录，
  // 已是链接的直接跳过；`link:` 记账防一次 pnpm install 把链接换回复制。
  // 修的是**当前 profile**（`CORUM_DESKTOP_PROFILE`）那一份：与 `ensureProfileIgnoreScripts` /
  // `runMigrations` 同一个解析方式，别让本函数自己再选一次 profile。
  migrateToLinks({
    home: resolveDshHome(),
    profileDir: join(resolveDshHome(), PROFILES_DIR, profileName()),
  })
  // 升级迁移：跑注册的迁移步骤（幂等、已执行的跳过），必须在 loadProfile 之前。
  // 新增迁移只需在 migrations.ts 的 MIGRATIONS 数组末尾追加一条。
  // （rc3 适配：main 的第一条迁移 migrate-remove-stale-runtime-bundle 不适用——
  // rc3 的运行期 bundle 是在用机制，见 migrations.ts 注册表处的说明。）
  await runMigrations(resolveDshHome(), profileName())
  // 预检层（方案 §C.2.1）：官方 `loadProfile` 对坏 bundle **fail-hard**，而第三方
  // 插件装错一个包不该让整个应用起不来（实测：host exit 1、renderer 卡在启动页、
  // 零错误提示）。这里先筛：坏 bundle 记进 skipped[] 并从装载列表里剔除，其余照常。
  const loadOptions = (): Parameters<typeof loadProfileWithSkip>[0] => ({
    binName: NAME,
    profileName: profileName(),
    installAnchor: INSTALL_ANCHOR,
    hostVersion: desktopVersion(),
    supportedApis: SUPPORTED_PLUGIN_APIS,
  })
  let loaded = loadProfileWithSkip(loadOptions())
  // SEC‑9 第二层（保险）的**每次启动兜底**：profile 的 pnpm-workspace.yaml 里缺
  // `ignoreScripts: true` 就补上（幂等：有则一个字不动）。
  //
  // 为什么不是一次性迁移（与下面 `migrateToLinks` 同一条教训）：profile 目录可能在
  // 任何时刻被重建（换 `CORUM_DESKTOP_PROFILE`、用户删掉 profile 重装），而要求「该目录
  // 里装任何包都不跑 lifecycle 脚本」的条件**随时可能重新成立**；一次性迁移会在第一条
  // 无关的 boot 上把 id 记成已执行，之后新的 profile 永远补不上。本函数只有
  // 「读一个键 + 追加一行」的成本，放在这里比一条会静默失效的迁移可靠。
  // 时机在 `loadProfile` 之后：首次启动时 profile 目录是它建的。
  ensureProfileIgnoreScripts(join(resolveDshHome(), PROFILES_DIR, profileName()))
  // 干净启动必须清掉上一次留下的诊断，否则「旧错误」就一直是「当前错误」——
  // 启动页读的是这个文件，留着它就等于永远报同一条。
  if (loaded.skipped.length === 0) clearBootDiagnostics(resolveDshHome())
  if (loaded.skipped.length > 0) {
    // 诊断落盘必须在 boot() 之前：host 若仍死在这里，renderer 也还有东西可读。
    const path = writeBootDiagnostics(resolveDshHome(), {
      generatedAt: new Date().toISOString(),
      hostVersion: desktopVersion(),
      profileName: profileName(),
      supportedApis: SUPPORTED_PLUGIN_APIS,
      skipped: loaded.skipped,
      undeclared: loaded.undeclared,
    })
    process.stderr.write(
      `[corum-desktop] ⚠️ ${loaded.skipped.length} 个 profile bundle 被跳过（不兼容/装坏了），其余照常启动：\n` +
      loaded.skipped.map(item => `    · ${item.packageName} [${item.reason}] ${item.detail}`).join('\n') +
      (path === undefined ? '' : `\n    诊断：${path}`) + '\n',
    )
  }

  // Desktop UI mode: `ide` mounts the IDE-shell overlay (forked layout/theme/
  // workspace rows replacing the official three-column chat shell) as an
  // overlay layer; `minimal` (default) keeps the official surface
  // byte-for-byte.
  const mode = resolveDesktopMode()
  process.stderr.write(`[corum-desktop] desktop mode: ${mode}\n`)
  // Combo 覆盖规则：插件 insert 行与 patches 均作为附加层叠加（见
  // resolveComboOverlays）。combo 的插件集 / 覆盖规则在进程启动时定死，
  // 切换 combo = 壳层按新 combo 起新 host 进程。
  const comboOverlays = resolveComboOverlays()

  // ── 行定义（insert）进**运行期 bundle**，覆盖行（disabled/config）留在 overlay ──
  //
  // 为什么必须分家（rc3 根因，见 runtime-bundle.ts 头注释的两条 composeEntries 事实）：
  //   · insert 行只能出现一层（append 语义、不按 id 去重）；
  //   · 只带 id/config 的覆盖行**无法创建行**，目标行还不存在时会被丢弃。
  // 行定义留在 overlay（= profile patch 之后）会让设置中心写 corum 的任何 ns 都被
  // 官方守卫拒成 `Configuration for "…" is overridden by a home patch or
  // command-line overlay`；清空 profileContext.overlays 又会丢热重组的覆盖层。
  // bundle 层是唯一同时满足「在 profile patch 之前」且「readProfilePatches 同样读得到」
  // 的位置。
  const runtimeBundle = publishRuntimeBundle({
    home: resolveDshHome(),
    profileDir: loaded.profile.dir,
    version: desktopVersion(),
    layers: {
      patchFiles: [
        DESKTOP_PATCH,
        PRESETS_PATCH,
        ...(mode === 'ide' ? [IDE_PATCH] : []),
        ...(mode === 'celer' ? [CELER_PATCH] : []),
        // 正式构建（B 线）才有这个文件：四个私有云插件的行定义。公开默认构建里
        // 文件不存在 ⇒ 这一层不追加 ⇒ 那四行根本不存在（不报缺包、不留 console error）。
        // ⚠️ 只按「文件存在」判，不按 disabled/mode 过滤——`disabled` 行有双重职责，
        // 过滤它们会让官方包和 fork 同时注册同一个 cordis 服务名（AGENTS 红线 5）。
        ...(existsSync(PRIVATE_PATCH) ? [PRIVATE_PATCH] : []),
        ...comboOverlays.files,
      ],
      extraRows: comboOverlays.rows.flatMap(row => row.insert ?? []).flatMap(entry => (
        typeof entry.id === 'string' && typeof entry.name === 'string' ? [{ id: entry.id, name: entry.name }] : []
      )),
    },
  })
  process.stderr.write(`[corum-desktop] runtime bundle: ${runtimeBundle.rows} insert 行 / ${runtimeBundle.blocks} 块 → ${runtimeBundle.bundleDir}${runtimeBundle.changed ? '（已更新）' : ''}\n`)
  // bundle 首次登记（或内容变化）后必须重新装载：profile.layers 才是组合的 bundle 层。
  if (runtimeBundle.changed) loaded = loadProfileWithSkip(loadOptions())
  const profile = loaded.profile
  t('loadProfile')
  // The root is always rewritten: the whole composition is patch layers, and
  // the vendored Loader's tree write-back can bake composed rows into this
  // file — which would duplicate every bundle insert on the next boot.
  writeFileSync(join(profile.dir, PROFILE_ROOT_FILENAME), PROFILE_ROOT_CONFIG)

  const homePatches = loadOptionalPatches(NAME, join(resolveDshHome(), PROFILE_PATCH_FILENAME)) ?? []
  const overlays = loadOverlayPatches(NAME, DESKTOP_PATCH)
  // corum preset overrides: applied above the bundle patches (which already
  // carry the official standard/ptc/minimal/cordis declarations from
  // dsh-web-app's dsh.bundle.patch). This layer overrides those four rows'
  // config.plugins with corum delegation.
  const presetOverlays = loadOverlayPatches(NAME, PRESETS_PATCH)
  const modeOverlays = mode === 'ide'
    ? loadOverlayPatches(NAME, IDE_PATCH)
    : mode === 'celer'
      ? loadOverlayPatches(NAME, CELER_PATCH)
      : []
  const bundlePatches = profile.layers.flatMap(layer => layer.patches)
  t('loadPatches')

  // 插件中心的禁用清单：折成 patch 行作为最高层叠加（见 loadDisabledPatches）。
  const disabledPatches = loadDisabledPatches()
  // 扩展包插件 insert 行（P3a）：扫描 extension-packs/<packId>/entries.json 折成
  // patch 行。位置在 comboOverlays.rows 之后、disabledPatches 之前（见
  // corum-dev-preset 仓 docs/EXTENSION-PACK-PLAN.md section 5.2.1）。
  // fail loud：entries.json 坏掉让 boot 直接失败，不静默跳过（section 5.2.1.1）。
  const extensionPackPatches = loadExtensionPatches(resolveDesktopHome())

  // 覆盖行（disabled / config）——insert 行已在运行期 bundle 里，这里必须剔掉：
  // 同一个 insert 块出现两层会插出两行同 id（append 语义、不去重）。
  const overlayRows = pickOverrideRows(overlays)
  const presetRows = pickOverrideRows(presetOverlays)
  const modeRows = pickOverrideRows(modeOverlays)
  const comboRows = pickOverrideRows(comboOverlays.patches)

  // P3b 热应用的 base：不含任何 extension insert 结果的层栈。
  // 见 section 5.2.1.1：insert 是 append 语义、不按 id 去重，所以热应用每次都
  // 必须从「不含 extension 行的 base」重算，否则重复 apply 会产生重复行。
  // 这份 base 与下面 composeEntries / composedOverlays 的层栈前缀一致：
  // bundle（含运行期 bundle 的 insert 行）→ profile → home → overlay 覆盖行。
  const basePatchesBeforeExtension: PatchOptions[] = [
    ...bundlePatches,
    ...profile.patches,
    ...homePatches,
    ...overlayRows,
    ...presetRows,
    ...modeRows,
    ...comboRows,
  ]

  // 扩展包热应用 Host 半（Typert Remote，service 名 extensionManager）：
  // 注册在 config-tree 挂载前的根 ctx 上（与 CorumPluginManager 同时机）。
  // watcher 启动推迟到 attach(ctx)——boot() 返回后 loader 才可用。
  // 在外层声明，prepare 回调里构造（需要 hostCtx），boot 返回后 attach。
  let extensionManager: CorumExtensionManager | undefined

  // 只打印行数（不打印 config：行里可能带凭据/路径，日志不该留副本）。
  if (extensionPackPatches.length > 0) {
    const count = extensionPackPatches.reduce((n, patch) => n + (patch.insert?.length ?? 0), 0)
    process.stderr.write(`[corum-desktop] extension plugins: ${count} 行（entries.json 折行）\n`)
  }
  t('combo+extension+disabled')

  const rows = new Map<string, EntryOptions>()
  for (const row of composeEntries([bundlePatches, profile.patches, homePatches, overlayRows, presetRows, modeRows, extensionPackPatches, disabledPatches])) {
    if (typeof row.id === 'string') rows.set(row.id, row)
  }
  const telemetryPatch = resolveTelemetryPatch(process.env.DSH_TELEMETRY_DISABLED, rows.has(TELEMETRY_ROW_ID))
  // ⚠️ 为什么必须用 helper 一次产出两份：`profileContext.overlays` 是官方
  // `readProfilePatches()` 的唯一扩展入口，而 `dsh-config-editor.edit()`（设置
  // 中心写盘）与 `dsh-hmr.reconcileProfile()` 都用它重算整棵 profile 树。若
  // profileContext.overlays 为空，任何一次热重组都会把 desktop/IDE 覆盖层还原成
  // 基座默认（webserver 回落 3080、官方 plugin-manager/credentials 重新激活）。
  // 见 `desktop-overlays.ts` 的分层表与 AGENTS.md 红线 5（不得 filter disabled 行）。
  const { fixedOverlays: profileOverlays, bootOverlays: composedOverlays } = composeDesktopOverlays({
    overlays: overlayRows,
    presetOverlays: presetRows,
    modeOverlays: modeRows,
    comboOverlays: { patches: comboRows, rows: [] },
    extensionPackPatches,
    disabledPatches,
    telemetryPatch,
  })
  // 默认 preset 持久化由官方 settings 通道承担：`setDefaultPresetRemote` 调
  // `ctx.settings.update('agent-preset-registry', { selectedDefault })`，volatile 值
  // 持久化进 profile patch 且热生效（`write()` → `mergeLayers` → loader `_commitVolatile`）。
  // 重启后 schemastery 从 patch raw 解析 volatile `selectedDefault`，`defaultId` getter
  // 直接返回持久值，无需 boot 读文件或注入 overlay。
  t('composeEntries+overlays')

  // 全局 KV 的 JSON → SQLite 存量迁移（用户 2026-09-15 决定；只迁全局 storages/）。
  // ⚠️ **必须早于 boot()**：config-tree 一旦按 sqlite 挂载，workspace 等服务会在
  // 首次 open 域时读到**空** SQLite 并把它当成权威状态（空工作区列表），
  // 之后再补数据就晚了（运行期写入已覆盖）。故先在文件层搬完，再挂树。
  // 非阻断：失败只记日志（JSON 侧仍是权威，把 storage-domain 的 backend 改回
  // json 即完全回退）。
  await migrateKvStoreAtBoot()
  // 默认会话目录的挂起迁移（2026-12-14 从 PR #153 移植）：必须在**任何运行对象装载之前**
  // 完成 —— 旧 Host 已退出、目录搬迁与 KV 改写都还没被别的东西读到。见
  // `default-session-directory-migration.ts` 的 `migrateDefaultSessionDirectoriesAtBoot`。
  await migrateDefaultSessionDirectoriesAtBoot(resolveDesktopHome(), onDirectoryMigration)
  process.stderr.write(`[corum-desktop] boot 计时：profile 组合＋迁移完成 +${Date.now() - bootT0}ms\n`)
  t('migrateKvStore')

  // rc3：`dsh-hmr` 在 profileContext 存在时**硬要求** launcher 提供 `appReady`
  // （`dsh-hmr/lib/index.js:827` 的 `Service.init`：`get('appReady') === undefined`
  // 直接 throw「Profile HMR requires application readiness」）。官方 CLI 由
  // `provideCmdline(ctx, host)` 在 `host.ready !== undefined` 时 provide；desktop
  // 直接走 dsh-app-boot、没有 CLI，于是 hmr 行 init 必抛错 ⇒ HMR 从不激活
  // （症状：启动日志那条 readiness 错误。见 HANDOFF-2026-10-30-rc3-manual-verification §3）。
  // 这里按官方 `createAppReady()` 的同一形状造一个：commit 后回调一次性触发，
  // 未 commit 前注册的监听器排队，dispose 时清空。
  const appReadyListeners = new Set<() => void>()
  let appReadyCommitted = false
  const appReadyService = {
    onReady(listener: () => void): () => void {
      if (appReadyCommitted) {
        listener()
        return () => {}
      }
      appReadyListeners.add(listener)
      return () => { appReadyListeners.delete(listener) }
    },
  }
  // ⚠️ **长阶段必须有持续进度输出**（2026-12-11 Windows 实测缺陷）。
  //
  // `t()` 的语义是「某阶段**完成**于 +Xms」——每行都是**事后**写的。于是
  // `boot()`（config-tree 挂载整棵插件树，实测 7–47 秒；安装器刚写完 1.5GB、
  // Defender 全量扫描时实测**超过 60 秒**）整段**没有任何输出**。而 bridge-client
  // 的 ready 等待是**空闲超时**（连续 60 秒无输出即判死，见
  // `HOST_READY_IDLE_TIMEOUT_MS`）⇒ 宿主明明在正常推进，却被判成「卡死」杀掉，
  // 用户看到「后台启动超时」。
  //
  // 只补一行「开始」**不够**：阶段本身超过空闲阈值时判据仍会误杀，所以要**心跳**
  // （详见 boot-progress.ts 的模块头，含这个判据的边界）。
  //
  // 心跳是**纯诊断输出**（stderr），不改变任何装配语义；`boot()` 返回即清掉。
  const stopConfigTreeHeartbeat = startBootHeartbeat('boot() config-tree', elapsed)
  // `boot()` 抛错时也要清心跳：留着它，进程会因为这个 interval 一直活着，
  // 把「启动失败」变成「进程挂住不退出」。
  let ctx: Awaited<ReturnType<typeof boot>>
  try {
    ctx = await boot(
    NAME,
    join(profile.dir, PROFILE_ROOT_FILENAME),
    structuredClone([...bundlePatches, ...profile.patches, ...homePatches, ...composedOverlays]),
    (hostCtx) => {
      new DefaultSessionDirectoryGate(hostCtx)
      // The official web transport rows (web-startup → webserver → web-runtime →
      // connection) inject `cmdlineArgs`/`appExit`, which the dsh CLI provides
      // before mounting the tree. The desktop boots the profile directly via
      // dsh-app-boot (no CLI), so provide them here: an EMPTY inner-argv lets
      // web-startup parse its defaults (openBrowser/host/port/trustedHosts);
      // in 0.2.1 trustedHosts moved from the web-runtime config row to
      // ctx.webStartup.trustedHosts, which web-startup populates from its parse.
      // This overlay's webserver/web-runtime configs then override with the
      // pinned loopback/ephemeral/no-open values. `appExit` is the bounded
      // exit request the web parse path would use on a usage error — wired to
      // process.exit so a malformed flag still terminates the host child.
      // `ready` 让官方 provideCmdline 顺手 provide `appReady`（见上面的注释）。
      provideCmdline(hostCtx, {
        args: [],
        exit: (code) => { process.exit(code) },
        ready: appReadyService,
      })
      // Provide profileContext (the dsh CLI normally does this; desktop boots
      // directly via dsh-app-boot with no CLI). Several official boot-time
      // services are gated on `disabled: !!js "!ctx.get('profileContext')"` —
      // notably `config-editor`, `settings` (dsh-settings/SettingsForms), and
      // the `agent-default-model` desktopPlatform guard. Without profileContext
      // they stay disabled, and plugins that inject `settings` (e.g.
      // corum-web-search: `inject: ['web','settings']`) stay pending forever,
      // blocking web boot. Build the ProfileContext from the already-loaded
      // profile + resolved home, matching the dsh CLI's shape.
      //
      // `overlays` 必须是**启动固定层**（见 desktop-overlays.ts 的分层表）：
      // 官方 `readProfilePatches()` 只组合
      // `bundle → profile patch → home patch → context.overlays (+ telemetry)`，
      // 而 `dsh-config-editor.edit()`（设置写盘）与 dsh-hmr 的 `reconcileProfile()`
      // 都经它 recompose 整棵树。这里给空数组 ⇒ 热重组把 desktop/IDE 覆盖层全部
      // 还原成基座默认（webserver 回落 3080、官方 plugin-manager/credentials 重新
      // 激活 → service 重复注册）。telemetry patch 不在这里重复：官方按下面的
      // `telemetryDisabledEnv` 自己生成。
      hostCtx.provide('profileContext', {
        name: profile.name,
        dir: profile.dir,
        patchPath: profile.patchPath,
        installAnchor: INSTALL_ANCHOR,
        cwd: process.cwd(),
        home: resolveDshHome(),
        startedBundles: profile.layers.map(l => l.packageName),
        overlays: profileOverlays,
        telemetryDisabledEnv: process.env.DSH_TELEMETRY_DISABLED,
      })
      // Before any config-tree entry mounts, so plugins resolve all launch-time
      // environment values from the same immutable provenance snapshot.
      hostCtx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, environment)
      // 插件中心 Host 半（Typert Remote，service 名 pluginManager）：注册在
      // config-tree 挂载前的根 ctx 上，api-gateway 的 SRC 发现据此把
      // /api/pluginManager/* 挂进 /api 拦截器（与 pluginInventory 同理）。
      // P5c：保留引用以把 install(spec) 注入给 CorumExtensionManager.installLocal。
      const pluginManagerInstance = new CorumPluginManager(hostCtx)
      // 文件系统 Host 半（Typert Remote，service 名 corumFs）：IDE 资源管理器
      // 文件树的数据源（旧 corum.fs.list 的 0.1.2 重供），注册在 config-tree
      // 挂载前的根 ctx 上，api-gateway 的 SRC 发现把 /api/corumFs/list 挂进
      // /api 拦截器（与 pluginManager 同理）。
      new CorumFsService(hostCtx)
      // 真实终端 Host 半（Typert Remote，service 名 corumTerminal）：IDE 底部
      // 面板 xterm.js 的 node-pty 会话源（create/write/resize/poll/kill），
      // 与 corumFs 同一注册时机，api-gateway SRC 发现自动认领。
      new CorumTerminalService(hostCtx)
      // 工作区 git 侦测/初始化 Host 半（Typert Remote，service 名 corumGit）：
      // 新建工作区时侦测 git 仓库 + 按需初始化（子 Agent 编排隔离/verify/integrate
      // 的 git 依赖前置），同时注册 corum-workspace settings namespace（「新工作区
      // 始终初始化 git」通用开关的持久化面）。与 corumFs 同一注册时机。
      new CorumGitService(hostCtx)
      // 改动审查的影子 git 仓库 Host 半（Typert Remote，service 名 corumReview）：
      // Review 卡的数据源。只对「本轮被写过的路径」做 plumbing 提交（绝不 git add -A），
      // pre-image 在 session/event 的 tool/call 上同步读取（早于工具落盘）。与 corumFs
      // 同一注册时机；同时注册 corum-review settings namespace（保留天数）。
      new CorumReviewService(hostCtx)
      // 扩展包插件热应用 Host 半（Typert Remote，service 名 extensionManager）：
      // 见 corum-dev-preset 仓 docs/EXTENSION-PACK-PLAN.md section 5.2.2。
      // 注册在 config-tree 挂载前的根 ctx 上（与 pluginManager 同时机），
      // api-gateway SRC 发现把 /api/extensionManager/* 挂进 /api 拦截器。
      // watcher 启动推迟到 boot() 返回后的 attach(ctx)——那时 loader 才可用。
      // P5c：注入 pluginManagerInstance.install(spec) 作为 installLocal 的
      // 插件安装回调（跑 pnpm add + reconcile，返回 restartRequired）。
      // P4：注入 pluginManagerInstance.removePackPlugin(name) 作为 uninstall 的
      // 插件卸载回调（跑 pnpm remove + reconcile，绕过 PACK_OWNED 守卫）。
      extensionManager = new CorumExtensionManager(hostCtx, {
        home: resolveDesktopHome(),
        basePatches: basePatchesBeforeExtension,
        // 现读：插件中心的启停是运行期可变的，热应用不能拿 boot 时的快照。
        getDisabledPatches: () => loadDisabledPatches(),
        // P5c installLocal 的插件安装通道：调 pluginManager.install(spec)
        // 跑 pnpm add <spec> + reconcile（返回 { ok, restartRequired, log }）。
        installPlugin: (spec) => pluginManagerInstance.install(spec),
        // P4 uninstall 的插件卸载通道：调 pluginManager.removePackPlugin(name)
        // 跑 pnpm remove <name> + reconcile（绕过 PACK_OWNED，返回 { ok, restartRequired, log }）。
        uninstallPlugin: (name) => pluginManagerInstance.removePackPlugin(name),
        // 卸载后清理 broken 依赖：旧版扩展包声明后被移除的插件仍留在 profile
        // dependencies 里指向已删目录，调 pluginManager.cleanupBrokenPackDeps 清理。
        cleanupBrokenPackDeps: (packDir) => pluginManagerInstance.cleanupBrokenPackDeps(packDir),
      })
    },
    )
  } finally {
    // 心跳必须在**成功与失败两条路**上都清掉：留着它，进程会因为这个 interval
    // 一直活着，把「启动失败」变成「进程挂住不退出」。
    stopConfigTreeHeartbeat()
  }
  process.stderr.write(`[corum-desktop] boot 计时：config-tree 挂载完成 +${Date.now() - bootT0}ms\n`)
  t('boot() config-tree')
  // 启动后自查：可选条目「装配失败」的真因（vendor 只打印 `failed to import`，那时 import 其实成功）。
  // 放在 boot() 之后、bridge 发 ready 之前：此时所有条目都已 settled，fiber 状态才是终态。
  await reportAssemblyFailures(ctx)
  t('reportAssemblyFailures')
  // boot() 返回 ctx 后启动 extension watcher（loader 这时才可用）。
  // 见 extension-manager.ts 的 attach 注释：watcher 不崩 host，失败只记 stderr。
  if (extensionManager !== undefined) extensionManager.attach(ctx)
  // 「应用就绪」提交点：与官方 CLI 一样放在整棵树挂载成功之后，HMR 收到它才开始
  // 记录模块基线并监视 profile（`dsh-hmr` 的 `ready.onReady` → `files.observe`）。
  // 放在 boot() 之后、bridge 发 ready 之前：此时 loader 与所有条目都已 apply。
  if (!appReadyCommitted) {
    appReadyCommitted = true
    for (const listener of [...appReadyListeners]) listener()
    appReadyListeners.clear()
  }
  return ctx
}
