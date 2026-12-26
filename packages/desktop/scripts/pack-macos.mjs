/**
 * corum-desktop macOS 打包脚本（阶段 1：物化宿主运行时闭包）。
 *
 * 产出 build/host/ —— 一个自包含、可 boot 的宿主子进程运行时目录：
 *   - 用 `pnpm deploy --legacy` 从 desktop-host 这个 dependency-only deploy 根
 *     物化 registry 版 host 闭包（跟随官方底座 0.1.0-rc.6），再叠加 corum-desktop
 *     自己的 lib/cordis.patch.yml/package.json。
 *   - 物化遗留符号链接（deploy 产物里顶层包是指向 .pnpm 的 symlink）
 *   - 校验产物能被真 Node boot（输出 ready 即通过）
 *
 * 之后 electron-builder 把 build/host/ 作为 extraResources 打进 .app，
 * 附带一个 Node 运行时（fetch-node.mjs 下载）解压到 build/node/。
 *
 * ---
 *
 * ## ⚠️ 装了产物之后**不要重签名**（2026-10-25 实测事故）
 *
 * 把 `.app` 拷到 `/Applications` 后再跑 `codesign --force --deep --sign -`，
 * 会**换掉 cdhash**，而这台机器上的 safeStorage 钥匙串条目 ACL 绑定的正是
 * 原 cdhash ⇒ `safeStorage.isEncryptionAvailable()` 失效 ⇒ 主密钥拿不到 ⇒
 * fork 的 credentials 插件拒绝加载 ⇒ host **exit 1**，界面只剩「后台启动失败：
 * 进程提前退出（code 1）」。症状与「钥匙串坏了」一模一样，但**根因是我们自己
 * 重签造成的**，不是系统问题（实测对照：重签前 Identifier=Electron /
 * flags=adhoc,linker-signed / cdhash=7f6315c1…；重签后 Identifier 变
 * com.corum.agentos / flags=adhoc / cdhash=f690a5bb…）。
 *
 * 安装只需要两步，**都不要碰签名**：
 *
 *     ditto packages/desktop/dist/mac-arm64/Corum.app /Applications/Corum.app
 *     xattr -cr /Applications/Corum.app        # 仅清 quarantine
 *
 * `spctl` 对未签名包报 `code has no resources but signature indicates they
 * must be present` 是**预期现象**（电子构建产物只有 linker-signed 的链接签名），
 * 不代表需要重签。判据：`codesign -dvvv` 的 `CandidateCDHash` 必须与打包产物
 * 逐字一致；一旦不一致，删掉重装，不要修签名。
 * 相关守卫：`scripts/verify-electron-pin.mjs`（锁版本号 + 二进制身份）。
 *
 * ## ⚠️ host 闭包会**静默缺包**（2026-10-25 实测事故）
 *
 * `topUpCorumPackagesFromWorkspace()` 只补 **`desktop-host/package.json` 声明过**
 * 的 `@corum/*`。所以「`packages/desktop/package.json` 里加了新包、但
 * `desktop-host/package.json` 没加」的包**不会进闭包，也不会触发缺包断言**
 * （它根本不在 declared 列表里，`missing` 自然是空的）。
 *
 * 实测：`@corum/corum-extension-pack` 只在 desktop 声明、不在 desktop-host 声明
 * ⇒ 装出来的包启动即
 * `ERR_MODULE_NOT_FOUND: Cannot find package '@corum/corum-extension-pack'
 *  imported from …/Resources/host/lib/bridge.js` ⇒ exit 1。
 *
 * **加新 @corum 包时要同时改两处**：`packages/desktop/package.json`（壳依赖）
 * 与 `packages/desktop/desktop-host/package.json`（host 闭包来源）。
 * 只改前者，打包能过、`.app` 能生成，但**装上去才炸**。
 *
 * 用法：
 *   node packages/desktop/scripts/pack-macos.mjs --platform=darwin --arch=arm64
 *   node packages/desktop/scripts/pack-macos.mjs --platform=darwin --arch=arm64 --skip-app
 *
 * `--skip-app` 模式：完整走 deployHost / topUp / dedupe / assertUniform /
 * assertClosureBlacklist / assertUniformVendorVersions / resolveClosureProbes /
 * copyDesktopArtifacts / materializeSymlinks，只跳过 smokeBridge 和 buildApp。
 * 用于依赖闭包审计（升级阶段 2），不产出 .app。
 *
 * @module corum-desktop/scripts/pack-macos
 */

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { cp, lstat, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'

import { describeForeignRequires, foreignRequires, stripClientSuffix } from '../../../scripts/lib/client-bundle-guard.mjs'
import {
  enumeratePlatformClosure,
  parsePlatformPackageName,
  topUpPlatformClosure,
  unresolvedPlatformBindings,
} from './platform-closure.mjs'
import {
  EXPECTED_PRIVATE_PACKAGES,
  PRIVATE_PATCH_FILENAME,
  PRIVATE_PACKAGE_NAMES,
  PRIVATE_RECORD_FILENAME,
  assertPrivatePackageLayout,
  compilePrivatePackages,
  installPrivatePackages,
  parsePrivatePackagesDir,
  privateDependencyRanges,
  withoutPrivatePackages,
} from './lib/private-packages.mjs'

const root = resolve(import.meta.dirname, '..', '..', '..')
/** desktop 包根（脚本位置推导——2026-09 全局重命名后 packages/shell 已不存在）。 */
const DESKTOP_ROOT = resolve(import.meta.dirname, '..')

/**
 * The platform this build targets — `darwin` | `linux` | `win32`.
 *
 * **Must be passed explicitly** (`--platform=<p>`, or `CORUM_TARGET_PLATFORM`),
 * never inferred from the build host. The closure and the staged Node runtime are
 * platform-specific, so inferring means a Windows package assembled on macOS
 * silently carries macOS native binaries — measured on 2026-10-08:
 * `@koromix/koffi-darwin-arm64` inside a win package (which broke file editing
 * on Windows, since `koffi` picks its binary by the *running* platform).
 *
 * A missing value is a **hard error** (user decision): the alternative failure
 * mode is invisible, and this project has already paid for it twice.
 * The `--flag` form exists alongside the env var because `VAR=… cmd` is bash
 * syntax and does not work under Windows `cmd` — the very host that runs this
 * script for `pack:win`.
 * @returns The target platform string.
 */
function resolveTargetPlatform() {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--platform=')) {
      const value = arg.slice('--platform='.length)
      if (value !== '') return value
    }
  }
  const fromEnv = process.env.CORUM_TARGET_PLATFORM
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv
  throw new Error(
    'pack-macos: 必须显式指定目标平台（--platform=darwin|linux|win32，或 CORUM_TARGET_PLATFORM）。'
    + '不要从构建机推断：闭包与 Node 运行时都是平台专属的，推断会让 Windows 包里混进 macOS 的二进制。',
  )
}

/**
 * The **target** CPU architecture, resolved the same way as the platform.
 *
 * Must not fall back to `process.arch`: on Apple Silicon that is `arm64`, while
 * the Windows/Linux desktop targets are `x64`. Using the host arch here fetched
 * `@koromix/koffi-win32-arm64` for a `--win --x64` build (measured 2026-10-08) —
 * the closure then held a native binding the target can never load.
 * @returns `arm64` or `x64`.
 */
function resolveTargetArch() {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--arch=')) {
      const value = arg.slice('--arch='.length)
      if (value !== '') return value
    }
  }
  const fromEnv = process.env.CORUM_TARGET_ARCH
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv
  return process.arch
}

const CORUM_TARGET_PLATFORM = resolveTargetPlatform()
const CORUM_TARGET_ARCH = resolveTargetArch()

/**
 * 本次构建是不是**正式构建**（B 线），以及私有 tarball 目录在哪。
 *
 * 判据只有「有没有显式参数」（`--private-packages-dir=` / `CORUM_PRIVATE_PACKAGES_DIR`）：
 *
 *   - 没有 ⇒ **公开默认构建（A 线）**：闭包里不放四个私有云插件，
 *     `cordis.private.patch.yml` 不复制 ⇒ `boot.ts` 不加载它 ⇒ 四行根本不存在；
 *   - 有 ⇒ **正式构建（B 线）**：解包四个 `.tgz` 进闭包、复制并加载那份 patch，
 *     `writeHostManifest` 合并精确 `0.1.0` 依赖。
 *
 * 两条线跑的是**同一份代码**，区别就落在这一个判据上（B 线不需要运行期改任何 yml）。
 * 解析失败一律 fail loud —— 静默退化成 A 线会把正式包打成公开包。
 * 机制与校验的细节见 `./lib/private-packages.mjs` 头注释。
 */
const PRIVATE_PACKAGES = parsePrivatePackagesDir(process.argv.slice(2), process.env)

/** 私有包解包 staging（`build/` 下，绝不在 host 目录里留半成品）。 */
const PRIVATE_STAGING = join(DESKTOP_ROOT, 'build', '.private-packages-staging')

/** 宿主运行时的 staging 目录 */
const HOST_DIR = join(DESKTOP_ROOT, 'build', 'host')
/** corum-desktop 自身产物源（bridge.js 等已由 pnpm run build 产出） */
const DESKTOP_LIB = join(DESKTOP_ROOT, 'lib')
/** 前端 dist 源（@deepseek-ai/dsh-web-frontend 的构建产物；registry 依赖落在 shell 包 node_modules） */
const WEB_DIST = join(DESKTOP_ROOT, 'node_modules', '@deepseek-ai', 'dsh-web-frontend', 'dist')
/** 前端 dist 在打包 staging 里的目标 */
const DIST_DIR = join(DESKTOP_ROOT, 'build', 'dist')
/**
 * dependency-only deploy 根：pnpm deploy 从这里物化 host 闭包。其依赖清单
 * = 官方 desktop-host 的 36 个 host 服务包 + preset 引用的 30 个包（agent.cordis.yml
 * 里 name: 的 @deepseek-ai/* 全量）+ designer preset 的 mcp-client + 3 个 fork 插件。
 * 全部 registry 版，跟随官方底座。
 */
const DEPLOY_ROOT = join(DESKTOP_ROOT, 'desktop-host')
/** 本仓库的 shipped agent-presets（开发态直接读此目录）。 */
const CORUM_PRESETS = join(root, '.agent-presets')
/** 官方 shipped agent-presets（已固化进本仓库，registry 无此包）。 */
const OFFICIAL_PRESETS = join(DESKTOP_ROOT, 'shipped-presets', 'official')
/** host 运行时里 shipped-presets 的 staging 目标。 */
const SHIPPED_PRESETS_DIR = join(HOST_DIR, 'shipped-presets')
/** 随包分发的官方技能集（仓库内实体；开发态由插件按源码布局直接解析）。 */
const SHIPPED_SKILLS = join(DESKTOP_ROOT, 'shipped-skills')
/** host 运行时里 shipped-skills 的 staging 目标（与 shipped-presets 同级，锚点同款）。 */
const SHIPPED_SKILLS_DIR = join(HOST_DIR, 'shipped-skills')
/**
 * 随包分发的「内置 Agent 预设模块」集（仓库内实体）。
 *
 * 为什么与 shipped-skills 分开、且**两处都要 stage**：模块是比技能高一层分发单位
 * （把预设的人格/提示词、技能实体、MCP 配置与安装说明收进一个自洽目录，见
 * `@corum/corum-preset-modules`）。corum 自研的那 4 个技能现在**实体在模块里**
 * （`shipped-modules/corum-dev/skills/`），而 skill-manager 是按「shipped-skills 与
 * shipped-modules 下各模块的 skills」并集扫描的 ⇒ 少 stage 任一处都会得到半截状态
 * （技能在、模块不在 ⇒ 导入向导的「从内置模块库」为空；模块在、技能不在 ⇒
 * 随包技能集少 4 个）。
 */
const SHIPPED_MODULES = join(DESKTOP_ROOT, 'shipped-modules')
/** host 运行时里 shipped-modules 的 staging 目标（与 shipped-skills 同级，锚点同款）。 */
const SHIPPED_MODULES_DIR = join(HOST_DIR, 'shipped-modules')

async function run(label, command, args, options = {}) {
  console.log(`[pack-macos] ${label}`)
  await new Promise((resolveRun, reject) => {
    // Windows 上 pnpm/npm 是 .cmd shim，spawn 直接找 .exe 会 ENOENT ⇒ 经 cmd.exe 中转；
    // 非 win32 保持原样（shell 中转会改变信号/引用语义）。
    const child = spawn(command, args, { cwd: options.cwd ?? root, stdio: 'inherit', shell: process.platform === 'win32' })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code === 0) resolveRun()
      else reject(new Error(`${label} exited ${code}`))
    })
  })
}

/** 递归查找 node_modules 下第一个符号链接 */
async function findSymlink(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    const meta = await lstat(path)
    if (meta.isSymbolicLink()) return path
    if (meta.isDirectory()) {
      const nested = await findSymlink(path)
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

/** 把遗留符号链接物化为真实文件（照官方 build-exe-for-python-sdk 逻辑） */
async function materializeSymlinks(nodeModules) {
  let remaining = await findSymlink(nodeModules)
  while (remaining !== undefined) {
    const segments = remaining.slice(nodeModules.length + 1).split(sep)
    const binIndex = segments.lastIndexOf('.bin')
    if (binIndex >= 0) {
      await rm(join(nodeModules, ...segments.slice(0, binIndex + 1)), { recursive: true, force: true })
      remaining = await findSymlink(nodeModules)
      continue
    }
    const source = await realpath(remaining)
    const nested = join(source, 'node_modules')
    await rm(remaining, { recursive: true, force: true })
    await cp(source, remaining, {
      recursive: true,
      dereference: true,
      filter: path => path !== nested && !path.startsWith(nested + sep),
    })
    remaining = await findSymlink(nodeModules)
  }
}

/**
 * 物化一份**工作区副本**，供 `pnpm deploy` 使用（用户 2026-09-18 定调方案 c）。
 *
 * 为什么必须有副本：`pnpm deploy --prod --filter corum-desktop-host` 会在**工作区里**做一次
 * 按 desktop-host 生产依赖收敛的安装 —— 它会重写各 workspace 包的 `node_modules`，把别的包
 * 需要的依赖剪掉。实测（2026-09-18）：打包前 `packages/plugins/agent/corum-agent/node_modules/
 * @deepseek-ai/schemastery` 在，**每次打包跑完就没了**；而紧随其后的 host 冒烟启动会经
 * **工作区路径**加载 `@corum/corum-agent`（冒烟期 profile scaffolding 的软链指向仓库里的插件
 * 包）⇒ `ERR_MODULE_NOT_FOUND: @deepseek-ai/schemastery` ⇒ `host bridge exited 1 before ready`。
 * 把 deploy 移进副本后，收敛只落在副本里，真工作区**一字不动**，冒烟启动自然能解析。
 *
 * 副本内容 = 根元数据（workspace 声明 + 锁文件）+ `packages/**`（**排除** node_modules /
 * build / dist：前者正是要被 deploy 冲刷的东西，后两者是产物、与 deploy 无关且体积大）。
 * @returns 副本根目录。
 */
async function materializeDeployWorkspace() {
  // ⚠️ 副本**不能**放在 `packages/` 里（cp 会拒绝「复制到自身的子目录」EINVAL），
  // 也刻意不放在仓库内：它是上 GB 的临时物，放系统临时目录用完即删。
  const wsDir = join(tmpdir(), `corum-pack-ws-${process.pid}`)
  await rm(wsDir, { recursive: true, force: true })
  await mkdir(wsDir, { recursive: true })
  for (const name of ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', '.npmrc']) {
    const from = join(root, name)
    if (existsSync(from)) await cp(from, join(wsDir, name), { recursive: true })
  }
  const skip = new Set(['node_modules', 'build', 'dist'])
  await cp(join(root, 'packages'), join(wsDir, 'packages'), {
    recursive: true,
    dereference: true,
    filter: (source) => !source.split(sep).some(segment => skip.has(segment)),
  })
  return wsDir
}

/**
 * 闭包减重：删掉运行时永远不会被加载的文件（安装包体积与 NSIS 释放速度的直接决定项）。
 *
 * ## 为什么必须做（2026-10-12 实测）
 *
 * host 闭包（`pnpm deploy` 产物）里过半文件是死重：上游包把源码/声明/maps/文档
 * 一起发布（`@deepseek-ai/*` 甚至有意 export `./src/*`），deploy 照单全收。
 * mac 实测 522MB / 3.5 万文件中：.ts 60MB + .map 112MB + .d.ts 43MB + .md 9MB
 * ≈ 185MB / 2 万文件。NSIS 释放是逐文件开销＋Defender 逐文件扫描，3.5 万小文件
 * 在 Windows 上释放 10 分钟以上；砍掉死重后文件数减半、体积 -35%。
 *
 * ## 安全边界（删错会直接导致打包版起不来，故逐条论证）
 *
 * - `.ts/.mts/.tsx/.cts`（含 `.d.*`）：Node 运行时只解析 `.js/.mjs/.cjs/.json`
 *   （ESM 要求写全扩展名，CJS 不试 `.ts`），且全仓 grep 证明没有任何 `…/src/…`
 *   运行时导入；host 也没有 ts-node。删。
 * - `.map`：只有 `node --enable-source-maps` 才读（且缺失只降级堆栈，不崩）；
 *   host 启动参数里没有它。删。
 * - `.md`：只删 `node_modules` 下的（README/CHANGELOG）；shipped-skills 等
 *   业务目录不动（SKILL.md 是运行时读的）。
 * - 保留：`.js/.mjs/.cjs/.json/.node`（运行时）＋其他一切扩展名
 *   （`.css/.wasm`/二进制等——宁可多留，不错杀）。
 *
 * @returns 删掉的文件数与字节数（打日志用）。
 */
async function pruneClosureDeadWeight() {
  const PRUNE_EXT = new Set(['.ts', '.mts', '.tsx', '.cts', '.map'])
  // 四个私有包（正式构建才有）**整目录跳过减重**，一条文件都不删。
  //
  // 为什么是整目录而不是「只保留 .d.ts」：这四个包的目录摘要（`digestPackageDirectory`）
  // 是写进 `private-packages.json` 台账的**契约**，而落地后的硬断言要求
  // 「实际摘要 == 台账摘要」（证明写进去的就是校验过的那份）。任何减法都会让这条断言失真:
  //   · `.map`（6 个）、`README.md`（1 个）实测都被删过 ⇒ B 线在出包前断言处全红
  //     「产物摘要与台账不符」（2026-12-03 实测，四个包全中）；
  //   · `.d.ts` 此前已单独豁免（`exports.types` 指过去），但豁免一项、漏一项的形态
  //     注定还会再漏（下一次是 `.md`），故改成**结构性豁免**：私有包不进减重。
  // 代价可忽略：四个包合计约 1MB 量级，且它们本来就是「原样搬运 tarball 内容」的产物。
  // 其余包（含其他 `@corum/*`）的判定逻辑**不动**。
  const privateDirs = new Set(
    [...PRIVATE_PACKAGE_NAMES].map((name) => join(HOST_DIR, 'node_modules', ...name.split('/'))),
  )
  let files = 0
  let bytes = 0
  let skippedPrivate = 0
  async function walk(dir, inNodeModules) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      const meta = await lstat(path)
      if (meta.isSymbolicLink()) continue // 软链由 materializeSymlinks 专管，这里不跟不删
      if (meta.isDirectory()) {
        if (privateDirs.has(path)) {
          skippedPrivate += 1
          continue
        }
        await walk(path, inNodeModules || entry.name === 'node_modules')
        continue
      }
      if (!meta.isFile()) continue
      const dot = entry.name.lastIndexOf('.')
      const ext = dot >= 0 ? entry.name.slice(dot).toLowerCase() : ''
      const pruneMd = inNodeModules && ext === '.md'
      if (!PRUNE_EXT.has(ext) && !pruneMd) continue
      const size = (await stat(path)).size
      await rm(path, { force: true })
      files += 1
      bytes += size
    }
  }
  await walk(HOST_DIR, false)
  console.log(
    `[pack-macos] 闭包减重：删 ${files} 个死重文件（${(bytes / 1048576).toFixed(0)}MB：源码/声明/maps/文档，运行时不加载）`
    + (skippedPrivate > 0 ? `；四个私有包整目录跳过（${skippedPrivate} 个：摘要台账以「原样搬运」为准，不做减重）` : ''),
  )
  return { files, bytes, skippedPrivate }
}

/**
 * 闭包去重：删掉「与顶层同版本的嵌套副本」，并断言不留同版本重复实例。
 *
 * ## 为什么必须做（2026-09-18 实测，打包版 agent 起不来的根因）
 *
 * cordis 的 scope 机制、`dsh-scope` 的注册表、schemastery 的 schema 身份**都靠模块实例唯一**。
 * 而 `pnpm deploy --config.node-linker=hoisted` 并不能保证全局只有一份：实测闭包里出现
 * **14 个同版本重复实例**（`cordis` ×3、`dsh-scope` ×2、`schemastery` ×3 …），副本藏在某些包的
 * 嵌套 `node_modules` 下。后果是打包态 **`agentPresets.mount(agentCtx)` 抛
 * 「refusing to compose an unscoped context」** —— 建 scope 用的是一份 `dsh-scope`，查 scope 用的是
 * 另一份，注册表对不上；同一根因还表现为「prompt section 已注册」这类重复注册错误。
 * dev 态不出现，因为工作区里 pnpm 把它们 dedupe 成一份。
 *
 * ## 判据与安全边界
 *
 * 只删**版本相同**的嵌套副本（删掉后 Node 向上解析到顶层那份，语义等价）；版本不同的一律保留
 * （那是真实的多版本共存，不能动）。删除后若仍有同版本重复，**打包失败**——宁可不出包，也不出
 * 一个「跑起来行为诡异」的包。
 *
 * @returns 删除的副本数。
 */
async function dedupeClosureNodeModules() {
  const top = join(HOST_DIR, 'node_modules')
  const versionOf = (dir) => {
    try { return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version } catch { return undefined }
  }
  let removed = 0
  for (let pass = 0; pass < 5; pass += 1) {
    let changed = false
    const nested = []
    for (const entry of await readdir(top)) {
      if (entry.startsWith('.')) continue
      const scoped = entry.startsWith('@')
      const owners = scoped
        ? (await readdir(join(top, entry))).map(n => join(top, entry, n))
        : [join(top, entry)]
      for (const owner of owners) {
        const inner = join(owner, 'node_modules')
        if (!existsSync(inner)) continue
        for (const innerEntry of await readdir(inner)) {
          if (innerEntry.startsWith('.')) continue
          const names = innerEntry.startsWith('@')
            ? (await readdir(join(inner, innerEntry))).map(n => `${innerEntry}/${n}`)
            : [innerEntry]
          for (const name of names) nested.push({ dir: join(inner, name), name })
        }
      }
    }
    for (const { dir, name } of nested) {
      const topDir = join(top, name)
      if (!existsSync(topDir) || dir === topDir) continue
      const [a, b] = [versionOf(dir), versionOf(topDir)]
      if (a === undefined || a !== b) continue
      await rm(dir, { recursive: true, force: true })
      removed += 1
      changed = true
    }
    if (!changed) break
  }
  // 断言：不允许再有任何同版本重复实例
  const seen = new Map()
  const stillDup = []
  for (const entry of await readdir(top)) {
    if (entry.startsWith('.')) continue
    const owners = entry.startsWith('@')
      ? (await readdir(join(top, entry))).map(n => ({ dir: join(top, entry, n), name: `${entry}/${n}` }))
      : [{ dir: join(top, entry), name: entry }]
    for (const { dir, name } of owners) {
      const inner = join(dir, 'node_modules')
      if (!existsSync(inner)) continue
      for (const innerEntry of await readdir(inner)) {
        if (innerEntry.startsWith('.')) continue
        const innerNames = innerEntry.startsWith('@')
          ? (await readdir(join(inner, innerEntry))).map(n => `${innerEntry}/${n}`)
          : [innerEntry]
        for (const n of innerNames) {
          const nestedDir = join(inner, n)
          const topDir = join(top, n)
          if (!existsSync(topDir) || nestedDir === topDir) continue
          if (versionOf(nestedDir) === versionOf(topDir)) stillDup.push(`${n}（嵌套于 ${name}）`)
        }
      }
    }
    seen.set(entry, true)
  }
  if (stillDup.length > 0) {
    throw new Error(`pack-macos: 闭包仍有同版本重复实例（cordis/scope 注册表会被切开，agent 挂载会失败）：${stillDup.slice(0, 10).join(', ')}`)
  }
  if (removed > 0) console.log(`[pack-macos] closure dedupe: removed ${removed} nested same-version duplicate(s)`)
  return removed
}

/**
 * 用**工作区实际安装的官方包**补齐闭包，并断言「闭包 ⊇ 工作区官方包集合」。
 *
 * ## 为什么（2026-09-18 实测：打包版 agent 起不来的真正根因）
 *
 * `deploy --legacy` 物化出的闭包**系统性缺官方包**：实测 208 个工作区官方 dsh 包里缺 **35 个**
 * （`dsh-agent-loop`（`createScope` 所在！）、`dsh-tool-bash`、`dsh-mcp-client`、`dsh-subagent` …）。
 * 这些包在官方侧多为 **peerDependency 或 devDependency**（例如 `dsh-agent-loop` 到处都是 devDep），
 * 而 deploy 用的是 `--config.auto-install-peers=false --prod` ⇒ 谁都不是谁的「生产依赖」⇒ 不装。
 * 后果分两种环境：
 *   - **开发机**：`.app` 在仓库里，Node 逐级向上把缺的包从**工作区**解析到 ⇒ 能跑，但**两棵树的模块
 *     实例混用**（agent-loop 用工作区那份 `dsh-scope`，agent-presets 用闭包那份）⇒ symbol 不同 ⇒
 *     `agent-presets: refusing to compose an unscoped context`（实测；也就是「MCP 每秒重启」风暴的因）。
 *   - **干净机器**：直接 `Cannot find package`，agent 根本起不来。
 *
 * ## 规则
 *
 * 「**dev 能解析到什么，闭包就带什么**」——以工作区已安装的 `@deepseek-ai/*`（dsh 运行面 + cordis +
 * schemastery）为准，缺什么从工作区拷什么（同版本、解引用、剔除内层 node_modules 避免再引入副本）。
 * 补完仍然缺 ⇒ 打包失败（宁可不出包）。
 *
 * @returns 补齐的包数。
 */
async function topUpOfficialPackagesFromWorkspace() {
  const wsPnpm = join(root, 'node_modules', '.pnpm')
  if (!existsSync(wsPnpm)) throw new Error('pack-macos: 工作区未安装（缺 node_modules/.pnpm），无法据实补齐闭包')
  const top = join(HOST_DIR, 'node_modules')
  // ① 工作区已安装的官方包（名字 → 包目录）
  const wanted = new Map()
  // desktop-host 声明的 @deepseek-ai/dsh-* 依赖 = 当前公开目标包集合。
  // 用于区分「版本非 rc3 的 dsh-* 包」是「目标包版本不符」（fail loud）
  // 还是「旧传递残留」（warn + 跳过）。从 deploy 根的 manifest 读，不硬编码。
  const hostManifest = JSON.parse(await readFile(join(DEPLOY_ROOT, 'package.json'), 'utf8'))
  const declaredDshTargets = new Set(
    Object.keys({ ...hostManifest.dependencies, ...hostManifest.devDependencies })
      .filter((n) => n.startsWith('@deepseek-ai/dsh-')),
  )
  // 版本非 rc3 的 dsh-* 包（非目标旧传递残留）记账：不静默 continue，循环后 warn。
  const versionFiltered = []
  // 排除**测试工具包**：它们只服务工作区开发，不进发行闭包（`dsh-agent-loop-testkit` 实测在
  // workspace 里是 alpha.2、与闭包的 alpha.1 不一致，会撞 assertUniformDshVersions；与其为测试
  // 工具钉版，不如不让它上船）。
  const isTestTooling = (name) => /-testkit$/.test(name)
  // 排除**被删/旧包黑名单**：这些包在 0.1.5→0.2.1-rc.3 升级中被官方删除或更名，
  // 但 pnpm 的 content-addressable store 仍残留旧版本物化目录（lockfile 不含、
  // .modules.yaml 不含、node_modules 顶层不链，但 .pnpm 目录里有）。
  // top-up 若从 .pnpm 读取会把它们误补进闭包，导致 assertUniformDshVersions 报版本混装。
  // 与 assertClosureBlacklist 共用同一份名单。
  const isBlacklisted = (name) => {
    const short = name.replace(/^@deepseek-ai\//, '')
    return [
      'dsh-agent-presets', 'dsh-code-runtime', 'dsh-code-runtime-worker-thread',
      'dsh-invariants', 'dsh-subagent-in-process-driver', 'cordis-plugin-hmr',
      'dsh-settings-file', 'dsh-workflow-worker-thread',
    ].includes(short)
  }
  for (const entry of await readdir(wsPnpm)) {
    if (!entry.startsWith('@deepseek-ai+')) continue
    // 実名一律读 manifest，不解析目录名：pnpm 11 会把超长条目截断成
    // `@deepseek-ai+<name>_<hash>`（无 @version 段、名本身都可能被截断，
    // 2026-10-10 Windows 实机 measured：`@deepseek-ai+dsh-session-qu_b7ff…`），
    // 按名解析的正则会静默漏掉它们 ⇒ 闭包缺包而断言还全绿（fail-open）。
    // 条目自有包 vs 依赖：node_modules 下依赖是软链（另有自己的 entry），
    // 自有包是实体目录 —— 只收实体目录，且名以 manifest 的 name 为准。
    const scopeDir = join(wsPnpm, entry, 'node_modules', '@deepseek-ai')
    if (!existsSync(scopeDir)) continue
    for (const child of await readdir(scopeDir)) {
      const childPath = join(scopeDir, child)
      if ((await lstat(childPath)).isSymbolicLink()) continue
      const manifestPath = join(childPath, 'package.json')
      if (!existsSync(manifestPath)) continue
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
      const name = manifest.name
      if (typeof name !== 'string' || !name.startsWith('@deepseek-ai/')) continue
      if (isTestTooling(name)) continue
      if (isBlacklisted(name)) continue
      // fork 顶替包（dsh-fs-local / dsh-tools）的 manifest.name 是 @corum/* 不是
      // @deepseek-ai/*，已被上面 :476 行过滤，不进此分支。
      //
      // ⚠️ 两阶段 fail-loud 策略（2026-10-27 阶段 2 加固）：
      // .pnpm store 可能有同一包的多个版本物化目录（旧残留 + 当前版本）。
      // 不能在循环中「一遇到非 rc3 就 throw」——旧残留与正确版本共存时，
      // 正确版本会被收到 wanted，旧残留只需 warn。故先收集全部候选，
      // 循环结束后再判定：目标包若**没有任何 rc3 条目**才 fail loud。
      const shortName = name.replace(/^@deepseek-ai\//, '')
      const isDsh = shortName.startsWith('dsh-')
      const isVendor = shortName.startsWith('cordis') || shortName.startsWith('schemastery') || shortName.startsWith('cosmokit')
      // rc3 版本的 dsh-* 包收进 wanted（deploy 闭包可能缺它）。
      // 非 rc3 的 dsh-* 包：先记账到 versionFiltered，不收进 wanted。
      if (isDsh && manifest.version === '0.2.1-rc.3') {
        wanted.set(name, childPath)
      } else if (isDsh && manifest.version !== '0.2.1-rc.3') {
        versionFiltered.push(`${name}@${manifest.version}`)
      } else if (isVendor && typeof manifest.version === 'string' && !manifest.version.startsWith('0.2.1')) {
        // vendor 包旧版本残留同理记账 + warn，不静默吞掉。
        versionFiltered.push(`${name}@${manifest.version}`)
      } else {
        // vendor 包当前版本、非 dsh 非 vendor 包 → 按 store 实际版本收。
        wanted.set(name, childPath)
      }
    }
  }
  // 循环后判定：dsh-* 目标包若在 store 中**只有非 rc3 版本、没有任何 rc3 条目**
  // → 立即 throw（目标包版本不符是锁/override 错误，必拦）。
  // 目标包有 rc3 条目但同时有旧残留 → warn（旧残留不进闭包，正确版本已收）。
  // 非目标包有旧残留 → warn（不进闭包）。
  const targetVersionsMissing = []
  for (const name of declaredDshTargets) {
    // wanted 只收了 rc3 版本的 dsh-* 包；若目标包不在 wanted 中，
    // 说明 store 里没有它的 rc3 条目 → 检查是否有旧版本残留。
    if (!wanted.has(name)) {
      const stale = versionFiltered.filter((v) => v.startsWith(`${name}@`))
      if (stale.length > 0) {
        // store 里有旧版本但没 rc3 版本 → 目标包版本不符。
        targetVersionsMissing.push(`${name}（store 仅 ${stale.map((s) => s.replace(`${name}@`, '')).join(', ')}，无 rc3）`)
      }
    }
  }
  if (targetVersionsMissing.length > 0) {
    throw new Error(
      `pack-macos: 目标包版本不符 —— ${targetVersionsMissing.length} 个声明的 dsh-* 目标包在 .pnpm store 中没有 rc3 版本：\n`
      + targetVersionsMissing.map((t) => `  - ${t}`).join('\n')
      + '\n检查 pnpm-workspace.yaml overrides 与 pnpm-lock.yaml，确保所有目标包钉版 rc3 并重装。',
    )
  }
  // ② 缺什么补什么
  let added = 0
  for (const [name, src] of wanted) {
    const dest = join(top, name)
    if (existsSync(dest)) continue
    await mkdir(dirname(dest), { recursive: true })
    // ⚠️ 不能给 cp 传「按 node_modules 段过滤」的 filter：Node 的 filter 对**目标路径**同样生效，
    // 而目标路径本身含 `node_modules` 段 ⇒ 会把整棵复制过滤掉（实测：37 个包一个都没进去、断言随即报缺）。
    // 内层副本由随后的 dedupeClosureNodeModules() 负责清理（同版本嵌套副本一律删）。
    await cp(src, dest, { recursive: true, dereference: true })
    added += 1
  }
  if (added > 0) console.log(`[pack-macos] closure top-up: +${added} official package(s) from the workspace install`)
  // 版本不符的非目标旧传递残留：记账后 warn（不静默吞掉）。
  if (versionFiltered.length > 0) {
    console.warn(`[pack-macos] top-up 跳过 ${versionFiltered.length} 个非 rc3 版本包（旧传递残留，不进闭包）：${versionFiltered.slice(0, 10).join(', ')}${versionFiltered.length > 10 ? ' …' : ''}`)
  }
  // ③ 断言：闭包必须覆盖工作区官方包集合（topUp wanted 来源）
  const have = new Set()
  for (const entry of await readdir(top)) {
    if (entry !== '@deepseek-ai') continue
    for (const n of await readdir(join(top, entry))) have.add(`@deepseek-ai/${n}`)
  }
  const missing = [...wanted.keys()].filter(n => !have.has(n))
  if (missing.length > 0) {
    throw new Error(`pack-macos: 闭包仍缺 ${missing.length} 个官方包（打包版会有「从别处解析」的隐患）：${missing.slice(0, 10).join(', ')}`)
  }
  // ④ 交叉断言：desktop-host 声明的全部 @deepseek-ai/dsh-* 目标包必须在闭包中。
  // 与 ③ 互补：③ 以 topUp wanted 来源（store 中 rc3 版本的包）为基准，而 topUp 只扫 .pnpm
  // 中的实体目录——若某个目标包在 store 里根本没有物化目录（例如 lockfile 未含、但 manifest
  // 声明了），③ 的 wanted 也不会包含它 ⇒ ③ 全绿但闭包真缺。
  // 本断言直接读 desktop-host manifest 的声明集，断言每一个声明的 dsh-* 目标包都在闭包 have 集中。
  // fork 顶替包（dsh-fs-local / dsh-tools）是 @corum/* 内容顶在 @deepseek-ai/ 目录名下，
  // 目录名仍在 have 集中 ⇒ 不会被误报为缺失。
  const declaredMissing = [...declaredDshTargets].filter(n => !have.has(n))
  if (declaredMissing.length > 0) {
    throw new Error(
      `pack-macos: 交叉断言失败 —— desktop-host 声明的 ${declaredMissing.length} 个 dsh-* 目标包不在闭包中：${declaredMissing.slice(0, 10).join(', ')}`
      + '\n这些包是当前公开目标包，闭包缺它们会导致运行时 Cannot find package。检查 desktop-host/package.json 声明与 pnpm install / deploy 产物。',
    )
  }
  return added
}

/**
 * 用 **desktop-host 声明的 `@corum/*` 工作区包**补齐闭包，并断言「闭包 ⊇ desktop-host 的
 * `@corum/*` 生产依赖集合」。
 *
 * ## 为什么（2026-09-19 实测：打包宿主 boot 时模块解析被劫持到工作区旧版）
 *
 * `pnpm deploy --prod` 对 `workspace:*` 依赖的物化**不可靠**：desktop-host 声明的 33 个
 * `@corum/*` 包里，实测只有 25 个被物化进闭包，另外 10 个（`corum-agent`、`corum-ui-chat`
 * 等）整条缺失。后果在 boot 时爆发：app-boot 的 `healProfilesModuleFallback` 会按 host
 * `package.json` 的依赖声明 BFS，把 profile `node_modules` 里每个包软链到「它第一次解析到的
 * 目录」——闭包缺的 `@corum/corum-ui-chat` 就顺着 `workspace:*` 声明解析到**仓库里的插件
 * 源码目录**，于是 `dsh-commands` 这类官方包被软链到 `corum-ui-chat/node_modules` 下的
 * **registry 旧编译**（无 `registerFileReceiptResolver`、无 `settingsNamespace` …），把闭包里
 * 正确的官方源码版整个劫持掉，boot 即 `ctx.commands.registerFileReceiptResolver is not a
 * function` / `does not provide an export named 'settingsNamespace'`。
 *
 * ## 规则
 *
 * 与官方包补齐同一判据：「dev 能解析到什么，闭包就带什么」。desktop-host `package.json` 里
 * 声明为 `workspace:*` 的 `@corum/*` 包，缺什么从工作区拷什么（解引用、剔除内层
 * `node_modules`——闭包已含全部官方包，嵌套副本只会再制造「两份模块实例」）。补完仍缺 ⇒
 * 打包失败（宁可不出包）。
 *
 * @returns 补齐的包数。
 */
async function topUpCorumPackagesFromWorkspace() {
  const hostPkgPath = join(DEPLOY_ROOT, 'package.json')
  const hostPkg = JSON.parse(await readFile(hostPkgPath, 'utf8'))
  const declared = Object.entries({
    ...hostPkg.dependencies,
    ...hostPkg.devDependencies,
  }).filter(([name, spec]) => name.startsWith('@corum/') && typeof spec === 'string' && spec.startsWith('workspace:'))
  const top = join(HOST_DIR, 'node_modules')
  let added = 0
  const missing = []
  const skippedPrivate = []
  for (const [name] of declared) {
    // ⚠️ 四个私有包**不走工作区补包**，走 tarball（见 stagePrivatePackagesIntoClosure）。
    //
    // desktop-host/package.json 里它们仍写着 `workspace:*`（那是「从工作区源码补进闭包」
    // 的旧通道），但对这两条线都不对：
    //   · **A 线（公开默认构建）**：闭包里根本不该有它们 —— 若让工作区副本进来，
    //     公开产物就会带上闭源代码（边界事故，与「公开包里没有这四个云插件」直接冲突）；
    //   · **B 线（正式构建）**：它们必须来自本次 `--private-packages-dir` 指定的那批
    //     tarball，混进工作区副本就是**混源**（`installPrivatePackages` 会以「同名包已存在」
    //     直接拒绝，这里根本不给它制造这个局面的机会）。
    if (PRIVATE_PACKAGE_NAMES.has(name)) {
      skippedPrivate.push(name)
      continue
    }
    const dest = join(top, name)
    if (existsSync(dest)) continue
    // 从 desktop-host 自己的安装目录解析（它是 workspace 链接，dereference 物化）。
    const src = join(DEPLOY_ROOT, 'node_modules', name)
    if (!existsSync(join(src, 'package.json'))) {
      missing.push(`${name}（desktop-host 未安装；先 pnpm install --filter corum-desktop-host）`)
      continue
    }
    // 与官方包补齐同理：不能给 cp 传「按 node_modules 段过滤」的 filter（目标路径也含该段）。
    // 但 @corum 包的 node_modules 全是官方包（闭包已齐），整棵带进去只会再产嵌套副本 ⇒
    // 这里按「顶层目录逐项、跳过 node_modules」复制。
    await mkdir(dest, { recursive: true })
    for (const entry of await readdir(src)) {
      if (entry === 'node_modules') continue
      await cp(join(src, entry), join(dest, entry), { recursive: true, dereference: true })
    }
    added += 1
  }
  if (added > 0) console.log(`[pack-macos] closure top-up: +${added} @corum package(s) from the workspace install`)
  if (skippedPrivate.length > 0) {
    console.log(
      `[pack-macos] 跳过 ${skippedPrivate.length} 个私有包的工作区补包（由 tarball 或「不装」决定）：${skippedPrivate.join(', ')}`,
    )
  }
  if (missing.length > 0) {
    throw new Error(`pack-macos: 闭包仍缺 ${missing.length} 个 @corum 包（boot 时模块解析会被劫持到工作区）：${missing.slice(0, 10).join(', ')}`)
  }
  return added
}

/**
 * **正式构建（B 线）**：把 `--private-packages-dir` 里的四个 `.tgz` 装进 host 闭包。
 *
 * 位置是刻意的：**在 workspace top-up 之后、dedupe/prune/闭包断言之前**——
 *   - 之后：依赖闭包校验要能看到 top-up 补齐的公开框架包（ui-base / rpc / ide-ui / lucide…）；
 *   - 之前：dedupe/prune 与最终断言看到的就是最终产物（否则断言与实际出包不一致）。
 *
 * 做的事（细节在 `./lib/private-packages.mjs`，那里是纯函数、有单测）：
 *   ① 发现目录里**恰好四个** `.tgz`；身份/版本读归档内的 `package/package.json`
 *      （不凭文件名），版本必须精确等于清单里的 `0.1.0`；
 *   ② 自带 tar 解析解包到 staging（不走系统 `tar`：Windows 上 `C:\…` 会被当远程主机，
 *      且符号链接/`..`/反斜杠这些逃逸形态必须自己判）；
 *   ③ 校验产物：宿主入口、`dsh.client` + client bundle 的 ModuleLoader 调用、
 *      无生命周期脚本；
 *   ④ 依赖闭包：目标包之间的边按 `0.1.0` 校验，其余依赖必须在 host 闭包里存在且
 *      版本满足 —— 缺一个就 fail loud（绝不静默漏包）；
 *   ⑤ 写进 `HOST_DIR/node_modules/@corum/<name>`，**同名已存在一律拒绝**（同版也拒绝：
 *      同版也可能是工作区副本/上次残留，混源之后就说不清装进去的是哪批 tarball）；
 *   ⑥ 落盘后复核 name/version/摘要，并写一份 `private-packages.json` 台账
 *      （只有 name/version/sha256，不含私有目录路径）。
 *
 * A 线（公开默认构建）直接返回空数组：不进闭包、不写台账。
 *
 * @returns {Promise<Array<{ name: string, version: string, tarballSha256: string, digest: string }>>}
 */
async function stagePrivatePackagesIntoClosure() {
  if (!PRIVATE_PACKAGES.enabled) return []
  const hostNodeModules = join(HOST_DIR, 'node_modules')
  const records = compilePrivatePackages({
    dir: PRIVATE_PACKAGES.dir,
    stagingRoot: PRIVATE_STAGING,
    hostNodeModules,
  })
  try {
    const installed = installPrivatePackages({ packages: records, hostNodeModules })
    await writeFile(
      join(HOST_DIR, PRIVATE_RECORD_FILENAME),
      `${JSON.stringify({ packages: installed }, null, 2)}\n`,
    )
    for (const record of installed) {
      console.log(
        `[pack-macos] 私有包 ${record.name}@${record.version} → host 闭包`
        + `（tarball sha256 ${record.tarballSha256.slice(0, 12)}…，产物摘要 ${record.digest.slice(0, 12)}…）`,
      )
    }
    return installed
  } finally {
    // staging 只活到落盘复核完；它可能几十 MB，别留在 build/ 里。
    await rm(PRIVATE_STAGING, { recursive: true, force: true })
  }
}

async function deployHost() {
  await rm(HOST_DIR, { recursive: true, force: true })
  await mkdir(HOST_DIR, { recursive: true })
  if (!existsSync(join(DEPLOY_ROOT, 'package.json'))) {
    throw new Error(`pack-macos: desktop-host deploy root missing at ${DEPLOY_ROOT} — it is a dependency-only deploy root`)
  }
  // pnpm deploy 物化 desktop-host 的完整 registry 闭包到一个临时目录，再把
  // 它的 node_modules 抄进 host 运行时。
  //
  // 官方 desktop 同款 flags 是正确性的关键：`--config.node-linker=hoisted` 让
  // deploy 把整个闭包（含 peer 依赖）平铺到顶层 node_modules（真实目录，只剩
  // .bin 的 symlink）。这正是 healProfilesModuleFallback 的 BFS 需要的布局——
  // 它用 createRequire(host/package.json).resolve.paths() 逐级向上解析裸插件名，
  // 缺 hoisted 时是 .pnpm 隔离布局，peer 依赖（如 dsh-llm 的 peer dsh-timeout）
  // 只藏在 .pnpm 嵌套目录里，profile 里的裸插件名会解析失败。
  const deployTmp = join(DESKTOP_ROOT, 'build', '.deploy-tmp')
  await rm(deployTmp, { recursive: true, force: true })
  // ★ 在**副本**里 deploy（见 materializeDeployWorkspace 的由来）。
  const wsDir = await materializeDeployWorkspace()
  try {
    await run('pnpm install (deploy workspace copy)', 'pnpm', [
      'install', '--frozen-lockfile', '--ignore-scripts',
    ], { cwd: wsDir })
    await run('pnpm deploy desktop-host (hoisted registry closure, in a workspace copy)', 'pnpm', [
      '--filter', 'corum-desktop-host', 'deploy',
      '--legacy',
      '--prod',
      '--config.node-linker=hoisted',
      '--config.auto-install-peers=false',
      '--config.link-workspace-packages=true',
      // 可选：显式 registry（本机 ~/.npmrc 默认 npmmirror；镜像同步滞后时上游新版本
      // 拉不到，会以 ERR_PNPM_NO_MATCHING_VERSION 中断打包）。设该变量即走官方源。
      ...(process.env.CORUM_PACK_REGISTRY === undefined
        ? []
        : [`--config.registry=${process.env.CORUM_PACK_REGISTRY}`]),
      deployTmp,
    ], { cwd: wsDir })
    if (!existsSync(join(deployTmp, 'node_modules'))) {
      throw new Error(`pack-macos: pnpm deploy produced no node_modules at ${deployTmp}`)
    }
    // pnpm deploy 会在 .pnpm/node_modules 里留下指向 workspace 的 self-link
    // symlink（corum-desktop-host、@corum/*、corum-desktop 等），这些在独立 deploy 产物
    // 里是断链的，cp(dereference) 会 stat 失败。复制前清理掉它们。
    //
    // ⚠️ 副本必须**活到这一步之后**：deploy 产物里指向 workspace 的软链指向的是**副本**，
    // 副本一删它们立刻成断链、会被上面这行当垃圾清掉（实测：`@deepseek-ai/dsh-fs-local`
    // 就是这么整条消失的）。所以副本在 finally 里、实体化（dereference）完成之后才删。
    await cleanupBrokenSymlinks(join(deployTmp, 'node_modules'))
    await cp(join(deployTmp, 'node_modules'), join(HOST_DIR, 'node_modules'), { recursive: true, dereference: true })
    await rm(deployTmp, { recursive: true, force: true })
    await topUpOfficialPackagesFromWorkspace()
    await topUpCorumPackagesFromWorkspace()
    const platformSync = await topUpPlatformPackages(CORUM_TARGET_PLATFORM, CORUM_TARGET_ARCH)
    if (platformSync.added > 0 || platformSync.removed > 0) {
      console.log(`[pack-macos] 闭包平台校正：+${platformSync.added} 目标平台包 / -${platformSync.removed} 宿主平台包`)
    }
    // 正式构建（B 线）才有的四步：解包 → 校验产物 → 依赖闭包 → 写进闭包并复核。
    // 放在 top-up **之后**（依赖闭包校验要看到公开框架包），dedupe/prune/断言**之前**
    // （后续步骤与最终断言看到的就是最终产物）。A 线在这里是空操作。
    await stagePrivatePackagesIntoClosure()
  await dedupeClosureNodeModules()
  // 闭包减重放在断言**之前**：它按扩展名删文件、同样会改动目录集合，
  // 而下面那条断言的意义正是「校验最终产物」（与 dedupe 同理，见其注释）。
  await pruneClosureDeadWeight()
  // 断言放在 dedupe **之后**：dedupe 会删嵌套的同版本副本，若先断言再 dedupe，
  // 断言看到的目录集合与最终产物不一致（可能在断言后被改动）。
  await assertPlatformClosure(CORUM_TARGET_PLATFORM, CORUM_TARGET_ARCH)
  console.log('[pack-macos] host closure materialized from registry')
  } finally {
    // 副本用完即弃（含它自己的 node_modules）：可能上 GB，别留在 /tmp 里。
    await rm(wsDir, { recursive: true, force: true })
  }
}

// 平台专属包的**解析**与「谁缺绑定」的判定都在 `./platform-closure.mjs`（纯逻辑，可单测）。
// 这里只保留需要网络的落盘安装与闭包断言。

/**
 * 平台专属包的**下载缓存**：`<包名>@<版本>` → 解压出来的 `package` 目录。
 *
 * 一个绑定可能要落好几处：同一个 koffi **版本**会被多个副本声明（各落一份到各自可解析的
 * 位置），不同版本更是各要一份。按「包名+版本」缓存解压结果，装 N 处只取一次包。
 */
const platformPackageCache = new Map()

/** 清掉下载缓存（闭包装完之后必须调，否则 /tmp 会留下几十 MB 的解压目录）。 */
async function cleanupPlatformPackageCache() {
  for (const dir of platformPackageCache.values()) {
    await rm(dir, { recursive: true, force: true })
  }
  platformPackageCache.clear()
}

/**
 * 造一个「把一个平台专属包装到指定目录」的安装器（平台/架构 pin 在这里）。
 *
 * 版本由调用方 pin 死（取自**声明它的那个副本**），落盘后按目标 `os`/`cpu`
 * 校验其 `package.json` —— **HTTP 200 只证明取到了文件，不证明取对了平台**。
 *
 * @param platform - 目标平台（`process.platform` 口径）。
 * @param arch - 目标架构（`process.arch` 口径）。
 * @returns `(name, version, destDir) => Promise<true>`。
 */
function createPlatformInstaller(platform, arch) {
  return async (name, version, destDir) => {
    const key = `${name}@${version}`
    let extracted = platformPackageCache.get(key)
    if (extracted === undefined) {
      const shortName = name.split('/').pop()
      const url = `https://registry.npmjs.org/${name}/-/${shortName}-${version}.tgz`
      console.log(`[pack-macos] platform top-up: fetching ${name}@${version}`)
      const response = await fetch(url)
      if (!response.ok) throw new Error(`pack-macos: platform top-up failed: HTTP ${response.status} for ${url}`)
      const slug = name.replace(/[@/]/g, '_')
      const tgz = join(tmpdir(), `${slug}-${version}-${process.pid}.tgz`)
      await writeFile(tgz, Buffer.from(await response.arrayBuffer()))
      extracted = join(tmpdir(), `corum-platform-${process.pid}-${slug}-${version}`)
      await rm(extracted, { recursive: true, force: true })
      await mkdir(extracted, { recursive: true })
      try {
        // 系统 tar 保持零依赖（与 fetch-node.mjs 一致；Windows 10+ 亦自带 tar）。
        // ⚠️ Windows 上绝对盘符式路径（`C:\…`）会被 tar（GNU/bsdtar 皆带 rmt 客户端）
        // 当成远程主机解析 ⇒ `Cannot connect to C`（CI win32 runner 实挂：GNU tar 中标，
        // v0.8.4 release run 45863757564 的失败点）。与 fetch-node.mjs 的 extract 同款
        // 修法：chdir 到归档所在目录、只传无冒号的相对路径；`-C` 目标目录本地解析
        // 不走 rmt，保持原样。
        await run('extract platform package', 'tar', ['-xzf', basename(tgz), '-C', extracted], { cwd: dirname(tgz) })
      } finally {
        await rm(tgz, { force: true })
      }
      platformPackageCache.set(key, extracted)
    }
    await mkdir(dirname(destDir), { recursive: true })
    await cp(join(extracted, 'package'), destDir, { recursive: true })
    // 校验：`os`/`cpu` 字段在 npm 包里可能是字符串或单元素数组，两种都接。
    const got = JSON.parse(await readFile(join(destDir, 'package.json'), 'utf8'))
    const gotCpu = Array.isArray(got.cpu) ? got.cpu[0] : got.cpu
    const gotOs = Array.isArray(got.os) ? got.os[0] : got.os
    if (gotCpu !== undefined && gotCpu !== arch) {
      throw new Error(`pack-macos: ${name}@${version} declares cpu=${gotCpu}, expected ${arch}`)
    }
    if (gotOs !== undefined && gotOs !== platform) {
      throw new Error(`pack-macos: ${name}@${version} declares os=${gotOs}, expected ${platform}`)
    }
    return true
  }
}

/**
 * 把宿主闭包**整体校正到目标平台**：目标平台该有的平台专属包补齐，宿主平台多余的删掉。
 *
 * ## 为什么不是「只补 koffi」（2026-10-12 事故）
 *
 * 见 {@link parsePlatformPackageName} 的说明：白名单漏了三个包，导致 Windows 产物白屏。
 * 现在按命名规律**递归**枚举闭包内所有包的 `optionalDependencies`，凡是解析成平台专属包
 * 形态的，都按目标平台对齐（枚举/规划/断言三条逻辑都在 `./platform-closure.mjs`，有单测）。
 *
 * ## 为什么「递归」且「按副本自己的版本补」（2026-11-14 事故）
 *
 * 只扫顶层时漏掉了**嵌套副本**：闭包里 koffi 有三份（顶层 3.1.1、`@corum/corum-fs-local`
 * 下的 3.3.8、`@deepseek-ai/dsh-fs-local` 下的 3.3.3）。koffi 用裸别名取原生绑定，
 * 嵌套副本向上查找会命中顶层那份**别的版本**的绑定 ⇒ `Mismatched native Koffi modules`
 * ⇒ Windows 上 edit/原子覆写全挂（新建不需要 koffi 故「新建 OK」）。所以：每个副本都要
 * 在**它自己解析得到的位置**拿到**它自己那个版本**的绑定。
 *
 * ## 三个刻意的设计决定
 *
 * 1. **版本取自「声明它的那个副本」**，不是 `latest`，也不是「先见者」：闭包是
 *    `pnpm deploy --frozen-lockfile` 物化出来的，副本声明的版本就是锁文件钉住的版本。
 *    取 `latest` 会在目标平台上装出与宿主不同小版本的二进制（静默的行为漂移）。
 * 2. **只在 `目标 ≠ 宿主` 时动手**：本机打包时闭包本来就是对的，**不动**它——避免把 macOS
 *    既有正确行为改坏（删除分支尤其危险，必须收紧到交叉路径）。
 * 3. **下载后校验 `os`/`cpu` 字段**：HTTP 200 只证明取到了文件，不证明取对了平台。
 *
 * ## 豁免（不要「顺手修」，它们不是缺陷）
 *
 * - `@deepseek-ai/node-addon-system`：**上游就没有 win32 包**（只有 darwin/linux），
 *   且解析不到时 `lib/index.js` **返回 `undefined`**（优雅降级）；`lib/flock.js` 对
 *   非 linux/darwin 显式抛 `ERR_FLOCK_UNSUPPORTED_PLATFORM` = 正确的能力拒绝。
 * - `node-pty`：**单包内含全平台 prebuilds**，运行期按平台自选，本就不需要平台专属包。
 * - `@deepseek-ai/dsh-win32-process`：**纯 JS**，名字自带 win32 但不是平台专属二进制包。
 *
 * ⇒ 判据是「**按 `process.platform` 硬解析的包，其目标平台那份必须能解析到**」，
 * **不是**「产物里不许出现 darwin 字样」——后者会把上面三项与 `node-pty` 全平台 prebuild
 * 一起误报。
 *
 * @param targetPlatform - `darwin` | `linux` | `win32`；空串表示宿主。
 * @param targetArch - `arm64` | `x64`；必须是**目标**的，不是宿主的。
 * @returns `{ added, removed, installs, prunes }` 计数。
 */
async function topUpPlatformPackages(targetPlatform, targetArch) {
  const platform = targetPlatform === '' ? process.platform : targetPlatform
  const arch = targetArch === '' ? process.arch : targetArch
  // 本机打包**也要**做校正（2026-11-26 按真机实测据实修订，勿再简化回去）。
  //
  // 旧实现这里直接 `return`，附言「闭包天然正确，一个字都不动」。那句断言不成立，
  // 但**不是**因为「三份 koffi 共用一份绑定」——真机实测（Windows 10 装好的 0.8.3 产物
  // + 本机 darwin）表明 pnpm 其实给每个嵌套副本都补了各自的绑定，三份 koffi 都能正常
  // 加载：hoisted 3.1.1 上溯命中、fork 3.3.8 与官方 3.3.3 各自命中自己的
  // `node_modules`，无抛错。
  //
  // 真正的问题更窄也更隐蔽：本机闭包里 `@deepseek-ai/dsh-fs-local` 那个副本报
  // 「要 3.3.3 却解析到 3.3.7」（`unresolvedPlatformBindings` 可复现），即**个别嵌套
  // 副本**的绑定版本会与它自己声明的版本不一致。同平台打包同样落进这个形态，所以
  // 「同平台 ⇒ 天然正确」不成立。
  //
  // 校正幂等（已存在且版本相符的位置直接跳过），且不只补缺——还会把 hoisted 槽位上
  // 版本不符的绑定换成该副本声明的版本。本机与交叉因此走同一条路径。
  try {
    return await topUpPlatformClosure({
      hostDir: HOST_DIR,
      platform,
      arch,
      install: createPlatformInstaller(platform, arch),
      log: (message) => console.log(`[pack-macos] ${message}`),
    })
  } finally {
    await cleanupPlatformPackageCache()
  }
}

/**
 * 闭包平台完整性**硬断言**（P0 的第二道闸）：出包前证明「目标平台该有的原生绑定都在、
 * 宿主独有的已清」。这是 2026-10-12 白屏事故的直接对策——当时**没有任何守卫**覆盖这一层：
 *
 * - `checkNodeRuntimePlatform()`（corum-smoke）只看 `build/node` 一个二进制；
 * - `verify-electron-pin.mjs` 交叉定向时**明确跳过**二进制身份校验；
 * - `smokeBridge()` 在交叉时 boot 的是宿主闭包（**假绿**，见该函数注释）。
 *
 * 判据**不做**「不许出现 darwin 字样」这种字符串扫描（会误报 `node-addon-system`、
 * `node-pty` 全平台 prebuilds、`getMachineId-darwin.js` 等合法内容）；而是**按解析**：
 * 对闭包里每个能解析成平台专属包的目录，断言其 `os`/`cpu` 与目标一致。
 *
 * ## 第二半：**每一份副本都要解析到「自己那个版本」的绑定**（2026-11-14 补）
 *
 * 前半段只看顶层目录，而 koffi 事故的全部内容都发生在**嵌套副本**上：顶层有对平台的绑定、
 * 嵌套副本却向上查找命中了顶层那份**别的版本**。所以交叉出包时再断言一次
 * {@link unresolvedPlatformBindings} 为空 —— 判据是「每份副本自己解析得到、且版本相符」，
 * 逐字对应 Windows 上实测到的 `Mismatched native Koffi modules`。
 * 以「解析」而非「目录存在」判定，是因为 dedupe 会收掉与顶层同版本的嵌套副本（语义等价），
 * 那种收拢不该被这条断言误判为缺失。
 *
 * @param targetPlatform - 目标平台；空串表示宿主。
 * @param targetArch - 目标架构。
 */
async function assertPlatformClosure(targetPlatform, targetArch) {
  const platform = targetPlatform === '' ? process.platform : targetPlatform
  const arch = targetArch === '' ? process.arch : targetArch
  const top = join(HOST_DIR, 'node_modules')
  const wrong = []
  let checked = 0
  const scan = async (dir, prefix) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const name = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (prefix === '' && entry.name.startsWith('@')) {
        await scan(join(dir, entry.name), entry.name)
        continue
      }
      const parsed = parsePlatformPackageName(name)
      if (parsed === undefined) continue
      // 只检查顶层 `node_modules/<name>`（嵌套副本由 dedupe 收拾，不在这里判）。
      checked += 1
      if (parsed.os !== platform || parsed.arch !== arch) {
        wrong.push(`${name} (is ${parsed.os}-${parsed.arch}, want ${platform}-${arch})`)
      }
    }
  }
  await scan(top, '')
  if (wrong.length > 0) {
    throw new Error(
      `pack-macos: 闭包平台校正未完成 —— ${wrong.length} 个平台专属包不属于目标 ${platform}-${arch}：\n`
      + wrong.map((w) => `  - ${w}`).join('\n')
      + '\n这类包只能加载「运行平台」的那一份，混装会让宿主插件树在目标平台上加载失败（应用白屏）。',
    )
  }
  if (checked === 0 && platform !== process.platform) {
    throw new Error(
      `pack-macos: 交叉出包（${process.platform}-${process.arch} → ${platform}-${arch}）却**一个平台专属包都没扫到** —— `
      + '这几乎一定是枚举逻辑失效（例如闭包布局变化），不是「目标平台不需要任何原生绑定」。拒绝静默出包。',
    )
  }
  console.log(`[pack-macos] platform closure assertion OK：${checked} 个平台专属包全部属于 ${platform}-${arch}`)

  // 再断言一次「每份副本都解析到自己那个版本的绑定」（见函数注释的第二半）。
  //
  // 本机打包**也必须**判。旧实现这里有一条
  // `if (platform === process.platform && arch === process.arch) return`，理由是
  // 「闭包由 pnpm 物化、天然正确」——本机 darwin-arm64 的真实闭包就会报
  // `dsh-fs-local/node_modules/koffi` 要 3.3.3 解析到 3.3.7，即这条提前返回让**唯一**
  // 能拦住「副本绑定版本不符」的门禁在正式出包的形态下成了空操作。
  // （注：该缺陷的实际后果不是「三份 koffi 全坏」——实测三份都能加载；它坏的是
  // 某一份副本自身的版本一致性，见 `topUpPlatformPackages` 的注释。）
  const { dependents } = await enumeratePlatformClosure(HOST_DIR)
  const unresolved = unresolvedPlatformBindings({ dependents, platform, arch })
  if (unresolved.length > 0) {
    throw new Error(
      `pack-macos: ${unresolved.length} 份副本解析不到「自己那个版本」的平台绑定（目标 ${platform}-${arch}）：\n`
      + unresolved.map((u) => `  - ${u.dir} 需要 ${u.name}@${u.want ?? '?'}：${u.reason}${u.found === undefined ? '' : `（解析到 ${u.found}）`}`).join('\n')
      + '\n这类副本用裸别名取原生绑定、向上查找会命中别的版本（实测：koffi 抛 Mismatched native Koffi modules，'
      + 'Windows 上 edit/原子覆写全挂而新建正常）。补齐逻辑见 topUpPlatformPackages。',
    )
  }
  console.log(`[pack-macos] platform resolution assertion OK：${dependents.length} 个依赖方都能解析到版本相符的 ${platform}-${arch} 绑定`)
}

/** 删除 node_modules 下所有断链 symlink（指向不存在的目标）。 */
async function cleanupBrokenSymlinks(dir) {
  let count = 0
  async function walk(d) {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const p = join(d, entry.name)
      if (entry.isSymbolicLink()) {
        try {
          await realpath(p)
        } catch {
          await rm(p, { force: true })
          count += 1
        }
      } else if (entry.isDirectory()) {
        await walk(p)
      }
    }
  }
  await walk(dir)
  if (count > 0) console.log(`[pack-macos] cleaned ${count} broken symlinks from deploy output`)
}

/**
 * 生成 host 运行时的 package.json（HOST manifest），每次 pack 时从两个事实源
 * 现场合成，绝无静态文件可漂移：
 *   - corum-desktop 的身份 + `exports`：healProfilesModuleFallback 会把 app 名
 *     (`corum-desktop`) 自链到 host 目录，plugin loader 再经 `exports` 解析
 *     `corum-desktop/modules` / `corum-desktop/connection` 子路径到 lib/；`dsh.client`
 *     声明也让其浏览器半体进入 __DSH_BOOT__ 图。
 *   - desktop-host 的 `dependencies`：heal 的 BFS 只遍历 host 闭包里真实存在的
 *     host 侧包（registry 0.1.0-rc.6），而不会遍历住在前端 dist 里的 client UI
 *     包（shell 自己的 dependencies 含 25 个 client UI 包，不能直接用）。
 */
async function writeHostManifest() {
  const shell = JSON.parse(await readFile(join(DESKTOP_ROOT, 'package.json'), 'utf8'))
  const deployRoot = JSON.parse(await readFile(join(DEPLOY_ROOT, 'package.json'), 'utf8'))
  // 四个私有包在 desktop-host 里仍是 `workspace:*`（旧的工作区补包通道）。两条线都
  // 不能照抄：A 线闭包里根本没有它们（`workspace:*` 等于对外宣称不存在的依赖），
  // B 线要用**精确 `0.1.0`**（与本次 tarball 同一批产物，可对账）。故先剔掉、再按线加。
  const dependencies = withoutPrivatePackages(deployRoot.dependencies)
  if (PRIVATE_PACKAGES.enabled) Object.assign(dependencies, privateDependencyRanges())
  const manifest = {
    name: shell.name,
    description: shell.description,
    version: shell.version,
    type: shell.type,
    private: shell.private,
    author: shell.author,
    main: shell.main,
    dsh: shell.dsh,
    exports: shell.exports,
    dependencies,
  }
  await writeFile(join(HOST_DIR, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
}

/** 把 corum-desktop 自身的运行产物复制进 host 目录 */
async function copyDesktopArtifacts() {
  const destLib = join(HOST_DIR, 'lib')
  await cp(DESKTOP_LIB, destLib, { recursive: true, dereference: true })
  await cp(join(DESKTOP_ROOT, 'cordis.patch.yml'), join(HOST_DIR, 'cordis.patch.yml'), { dereference: true })
  // IDE-mode overlay: a REQUIRED patch layer when the desktop mode resolves to
  // `ide` — its absence in the packaged layout would fail a `--ide` launch
  // (loadOverlayPatches throws on a missing file). Ship it beside the desktop patch.
  await cp(join(DESKTOP_ROOT, 'cordis.ide.patch.yml'), join(HOST_DIR, 'cordis.ide.patch.yml'), { dereference: true })
  // Celer-mode overlay：celer combo 专属补丁层（`CORUM_DESKTOP_MODE=celer` 时叠在
  // 最高层，禁官方 presentation 行 + 旧 IDE 壳行，插 @corum/corum-celer-ui）。
  // 缺它 ⇒ 打包态 celer combo 启动时 loadOverlayPatches 抛「找不到文件」→ host exit 1。
  // 与 cordis.ide.patch.yml 同款：必须随 host 一起进闭包（2026-12-19 win 打包实测：
  // build/host/ 里没有这一份，celer combo 在打包态根本起不来）。
  await cp(join(DESKTOP_ROOT, 'cordis.celer.patch.yml'), join(HOST_DIR, 'cordis.celer.patch.yml'), { dereference: true })
  // corum preset overlay: overrides the four official preset declarations'
  // config.plugins with corum delegation and inserts the conductor preset.
  // boot.ts resolves this file via `new URL('../presets.patch.yml', import.meta.url)`
  // → HOST_DIR/presets.patch.yml. A missing file makes loadOverlayPatches throw
  // → host bridge exit 1. Ship it beside the other desktop patches.
  await cp(join(DESKTOP_ROOT, 'presets.patch.yml'), join(HOST_DIR, 'presets.patch.yml'), { dereference: true })
  // 私有云插件的行定义层：**只有正式构建（B 线）才复制**。
  //
  // A 线不复制 ⇒ `boot.ts` 的 `existsSync(PRIVATE_PATCH)` 为假 ⇒ 这一层不进
  // `publishRuntimeBundle` 的 patchFiles ⇒ 那四行不存在（不存在「装了但加载失败」
  // 的 console error）。这是 A/B 共用同一份公开源码的关键：B 线**不需要**在运行期改 yml。
  if (PRIVATE_PACKAGES.enabled) {
    const privatePatchSource = join(DESKTOP_ROOT, PRIVATE_PATCH_FILENAME)
    if (!existsSync(privatePatchSource)) {
      throw new Error(
        `pack-macos: 正式构建（带了私有包目录）但缺 ${PRIVATE_PATCH_FILENAME}（${privatePatchSource}）`
        + ' —— 四个插件的行定义只在那一份文件里，缺了包进闭包也不会被装载',
      )
    }
    await cp(privatePatchSource, join(HOST_DIR, PRIVATE_PATCH_FILENAME), { dereference: true })
  }
  await writeHostManifest()
  // fork #14（@corum/corum-fs-local）在闭包里必须带上：官方 `dsh-fs-sandbox`（桌面 base
  // 真正的 ctx.fs provider）是它的子类，靠 pnpm-workspace.yaml 的
  // `'@deepseek-ai/dsh-fs-local': link:...` 生效。deploy 产物里那条是**指向工作区的软链**，
  // 由上面的 cp(dereference) 实体化 —— 但若工作区里 fork 没构建（lib 缺）或那条 override
  // 被改回版本钉，闭包会静默少掉它，用户那侧表现为 edit 失败提示退化（甚至 provider 加载失败）。
  // 打包期报出来，别留给用户发现。
  const stagedFsLocal = join(HOST_DIR, 'node_modules', '@deepseek-ai', 'dsh-fs-local')
  const forkIndex = join(stagedFsLocal, 'lib', 'index.js')
  if (!existsSync(forkIndex)) {
    throw new Error(`pack-macos: @deepseek-ai/dsh-fs-local missing from the host closure at ${forkIndex} — build @corum/corum-fs-local and keep the pnpm-workspace.yaml link: override`)
  }
  const forkSource = readFileSync(forkIndex, 'utf8')
  if (!forkSource.includes('Closest places in the file')) {
    throw new Error('pack-macos: the host closure resolved dsh-fs-local to the OFFICIAL package, not @corum/corum-fs-local — check pnpm-workspace.yaml overrides (link:) and rebuild the fork')
  }
  // fork #16（@corum/corum-tools）在闭包里必须带上：官方 `errorMessage`/`toolErrorResult` 是模块
  // 私有、不可装饰，fork 靠 `'@deepseek-ai/dsh-tools': link:...` 生效。闭包退回官方会让工具失败
  // 的「无 message 对象」又退化成 [object Object]——打包期报出来，别留给用户发现。
  const stagedTools = join(HOST_DIR, 'node_modules', '@deepseek-ai', 'dsh-tools')
  const toolsIndex = join(stagedTools, 'lib', 'index.js')
  if (!existsSync(toolsIndex)) {
    throw new Error(`pack-macos: @deepseek-ai/dsh-tools missing from the host closure at ${toolsIndex} — build @corum/corum-tools and keep the pnpm-workspace.yaml link: override`)
  }
  const toolsSource = readFileSync(toolsIndex, 'utf8')
  if (!toolsSource.includes('JSON.stringify(error)')) {
    throw new Error('pack-macos: the host closure resolved dsh-tools to the OFFICIAL package, not @corum/corum-tools — check pnpm-workspace.yaml overrides (link:) and rebuild the fork')
  }
  // fork #18（@corum/corum-ui-renderer）在闭包里必须带上，且必须是 **fork 的构建产物**。
  //
  // 为什么单靠「包名对」不够（2026-11-07 实测）：fork 的增量全在 client 半（白屏四类防御），
  // 编译与构建都不会因「闭包里装了旧 bundle」而报错。两种静默退化：
  //   ① override 失效/未生效时，闭包按官方名解析到 registry 上的
  //      `@deepseek-ai/dsh-client-ui-renderer@0.2.1-rc.3` —— 版本、目录名全对，内容却没有
  //      RootAssemblyBoundary（2026-11-07 实测：旧 build/host 就是这么一份，见证据文档）；
  //   ② 源码修了但 fork 没重建：lib/client.js 是旧 bundle，闭包照抄。
  // 用户那侧的表现都是「白屏修复看起来发了、实际没生效」。
  //
  // ⚠️ 判据必须**跟着装载行名走**（不要写死 `@deepseek-ai/…` 目录）：dsh-client-modules 用
  // 「行名 == 该包 package.json 的 name」定位 client bundle。fork #18 的装载结构是
  // **禁用官方 `ui-renderer` 行 + 顶层 insert 定义新行 `corum-ui-renderer`**
  // （⚠️ 不能靠「按 id 改 name」：补丁行的 `name:` 是校验守卫，不相等就整行 skipping，
  //  2026-11-07 实机事故，见 tests/renderer-row-composition.test.mjs）。故断言四层：
  //   (a) 物化 patch 里官方 `ui-renderer` 覆盖行被**禁用**且不带 name（结构不许回退）；
  //   (b) 顶层 insert 块里**恰好一条** `corum-ui-renderer` 行，name == fork 包名；
  //   (c) 闭包里该包名那份的 package.json name == 行名（身份一致，不是旧版/别的包顶名）；
  //   (d) 它的 client bundle 带 fork 的 loader id（== 包名）**且**带防御标记 —— 这条才真正
  //       拦住「源码修了、闭包复用旧 bundle」。
  const RENDERER_ROW_ID = 'ui-renderer'
  const RENDERER_FORK_ROW_ID = 'corum-ui-renderer'
  const RENDERER_FORK_NAME = '@corum/corum-ui-renderer'
  const patchRaw = readFileSync(join(HOST_DIR, 'cordis.patch.yml'), 'utf8')
  const patchLines = patchRaw.split('\n')
  // (a) 官方行必须被禁用、且不许再写 name（旧写法的形态）。
  const officialRowStart = patchLines.findIndex((line) => new RegExp(`^-\\s*id:\\s*${RENDERER_ROW_ID}\\s*$`).test(line))
  if (officialRowStart < 0) {
    throw new Error(`pack-macos: cordis.patch.yml 缺官方 ${RENDERER_ROW_ID} 的禁用行 — fork #18 的装载结构是「禁用官方行 + insert ${RENDERER_FORK_ROW_ID}」，缺了它会与 fork 行争同一个 slots provider`)
  }
  let officialRowDisabled = false
  for (let i = officialRowStart + 1; i < patchLines.length; i += 1) {
    const line = patchLines[i]
    if (/^-\s/.test(line)) break
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    if (trimmed.startsWith('name:')) {
      throw new Error(`pack-macos: 官方 ${RENDERER_ROW_ID} 覆盖行仍然写了 name（${trimmed}）— 补丁行的 name 是校验守卫、不是改名，整行会被 skipping（2026-11-07 白屏根因），改成 disabled + insert ${RENDERER_FORK_ROW_ID}`)
    }
    if (/^disabled:\s*true\s*$/.test(trimmed)) officialRowDisabled = true
  }
  if (!officialRowDisabled) {
    throw new Error(`pack-macos: 官方 ${RENDERER_ROW_ID} 行未被禁用（缺 disabled: true）— 两个渲染器行会同时启用`)
  }
  // (b) 行定义：顶层 `- insert:` 块里恰好一条 fork 行（块边界规则与
  // packages/desktop/src/host/runtime-bundle.ts 的 extractInsertBlocks 一致：
  // 顶层块以列 0 的 `- insert:` 起、到下一个列 0 的 `- ` 行止）。
  const insertRows = []
  {
    let inside = false
    let current
    const flush = () => { if (current !== undefined) insertRows.push(current); current = undefined }
    for (const line of patchLines) {
      if (/^- insert:\s*$/.test(line)) { flush(); inside = true; continue }
      if (/^- /.test(line)) { flush(); inside = false; continue }
      if (!inside) continue
      const idMatch = line.match(/^\s{4}-\s*id:\s*'?([^'"\s]+)'?\s*$/)
      if (idMatch !== null) { flush(); current = { id: idMatch[1], name: undefined }; continue }
      if (current === undefined) continue
      const nameMatch = line.match(/^\s{6,}name:\s*'?([^'"\s]+)'?\s*$/)
      if (nameMatch !== null && current.name === undefined) current.name = nameMatch[1]
    }
    flush()
  }
  const rendererInsertRows = insertRows.filter((row) => row.id === RENDERER_FORK_ROW_ID)
  if (rendererInsertRows.length !== 1) {
    throw new Error(`pack-macos: cordis.patch.yml 的顶层 insert 块里 ${RENDERER_FORK_ROW_ID} 行应恰好 1 条，实际 ${rendererInsertRows.length} — 行定义只能在 insert 块里（publishRuntimeBundle 只搬顶层 insert 块）`)
  }
  const rowName = rendererInsertRows[0].name
  if (rowName !== RENDERER_FORK_NAME) {
    throw new Error(`pack-macos: insert 行 ${RENDERER_FORK_ROW_ID} 的 name=${rowName ?? '(缺)'} 不是 ${RENDERER_FORK_NAME} — dsh-client-modules 按「行名 == package.json name」定位 client bundle，行名漂移则该行拿不到 client 半（整块 UI 起不来）`)
  }
  const stagedRenderer = join(HOST_DIR, 'node_modules', ...rowName.split('/'))
  const rendererClient = join(stagedRenderer, 'lib', 'client.js')
  const rendererManifestPath = join(stagedRenderer, 'package.json')
  if (!existsSync(rendererClient) || !existsSync(rendererManifestPath)) {
    throw new Error(`pack-macos: 闭包里装载行 ${RENDERER_FORK_ROW_ID} 命名的包 ${rowName} 缺失（${stagedRenderer}）— 构建 ${RENDERER_FORK_NAME} 并保持 pnpm-workspace.yaml 的 workspace: override，否则打包版该行解析不到包`)
  }
  const rendererManifest = JSON.parse(readFileSync(rendererManifestPath, 'utf8'))
  if (rendererManifest.name !== rowName) {
    throw new Error(`pack-macos: 闭包里的 ${rowName} 实际是 ${rendererManifest.name}（版本 ${rendererManifest.version}）— 装载行名与包名不一致，client bundle 不会被登记`)
  }
  const rendererSource = readFileSync(rendererClient, 'utf8')
  if (!rendererSource.includes(`id: "${rowName}"`)) {
    const firstId = rendererSource.match(/id:\s*"([^"]+)"/)?.[1] ?? '(无)'
    throw new Error(`pack-macos: 闭包里 ${rowName} 的 client bundle loader id 是 ${firstId}，不是 ${rowName} — 装错包或用的是别的构建产物`)
  }
  // 防御增量必须真的在这个 bundle 里：源码改了却没重建时，loader id 仍对。
  // 用 DOM 属性字面量做标记（字符串常量不会被压缩改名；RootAssemblyBoundary 的
  // 重试按钮就带这个属性），比类名更耐压缩。
  if (!rendererSource.includes('data-root-assembly-retry')) {
    throw new Error(`pack-macos: 闭包里 ${rowName} 的 client bundle 缺 data-root-assembly-retry — 这是**旧的** ${RENDERER_FORK_NAME} 构建（源码修了但 lib/client.js 没重建，或闭包复用了官方 0.2.1-rc.3 的 client.js）；重建 fork 后重打`)
  }
  // 官方名残留：目录名仍是官方名但不是 fork 内容 ⇒ 是无害死重还是覆盖了行名那一份，必须能分辨。
  // 2026-11-07 实测：闭包里两份并存（@corum/… = fork 0.7.0 被行名装载；@deepseek-ai/… =
  // 官方 0.2.1-rc.3 残留），闭包内无任何 JS require 官方名 ⇒ 不阻断出包，但报出来免得被当成 fork。
  const officialRendererDir = join(HOST_DIR, 'node_modules', '@deepseek-ai', 'dsh-client-ui-renderer')
  if (existsSync(join(officialRendererDir, 'package.json'))) {
    const officialManifest = JSON.parse(readFileSync(join(officialRendererDir, 'package.json'), 'utf8'))
    if (officialManifest.name !== rowName) {
      console.warn(`[pack-macos] ⚠️ 闭包内另有官方名残留 @deepseek-ai/dsh-client-ui-renderer@${officialManifest.version}（行 ${RENDERER_FORK_ROW_ID} 装载的是 ${rowName}，这份不下发 UI；仅占体积）`)
    }
  }
  // fork #19（@corum/corum-session-query-sqlite）：B3「中文正文词搜不到」的后端。
  //
  // 静默退化形态与 fork #18 同源：override 失效 ⇒ 闭包里按官方名解析到 registry 上的
  // `@deepseek-ai/dsh-session-query-sqlite@0.2.1-rc.3`（版本、目录名全对，但仍是
  // unicode61 整句 token ⇒ 中文子串照旧搜不到），或源码改了没重建 ⇒ lib/index.js 是旧产物。
  // 两个都不会在任何构建/测试里报错，只在用户搜中文时才暴露。
  // 断言四层：装载行（insert 块 corum-session-query-sqlite）→ 官方行禁用 → 闭包里那份的
  // package.json name 与行名一致 → bundle 里带 B3 增量标记（CJK 哨兵字面量 \\u001F 与
  // 「逐字分词」的变换函数名不会被压缩改名）。
  const QUERY_FORK_ROW_ID = 'corum-session-query-sqlite'
  const QUERY_FORK_NAME = '@corum/corum-session-query-sqlite'
  const QUERY_OFFICIAL_ROW_ID = 'session-query-sqlite'
  // fork #19 的两行都住在 cordis.ide.patch.yml（IDE 层），不在 cordis.patch.yml——
  // 2026-11-10 打包实测红：读错文件必然报「缺禁用行」。此处独立读取 ide 层。
  const idePatchLines = readFileSync(join(HOST_DIR, 'cordis.ide.patch.yml'), 'utf8').split('\n')
  const ideInsertRows = []
  {
    let inside = false
    let current
    const flush = () => { if (current !== undefined) ideInsertRows.push(current); current = undefined }
    for (const line of idePatchLines) {
      if (/^- insert:\s*$/.test(line)) { flush(); inside = true; continue }
      if (/^- /.test(line)) { flush(); inside = false; continue }
      if (!inside) continue
      const idMatch = line.match(/^\s{4}-\s*id:\s*'?([^'"\s]+)'?\s*$/)
      if (idMatch !== null) { flush(); current = { id: idMatch[1], name: undefined }; continue }
      if (current === undefined) continue
      const nameMatch = line.match(/^\s{6,}name:\s*'?([^'"\s]+)'?\s*$/)
      if (nameMatch !== null && current.name === undefined) current.name = nameMatch[1]
    }
    flush()
  }
  const queryOfficialStart = idePatchLines.findIndex((line) => new RegExp(`^-\\s*id:\\s*${QUERY_OFFICIAL_ROW_ID}\\s*$`).test(line))
  if (queryOfficialStart < 0) {
    throw new Error(`pack-macos: cordis.ide.patch.yml 缺官方 ${QUERY_OFFICIAL_ROW_ID} 的禁用行 — fork #19 的装载结构是「禁用官方行 + insert ${QUERY_FORK_ROW_ID}」，缺了两行会争同一个 sessionQuery 服务`)
  }
  let queryOfficialDisabled = false
  for (let i = queryOfficialStart + 1; i < idePatchLines.length; i += 1) {
    const line = idePatchLines[i]
    if (/^-\s/.test(line)) break
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    if (trimmed.startsWith('name:')) {
      throw new Error(`pack-macos: 官方 ${QUERY_OFFICIAL_ROW_ID} 覆盖行仍然写了 name（${trimmed}）— 补丁行的 name 是校验守卫、不是改名，整行会被 skipping；改成 disabled + insert ${QUERY_FORK_ROW_ID}`)
    }
    if (/^disabled:\s*true\s*$/.test(trimmed)) queryOfficialDisabled = true
  }
  if (!queryOfficialDisabled) {
    throw new Error(`pack-macos: 官方 ${QUERY_OFFICIAL_ROW_ID} 行未被禁用（缺 disabled: true）— 官方后端与 fork 会同时提供 ctx.sessionQuery`)
  }
  const queryInsertRows = ideInsertRows.filter((row) => row.id === QUERY_FORK_ROW_ID)
  if (queryInsertRows.length !== 1) {
    throw new Error(`pack-macos: cordis.ide.patch.yml 的顶层 insert 块里 ${QUERY_FORK_ROW_ID} 行应恰好 1 条，实际 ${queryInsertRows.length} — 行定义只能在 insert 块里`)
  }
  const queryRowName = queryInsertRows[0].name
  if (queryRowName !== QUERY_FORK_NAME) {
    throw new Error(`pack-macos: insert 行 ${QUERY_FORK_ROW_ID} 的 name=${queryRowName ?? '(缺)'} 不是 ${QUERY_FORK_NAME}`)
  }
  const stagedQuery = join(HOST_DIR, 'node_modules', ...queryRowName.split('/'))
  const queryManifestPath = join(stagedQuery, 'package.json')
  const queryBundle = join(stagedQuery, 'lib', 'index.js')
  if (!existsSync(queryBundle) || !existsSync(queryManifestPath)) {
    throw new Error(`pack-macos: 闭包里装载行 ${QUERY_FORK_ROW_ID} 命名的包 ${queryRowName} 缺失（${stagedQuery}）— 构建 ${QUERY_FORK_NAME} 并保持 pnpm-workspace.yaml 的 workspace: override`)
  }
  const queryManifest = JSON.parse(readFileSync(queryManifestPath, 'utf8'))
  if (queryManifest.name !== queryRowName) {
    throw new Error(`pack-macos: 闭包里的 ${queryRowName} 实际是 ${queryManifest.name}（版本 ${queryManifest.version}）— 行名与包名不一致`)
  }
  const querySource = readFileSync(queryBundle, 'utf8')
  // B3 哨兵标记：tsdown/tsc 产物里 `'\u001F'` 被编译为**原始控制字符 \x1f**（本仓
  // 实测 lib/index.js 里 1 处原始字节、0 处转义文本）；为兼容未来可能保留转义文本的
  // 构建形态，两种形态都认。
  const queryB3Separator = '\u001F'
  if ((!querySource.includes(queryB3Separator) && !querySource.includes('\\u001F')) || !querySource.includes('toFtsSegmentedText')) {
    throw new Error(`pack-macos: 闭包里 ${queryRowName} 的 bundle 缺 B3 增量（CJK 分隔哨兵 \\u001F / toFtsSegmentedText）— 这是**官方**后端或旧的 fork 构建；重建 fork 后重打`)
  }
  // Shipped agent-presets: NO LONGER STAGED (rc3 preset 专项 §4.5(d)).
  // rc3 下 preset 定义来自 presets.patch.yml（静态覆盖行）+ 动态 registry.register()，
  // boot.ts 不再注入 shipped-presets roots/includeShippedRoot。`shipped-presets/official/`
  // 源文件保留为对账资源（verify-fork-drift.sh §17 仍对照其内容），但不复制进打包闭包——
  // 运行时无双消费。动态用户 preset 仍在 $DSH_HOME/.agent-presets/（由 preset-registration.ts 注册）。
  // shipped-skills / shipped-modules 仍需 staging（skill-manager / preset-modules 按运行时锚解析）。
  // Shipped official skill set: staged beside the host runtime so
  // `@corum/corum-skill-manager`'s resolveShippedSkillsRoot() finds
  // `<runtime>/shipped-skills/` by the same up-walk anchor in the app, and the
  // repo layout `packages/desktop/shipped-skills/` in a source checkout.
  await rm(SHIPPED_SKILLS_DIR, { recursive: true, force: true })
  if (existsSync(SHIPPED_SKILLS)) {
    await cp(SHIPPED_SKILLS, SHIPPED_SKILLS_DIR, { recursive: true, dereference: true })
  } else {
    // 缺了它，「设置 → 技能 → 导入内置技能」会在真机上退化成
    // ok:false「未找到内置技能目录」——打包期就报出来，不要留给用户发现。
    throw new Error(`pack-macos: shipped-skills missing at ${SHIPPED_SKILLS}`)
  }
  // Shipped Agent-preset module set: staged beside shipped-skills for the same
  // reason (`@corum/corum-preset-modules`'s resolveShippedModulesRoot() up-walks to
  // `<runtime>/shipped-modules/` in the app and `packages/desktop/shipped-modules/`
  // in a source checkout). 2026-10-14: corum-dev 已移到独立仓库，shipped-modules
  // 可能为空——没有随包模块时跳过 staging。
  await rm(SHIPPED_MODULES_DIR, { recursive: true, force: true })
  if (existsSync(SHIPPED_MODULES)) {
    await cp(SHIPPED_MODULES, SHIPPED_MODULES_DIR, { recursive: true, dereference: true })
  } else {
    console.log('[pack-macos] shipped-modules 不存在，跳过（corum-dev 已移到独立仓库）')
  }
  // 部署断言：presets.patch.yml 必须存在于 HOST_DIR 根，且内容合法。
  // boot.ts 的 PRESETS_PATCH = new URL('../presets.patch.yml', import.meta.url)
  // 解析到 HOST_DIR/presets.patch.yml；loadOverlayPatches 读不到即 throw → host 起不来。
  // 复制在上方 cp 已做；这里断言文件实物存在 + 非空 + 含 YAML patch 行结构
  //（`- id:` 或 `- insert:`），防止 cp 静默失败或源文件损坏。
  const stagedPresetsPatch = join(HOST_DIR, 'presets.patch.yml')
  if (!existsSync(stagedPresetsPatch)) {
    throw new Error(`pack-macos: presets.patch.yml missing from the host layout at ${stagedPresetsPatch} — boot.ts would fail (loadOverlayPatches throws on a missing file)`)
  }
  const presetsPatchRaw = readFileSync(stagedPresetsPatch, 'utf8')
  if (presetsPatchRaw.trim() === '' || !presetsPatchRaw.includes('- id:') && !presetsPatchRaw.includes('- insert:')) {
    throw new Error(`pack-macos: presets.patch.yml at ${stagedPresetsPatch} is empty or malformed — boot.ts would fail to compose preset overlays`)
  }
  // 私有包布局的**出包前硬断言**（两条线各判各的，见 assertPrivatePackageLayout 的注释）：
  //   · A 线（公开默认构建）：四个包 / 台账 / patch 文件一个都不许出现在 host 目录；
  //   · B 线（正式构建）：台账在场 + 四个 manifest 的 name/version/入口/dsh.client 形态
  //     全部复核 + **产物摘要等于台账里记的那份**（证明 prune/dedupe 没误伤、
  //     写进去的就是校验过的那份）。
  // 位置在最后：前面还有 prune / dedupe / materializeSymlinks 会改目录集合，
  // 断言的对象必须是**最终产物**。
  const verifiedPrivatePackages = assertPrivatePackageLayout({
    enabled: PRIVATE_PACKAGES.enabled,
    hostRoot: HOST_DIR,
    hostNodeModules: join(HOST_DIR, 'node_modules'),
  })
  if (verifiedPrivatePackages.length > 0) {
    console.log(
      `[pack-macos] 私有包布局断言 OK：${verifiedPrivatePackages.map((record) => `${record.name}@${record.version}`).join(' / ')}`,
    )
  } else {
    console.log('[pack-macos] 公开默认构建：四个私有云插件均不在闭包内（断言通过）')
  }
  // 前端 dist 独立 staging（electron-builder extraResources 用），不进 host。
  await rm(DIST_DIR, { recursive: true, force: true })
  await cp(WEB_DIST, DIST_DIR, { recursive: true, dereference: true })
  // Monaco language workers: stage the bundled iife scripts into the dist's
  // `monaco/` subdir so `corumapp://app/monaco/<name>.worker.js` resolves from the
  // same protocol handler that serves the rest of the frontend.
  const monacoWorkers = join(DESKTOP_ROOT, 'lib', 'workers')
  if (existsSync(monacoWorkers)) {
    await cp(monacoWorkers, join(DIST_DIR, 'monaco'), { recursive: true, dereference: true })
  }
}

/** 冒烟：用真 Node 跑 bridge，等它输出 ready 即通过 */
async function smokeBridge() {
  const bridge = join(HOST_DIR, 'lib', 'bridge.js')
  if (!existsSync(bridge)) throw new Error(`pack-macos: ${bridge} missing — run the corum-desktop build first`)

  // ── 交叉定向时的**假绿护栏**（2026-10-12 事故教训，必读） ────────────────────
  //
  // 本函数用 `process.execPath`（**宿主**的 Node）去 boot 闭包。本机打包时这就是目标平台
  // 的运行时，判据为真；但**交叉打包时它 boot 的是「宿主平台视角下」的闭包**——
  // `process.platform` 仍是宿主，于是 `require('@vscode/ripgrep')` 去取 `ripgrep-darwin-arm64`
  // （**在**）⇒ 通过。同一份闭包拿到 Windows 上才暴露 `ripgrep-win32-x64` 缺失。
  //
  // 实证：2026-10-12 用 `pack.mjs win32` 在 macOS 上打包，本函数照样打印了
  // `host bridge boots OK (ready emitted)`，而那个包在 Windows 真机上**白屏起不来**。
  // ⇒ **在错误平台语义下做的自检证明不了目标平台的可用性**，必须显式拦住，
  // 否则它比「没有自检」更糟（给出虚假信心）。
  const targetPlatform = CORUM_TARGET_PLATFORM === '' ? process.platform : CORUM_TARGET_PLATFORM
  const targetArch = CORUM_TARGET_ARCH === '' ? process.arch : CORUM_TARGET_ARCH
  if (targetPlatform !== process.platform || targetArch !== process.arch) {
    console.warn(
      `[pack-macos] ⚠️  跳过宿主闭包自检：本次是**交叉出包**（宿主 ${process.platform}-${process.arch}`
      + ` → 目标 ${targetPlatform}-${targetArch}），而自检只能用宿主的 Node 跑宿主的闭包，`
      + `对目标平台**无判别力**。\n`
      + `            目标平台的启动验证必须在该平台本机进行（CI 的三平台矩阵各自出包，或真机）。\n`
      + `            本步已判定的内容仍有效：闭包平台断言（assertPlatformClosure）已证明`
      + ` ${targetPlatform}-${targetArch} 的平台专属包齐备且无宿主残留。`,
    )
    return
  }

  const smokeHome = join(DESKTOP_ROOT, 'build', '.smoke-home')
  try {
    await new Promise((resolveSmoke, reject) => {
    // Redirect the harness home into the build staging tree (OUTSIDE host/ so
    // electron-builder does not bundle it into the .app): the real default
    // (~/.corum-desktop) may be outside the sandbox's writable area, and the smoke
    // only needs to prove the closure boots — it must not touch the developer's
    // real desktop-home.
      const child = spawn(process.execPath, [bridge], {
        cwd: HOST_DIR,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          DSH_TELEMETRY_DISABLED: '1',
          CORUM_HOME: smokeHome,
          DSH_HOME: smokeHome,
        },
      })
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        child.kill()
        reject(new Error('pack-macos: host bridge did not emit ready within 60s'))
      }, 60_000)
      let buf = ''
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString()
        if (!settled && buf.includes('"type":"ready"')) {
          settled = true
          clearTimeout(timer)
          child.kill()
          console.log('[pack-macos] host bridge boots OK (ready emitted)')
          resolveSmoke()
        }
      })
      child.stderr.on('data', (chunk) => process.stderr.write(chunk))
      child.on('error', (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      })
      child.on('exit', (code) => {
        if (!settled && code !== 0) {
          settled = true
          clearTimeout(timer)
          reject(new Error(`pack-macos: host bridge exited ${code} before ready`))
        }
      })
    })
  } finally {
    // The smoke boot materializes profile scaffolding (profiles/node_modules
    // symlinks) under the redirected home; drop it so it never leaks into the
    // host extraResource that electron-builder bundles.
    // 带退避重试：Windows 上刚 kill 的子进程可能还占着 sqlite WAL 句柄，
    // 立刻 rm 会 EBUSY（2026-10-10 Windows 实机 measured）。POSIX 上 unlink
    // 打开文件合法、重试一次即过，故全平台同一路径无行为差异。
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rm(smokeHome, { recursive: true, force: true })
        break
      } catch (error) {
        const code = error?.code
        if (attempt >= 9 || (code !== 'EBUSY' && code !== 'EPERM' && code !== 'ENOTEMPTY')) throw error
        await new Promise((r) => setTimeout(r, 500))
      }
    }
  }
}

/**
 * 递归列出目录下的 `.css` 文件（用于判定「这个包到底有没有样式源」）。
 *
 * 用生成器而不是返回数组：只关心「有没有」，`for...of` + 提前 `return` 就能在
 * 第一个命中处停下，不必把整棵树扫完。
 *
 * @param dir - 起始目录。
 * @returns 相对路径迭代器（目录不存在时为空）。
 */
function* findCssSources(dir) {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) yield* findCssSources(full)
    else if (entry.name.endsWith('.css')) yield full
  }
}

/**
 * 官方 client 包名解析缓存：`pkgDir + name` → 该包是否声明了 `dsh.client`。
 *
 * 官方插件（`@deepseek-ai/dsh-client-ui-session` 等）**也是** client bundle，在 boot
 * graph 里有自己的行、由 shell 注册，消费方 `require("<name>/client")` 完全合法。
 * 只按本仓包名判定会把它们全当成漂移（2026-11-24 首跑即误报 corum-ui-questions）。
 */
const officialClientCache = new Map()

/**
 * 在「本仓 client 包名」之外，补上产物里实际 require 到的官方 client 包名。
 *
 * @param source - 消费方 `lib/client.js` 的文本。
 * @param pkgDir - 消费方包目录（按它的 node_modules 解析）。
 * @param workspaceClients - 本仓已知的 client 插件包名集。
 * @returns 可用于白名单判定的包名集。
 */
function clientPackagesWithOfficials(source, pkgDir, workspaceClients) {
  const names = new Set(workspaceClients)
  const require = createRequire(join(pkgDir, 'package.json'))
  for (const match of source.matchAll(/require\("([^"]+)"\)/g)) {
    const name = stripClientSuffix(match[1])
    if (names.has(name)) continue
    const cacheKey = `${pkgDir}\u0000${name}`
    let verdict = officialClientCache.get(cacheKey)
    if (verdict === undefined) {
      verdict = false
      try {
        const manifest = JSON.parse(readFileSync(require.resolve(`${name}/package.json`), 'utf8'))
        verdict = manifest.dsh?.client !== undefined
      } catch { /* 解析不到 ⇒ 运行期同样解析不到，按漂移处理 */ }
      officialClientCache.set(cacheKey, verdict)
    }
    if (verdict) names.add(name)
  }
  return names
}

/**
 * UI 插件「样式内联」断言（2026-09-20 新增，防复发）。
 *
 * ## 为什么
 *
 * 每个 client UI 插件的构建链是 `tsc -b && tsdown && node scripts/inline-css.mjs`：
 * tsdown 会重建干净的 lib/client.js 并把样式抽到 lib/style.css，最后一步必须把样式
 * 内联回 client.js（client bundle 是 CJS、经 window.__ModuleLoader__.load 注入，
 * 不能 import CSS 文件）。只跑到 tsdown 的「中间态」= client.js 无内联标记 +
 * 孤儿 lib/style.css，打包态对应插件面板整体无样式（2026-09-20 实测
 * @corum/corum-ui-questions 提问面板选项全裸）。
 *
 * ## 口径
 *
 * 与各包 scripts/inline-css.mjs 的幂等判定一致：lib/client.js 必须含**本插件专属**
 * 标记 `s.setAttribute('data-plugin','<PLUGIN_ID>')`（不能看泛 'data-plugin'——
 * 业务源码可能出现该字符串，corum-ide-plugin-manager-ui 就因此被误判过；引号形态
 * 单引号/双引号——trajectory 脚本用 JSON.stringify——都要认），且
 * lib/style.css 不允许残留（孤儿样式 = tsdown 过、inline-css 未过的中间态）。
 *
 * 扫描范围：**声明了 `dsh.client` 的包**（client 插件全集；哪怕暂时不在 desktop-host
 * 闭包里也要过——下次把它补进闭包时不能再踩同一坑）。在打包物化之前跑，任一不满足即
 * fail loud，绝不把无样式 UI 打进 .app。
 *
 * ⚠️ 扫描面曾经按「有没有 scripts/inline-css.mjs」筛（2026-09-20 → 2026-11-24）：
 * 那 26 份逐包脚本已在 `7b44dd22` 收敛进 `@corum/plugin-build` 的 `corum-inline-css`
 * 可执行文件，磁盘上一个都不剩 ⇒ 旧口径 matches 0 个包、循环体从不执行、恒定打印
 * 「断言通过」。这道门禁因此**静默失效**了两个月，也是 0.8.2 坏包能过打包的原因之一。
 */
async function assertUiPluginStylesInlined() {
  const failures = []
  const pluginsRoot = join(root, 'packages', 'plugins')
  // ⚠️ 扫描面**必须**按 `dsh.client` 判定，不能按 `scripts/inline-css.mjs` 是否存在
  // （2026-11-24 发现）：那 26 份逐包脚本已在 `7b44dd22` 收敛进 `@corum/plugin-build`
  // 的 `corum-inline-css` 可执行文件，磁盘上一个都不剩 ⇒ 旧口径 matches 0 个包、
  // 循环体从不执行、恒定打印「断言通过」。这正是 0.8.2 的坏 client.js 能过打包门禁的
  // 原因之一。判据改为「这个包自己声明了 dsh.client」——那是 client 插件的定义。
  const manifests = new Map()
  const clientPackages = new Set()
  for (const group of await readdir(pluginsRoot, { withFileTypes: true })) {
    if (!group.isDirectory()) continue
    const groupDir = join(pluginsRoot, group.name)
    for (const pkg of await readdir(groupDir, { withFileTypes: true })) {
      const pkgDir = join(groupDir, pkg.name)
      if (!pkg.isDirectory() || !existsSync(join(pkgDir, 'package.json'))) continue
      const manifest = JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf8'))
      manifests.set(pkgDir, manifest)
      if (manifest.dsh?.client !== undefined) clientPackages.add(manifest.name)
    }
  }
  for (const [pkgDir, manifest] of manifests) {
    if (manifest.dsh?.client === undefined) continue
    const name = manifest.name
    const clientJs = join(pkgDir, 'lib', 'client.js')
    const styleCss = join(pkgDir, 'lib', 'style.css')
    if (!existsSync(clientJs)) {
      failures.push(`${name}：lib/client.js 缺失 — 先跑 pnpm --filter ${name} run build`)
      continue
    }
    const client = readFileSync(clientJs, 'utf8')
    // 样式是否内联：**仅当该包有样式源**时才要求 `data-plugin` 标记。
    // 「没有 CSS 的插件」是合法形态（`corum-inline-css` 自己也写明「4 个 K2 包就是
    // 0 个 CSS」并 exit 0），因此不能对所有 client 包一律要求标记——那会误报 7 个
    // 纯逻辑插件（cdp-router / memory / ollama / ui-navigation / ui-renderer …）。
    const hasStyles = existsSync(join(pkgDir, 'lib', 'style.css'))
      || [...findCssSources(join(pkgDir, 'src'))].length > 0
      || client.includes(`s.setAttribute('data-plugin','${name}')`)
      || client.includes(`s.setAttribute('data-plugin',"${name}")`)
    if (hasStyles) {
      // 注入脚本的引号形态有两种：多数是字面单引号
      // `s.setAttribute('data-plugin','<id>')`，corum-ui-trajectory 用
      // JSON.stringify(pluginId) 生成双引号形态——两种都要认。
      const marker = `s.setAttribute('data-plugin','${name}')`
      const markerDouble = `s.setAttribute('data-plugin',"${name}")`
      if (!client.includes(marker) && !client.includes(markerDouble)) {
        failures.push(`${name}：有样式源但 lib/client.js 无内联样式标记（data-plugin）— 先跑 pnpm --filter ${name} run build`)
      }
    }
    // 外置样式表残留 = tsdown 过了、inline-css 没过（孤儿样式，运行期 404）。
    if (existsSync(styleCss)) {
      failures.push(`${name}：lib/style.css 残留（孤儿样式 = tsdown 过、inline-css 未过）— 先跑 pnpm --filter ${name} run build`)
    }
    // 运行期可解析性（2026-11-24 0.8.2 事故）：解析失败的 import 会被 tsdown 降级成
    // 外部裸 require（只报 UNRESOLVED_IMPORT 警告、exit 0），装出来的应用卡在启动页。
    // 详见 scripts/lib/client-bundle-guard.mjs 的模块注释。
    const foreign = foreignRequires(client, {
      declared: new Set(manifest.dsh?.client?.external ?? []),
      clientPackages: clientPackagesWithOfficials(client, pkgDir, clientPackages),
    })
    if (foreign.length > 0) failures.push(`${name}：${describeForeignRequires(foreign)}`)
  }
  if (failures.length > 0) {
    for (const line of failures) console.error(`[pack-macos] ✗ ${line}`)
    throw new Error(`pack-macos: ${failures.length} 个 client 插件包未过完整构建（样式未内联 / 含不可解析 require，详见上一行）— 逐个先跑 pnpm --filter <pkg> run build，或整体 node scripts/build-all.mjs --clean 后重打包`)
  }
  console.log(`[pack-macos] UI 插件样式内联 + 运行期可解析性断言通过（${clientPackages.size} 个 client 包：含 data-plugin 标记、无孤儿 lib/style.css、无不可解析 require）`)
}

/**
 * 闭包版本一致性硬断言：`pnpm deploy --legacy` 忽略 lockfile 重新解析，
 * `^0.1.3-alpha.1` 会漂到 registry 上的 alpha.2 —— 2026-09-09 实测正式包闭包里
 * 131 个 dsh 包是 alpha.2 而 session 核心是 alpha.1，冷读历史日志直接报
 * 「failed to observe session ... events is not iterable」（用户可见：会话打不开）。
 * 这里在打包时逐个读 package.json，任何 dsh 包与 deploy 根的钉定版本不一致就
 * fail loud，绝不把混版闭包打进 .app。
 *
 * fork 替身（2026-09-13 修正）：判定口径是「**官方** dsh 包版本一致」，因此按
 * manifest.name 是否在 `@deepseek-ai/` 作用域过滤，而不是按目录名。我们的 fork 经
 * `pnpm-workspace.yaml` 的 `link:` override **顶在官方目录名下**
 * （`node_modules/@deepseek-ai/dsh-fs-local` 里是 `@corum/corum-fs-local`，版本自带
 * `0.1.0`）—— 旧口径把这种**有意的替身**误判成版本混装，`pack:host` 直接失败
 * （fork #14 落地后打包一直是坏的，直到 2026-09-13 重打才暴露）。替身既不静默放行、
 * 也不误报：单独一行列出「哪些官方包被 fork 顶替」，闭包内 fork 内容的真伪由
 * `copyDesktopArtifacts()` 里的 fork #14 闭包断言负责。
 */
async function assertUniformDshVersions() {
  const deployRoot = JSON.parse(await readFile(join(DEPLOY_ROOT, 'package.json'), 'utf8'))
  const pinned = deployRoot.dependencies?.['@deepseek-ai/dsh-session']
  if (typeof pinned !== 'string' || !/^\d/.test(pinned)) {
    throw new Error('pack-macos: desktop-host must pin @deepseek-ai/dsh-session to an exact version')
  }
  const scopeDir = join(HOST_DIR, 'node_modules', '@deepseek-ai')
  const versions = new Map()
  /** 被 fork 顶替的官方包：目录名（官方名）→ 替身的 manifest.name@version。 */
  const substitutions = []
  for (const entry of await readdir(scopeDir, { withFileTypes: true })) {
    if (!entry.name.startsWith('dsh-') || !entry.isDirectory()) continue
    const manifestPath = join(scopeDir, entry.name, 'package.json')
    if (!existsSync(manifestPath)) continue
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    // fork 替身：目录是官方名、内容不是官方包 —— 不算版本混装，但必须显式可见。
    if (typeof manifest.name !== 'string' || !manifest.name.startsWith('@deepseek-ai/')) {
      substitutions.push(`@deepseek-ai/${entry.name} ← ${manifest.name}@${manifest.version}`)
      continue
    }
    const list = versions.get(manifest.version) ?? []
    list.push(manifest.name)
    versions.set(manifest.version, list)
  }
  const skew = [...versions.entries()].filter(([version]) => version !== pinned)
  if (skew.length > 0) {
    const detail = skew.map(([version, names]) => `${version}: ${names.length} 个（如 ${names.slice(0, 3).join(', ')}）`).join('; ')
    throw new Error(`pack-macos: host closure has mixed dsh versions (expected ${pinned}) — ${detail}。`
      + ' 修 pnpm-workspace.yaml 的 overrides（pnpm 11 不支持 glob，需逐个钉）后重跑。')
  }
  if (substitutions.length > 0) {
    console.log(`[pack-macos] 闭包含 ${substitutions.length} 个 fork 替身（版本断言按官方包口径，替身内容另由 fork 断言把守）：`)
    for (const line of substitutions) console.log(`  - ${line}`)
  }
  console.log(`[pack-macos] dsh closure uniform at ${pinned} (${versions.get(pinned)?.length ?? 0} packages)`)
}

/**
 * 断言闭包内不含被删/旧包黑名单。
 *
 * 这些包在 0.1.5→0.2.1-rc.3 升级中被官方删除或更名，残留会导致闭包加载
 * 旧 API 或 fork 顶替失效：
 *   - dsh-agent-presets → 官方在 rc3 删除，功能并入 dsh-agent-preset-registry
 *   - dsh-code-runtime / dsh-code-runtime-worker-thread → 官方删除
 *   - dsh-invariants → 官方删除
 *   - dsh-subagent-in-process-driver → 官方删除
 *   - cordis-plugin-hmr → 被 dsh-hmr 继任，旧 override 已删
 *   - dsh-settings-file → 官方删除（S0 回补）
 *   - dsh-workflow-worker-thread → 官方删除（S0 回补）
 *
 * 闭包顶层 node_modules/@deepseek-ai/ 下不得出现这些目录名。
 */
async function assertClosureBlacklist() {
  const blacklist = [
    'dsh-agent-presets',
    'dsh-code-runtime',
    'dsh-code-runtime-worker-thread',
    'dsh-invariants',
    'dsh-subagent-in-process-driver',
    'cordis-plugin-hmr',
    'dsh-settings-file',
    'dsh-workflow-worker-thread',
  ]
  const scopeDir = join(HOST_DIR, 'node_modules', '@deepseek-ai')
  if (!existsSync(scopeDir)) {
    throw new Error(`pack-macos: host closure @deepseek-ai scope missing at ${scopeDir}`)
  }
  const found = []
  for (const name of blacklist) {
    const dir = join(scopeDir, name)
    if (existsSync(dir)) {
      found.push(name)
    }
  }
  if (found.length > 0) {
    throw new Error(
      `pack-macos: 闭包含 ${found.length} 个黑名单包（被删/旧包）：\n`
      + found.map((n) => `  - @deepseek-ai/${n}`).join('\n')
      + '\n这些包在 0.2.1-rc.3 升级中被删除或更名，残留会导致旧 API 加载或 fork 顶替失效。',
    )
  }
  console.log(`[pack-macos] closure blacklist assertion OK：${blacklist.length} 个被删/旧包均未出现`)
}

/**
 * 断言 cordis / schemastery / cosmokit 在闭包内各只有唯一版本，且符合
 * pnpm-workspace.yaml 的 override 钉版。
 *
 * `assertUniformDshVersions` 只扫 `dsh-*` 前缀，这三个 vendor 包不在扫描面里——
 * cosmokit 已浮到 1.8.5 是漏洞现例。本函数补上：遍历闭包顶层 @deepseek-ai 下
 * 所有 cordis / schemastery / cosmokit（含 cordis-plugin-* 子包），收集版本，
 * 断言唯一且符合 override。
 */
async function assertUniformVendorVersions() {
  const expected = {
    '@deepseek-ai/cordis': '4.0.5',
    '@deepseek-ai/schemastery': '3.18.5',
    '@deepseek-ai/cosmokit': '1.8.6',
  }
  const scopeDir = join(HOST_DIR, 'node_modules', '@deepseek-ai')
  if (!existsSync(scopeDir)) {
    throw new Error(`pack-macos: host closure @deepseek-ai scope missing at ${scopeDir}`)
  }
  /** key = package name, value = Set of versions found in closure */
  const versionMap = new Map()
  const collect = async (dir, prefix) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const name = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      const manifestPath = join(dir, entry.name, 'package.json')
      if (!existsSync(manifestPath)) continue
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
      const fullName = `@deepseek-ai/${name}`
      // 只收 cordis / schemastery / cosmokit 三族（含 cordis-plugin-*）。
      if (fullName === '@deepseek-ai/cordis'
        || fullName === '@deepseek-ai/schemastery'
        || fullName === '@deepseek-ai/cosmokit'
        || fullName.startsWith('@deepseek-ai/cordis-plugin-')) {
        if (typeof manifest.version === 'string') {
          if (!versionMap.has(fullName)) versionMap.set(fullName, new Set())
          versionMap.get(fullName).add(manifest.version)
        }
      }
    }
  }
  await collect(scopeDir, '')
  const errors = []
  for (const [name, versions] of versionMap) {
    // 只对三个核心 vendor 包断言唯一 + 符合 override；cordis-plugin-* 只断言唯一。
    if (name in expected) {
      const want = expected[name]
      if (versions.size > 1) {
        errors.push(`${name}: 多版本 ${[...versions].join(', ')}（期望唯一 ${want}）`)
      } else if (!versions.has(want)) {
        errors.push(`${name}: 版本 ${[...versions]}（期望 ${want}）`)
      }
    } else {
      // cordis-plugin-* 只断言唯一，不钉具体版本（loader/include/group/timer 各自升级）。
      if (versions.size > 1) {
        errors.push(`${name}: 多版本 ${[...versions].join(', ')}`)
      }
    }
  }
  if (errors.length > 0) {
    throw new Error(
      `pack-macos: vendor 版本断言失败 ——\n`
      + errors.map((e) => `  - ${e}`).join('\n')
      + '\n修 pnpm-workspace.yaml 的 overrides（cordis/schemastery/cosmokit 钉版）后重跑。',
    )
  }
  const summary = [...versionMap.entries()].map(([n, v]) => `${n}@${[...v].join(',')}`).join(', ')
  console.log(`[pack-macos] vendor uniqueness assertion OK：${summary}`)
}

/**
 * 解析探针：对闭包顶层每个 @deepseek-ai/* 与 @corum/* 包做 require.resolve /
 * import.meta.resolve，抓「声明了但没物化 / 缺 entry」。
 *
 * 这是 0.1.5「官方把运行时依赖放 devDependencies」教训的机械化：只看 package.json
 * 声明不等于能 require，必须实际 resolve 才能确认 entry 文件存在。
 *
 * 跳过类型-only / 无运行时入口的包（无 main / exports / module 字段）。
 * 模块自身初始化副作用不执行，只 resolve。
 */
async function resolveClosureProbes() {
  const { createRequire } = await import('node:module')
  const hostManifest = join(HOST_DIR, 'package.json')
  if (!existsSync(hostManifest)) {
    throw new Error(`pack-macos: host manifest missing at ${hostManifest}`)
  }
  const require = createRequire(import.meta.url)
  const probes = [
    { scope: '@deepseek-ai', dir: join(HOST_DIR, 'node_modules', '@deepseek-ai') },
    { scope: '@corum', dir: join(HOST_DIR, 'node_modules', '@corum') },
  ]
  let resolved = 0
  let skipped = 0
  const failures = []
  const skippedList = []
  for (const { scope, dir } of probes) {
    if (!existsSync(dir)) continue
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const pkgDir = join(dir, entry.name)
      const manifestPath = join(pkgDir, 'package.json')
      if (!existsSync(manifestPath)) {
        failures.push(`${scope}/${entry.name}: package.json missing`)
        continue
      }
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
      const pkgName = `${scope}/${entry.name}`
      // 跳过无运行时入口的包（类型-only / 纯声明包）。
      if (manifest.main === undefined && manifest.exports === undefined && manifest.module === undefined) {
        skipped++
        skippedList.push(`${pkgName} (no main/exports/module — type-only or manifest-only)`)
        continue
      }
      // 跳过 subpath-only 包：有 exports 但无根 `.` 入口。
      // 这类包只暴露子路径（如 `dsh-web-frontend/dist/*`、`node-addon-system/landlock-run`），
      // 不应 resolve 根名。判据：exports 是对象且不含 `.` 键。
      if (manifest.main === undefined && manifest.module === undefined
        && typeof manifest.exports === 'object' && manifest.exports !== null
        && !('.' in manifest.exports) && !('./' in manifest.exports)) {
        skipped++
        skippedList.push(`${pkgName} (subpath-only exports — no root entry)`)
        continue
      }
      // fork 顶替包（manifest.name 不以 @deepseek-ai/ 开头）也跳过——
      // 它们的 entry 由 fork 自己保证，不走官方解析路径。
      if (scope === '@deepseek-ai' && (typeof manifest.name !== 'string' || !manifest.name.startsWith('@deepseek-ai/'))) {
        skipped++
        skippedList.push(`${pkgName} (fork substitution → ${manifest.name})`)
        continue
      }
      try {
        require.resolve(pkgName, { paths: [HOST_DIR] })
        resolved++
      } catch (err) {
        failures.push(`${pkgName}: ${err.message}`)
      }
    }
  }
  if (failures.length > 0) {
    throw new Error(
      `pack-macos: 解析探针失败 —— ${failures.length} 个包无法 resolve entry：\n`
      + failures.map((f) => `  - ${f}`).join('\n')
      + '\n这些包声明了 main/exports/module 但闭包内缺 entry 文件（可能运行时依赖被放 devDependencies）。',
    )
  }
  console.log(`[pack-macos] resolution probes OK：${resolved} 个包 resolve 成功，${skipped} 个跳过（类型-only/fork 替身）`)
}

/** 独立检查入口（不打包）：node packages/desktop/scripts/pack-macos.mjs --check-ui-styles */
if (process.argv.includes('--check-ui-styles')) {
  await assertUiPluginStylesInlined().catch((error) => {
    console.error(error.message)
    process.exit(1)
  })
  process.exit(0)
}

/**
 * Windows 目标下断言「随包 VC++ 安装包」已暂存（2026-10-22 用户定调：
 * 「把 VC++ 内置到安装包，检测没有就启动安装」）。
 *
 * 为什么是**硬断言**而不是「缺了就跳过」：`electron-builder` 的 extraResources
 * 指向不存在的目录会直接让打包失败，但报错只指向 `build/vcredist` 这个路径，
 * 看不出「该跑哪条命令」。这里先拦一次并指名 `pack:node:win`，把失败点前移到
 * 能看懂的地方；同时也防止「不小心用 macOS 那份没带 vcredist 的 build/ 打 win 包」。
 */
async function assertVcRedistStaged() {
  const targetPlatform = CORUM_TARGET_PLATFORM === '' ? process.platform : CORUM_TARGET_PLATFORM
  if (targetPlatform !== 'win32') return
  const dir = join(root, 'packages', 'desktop', 'build', 'vcredist')
  const exe = join(dir, 'vc_redist.x64.exe')
  if (!existsSync(exe)) {
    throw new Error(
      `Windows 包必须先暂存 VC++ 运行库安装包：${exe}\n`
      + '  原因：目标机可能没装 VC++ Redistributable ⇒ 所有 MSVC 编译的 *.node 原生模块\n'
      + '        会以「ERR_DLOPEN_FAILED: The specified module could not be found」失败\n'
      + '        （文件其实存在，缺的是它依赖的 CRT DLL）。\n'
      + '  处置：先跑 `pnpm --filter corum-desktop run pack:node:win`（会下载并暂存安装包）。',
    )
  }
  const size = statSync(exe).size
  if (size < 8 * 1024 * 1024) {
    throw new Error(`VC++ 安装包尺寸异常（${size} 字节，疑似错误页）：${exe}`)
  }
  console.log(`[pack-macos] VC++ redistributable staged (${Math.round(size / 1024 / 1024)}MB) → 随包内置`)
}

/**
 * `--skip-app` 模式：跳过 smokeBridge + buildApp，但完整走 deployHost / topUp /
 * dedupe / assertUniform / copyDesktopArtifacts / materializeSymlinks 等全部
 * 闭包构建与断言。用于依赖闭包审计（阶段 2），不产出 .app。
 *
 * 判据：`process.argv` 含 `--skip-app` 时为 true。默认（无 flag）行为完全不变。
 */
const SKIP_APP = process.argv.includes('--skip-app')

async function main() {
  // 一开头就把「这是哪条线」说清楚：A/B 的差别全在这一个判据上，日志必须先给出它，
  // 否则事后从产物上分辨不出这次打包该不该有四个云插件（公开包与正式包版本号相同）。
  if (PRIVATE_PACKAGES.enabled) {
    console.log(
      `[pack-macos] 正式构建（B 线）：私有包目录 ${PRIVATE_PACKAGES.dir}（来源 ${PRIVATE_PACKAGES.source}）\n`
      + `            将装进闭包：${EXPECTED_PRIVATE_PACKAGES.map((entry) => `${entry.name}@${entry.version}`).join(', ')}`,
    )
  } else {
    console.log(
      '[pack-macos] 公开默认构建（A 线）：不含四个私有云插件（不给 --private-packages-dir 就是这条线）\n'
      + `            未装进闭包：${EXPECTED_PRIVATE_PACKAGES.map((entry) => entry.name).join(', ')}`,
    )
  }
  await assertVcRedistStaged()
  await assertUiPluginStylesInlined()
  await deployHost()
  await assertUniformDshVersions()
  await assertClosureBlacklist()
  await assertUniformVendorVersions()
  await copyDesktopArtifacts()
  await materializeSymlinks(join(HOST_DIR, 'node_modules'))
  await resolveClosureProbes()

  /**
   * 写构建渠道标记，供主进程判断「这是正式发布产物还是本地构建」。
   *
   * 为什么要它：本地包与线上包**版本号完全相同**（都读 package.json，而版本号由
   * release.mjs 严格校验并写台账，不能为构建期区分而篡改）。没有这个标记，界面上
   * 就分不出手上这个包是哪来的 —— 2026-10-17 用户明确要求区分。
   *
   * 判据取自「谁来跑这个脚本」：
   *   - CI（GitHub Actions）里带 `CI=true` 且由 release.yml 触发 ⇒ release
   *   - 本地 `pack:host` / `corum-instance.sh update` ⇒ local
   * 也可用 `CORUM_BUILD_CHANNEL` 显式覆盖（发布流水线若换环境仍然可控）。
   */
  const channel = process.env.CORUM_BUILD_CHANNEL?.trim()
    || (process.env.CI === 'true' && process.env.GITHUB_ACTIONS === 'true' ? 'release' : 'local')
  // 写进 host/ 内部：`build/host` 被 electron-builder 整体映射为 Resources/host，
  // 所以这个文件最终落在 Resources/host/build-channel，主进程从那里读。
  await writeFile(join(HOST_DIR, 'build-channel'), `${channel}\n`)
  // 构建时间戳（YYYYMMDDHHmm 格式）：让本地编译与发版产物都能分辨不同构建，
  // 否则全是 0.7.0-local 无从区分（用户 2026-10-28 要求）。
  const buildTime = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12)
  await writeFile(join(HOST_DIR, 'build-time'), `${buildTime}\n`)
  console.log(`[pack-macos] build channel = ${channel}, build time = ${buildTime}`)

  /**
   * **盖 commit 戳**（2026-11-29 加）—— `build-time` 只到分钟、不含代码身份，
   * 于是「手上这个 .dmg 到底含不含最新修复」只能靠人 grep 特征串去猜。
   *
   * 实测教训：`…1330` 那版产物比源码**落后 4 项修复**（`clearStaleDisabled` / `CORUM_HOST_MAP` /
   * `assemblyFailures` / 按名找条目），而「打包成功」这四个字看起来毫无问题。
   *
   * 戳的格式：`<40位 sha>` 或 `<sha>-dirty`（工作树有未提交改动）。
   * `-dirty` 很重要：dirty 树打出来的包**无法用 commit 复现**，看到它就该知道
   * 「这个产物对应的代码不在任何提交里」。
   */
  let buildCommit = 'nogit'
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: resolve(DESKTOP_ROOT, '..', '..'), encoding: 'utf8' }).trim()
    const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: resolve(DESKTOP_ROOT, '..', '..'), encoding: 'utf8' }).trim() !== ''
    buildCommit = `${head}${dirty ? '-dirty' : ''}`
  } catch {
    // 无 git（从 tarball 解出来的树）：如实写 nogit，不要假装知道。
  }
  await writeFile(join(HOST_DIR, 'build-commit'), `${buildCommit}\n`)
  console.log(`[pack-macos] build commit = ${buildCommit}`)

  /**
   * 把构建身份交给 electron-builder，决定**产物文件名**（不含 DMG 卷名，见下）。
   *
   * ## 为什么必须走到文件名这一层（用户 2026-11-05 报障）
   *
   * `build-time` 此前只写进 `Resources/host/`，**只影响界面显示**
   * （`v0.7.0-local+202611011900`）与诊断信息；产物文件名仍是
   * `${productName}-${version}-${arch}.${ext}` ⇒ **版本号一相同，产物名就相同**：
   *   · 第二次打包直接覆盖第一次的 `Corum-0.7.0-arm64.dmg` / `.zip`；
   *   · DMG 卷名恒为 `Corum 0.7.0-arm64`，上一个若还挂着 ⇒ `hdiutil` 报
   *     「**目录非空**」并让整个打包链失败（实测：本次两枚旧卷残留
   *     `/Volumes/Corum 0.7.0` 与 `/Volumes/Corum 0.7.0-arm64`）。
   * 用户要求「打包的名称和版本要一致，比如 `0.7.0-local-202611041444`，
   * 这样就不会出现重名和重复挂载」。
   *
   * ## 关键约束：**release 渠道绝不能带时戳**（否则自毁自动更新）
   *
   * `corum-update-checker` 的 `matchPlatformAsset` 按**精确文件名**在 Release 资产里找
   * （`Corum-<version>-arm64-mac.zip` / `.dmg`，见 `platform-asset.ts`）。发布产物若被改名
   * 成 `Corum-0.8.0-release-2026...-arm64-mac.zip`，老客户端会**一个资产都匹配不到** ⇒
   * 所有用户收不到更新。故：
   *   · `channel === 'release'`（CI 发版）⇒ 时戳段留空，产出沿用官方名
   *     `Corum-<version>-arm64-mac.zip`；
   *   · 本地构建 ⇒ 带上 `local-<YYYYMMDDHHmm>`，产物唯一、不覆盖、不重名。
   *
   * 这个取舍是**有意的非对称**：只有本地包需要人眼区分，发布包需要机器精确匹配。
   *
   * ## 为什么用环境变量而不是改 package.json 的 version
   *
   * 版本号由 `release.mjs` 严格校验并写台账（VERSIONING §2「取值来源不许手填」），
   * 为构建期区分去改 version 会污染版本事实源。故这里只传**构建身份**：
   * `package.json` 的 `artifactName` 用 `${env.CORUM_BUILD_SUFFIX}` 插值取它
   * （electron-builder 的 `macroExpander` 支持 `env.<NAME>`，见 app-builder-lib 的
   * `expandMacro`；**空值展开成空串**，所以后缀设计成「整段含前导连字符」而不是
   * 「中间插一段」——否则 release 渠道会留下 `--`）。
   *
   * ## ⚠️ DMG 卷名不能插值 `env.`（实测，2026-11-05）
   *
   * `dmg.title`（卷名）**与 `artifactName` 走的是不同的展开路径**：`title` 只支持
   * `${productName}`/`${version}`/`${arch}` 这几个内建宏，`${env.X}` 会被**原样当字面量**
   * 传给 `hdiutil -volname` ⇒ 卷名里出现 `${env.CORUM_BUILD_LABEL}`，随后
   * `hdiutil create` 报「目录非空」并让整条打包链失败（第一版实现踩的正是这个坑）。
   * 故卷名保持 `${productName} ${version} ${arch}` 不变——**唯一性由产物文件名承担**
   * （文件名带时戳 ⇒ 不再覆盖；卷名相同但不会同时挂载两枚同名 DMG）。
   */
  process.env.CORUM_BUILD_CHANNEL = channel
  // release 渠道：后缀留空 ⇒ 产物沿用官方名（zip `Corum-<version>-<arch>-mac.zip`、
  // dmg `Corum-<version>-<arch>.dmg`，见 package.json 的两处 artifactName）。
  // 自动更新按精确名匹配，改名就会断链（见上）。
  // 本地渠道：产物 `Corum-0.7.0-arm64-mac-local-202611052245.zip` —— 每次构建唯一。
  process.env.CORUM_BUILD_SUFFIX = channel === 'release' ? '' : `-${channel}-${buildTime}`
  console.log(`[pack-macos] artifact suffix = ${process.env.CORUM_BUILD_SUFFIX || '(release: 官方名)'}`)

  if (SKIP_APP) {
    console.log('[pack-macos] --skip-app: 跳过 smokeBridge + buildApp，闭包审计完成')
    console.log('[pack-macos] host runtime staged at', HOST_DIR)
    return
  }

  await smokeBridge()
  console.log('[pack-macos] host runtime staged at', HOST_DIR)
  await buildApp()
}

/**
 * 调 electron-builder 把 build/host/ 打进 .app。
 *
 * ## 为什么临时清空 `dependencies`（2026-10-15 根治 link override 兼容问题）
 *
 * electron-builder 25.x 的 `NodeModuleCopyHelper.collectNodeModules` **无条件**
 * 扫描 `package.json` 的 `dependencies`，跟踪每个依赖的 node_modules 软链。
 * corum 的 `dsh-tools` / `dsh-fs-local` 靠 `pnpm-workspace.yaml` 的 `link:`
 * override 指向**工作区源码目录**（`packages/plugins/agent/corum-tools`），
 * 该目录不在任何 `.pnpm` 条目下 ⇒ electron-builder 报
 * `corum-tools must be under .pnpm/@deepseek-ai+dsh-base@…/`。
 *
 * app 本体（`lib/main.js` 等）只 import Electron API，**不 import dependencies
 * 里的任何包**——host 运行时全在 `build/host/`（extraResources）。故 dependencies
 * 可以在打包时安全清空：electron-builder 不再扫描 node_modules，.app 不含 node_modules，
 * 运行时靠 extraResources 里的 host 闭包自解析。
 *
 * `electron` 在 `devDependencies`（不在 dependencies），`checkDependencies` 检查的是
 * devDependencies，故清空 dependencies 不影响 electron 检测。
 *
 * 做法：备份 package.json → 写一份 dependencies={} 的临时 package.json →
 * 调 electron-builder → 无论成功失败恢复原 package.json。
 */
async function buildApp() {
  const pkgPath = join(DESKTOP_ROOT, 'package.json')
  const original = await readFile(pkgPath, 'utf8')
  const pkg = JSON.parse(original)
  const savedDeps = pkg.dependencies
  pkg.dependencies = {}
  await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
  const platform = resolveTargetPlatform()
  const arch = resolveTargetArch()
  const ebPlatform = platform === 'darwin' ? '--mac' : platform === 'win32' ? '--win' : '--linux'
  const ebArch = arch === 'arm64' ? '--arm64' : '--x64'
  console.log(`[pack-macos] electron-builder: dependencies temporarily emptied, target ${platform}-${arch}`)
  try {
    await run('electron-builder', join(DESKTOP_ROOT, 'node_modules', '.bin', 'electron-builder'), [
      ebPlatform, ebArch,
    ], { cwd: DESKTOP_ROOT })
  } finally {
    await writeFile(pkgPath, original)
    console.log('[pack-macos] package.json restored')
  }
}

await main().catch((error) => {
  console.error(error)
  process.exit(1)
})
