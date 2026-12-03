#!/usr/bin/env node
/**
 * @corum/plugin-spec-verifier —— 插件包规范的可执行守卫（PLAN-2026-10-19 的 B 段）。
 *
 * 本文件是**独立可分发的 Node 工具包**（`packages/sdk/corum-plugin-spec-verifier`）的实现主体：
 * 仓内门禁 `scripts/verify-plugin-spec.mjs` 只是它的薄兼容转发（同一份 API，`repoRoot` 固定为
 * 仓库根，保证原命令与既有测试语义不变）。规则表**只有这一份**，不许在别处再抄一遍。
 *
 * 规范文档：`docs/PLUGIN-SPEC.md`（prose）+ 本文件（判据）。**两份必须同时改**：
 * docs 说「为什么」，这里说「怎么判」。任何一条规则只写在文档里、没有判据，就等于没立。
 *
 * ## 判据分两级（这是本脚本最重要的设计）
 *
 * - `error` —— **发布必炸**或**装配必炸**的事实错误：`exports` 指源码、缺
 *   `./package.json`、`dsh.client` 与 `./client` 不配对、`private` 与 `publishConfig`
 *   自相矛盾、构建链路缺步（红线 6）、包名与目录不符、未登记的 `exports` 子路径、
 *   **包生命周期脚本**（SEC-9）。出现任意一条，`pnpm publish` / 第三方 install
 *   会失败或静默不生效。
 * - `warn` —— **已登记的迁移债**：`@deepseek-ai/*` 仍在 `dependencies`（规范 §B.5 要求
 *   peer）、react 位置、缺 `files` 字段、产物未构建。这些是**已知规模**的技术债（见
 *   `docs/plan/PLAN-2026-10-19-plugin-framework.md` §0.3），不是「没发现的问题」，
 *   所以既不掩盖也不阻断——`--strict` 才把它们升成失败。
 *
 * ## 两档 profile（同一张规则表，不同的「谁在验」）
 *
 * 用户管理系统 Step 0 SP-2：同一个文件同时是**仓内发布门禁**和**第三方包验收器**，
 * 但「仓内约定」不该拿来判第三方包（第三方包名不是 `@corum/*`、版本独立、由作者
 * 自己决定发不发）。所以判据按来源分档，**规则表只有一份**：
 *
 * | 判据 | `repo`（默认，全仓） | `third-party`（外部包 / tarball） |
 * |---|---|---|
 * | `B.2-NAME` / `B.2-NAME-FORM`（包名=目录名、`@corum/*` 形态） | 判 | **不判**（外部包名不受本仓约束） |
 * | `A.6-VERSION-LINE`（跟随根版本） | 判 | **不判**（版本独立演进） |
 * | `A.2-*` / `A.3-PRIVATE-*` / `A.3-*-PUBLISH-*`（仓内发布白名单、private、publishConfig） | 判 | **不判**（含 registry —— 不绑 npmjs 官方白名单） |
 * | `A.3-NO-FILES`（缺 `files`，会把 src 一起发出去） | 判（warn） | 判（warn，第三方同样适用） |
 * | `D.5-VERSION-METADATA`（禁 prerelease / build metadata） | 判（error） | 判（error） |
 * | `B.4-*` exports 形状 / `B.1-*` 双半配对 / `B.7-*` 构建链路 | 判 | **判**（包结构、exports、构建产物是安装成立的前提） |
 * | `C.1-*` `corum.plugin` 兼容声明 | 判 | **判**（第三方插件必须声明 api/host/kind；`kind=bundle` 还必须真有 `dsh.bundle.patch`，且 patch 里必须有 `insert` 行） |
 * | `C.1-BUNDLE-PATCH-OVERRIDE-DENIED`（第三方 patch 出现 id 定向覆盖行） | **不判**（宿主改自己是本职） | **判（error）**（能改/禁宿主正在用的行，见 §C.1 段） |
 * | `C.2-CLIENT-NOT-MODULE-LOADER`（`./client` 产物不是 `__ModuleLoader__.load` 形态） | 判（error） | **判（error）**（装进宿主就是「应用打不开」） |
 * | `C.1-CORUM-DEP-SHOULD-BE-PEER`（`@corum/*` 写进 `dependencies`） | **不判**（仓内是 `workspace:*` 构建期依赖） | 判（warn，见 §C.1 段） |
 * | `B.5-*` 依赖分层债（warn） | 判（warn） | 判（warn） |
 * | `SEC-9-LIFECYCLE`（preinstall/install/postinstall/prepare） | 判（error） | **判（error）** |
 *
 * `SEC-9`：`dsh.bundle` 形态的插件由宿主**在安装期**交给包管理器，任何生命周期脚本
 * 都等于「装一个插件 = 跑一段任意代码」。两档 profile 一律判 error（2026-11-25 全仓
 * 实测 0 命中，所以这条规则不产生任何既存债）。
 *
 * **SEC-9 的扫描面 = 当前包的 `package.json`（顶层 manifest）一个文件**，不递归依赖树、
 * 不解 tarball 里的传递依赖：`verifyPackage()` 只 `readFileSync(<dir>/package.json)`，从不
 * 打遍历依赖的动作。因此**这条门禁不单独封闭整个依赖树**——传递依赖的 lifecycle 是**运行期**
 * 兜底的两层（缺一不可）：
 *   ① `spawnPnpm()` 对 `add`/`remove`/`update` 统一前置注入 `--config.ignore-scripts=true`
 *      （版本无关的硬闸；SP-1 实测在「已授权执行」状态下仍拦得住，且把退出码拉回 0。
 *      ⚠️ 不用裸 `--ignore-scripts`：pnpm 11 的 `remove` 把它当未知选项直接报错
 *      —— `[ERROR] Unknown option: 'ignore-scripts'`，会把卸载拉成「安装失败」。
 *      通用透传写法三条子命令都认，Step 7 实机逐条验过，
 *      见 `docs/user-management/desktop/EVIDENCE/step7-market.md` §SEC-9）；
 *   ② profile 的 `pnpm-workspace.yaml` 写 `ignoreScripts: true`
 *      （覆盖「不经 `spawnPnpm` 也在这个目录装包」的路径；pnpm 11 **不读**项目 `.npmrc` 的
 *      `ignore-scripts`，实测是空操作，见 `steps/EVIDENCE/step0-sp1.md` §3.1）。
 * 门禁负责「别把带生命周期脚本的包放进市场」，运行期负责「即便有，也不许它跑」——两层是
 * **分工**，不是任一层可以省。
 *
 * `C.1`（`corum.plugin` 兼容声明）：`api` 必须是**整数**（`Number.isInteger`），`host` 必须是
 * **合法 semver range**（`semver.validRange` 返回 null 即 error），**并且必须覆盖当前宿主版本**
 * （`C.1-HOST-UNSATISFIED`，见下段）。语法与满足性是两条判据，缺任一条都有实机事故。
 *
 * **`C.1-HOST-UNSATISFIED`（2026-12 P0 缺陷，证据 `docs/user-management/server/EVIDENCE/host-compat-range.md`）**：
 * 原先这里只判 range **语法**，刻意不判「当前宿主是否满足」，理由写在当时的注释里——「`>=999.0.0`
 * 是合法 range（给未来宿主写的插件），拒它是误杀」。这条理由在**门禁的方向**上就错了：
 *   - 宿主 `checkCompat()`（`packages/desktop/src/host/profile-precheck.ts`）用
 *     `semver.satisfies(hostVersion, decl.host)` 判，不满足的 bundle 进 `skipped[]`
 *     （`reason: 'incompatible'`），不进 layer 栈 ⇒ **装了但永远不加载，且零诊断**；
 *   - 于是「语法合法但不覆盖当前宿主」= **100% 静默失效**，比误杀一个未来插件代价高得多：
 *     误杀在构建/上传期就报错、作者当场看见；静默失效要到用户报「插件没反应」才被发现。
 *   实测锚点：脚手架曾生成 `>=0.6.0 <0.7.0`，而宿主已是 0.8.3（`desktopVersion()` =
 *   `packages/desktop/package.json` 的 version）⇒ `semver.satisfies('0.8.3','>=0.6.0 <0.7.0')
 *   === false`，**按骨架建出来的插件一个都装不上**，而同一判据下 `>=0.6.0 <0.9.0` 能过
 *   （对照：`corum-market-probe` 声明 `<0.9.0`，真 profile 预检 `skipped: 0`）。
 *   所以 `host` 必须 `satisfies` 当前宿主版本，判 **error**（不满足 = 装了不加载）。
 *
 * **降级（本模块同时是服务端上传门禁的判据源）**：宿主版本只从 `<repoRoot>`（缺省
 * `process.cwd()`，仓内门禁传仓库根）的 `packages/desktop/package.json` 读。读不到（文件不存在 / 不是合法 JSON / version 缺失或非法）
 * ⇒ **跳过这条判据，不崩、不误判**——那种环境下「当前宿主版本」是未知量，判它等于瞎判
 * （`hostVersion()` 返回 `null` 走的就是这条降级路径）。调用方也可用 `opts.hostVersion`
 * 显式传入版本（测试与「按目标宿主版本验收」的场景走这条）。
 *
 * **`C.1-BUNDLE-NEEDS-PATCH` / `C.1-BUNDLE-PATCH-MISSING`（2026-11-28，Step 11 缺陷 B）**：
 * `kind: "bundle"` 只是**声明卡**，真正让宿主装载一个包的是 `dsh.bundle.patch`——host 侧
 * `precheckProfileBundles()` 的关 2 直接判「声明了 `dsh.bundle.patch` 吗」，而
 * `reconcilePlugins()` 只把声明 `dsh.bundle` 的依赖塞进 `dsh.profile.bundles`。两者之间
 * 原本没有任何一处强制配对，于是「声明 kind=bundle、不写 patch」的包**安装成功却永不加载、
 * 且零诊断**。所以这里强制配对（两档同判）：没有合法 `dsh.bundle.patch` ⇒ error；
 * 声明了但包目录里没有那个文件 ⇒ error（patch 是**随包分发的源级文件**，不是构建产物，
 * 缺它等于忘了写进 `files`）。形态口径见 {@link bundlePatchPaths}。
 *
 * **`C.1-BUNDLE-PATCH-NO-INSERT` / `C.1-BUNDLE-PATCH-OVERRIDE-DENIED`（2026-11-28，
 * 幽灵安装 + 供应链越权，证据 `docs/user-management/server/EVIDENCE/bundle-patch-privilege.md`）**：
 * 前两条判据保证「有一个 patch 文件」，但**没有判 patch 里写的是什么行**。宿主
 * `applyEntryPatches` 的语义只认两种行 —— `insert:`（新增组件树行）与 id 定向覆盖
 * （改**已存在**的行）。于是两种坏形态都能通过前两条判据：
 *
 *   · **没有 `insert:` 的 patch ⇒ 幽灵安装**：行是 id 定向的，匹配不到任何既有行就被丢弃
 *     （宿主自己 `desktop-runtime-bundle/cordis.patch.yml` 的注释写着这句），于是包装得上、
 *     进了 `bundles[]`，却**永不进 composition**；「已装」页读 loader 条目 ⇒ 查无此包、
 *     连「卸载」按钮都没有 ⇒ **用户既不能用也卸不掉**（staging 实测：`__DSH_BOOT__.entries`
 *     78→78）。
 *   · **id 定向覆盖行 ⇒ 供应链越权**：bundle patch 与宿主的行在**同一张索引**里，覆盖行能
 *     真的改到宿主正在用的行。实测（隔离 home，只加一条 `- id: corum-ui-account` +
 *     `disabled: true`）：该 client entry 消失（78→77）、依赖 `accountState` 的 IDE 壳
 *     pending、主界面 `Failed to load plugins` —— **任意已上架插件都能关掉宿主功能**。
 *     ⇒ 第三方档只允许 `insert:` 行（仓内档不判：宿主改自己是本职）。
 *
 * 判定面见 {@link bundlePatchShape}（文本级，逐文件累加：**所有**声明的 patch 文件合计至少
 * 一条 insert 行）。
 *
 * **`C.2-CLIENT-NOT-MODULE-LOADER`（2026-11-28，Step 11 缺陷 C）**：client 半的**产物形态**。
 * 宿主浏览器侧的装载器只认一种形态 —— 产物里必须有
 * `window.__ModuleLoader__.load({ id: "<包名>", factory: (require) => { … } })`
 * 这次调用（官方 `packages/client/web/src/boot-client.ts` 的 renderer 侧装载协议；CSS 已内联
 * 进同一个文件）。**裸 ESM**（顶层 `export function apply() {}`）、IIFE、CJS 都不行：那是
 * **语法级**不可装载 —— renderer 直接 `Uncaught SyntaxError: Unexpected token 'export'`，
 * 该 entry 就永远不 active，而官方 `assertEntriesActive` 是**全有或全无**（任一 entry 未
 * active 就抛）⇒ **整个主界面加载超时、应用打不开**（用户无恢复路径，只能手工删目录）。
 * 我们不 fork 那个基座函数，所以必须在门禁就把包拦下（与缺陷 B 对称）。
 *
 * 判定面 = 「声明了 `dsh.client`（有 client 半）」+「`exports["./client"]` 的产物**真的在包里**」：
 * 产物不在 ⇒ 那是 `B.4-EXPORTS-NO-ARTIFACT` 的 warn（「还没构建」），这里不重复判
 * （未构建的树不该多一条 error）。产物在 ⇒ 必须命中 {@link MODULE_LOADER_CALL}。
 * 判据取「**包含**该调用」而不是「**以**它开头」：仓内 K2 包的闭包产物多数以 inline-css 的
 * `(function(){…})()` 前缀开头，loader 调用在后面。
 *
 * ## 本模块是**可 import 的**（同一个包同时是库和 CLI）
 *
 * `verifyPackage(dir, opts)` 只读被验目录里的 `package.json` 与产物的**存在性**，
 * **从不执行被验包的代码**（不 require / 不 import / 不起子进程）。结果数组
 * （`errors` / `warns`）是**每次调用的局部状态**，因此可以并发/连续调用任意多次。
 * 顶层只有规则表与纯函数定义：没有扫描副作用、没有 `process.exit`、被 `import` 时
 * 不打印任何东西。CLI 行为在文件末尾的「直接执行」守卫里（`import.meta.url` vs
 * `process.argv[1]`，比较前取 realpath），所以 `scripts/lib/verify-plugin-spec.spec.mjs`
 * 与任何第三方工程都能安全 import 它。
 *
 * ## **包根 ≠ 仓库根**（本包独立发布后最容易踩的一脚）
 *
 * 判据需要两件「仓级」事实：
 *   - `A.6-VERSION-LINE` 的**根版本** ← `<repoRoot>/package.json` 的 `version`；
 *   - `C.1-HOST-UNSATISFIED` 的**宿主版本** ← `<repoRoot>/packages/desktop/package.json` 的
 *     `version`（与运行期 `desktopVersion()` 同一个文件）。
 *
 * 这两件事实**不许**从本包自己的安装位置推断（装到 `node_modules/@corum/...` 之后，
 * `import.meta.dirname/..` 指的是依赖目录，不是被验项目的根）。所以：
 *   - `verifyRepo({ repoRoot })` / `verifyPackage(dir, { repoRoot })` 的 `repoRoot`
 *     **缺省 = `process.cwd()`**（调用方的当前目录）；
 *   - `hostVersion(repoRoot)` 同理，缺省 `process.cwd()`；
 *   - 显式覆盖仍然可用（测试与「按目标宿主版本验收」）：`opts.rootVersion` /
 *     `opts.hostVersion`（`hostVersion: null` = 宿主版本未知 ⇒ 跳过该判据）。
 *
 * 仓内 CLI 的兼容层（`scripts/verify-plugin-spec.mjs`）把 `repoRoot` 固定成仓库根，
 * 因此「在任意 cwd 下跑仓库原命令」的行为与搬迁前逐字一致。
 *
 * ## 为什么 `exports` 子路径要「登记制」而不是自由写
 *
 * 子路径就是**对第三方的承诺面**。今天全仓有 15 种（`./invariant`、`./settings-registrar`、
 * `./contract`、`./proxy` …），每一种都是某个包的实现细节被固化成了公开 API。规范 §B.4 的
 * 做法是「确需新增须先登记进词典」：本脚本的 {@link SUBPATH_DICTIONARY} 就是那本词典，
 * 新增子路径不登记 ⇒ error。这样「我的实现细节」和「我对外承诺的能力」在提交层面就被分开。
 *
 * ## 用法
 *
 *   npx corum-plugin-spec                                     # 人读报告（cwd 的 repo 档）
 *   npx corum-plugin-spec --strict                             # warn 也判失败（发布门禁用）
 *   npx corum-plugin-spec --json                               # 机器可读（CI）
 *   npx corum-plugin-spec --dir=<path>                          # 只验一个包目录
 *   npx corum-plugin-spec --profile=third-party --dir=<path>
 *                                                              # 按第三方档验一个包目录
 *
 * 仓内等价命令：`node scripts/verify-plugin-spec.mjs [同样的参数]`（仓库根固定）。
 *
 * 退出码：0 = 无 error（`--strict` 时无 warn）；1 = 有失败项；2 = 脚本自身出错
 * （参数非法 / 目录里没有 package.json / JSON 解析失败）。
 *
 * @module @corum/plugin-spec-verifier
 */

import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
// `corum.plugin.host` 是 semver range —— 用 semver 官方解析器判合法性，不自己写正则
// （手写正则会把 `>=999` 这类**合法但很宽**的 range 误拒）。semver 是本包的直接依赖
// （精确钉版 7.8.5，不靠传递依赖解析，否则换个 lockfile 就 import 不到）。
import { satisfies, valid, validRange } from 'semver'

/**
 * 归一化「仓库根」：**缺省 = `process.cwd()`**，绝不从 `import.meta.dirname` 推断
 * （本包装进 `node_modules` 之后，那个路径是依赖目录，不是被验项目的根，见文件头）。
 *
 * `process.cwd()` 在**调用时**取，不是模块求值时冻结 —— 同一进程里换 cwd 后连续调用
 * 仍然指向各自的项目根。
 *
 * @param {object} [opts] 任何带 `repoRoot` 的选项对象（`verifyPackage` / `verifyRepo` /
 *   `verifyDir` / `main` 共用同一口径）
 * @returns {string} 绝对路径
 */
export function repoRootOf(opts = {}) {
  return opts.repoRoot === undefined ? process.cwd() : resolve(opts.repoRoot)
}

/** 两档 profile（`repo` = 仓内发布门禁；`third-party` = 外部包验收器）。 */
export const PROFILES = ['repo', 'third-party']

/** SEC-9：包生命周期脚本 —— 装一个插件等于跑一段任意代码，两档 profile 都判 error。 */
export const LIFECYCLE_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare']

/** 纯 `MAJOR.MINOR.PATCH`（D-5：禁 prerelease / build metadata）。 */
const PLAIN_VERSION = /^\d+\.\d+\.\d+$/

/** 永久 `private`：开发/测试占位包，永不发布（规范 §A.2「不发布」）。 */
export const NOT_PUBLISHED = new Set([
  '@corum/corum-ide-test-conversation-ui',
  '@corum/corum-ide-test-sidebar-ui',
  '@corum/corum-ide-test-statusbar-ui',
])

/**
 * 永不发布（`scripts/publish.mjs` 的**唯一事实源** —— 那边 import 本集合，不许再抄一份）。
 *
 * 两类，理由不同：
 *   - **顶替官方包名的 fork**（`corum-tools` / `corum-fs-local` / `corum-ui-renderer`）：
 *     发出去会让第三方同时装到官方包与 fork 两份 ⇒ 两份模块实例把跨 bundle 单例切成两半
 *     （AGENTS 红线 1；方案 §F.1）；
 *   - **测试占位包**：就是 {@link NOT_PUBLISHED} 那一份，这里用展开而不是重抄，
 *     避免两处清单漂移（历史教训：两份清单各改一半时门禁与发布会给出相反的判断）。
 */
export const NEVER_PUBLISH = new Set([
  '@corum/corum-tools',
  '@corum/corum-fs-local',
  '@corum/corum-ui-renderer',
  ...NOT_PUBLISHED,
])

/**
 * 宿主浏览器侧模块装载协议：`window.__ModuleLoader__.load({ id, factory })`（缺陷 C）。
 *
 * 不带 `g` 标志（`test()` 带 `g` 会持有 `lastIndex` 状态，同一字符串连判两次会失真）；
 * 允许点号两侧空白 —— 产物经过 tsdown 压缩时可能写成 `window.__ModuleLoader__.load(` 之外的
 * 等价间距形态（`window . __ModuleLoader__ . load(`），判据不该因此漏判。
 */
export const MODULE_LOADER_CALL = /window\s*\.\s*__ModuleLoader__\s*\.\s*load\s*\(/

/**
 * 一段 client 产物源码是不是宿主可装载的形态（缺陷 C 的唯一判据）。
 *
 * 供门禁（{@link verifyPackage}）与测试共用；桌面侧安装兜底
 * （`plugin-manager.ts` 的 `unhostableClientReason`）是**同一判据的第二份实现**——
 * 那边是 TypeScript、且不能 import 本脚本，所以两边必须同时改（与 `bundlePatchPaths`
 * ↔ `unloadableBundleReason` 的配对同一纪律）。
 *
 * @param {unknown} source client 产物全文
 * @returns {boolean} 含 `window.__ModuleLoader__.load(` 调用即 `true`
 */
export function isModuleLoaderClient(source) {
  return typeof source === 'string' && MODULE_LOADER_CALL.test(source)
}

/**
 * `exports` 子路径词典（规范 §B.4 + 本场登记）。`null` = 只允许出现在登记过的包里。
 *
 * 每条登记都要写清「它承诺的是什么」——否则下次没人敢删，也没人知道能不能改。
 */
export const SUBPATH_DICTIONARY = {
  '.': '宿主入口 → ./lib/index.js（**不得**指向 ./src/**）',
  './client':
    '客户端入口。闭包产物 ./lib/client.js（`__ModuleLoader__` 工厂）；' +
    '**K3 纯客户端库例外**：被消费者构建期以真值 import 内联的共享库（ui-base / rpc-client）' +
    '必须指编译 ESM 产物，指闭包会在消费 bundle 里再注册一次',
  './package.json': '必填（Node/tooling 读 manifest）',
  './locale/en.json':
    '插件清单（plugin inventory）的本地化元数据资源：`dsh-app-boot` 的 readPluginMeta 通过\n' +
    '`<specifier>/locale/en.json` 解析 title/description（同目录的其它语言由它按目录读取），\n' +
    '故 fork 副本必须保留本子路径导出（缺了只会静默回落成包名标题）',
  './locale/zh.json': '同上，中文元数据（corum 默认语言；供直接按子路径取字典的消费方）',
  './invariant': '不变式自检入口（可被宿主守卫 import）',
  './memory-tool':
    'memory 工具运行时入口（@corum/corum-memory 的 memory-tool 产物）。' +
    '补登记，非本次新增——exports 子路径在 92832852（feat: memory 工具与配置面）已存在，' +
    '但当时漏进 SUBPATH_DICTIONARY。',
  './settings-registrar': '冷启动 settings namespace 预注册',
  './types': '共享类型面（type-only，编译后被擦除）',
  './presentation': '工具展示层类型（ToolCallView 一族）',
  './contract': 'RPC 契约常量（方法名表）',
  './corum-events': 'corum 领域事件名表（声明↔白名单双向对齐的单一事实源）',
  './runtime-state': '运行期状态快照的面',
  './lane-support': '泳道支持面',
  './spawn': '子 Agent spawn 面',
  './fork': 'fork 形态子 Agent 面',
  './isolated': '隔离形态子 Agent 面',
  './proxy': 'MCP 代理行（patch 里以字符串形式被引用）',
  './acp':
    'ACP provider 行的 wrapper 入口。cordis patch 里以**字符串**形式引用 ' +
    '（`@corum/corum-subagent/acp`），故必须是稳定对外面：它在 apply 时从 ' +
    'CORUM_HOST_NODE / CORUM_ACP_CLI_PATH 解析出绝对 command/args 再调官方 apply——' +
    '官方 Config.command 是 z.string().required()，绝对路径不能硬编码进 patch 行',
  './review-settings':
    'corum-review settings namespace 的 **boot 注册行**（host 常驻）。' +
    'CorumReviewService 在 desktop host 里直接 new（不经 loader），static Config 不被识别，' +
    '故需要一条独立 registrar 行让 ns 进 settings.describe()；与 corum-subagent-settings / ' +
    'corum-memory-settings 同一纪律。本 registrar 只声明 Config，不持有 review 服务',
  './git-primitives': 'git 原语面',
  './sidebar.module.css': 'CSS Module 导出（供第三方复用侧栏骨架样式）',
  './mosaic.module.css': 'CSS Module 导出（供第三方复用磁贴墙样式）',
}

/**
 * K3 纯客户端库（只有 `./client`、无 `dsh.client`、不独立装载）。
 * 它们的 `./client` **必须**指编译产物（见词典里 `./client` 的例外条款）。
 */
export const K3_CLIENT_LIBS = new Set(['@corum/corum-ui-base', '@corum/corum-rpc-client'])

/** 包名归一（非法 profile 值不静默兜底：拼错档位等于把门禁关掉）。 */
function normalizeProfile(profile) {
  const value = profile ?? 'repo'
  if (!PROFILES.includes(value)) {
    throw new Error(`未知 profile：${JSON.stringify(profile)}（可选：${PROFILES.join(' / ')}）`)
  }
  return value
}

/**
 * 根版本（唯一事实源 = `<repoRoot>/package.json`，取值不手填）。按 repoRoot 分别缓存
 * —— 同一个进程里验两个不同的仓库根时互不污染。
 *
 * **读不到就抛**（不像 {@link hostVersion} 那样降级为 `null`）：`A.6-VERSION-LINE` 是
 * 「仓内发布门禁」的判据，根版本读不到说明**根本没有仓库根**（`--profile=repo` 用错了地方），
 * 静默跳过等于把门禁关掉。CLI 会把它报成 exit 2（脚本自身出错）。
 *
 * @param {string} repoRoot 仓库根（调用方已归一化的绝对路径）
 * @returns {string} 根 package.json 的 version
 */
const rootVersionCache = new Map()
function repoRootVersion(repoRoot) {
  if (!rootVersionCache.has(repoRoot)) {
    rootVersionCache.set(repoRoot, JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version)
  }
  return rootVersionCache.get(repoRoot)
}

/**
 * 当前宿主版本（`C.1-HOST-UNSATISFIED` 的比对基准），读不到 ⇒ `null`（**降级：该判据跳过**）。
 *
 * 事实源 = `<repoRoot>/packages/desktop/package.json` 的 version，与运行期
 * `desktopVersion()`（`packages/desktop/src/host/boot.ts`，包名 `corum-desktop`）
 * **同一个文件** —— 门禁判的正是宿主 `checkCompat()` 会用的那个版本号，不另设一份、不手填。
 *
 * **为什么 `null` 要静默降级而不是报错**：本模块同时是**服务端上传门禁**的判据源，那套环境里
 * 往往没有被验项目的 `packages/desktop`（也没有「当前宿主」这个概念，只有目标宿主）。此时判
 * 「是否满足当前宿主」等于拿一个不存在的量做判据 ⇒ 宁可跳过，也不产生假红；调用方想按特定
 * 目标版本验收，用 `verifyPackage(dir, { hostVersion })` 显式传入即可。
 *
 * `repoRoot` 缺省 = `process.cwd()`（**不是**本包的安装位置，见文件头「包根 ≠ 仓库根」）。
 *
 * @param {string} [repoRoot] 仓库根；缺省 `process.cwd()`
 * @returns {string|null} 合法的 `MAJOR.MINOR.PATCH` 版本号；读不到 / 非法 ⇒ `null`
 */
const hostVersionCache = new Map()
export function hostVersion(repoRoot = process.cwd()) {
  const root = resolve(repoRoot)
  if (!hostVersionCache.has(root)) {
    try {
      const raw = JSON.parse(readFileSync(join(root, 'packages', 'desktop', 'package.json'), 'utf8')).version
      hostVersionCache.set(root, typeof raw === 'string' && valid(raw) !== null ? raw : null)
    } catch {
      // 文件不存在 / JSON 坏 / 无读权限 —— 全部按「宿主版本未知」降级（见上）。
      hostVersionCache.set(root, null)
    }
  }
  return hostVersionCache.get(root)
}

/** 报告里的位置：仓库根之内给相对路径，之外给绝对路径（不能出现一串 `../..`）。 */
function relOf(dir, repoRoot) {
  const rel = relative(repoRoot, dir)
  return rel === '' || rel.startsWith('..') || isAbsolute(rel) ? dir : rel
}

/**
 * 所有插件包目录（`<pluginRoot>/<group>/<name>`）。**只在被调用时**才扫盘。
 *
 * `pluginRoot` 缺省 = `join(process.cwd(), 'packages', 'plugins')`；仓内门禁与
 * `verifyRepo({ repoRoot })` 都会显式传 `<repoRoot>/packages/plugins`。
 */
export function packageDirs(pluginRoot = join(process.cwd(), 'packages', 'plugins')) {
  const out = []
  for (const group of readdirSync(pluginRoot)) {
    const groupDir = join(pluginRoot, group)
    if (!statSync(groupDir).isDirectory()) continue
    for (const name of readdirSync(groupDir)) {
      const dir = join(groupDir, name)
      if (!statSync(dir).isDirectory()) continue
      if (!existsSync(join(dir, 'package.json'))) continue
      out.push(dir)
    }
  }
  return out.sort()
}

/** 递归数某目录下的 .css（缺失即 0）。 */
function countCss(dir) {
  let count = 0
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.css')) count++
    }
  }
  try {
    walk(dir)
  } catch {
    /* 无 src 目录 = 0 个 CSS */
  }
  return count
}

/**
 * `dsh.bundle.patch` 的**合法形态**（与官方 `bundlePatchFiles` / host 侧预检同口径）：
 * 非空字符串，或**非空**的非空字符串数组。其余一律不合法（缺失 / `''` / `[]` / 数字 /
 * 数组里混非字符串）。
 *
 * 每条路径还必须是**包内相对路径**：去掉 `./` 前缀后不得是绝对路径、不得含 `..` 段或
 * 反斜杠（那只能是错写或攻击形态，宿主也解析不出来）。
 *
 * @param {unknown} rawPatch `pkg.dsh.bundle.patch` 原值
 * @returns {string[]|null} 规范化后的包内路径；不合法 ⇒ `null`
 */
export function bundlePatchPaths(rawPatch) {
  const list = typeof rawPatch === 'string' ? [rawPatch] : Array.isArray(rawPatch) ? rawPatch : null
  if (list === null || list.length === 0) return null
  const paths = []
  for (const entry of list) {
    if (typeof entry !== 'string' || entry === '') return null
    const normalized = entry.replace(/^\.\//, '')
    if (
      normalized === '' ||
      normalized.startsWith('/') ||
      normalized.includes('\\') ||
      normalized.split('/').includes('..')
    ) {
      return null
    }
    paths.push(normalized)
  }
  return paths
}

/**
 * 一个 patch 文件里**行的形态**统计：`insert` 行（能新增组件树行）与 id 定向覆盖行
 * （`id` + `disabled`/`config`/`name`，只能改**已存在**的行）。
 *
 * 为什么门禁必须看 patch 的**内容**（2026-11-28 实测，证据
 * `docs/user-management/server/EVIDENCE/bundle-patch-privilege.md`）：
 *
 * | 形态 | 宿主行为 | 用户可见后果 |
 * |---|---|---|
 * | `- insert:`（不带 id） | 追加到组件树根 | 正常安装、可见、可卸载 |
 * | `- id: X / disabled: false`（无 insert） | 只做 id 定向 override，**匹配不到即丢弃** | 装得上但**永不进 composition** ⇒ 「已装」页读 loader 条目 ⇒ 查无此包、**没有「卸载」按钮**（幽灵安装） |
 * | `- id: <宿主行 id> / disabled: true`（无 insert） | **真的改到宿主行** | 供应链级越权：任意已上架插件可关掉宿主功能（实测一条行禁掉 `corum-ui-account` ⇒ IDE 壳 17 个组件 pending、主界面 `Failed to load plugins`） |
 *
 * 这是**文本级**判据（本条门禁坚持零第三方依赖，不引 YAML 解析器）：把顶层列表项当作
 * 一行补丁，行内出现 `insert:` 键即算 insert 行。宿主侧 `plugin-manager.ts` 的拒装判据用
 * 真正的 `loadOverlayPatches()` 解析（同一纪律：门禁 ↔ 安装兜底两处必须同时改）。
 *
 * @param {string} text patch 文件全文
 * @returns {{rows: number, insertRows: number, overrideRows: number, overrideIds: string[]}}
 *   `rows` = 顶层列表项数；`insertRows` = 带非空 `insert:` 的行数；`overrideRows` = 其余行数
 *   （含 `insert: []` 这种空 insert —— 它同样进不了 composition）
 */
export function bundlePatchShape(text) {
  const rows = []
  let current = null
  for (const line of String(text ?? '').split('\n')) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    if (/^---\s*$/.test(line)) {
      current = null
      continue
    }
    if (/^-(\s|$)/.test(line)) {
      current = [line]
      rows.push(current)
      continue
    }
    if (current !== null) current.push(line)
  }
  let insertRows = 0
  let overrideRows = 0
  const overrideIds = []
  for (const row of rows) {
    const body = row.join('\n')
    const hasInsert = /(?:^|[\s{,-])insert\s*:/.test(body)
    const emptyInsert = /insert\s*:\s*\[\s*\]/.test(body)
    if (hasInsert && !emptyInsert) {
      insertRows += 1
      continue
    }
    overrideRows += 1
    const idMatch = /(?:^|[\s{,-])id\s*:\s*['"]?([^\s'"}\],]+)/.exec(body)
    if (idMatch !== null) overrideIds.push(idMatch[1])
  }
  return { rows: rows.length, insertRows, overrideRows, overrideIds }
}

/** `exports` 里所有字符串目标（含条件分支）。 */
function exportTargets(exportsField) {
  const targets = []
  for (const [subpath, value] of Object.entries(exportsField ?? {})) {
    const conditions = typeof value === 'string' ? { default: value } : value
    for (const [condition, target] of Object.entries(conditions ?? {})) {
      if (typeof target === 'string') targets.push({ subpath, condition, target })
    }
  }
  return targets
}

/**
 * 验**一个**包目录（仓内包目录 / 发布前的 dist 目录 / 解开后的 tarball 根）。
 *
 * 只读 `package.json` + 产物存在性，**不执行被验包的代码**；`errors` / `warns` 是
 * 本次调用的局部数组，调用方拿到的是自己的快照。
 *
 * @param {string} dir 包目录（必须含 package.json）
 * @param {object} [opts]
 * @param {'repo'|'third-party'} [opts.profile='repo'] 判据档位（见文件头表格）
 * @param {string} [opts.repoRoot] **仓级事实的根**（缺省 = `process.cwd()`，见文件头
 *   「包根 ≠ 仓库根」）：`rootVersion` 与 `hostVersion` 的缺省读取都相对它；
 *   `opts.rel` 的缺省取值（相对路径）也相对它。
 * @param {string} [opts.rootVersion] `repo` 档比对的根版本（缺省读 `<repoRoot>/package.json`）
 * @param {string|null} [opts.hostVersion] `C.1-HOST-UNSATISFIED` 比对的宿主版本：
 *   缺省（`undefined`）= 读 `<repoRoot>/packages/desktop/package.json`（{@link hostVersion}）；
 *   `null` = 宿主版本未知 ⇒ **跳过该判据**；传字符串 = 按该目标版本验收（测试用）。
 * @param {string} [opts.rel] 报告里使用的路径（缺省：在 `repoRoot` 内给相对路径，否则绝对路径）
 * @returns {{pkg: string, dir: string, rel: string, profile: string, kind: 'K1'|'K2'|'K3',
 *            exportsCount: number, errors: Array<{pkg: string, rule: string, message: string}>,
 *            warns: Array<{pkg: string, rule: string, message: string}>}}
 */
export function verifyPackage(dir, opts = {}) {
  const profile = normalizeProfile(opts.profile)
  const isRepoProfile = profile === 'repo'
  const repoRoot = repoRootOf(opts)
  const errors = []
  const warns = []
  const record = (level, pkg, rule, message) => {
    const entry = { pkg, rule, message }
    if (level === 'error') errors.push(entry)
    else warns.push(entry)
  }

  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  const name = pkg.name
  const baseDir = basename(resolve(dir))
  const rel = opts.rel ?? relOf(dir, repoRoot)

  // ── 身份：包名 = @corum/<目录名>，全小写连字符（§B.2）—— 仅仓内档 ──────
  // 外部包的包名不受本仓命名约定约束（scope、目录名都可以不同），只在 repo 档判。
  if (isRepoProfile) {
    if (name !== `@corum/${baseDir}`) {
      record('error', name, 'B.2-NAME', `包名 @corum/${baseDir} 与目录名不符（实际 ${name}）`)
    }
    if (!/^@corum\/[a-z0-9]+(-[a-z0-9]+)*$/.test(name ?? '')) {
      record('error', name, 'B.2-NAME-FORM', `包名不是全小写连字符形态：${name}`)
    }
  }

  // ── exports：形状（§B.4）—— 两档都判（包结构 / exports 是安装成立的前提） ──
  const exportsField = pkg.exports
  if (exportsField === undefined) {
    record('error', name, 'B.4-EXPORTS-MISSING', '没有 exports 字段（发布后无法被 import）')
  } else {
    // K3 纯客户端库**没有宿主入口**（§B.1「K3 无宿主入口，只需 exports["./client"]」），
    // 其余包缺 "." 等于发布后 `import '@corum/xxx'` 直接炸。
    if (exportsField['.'] === undefined && !K3_CLIENT_LIBS.has(name)) {
      record('error', name, 'B.4-EXPORTS-DOT', 'exports 缺 "." 入口')
    }
    if (exportsField['./package.json'] === undefined) {
      record('error', name, 'B.4-EXPORTS-PKGJSON', 'exports 缺 "./package.json"')
    }
    for (const subpath of Object.keys(exportsField)) {
      if (SUBPATH_DICTIONARY[subpath] === undefined) {
        record('error', name, 'B.4-SUBPATH-UNREGISTERED', `未登记的 exports 子路径 ${subpath}（先登记进词典再发）`)
      }
    }
    for (const { subpath, condition, target } of exportTargets(exportsField)) {
      const normalized = target.replace(/^\.\//, '')
      if (normalized.includes('src/') || subpath.includes('src/')) {
        record('error', name, 'B.4-EXPORTS-TO-SRC', `exports["${subpath}"].${condition} 指向源码 ${target}`)
      }
      if (!normalized.endsWith('.d.ts') && /\.(ts|tsx)$/.test(normalized)) {
        record('error', name, 'B.4-EXPORTS-TO-TS', `exports["${subpath}"].${condition} 指向 TS 源码 ${target}`)
      }
      if (!existsSync(join(dir, normalized))) {
        record('warn', name, 'B.4-EXPORTS-NO-ARTIFACT', `exports["${subpath}"].${condition} 的目标尚未构建（${target}）`)
      }
    }
    // 子路径 ⇒ lib 产物（`.` 尤其不许别的形态）
    const dot = exportsField['.']
    const dotDefault = (typeof dot === 'string' ? dot : dot?.default) ?? ''
    if (dotDefault !== '' && !dotDefault.startsWith('./lib/')) {
      record('error', name, 'B.4-EXPORTS-DOT-TARGET', `exports["."] 应指向 ./lib/ 产物，实际 ${dotDefault}`)
    }
  }

  // ── 已废弃字段 ────────────────────────────────────────────────────────
  if (pkg.main !== undefined) {
    record('error', name, 'B.4-MAIN-FIELD', '仍有 main 字段（exports["."] 是唯一入口）')
  }

  // ── dsh.client ↔ ./client 配对（§B.1） ───────────────────────────────
  const hasDshClient = pkg.dsh?.client !== undefined
  const hasClientExport = exportsField?.['./client'] !== undefined
  if (hasDshClient && !hasClientExport) {
    record('error', name, 'B.1-CLIENT-PAIR', '有 dsh.client 但缺 exports["./client"]（装载器会找不到客户端半）')
  }
  if (!hasDshClient && hasClientExport && !K3_CLIENT_LIBS.has(name)) {
    record('error', name, 'B.1-CLIENT-ORPHAN', '有 exports["./client"] 却没有 dsh.client，且不在 K3 纯客户端库登记表里')
  }

  // ── 构建链路（§B.7 / 红线 6）—— 两档都判（构建产物是安装的前提） ────────
  const build = pkg.scripts?.build ?? ''
  if (build === '') {
    record('error', name, 'B.7-NO-BUILD', '没有 build 脚本（发布产物无从产生）')
  } else {
    if (!build.includes('tsc -b')) {
      record('error', name, 'B.7-NO-TSC', `build 缺 tsc -b 步：${build}`)
    }
    const cssCount = countCss(join(dir, 'src'))
    const clientTarget = exportsField?.['./client']
    const clientDefault = (typeof clientTarget === 'string' ? clientTarget : clientTarget?.default) ?? ''
    const closureClient = clientDefault.endsWith('/lib/client.js')
    if (closureClient && !build.includes('tsdown')) {
      record('error', name, 'B.7-NO-TSDOWN', `客户端半走闭包产物但 build 没有 tsdown：${build}`)
    }
    // 红线 6：CSS 不内联 ⇒ 实机样式全丢（且不报错）
    if (cssCount > 0 && !build.includes('inline-css')) {
      record('error', name, 'B.7-NO-INLINE-CSS', `src 下有 ${cssCount} 个 CSS 但 build 没有 inline-css（实机会裸 UI）`)
    }
  }

  // ── SEC-9：生命周期脚本 —— 两档都判 error（装插件不许跑任意代码） ────────
  for (const scriptName of LIFECYCLE_SCRIPTS) {
    const command = pkg.scripts?.[scriptName]
    if (command === undefined) continue
    record(
      'error', name, 'SEC-9-LIFECYCLE',
      `声明了 ${scriptName} 生命周期脚本「${command}」——装插件即执行任意代码，安装期只允许 build/typecheck 这类显式脚本`,
    )
  }

  // ── 版本：D-5 禁 prerelease / build metadata（两档都判） ─────────────────
  // 第三方版本**独立演进**（不跟随本仓根版本），但形态必须干净：带 `-rc.1` / `+sha`
  // 的版本进不了「按 host 范围选插件」的判定，也会让 `api`/`host` 的语义漂移。
  if (typeof pkg.version !== 'string' || !PLAIN_VERSION.test(pkg.version)) {
    record(
      'error', name, 'D.5-VERSION-METADATA',
      `version 必须是纯 MAJOR.MINOR.PATCH（禁 prerelease / build metadata）：${JSON.stringify(pkg.version)}`,
    )
  }

  // ── 发布字段（§A.2 / §A.3）—— 仅仓内档 ─────────────────────────────────
  // 仓内发布清单（NOT_PUBLISHED 白名单）、private、publishConfig 都是**本仓自己**的
  // 发布约定：第三方包发不发、发到哪个 registry（镜像 / 私有源）由作者决定，故不判。
  const isPrivate = pkg.private === true
  const publishable = !NOT_PUBLISHED.has(name)
  if (isRepoProfile) {
    if (publishable && isPrivate) {
      record('error', name, 'A.3-PRIVATE-BLOCKS', '在发布清单里却带 private: true')
    }
    if (!publishable && !isPrivate) {
      record('error', name, 'A.2-TEST-PLACEHOLDER', '测试占位包必须 private: true')
    }
    if (publishable) {
      const pc = pkg.publishConfig
      if (pc === undefined) record('error', name, 'A.3-NO-PUBLISH-CONFIG', '缺 publishConfig')
      else {
        if (pc.access !== 'public') record('error', name, 'A.3-PUBLISH-ACCESS', `publishConfig.access 应为 public，实际 ${pc.access}`)
        if (typeof pc.registry !== 'string' || !pc.registry.startsWith('https://')) {
          record('error', name, 'A.3-PUBLISH-REGISTRY', 'publishConfig.registry 缺失或不是 https')
        }
      }
      if (pkg.version !== (opts.rootVersion ?? repoRootVersion(repoRoot))) {
        record('error', name, 'A.6-VERSION-LINE', `version ${pkg.version} 未跟随根版本`)
      }
    }
  }

  // ── 兼容声明（§C.1）—— 两档都判 ───────────────────────────────────────
  const compat = pkg.corum?.plugin
  if (compat === undefined) {
    if (publishable) record('warn', name, 'C.1-NO-COMPAT-DECL', '缺 corum.plugin 兼容声明（api / host / kind）')
  } else {
    // `api` 是**契约大版本整数**：`1.5` / `'1'` / `true` 都不是合法声明（1.5 会让「精确匹配
    // 宿主支持集」变成浮点比较，`'1'` 在 JSON 里根本不是数字）。故用 Number.isInteger 而不是 typeof。
    if (!Number.isInteger(compat.api)) {
      record(
        'error', name,
        typeof compat.api === 'number' ? 'C.1-API-NOT-INTEGER' : 'C.1-API-MISSING',
        `corum.plugin.api 必须是整数（实际 ${JSON.stringify(compat.api)}）`,
      )
    }
    // `host` 必须是**合法 semver range**：只用 semver 官方 `validRange` 判，返回 null 即不合法。
    // 语法合法之后还要判**是否覆盖当前宿主版本**（`C.1-HOST-UNSATISFIED`，见文件头）：
    // 语法对但不覆盖 ⇒ 宿主 `checkCompat()` 判 incompatible ⇒ skipped、永不加载，且零诊断。
    let hostRange = null
    if (typeof compat.host !== 'string' || compat.host === '') {
      record('error', name, 'C.1-HOST-MISSING', `corum.plugin.host 必须是 semver range（实际 ${JSON.stringify(compat.host)}）`)
    } else if (validRange(compat.host) === null) {
      record('error', name, 'C.1-HOST-RANGE', `corum.plugin.host 不是合法 semver range：${JSON.stringify(compat.host)}`)
    } else {
      hostRange = compat.host
    }
    if (hostRange !== null) {
      // `opts.hostVersion` 显式传入优先（测试 / 「按目标宿主版本验收」）；`undefined` = 读
      // `<repoRoot>/packages/desktop/package.json`；`null` = 宿主版本未知 ⇒ **跳过本判据**
      // （服务端上传门禁的降级路径，见 `hostVersion()` 的注释：拿未知量判 satisfies 只会产生假红）。
      const targetHostVersion = opts.hostVersion === undefined ? hostVersion(repoRoot) : opts.hostVersion
      if (targetHostVersion !== null && !satisfies(targetHostVersion, hostRange)) {
        record(
          'error', name, 'C.1-HOST-UNSATISFIED',
          `corum.plugin.host ${JSON.stringify(hostRange)} 不覆盖当前宿主版本 ${targetHostVersion}` +
            '——宿主启动时 checkCompat() 判 incompatible ⇒ 这个包进 skipped[]、永不加载（且零诊断）。' +
            `改法：把 range 放宽到覆盖 ${targetHostVersion}（本仓现行写法 ">=0.6.0 <0.9.0"；` +
            '宿主每一次上 0.x 大版本，range 的上界就要同步抬一次；依据 docs/PLUGIN-SPEC.md §11「兼容声明」）',
        )
      }
    }
    if (!['bundle', 'builtin'].includes(compat.kind)) {
      record('error', name, 'C.1-KIND-INVALID', `corum.plugin.kind 只能是 bundle / builtin，实际 ${JSON.stringify(compat.kind)}`)
    }
    // corum 自己的包由 desktop 的 patch 统一挂载，不该声明成第三方 bundle 形态。
    if (compat.kind === 'bundle' && name.startsWith('@corum/')) {
      record('warn', name, 'C.1-KIND-BUNDLE', 'corum 自带包统一由 desktop patch 挂载，kind 应为 builtin（方案 §A.4）')
    }
    // `kind: "bundle"` 是**声明卡**，真正让宿主装载它的是 `dsh.bundle.patch`
    // （host 侧：`precheckProfileBundles()` 关 2「声明了 dsh.bundle.patch 吗」+
    // `reconcilePlugins()` 只把声明 `dsh.bundle` 的依赖塞进 `dsh.profile.bundles`）。
    // 两者之间原本**没有任何一处强制配对** ⇒ 包声明 kind=bundle 却不写 patch 时：
    // 安装成功、进 dependencies、reconcile 视而不见、不进 bundles ⇒ **永不加载且零诊断**
    // （Step 11 缺陷 B，2026-11-28）。所以这条配对必须由门禁强制，两档同判：
    // repo 档里 kind=bundle 的包必须真有 patch（上面那条 warn 说的是「不该这么写」，
    // 这条说的是「既然写了就必须自洽」），third-party 档则是唯一正确的形态。
    if (compat.kind === 'bundle') {
      const patchPaths = bundlePatchPaths(pkg.dsh?.bundle?.patch)
      if (patchPaths === null) {
        record(
          'error', name, 'C.1-BUNDLE-NEEDS-PATCH',
          `corum.plugin.kind=bundle 但没有合法的 dsh.bundle.patch（实际 ${JSON.stringify(pkg.dsh?.bundle?.patch)}）` +
            '——宿主只认 patch，装了也永远不会加载',
        )
      } else {
        // patch 是**随包分发的源级文件**（不是 `lib/**` 构建产物）⇒ 缺文件判 error
        // （对照 B.4-EXPORTS-NO-ARTIFACT 的产物只判 warn：那是「还没构建」，
        // 这里是「忘了把 patch 打进 files」，装上去必然 not-a-bundle 跳过）。
        const patchTexts = []
        for (const patchPath of patchPaths) {
          if (!existsSync(join(dir, patchPath))) {
            record(
              'error', name, 'C.1-BUNDLE-PATCH-MISSING',
              `dsh.bundle.patch 声明的 ${patchPath} 在包目录里不存在（patch 随包分发，别漏进 files）`,
            )
            continue
          }
          try {
            patchTexts.push(readFileSync(join(dir, patchPath), 'utf8'))
          } catch {
            // 读不出来（权限 / 编码）不是「形态错」：交给宿主运行期报错，这里不误判。
          }
        }
        // ── patch 的**行形态**（2026-11-28，幽灵安装 + 供应链越权） ──────────
        //
        // 判两档都开的是「必须至少有一条 insert 行」（仓内 bundle 也带 insert，
        // 不会误伤）；「只允许 insert 行」只判第三方档 —— 仓内 patch 允许 id 定向
        // 覆盖（那是宿主自己改自己，天经地义）。依据见 `bundlePatchShape()` 的表。
        let insertRows = 0
        let overrideRows = 0
        const overrideIds = []
        for (const text of patchTexts) {
          const shape = bundlePatchShape(text)
          insertRows += shape.insertRows
          overrideRows += shape.overrideRows
          overrideIds.push(...shape.overrideIds)
        }
        if (patchTexts.length > 0 && insertRows === 0) {
          record(
            'error', name, 'C.1-BUNDLE-PATCH-NO-INSERT',
            'patch 里没有任何 insert 行（只有 id 定向 override，匹配不到即丢弃）' +
              '——装了永远不会进 composition：用户在「已装」页看不到它、也没有可点的「卸载」（幽灵安装）。' +
              '改法：把挂载行写成 `- insert:` + `    - id: <你的插件 id>` + `      name: \'<包名>\'`' +
              '（不带 id 的 insert 追加到组件树根，不需要知道宿主任何 row id）',
          )
        } else if (!isRepoProfile && overrideRows > 0) {
          const listed = overrideIds.slice(0, 3).map(id => JSON.stringify(id)).join(', ')
          record(
            'error', name, 'C.1-BUNDLE-PATCH-OVERRIDE-DENIED',
            `第三方 patch 里出现 ${overrideRows} 条 id 定向覆盖行（${listed === '' ? 'id 未标注' : listed}）` +
              '——宿主把 bundle patch 与自己的行放在同一张索引里，覆盖行能改**宿主正在用的行**：' +
              '实测一条 `- id: corum-ui-account` + `disabled: true` 就能禁掉宿主账户 UI，' +
              '并把 IDE 壳的 17 个组件挂成 pending、主界面报 `Failed to load plugins`（供应链级越权）。' +
              '第三方 patch 只允许 insert 行；行定义之外的改动请走宿主提供的 settings / config 面',
          )
        }
      }
    }
  }

  // ── C.2：client 半必须是宿主可装载的模块形态（缺陷 C，2026-11-28） ──────
  // 与缺陷 B 对称：那一条管「host 半永远不加载」（静默无效果），这一条管「client 半装上
  // **把整个应用弄坏**」——比 B 更狠，用户连界面都进不去。判据与理由见文件头 `C.2` 段。
  //
  // 判定面刻意只取「产物真的在包里」这一种形态：产物不在时 `B.4-EXPORTS-NO-ARTIFACT`
  // 已经 warn 过「还没构建」，再判一条 error 会让**未构建的仓内树**变成红灯（判据要判
  // 「发出去的包里写了什么」，不是「本机 build 了没有」）。
  if (hasDshClient) {
    const rawClientTarget = hasClientExport ? exportsField['./client'] : undefined
    const clientTarget = (typeof rawClientTarget === 'string'
      ? rawClientTarget
      : rawClientTarget?.default) ?? ''
    const clientFile = clientTarget === '' ? '' : join(dir, clientTarget.replace(/^\.\//, ''))
    if (clientFile !== '' && existsSync(clientFile)) {
      let clientSource = ''
      try {
        clientSource = readFileSync(clientFile, 'utf8')
      } catch {
        // 读不出来（权限 / 编码）不是「形态错」，交给宿主运行期报错：这里不误判。
        clientSource = ''
      }
      if (clientSource !== '' && !isModuleLoaderClient(clientSource)) {
        record(
          'error', name, 'C.2-CLIENT-NOT-MODULE-LOADER',
          `client 产物 ${clientTarget} 不是宿主可加载的形态（没有 window.__ModuleLoader__.load({ id, factory }) 调用）` +
            '——裸 ESM（顶层 export/import）/IIFE/CJS 在这里都是语法级不可装载：renderer 会 SyntaxError，' +
            '该 entry 永不 active，而宿主装载是「全有或全无」⇒ 装上后整个应用打不开。' +
            '正确形态见 packages/plugins/ui/corum-ui-account/lib/client.js 头部：' +
            'window.__ModuleLoader__.load({ id: "<包名>", factory: (require) => { … } })',
        )
      }
    }
  }

  // ── C.1：`@corum/*` 是**宿主提供的库**，第三方插件应声明在 peerDependencies ──
  //
  // 为什么这不是风格问题（Step 7/11 真机实测，证据
  // `docs/user-management/desktop/EVIDENCE/step7-11-realdep-e2e.md`）：
  //   ① 第三方插件把 `@corum/plugin-sdk` 写进 `dependencies` 时，pnpm **真的会**把它装进
  //      `profiles/<p>/node_modules/@corum/plugin-sdk`（自建 registry 的 packument 已透出
  //      依赖表，`c937e410`）；
  //   ② 但每次 boot 的 `pruneShadowingProfileModules()`（packages/desktop/src/host/boot.ts）
  //      会把这个实体副本当「遮住闭包的残留」删掉——**这条 prune 是正确的、必须保留**：
  //      两份模块实例会把跨 bundle 单例切成两半（AGENTS 红线 1 / kScope 事故）。
  //   ③ 删后插件回落到**闭包那一份**。若闭包版本不满足插件声明的 range（闭包 0.8.0、
  //      插件写 `^0.7.0`），宿主会**静默**用闭包版本加载 —— 零诊断、零提示。
  // ⇒ 装载来源本来就只有一个（闭包），所以正确声明就是 `peerDependencies`：
  //   它既不复制副本，也让包管理器在版本不满足时**当场报错**而不是悄悄替换。
  //
  // **只在 third-party 档判**：仓内包的 `dependencies: {"@corum/x": "workspace:*"}` 是
  // 正常的构建期依赖（同一棵树里就是同一份源码，不存在「副本 vs 闭包」之分），
  // 对它们判这条只会把 58 个包的既存形态全部标红。
  if (!isRepoProfile) {
    const corumInDeps = Object.entries(pkg.dependencies ?? {})
      .filter(([dep]) => dep.startsWith('@corum/'))
    if (corumInDeps.length > 0) {
      const listed = corumInDeps.slice(0, 3).map(([dep, range]) => `${dep}@${range}`).join(', ')
      record(
        'warn', name, 'C.1-CORUM-DEP-SHOULD-BE-PEER',
        `dependencies 里有 ${corumInDeps.length} 个宿主提供的 @corum/*（${listed}${corumInDeps.length > 3 ? ' …' : ''}）：` +
          '这些包由宿主安装闭包**保证提供**（宿主侧 `@corum/plugin-sdk` 由 `corum-desktop-host` 显式声明，' +
          'boot 期 healProfilesModuleFallbackRegistry() 把它链进 $CORUM_HOME/profiles/node_modules，' +
          '2026-11-28 实测 profile 内 import 解析成功；`@corum/plugin-ui-contract` 由 client 产物内联，' +
          '不需要运行期解析）。' +
          '声明在 dependencies 时副本会被每次启动的 prune 删掉，删后插件回落到闭包那一份——' +
          '闭包版本不满足你写的 range 时会被**静默替换**（零诊断）。' +
          '**应移到 peerDependencies**（range 照写；版本不满足时包管理器会当场报错），' +
          '并在 devDependencies 镜像一份供本工程 typecheck/build。' +
          '依据：docs/PLUGIN-SPEC.md §5 / §8b.2；实测：docs/user-management/server/EVIDENCE/sdk-in-closure.md。',
      )
    }
  }

  // ── 依赖分层（§B.5）—— 已登记债，warn（两档都判） ──────────────────────
  const dshInDeps = Object.keys(pkg.dependencies ?? {}).filter(d => d.startsWith('@deepseek-ai/'))
  if (dshInDeps.length > 0) {
    record('warn', name, 'B.5-DSH-IN-DEPS', `dependencies 里有 ${dshInDeps.length} 个 @deepseek-ai/*（应进 peer）：${dshInDeps.slice(0, 3).join(', ')}${dshInDeps.length > 3 ? ' …' : ''}`)
  }
  const reactInDeps = ['react', 'react-dom'].filter(d => (pkg.dependencies ?? {})[d] !== undefined)
  if (reactInDeps.length > 0) {
    record('warn', name, 'B.5-REACT-IN-DEPS', `dependencies 里有 ${reactInDeps.join(' / ')}（client 侧应进 peer）`)
  }
  // 只有**会发布**的包才谈「发什么」；测试占位包永远 private，不适用。
  if (publishable && pkg.files === undefined) {
    record('warn', name, 'A.3-NO-FILES', '没有 files 字段 —— 发布会把 src/ tests/ tsconfig* 一起发出去')
  }

  return {
    pkg: name,
    dir,
    rel,
    profile,
    kind: hasDshClient ? 'K2' : (K3_CLIENT_LIBS.has(name) ? 'K3' : 'K1'),
    exportsCount: Object.keys(exportsField ?? {}).length,
    errors,
    warns,
  }
}

/**
 * 验一个目录（`--dir` 用）。缺 `package.json` 属于**用法错误**，抛给 CLI 判 exit 2。
 *
 * `opts` 原样透传给 {@link verifyPackage}（含 `repoRoot` / `rootVersion` / `hostVersion`）。
 */
export function verifyDir(dir, opts = {}) {
  const abs = resolve(dir)
  if (!existsSync(abs) || !statSync(abs).isDirectory()) {
    throw new Error(`--dir 指向的目录不存在：${abs}`)
  }
  if (!existsSync(join(abs, 'package.json'))) {
    throw new Error(`--dir 目录里没有 package.json：${abs}`)
  }
  return verifyPackage(abs, opts)
}

/**
 * 验一个仓库的全部插件包（扫描面 = `<repoRoot>/packages/plugins/<group>/<name>`）。
 *
 * **扫描只发生在这里** —— `import` 本模块不扫盘。`repoRoot` 缺省 `process.cwd()`；
 * `pluginRoot` 可显式覆盖（例如只扫某个目录树）。
 *
 * @param {object} [opts]
 * @param {'repo'|'third-party'} [opts.profile='repo'] 判据档位
 * @param {string} [opts.repoRoot] 仓库根（缺省 `process.cwd()`）
 * @param {string} [opts.pluginRoot] 插件包根（缺省 `<repoRoot>/packages/plugins`）
 * @returns {ReturnType<typeof verifyPackage>[]}
 */
export function verifyRepo(opts = {}) {
  const profile = normalizeProfile(opts.profile)
  const repoRoot = repoRootOf(opts)
  const pluginRoot = opts.pluginRoot ?? join(repoRoot, 'packages', 'plugins')
  return packageDirs(pluginRoot).map(dir => verifyPackage(dir, { ...opts, profile, repoRoot }))
}

/** 把结果聚成报告用的形状（`--json` 的键与升级前完全一致）。 */
export function summarize(results, opts = {}) {
  const errors = results.flatMap(r => r.errors)
  const warns = results.flatMap(r => r.warns)
  const kindCount = { K1: 0, K2: 0, K3: 0 }
  for (const result of results) kindCount[result.kind]++
  return {
    errors,
    warns,
    summary: { packages: results.length, ...kindCount },
    strict: opts.strict === true,
  }
}

/** `--profile=third-party --dir=<path>`；`=` 与空格两种写法都收（CI 里两种都见过）。 */
export function parseArgs(argv) {
  const opts = { strict: false, json: false, profile: 'repo', dir: undefined }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--strict') opts.strict = true
    else if (arg === '--json') opts.json = true
    else if (arg.startsWith('--profile=')) opts.profile = arg.slice('--profile='.length)
    else if (arg === '--profile') opts.profile = argv[++i]
    else if (arg.startsWith('--dir=')) opts.dir = arg.slice('--dir='.length)
    else if (arg === '--dir') opts.dir = argv[++i]
    else throw new Error(`未知参数：${arg}`)
  }
  opts.profile = normalizeProfile(opts.profile)
  if (opts.dir === '') throw new Error('--dir 需要一个路径')
  return opts
}

/** 人读报告 / JSON 报告。返回汇总（不退出进程 —— 退出码由调用方决定）。 */
export function report(results, opts = {}) {
  const { errors, warns, summary, strict } = summarize(results, opts)
  const kindCount = { K1: summary.K1, K2: summary.K2, K3: summary.K3 }
  const profile = opts.profile ?? 'repo'

  if (opts.json === true) {
    console.log(JSON.stringify({ errors, warns, summary, strict }, null, 2))
  } else {
    // repo 档的表头与升级前**逐字一致**（CI/文档里有人 grep 它）；third-party 才加档位。
    const scope = profile === 'repo'
      ? `（${summary.packages} 个包：K1 宿主 ${kindCount.K1} / K2 双半 ${kindCount.K2} / K3 纯客户端库 ${kindCount.K3}）`
      : `（profile=third-party，${summary.packages} 个包：K1 宿主 ${kindCount.K1} / K2 双半 ${kindCount.K2} / K3 纯客户端库 ${kindCount.K3}）`
    console.log(`插件规范守卫${scope}\n`)
    if (errors.length > 0) {
      console.log('ERROR（发布/装配必炸）：')
      for (const e of errors) console.log(`  ✗ [${e.rule}] ${e.pkg}: ${e.message}`)
      console.log('')
    }
    if (warns.length > 0) {
      const byRule = new Map()
      for (const w of warns) byRule.set(w.rule, [...(byRule.get(w.rule) ?? []), w])
      console.log(`WARN（已登记的迁移债，${warns.length} 条）：`)
      for (const [rule, items] of byRule) {
        console.log(`  ⚠ [${rule}] ${items.length} 个包`)
        for (const item of items.slice(0, 3)) console.log(`      ${item.pkg}: ${item.message}`)
        if (items.length > 3) console.log(`      …其余 ${items.length - 3} 个同类`)
      }
      console.log('')
    }
    console.log(`结论：error ${errors.length} / warn ${warns.length}${errors.length === 0 && warns.length === 0 ? ' —— 全绿' : ''}`)
  }
  return { errors, warns, failed: errors.length > 0 || (strict && warns.length > 0) }
}

/**
 * CLI 主体：解析参数 → 验包 → 打报告 → 返回退出码。
 * 抛错即「脚本自身出错」（exit 2），与「有失败项」（exit 1）区分开。
 *
 * `runtime.repoRoot` 是**唯一**的仓级事实来源（缺省 = `process.cwd()`）：仓内兼容层
 * （`scripts/verify-plugin-spec.mjs`）传仓库根，`bin/corum-plugin-spec.mjs` 不传
 * ⇒ 跟随调用方 cwd。**参数表（`--strict/--json/--dir/--profile`）不因此变**。
 */
export function main(argv = process.argv.slice(2), runtime = {}) {
  const opts = parseArgs(argv)
  const repoRoot = repoRootOf(runtime)
  const results = opts.dir === undefined
    ? verifyRepo({ profile: opts.profile, repoRoot })
    : [verifyDir(opts.dir, { profile: opts.profile, repoRoot })]
  const { failed } = report(results, opts)
  return failed ? 1 : 0
}

// ── 直接执行守卫 ─────────────────────────────────────────────────────────
// 被 import（测试 / 其它脚本 / `bin/` 里的包装）时**什么都不做**：不扫盘、不打印、不改退出码。
//
// 比较用**真路径**而不是 `pathToFileURL(argv[1]).href === import.meta.url`：Node 的 ESM
// 加载器会把 `import.meta.url` 解析成真路径，而 argv[1] 可能是符号链接路径（npm link、
// 符号链接的 worktree）⇒ 字面比较会**静默认为没人调用**，脚本什么都不打印、退出码 0
// ——「门禁没跑却报绿」是最坏的一种失败，所以这里必须比较 realpath。
function isSelfEntry(entry) {
  if (entry === undefined) return false
  const self = fileURLToPath(import.meta.url)
  try {
    return realpathSync(resolve(entry)) === realpathSync(self)
  } catch {
    return resolve(entry) === resolve(self)
  }
}

const invokedDirectly = isSelfEntry(process.argv[1])

if (invokedDirectly) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    console.error(`✗ @corum/plugin-spec-verifier 自身出错：${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
  }
}