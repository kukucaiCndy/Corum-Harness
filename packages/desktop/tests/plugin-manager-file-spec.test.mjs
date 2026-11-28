/**
 * **`file:` 本地目录安装的三个缺陷（D1 / D2 / D3）的回归网。**
 *
 * ## 这一组挡的是什么（真机定位，证据 `EVIDENCE/file-spec-install.md`）
 *
 * `install()` 有两条分支，此前**只有一条是完整的**：
 *
 * | 步骤 | registry 支（`pnpm add`） | `file:` 本地目录支（修前） |
 * |---|---|---|
 * | 落盘 | `pnpm add` | 符号链接（`linkInstallLocalPlugin`） |
 * | 记账 | pnpm 写 `dependencies` | `recordLinkDependency` 写 `link:` |
 * | **进组合** | `reconcilePlugins` 写 `dsh.profile.bundles` | **❌ 从不调用** |
 * | 拒装判据 | `rejectUnloadableBundle` 三条 | **❌ 完全跳过** |
 * | 卸载 | `pnpm remove` | **❌ 走同一条 pnpm remove（删不掉链接）** |
 *
 * ⇒ 三个真机现象：
 *  - **D1**：本地包装完**重启也不加载**（`pluginManager/list` 无条目、`__DSH_BOOT__.entries`
 *    不变），而 UI 文案承诺「已安装…（本地目录），重启后生效」—— 假承诺。
 *    （对照实验已证：手工把包名 append 进 `dsh.profile.bundles` 再重启 ⇒ 立刻
 *    `include:<name>` / `fiberPhase:"active"` / entries 78→79。）
 *  - **D2**：卸载后符号链接**残留**在 `profiles/web/node_modules/<name>`（pnpm 只更新自己的
 *    `.modules.yaml` / lock，从没登记过这条链接）。
 *  - **D3**：声明 `kind=bundle` 却没有 `dsh.bundle.patch` 的本地目录被「成功安装」并留下链接
 *    （幽灵形态：既不加载，也没人告诉你为什么）。
 *
 * ## 为什么用**真实 profile 目录夹具**（不 mock `reconcilePlugins`）
 *
 * 本组要断言的就是「`dsh.profile.bundles` 这个**盘上文件**被写对了」。mock 掉 reconcile 等于
 * 把被测对象换成假设，红绿都不再有意义。所以只桩掉 `runPnpm`（本地目录支根本不该走它——
 * 断言它一次都没被调用，正是 D2/D3 修法（删链接而不是 `pnpm remove`）的机制证明）。
 *
 * 用例与缺陷一一对应：D1 ①、D3 ②③、D2 ④、正对照 ⑤（装 → 卸 → 源目录完好）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { PROFILES_DIR } from '@deepseek-ai/dsh-app-boot'
import { CorumPluginManager } from '../lib/types/host/plugin-manager.js'

/** 模板自带的 bundle（非依赖）—— reconcile 绝不能碰它。 */
const TEMPLATE_BUNDLE = '@deepseek-ai/dsh-base'

/** 合规 patch：一条 `insert:` 挂载行（`examples/hello-plugin` 同形态）。 */
const INSERT_PATCH = "- insert:\n    - id: hello-local\n      name: '@acme/hello-local'\n"

/** 幽灵安装形态：patch 只有 id 定向覆盖行（无 insert ⇒ 进不了 composition）。 */
const GHOST_PATCH = '- id: hello-local\n  disabled: false\n'

/** 合法 client 半：宿主形态的 `window.__ModuleLoader__.load({ id, factory })`。 */
const CLIENT_SOURCE = "window.__ModuleLoader__.load({ id: '@acme/hello-local', factory: (require) => {} })\n"

/**
 * 一个临时 CORUM_HOME + `profiles/web`（`profiles/node_modules` 也造出来，让「依赖面链接」
 * 这一步真的被走到）+ 指给本进程。
 */
function makeHome(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'corum-file-spec-')))
  const profileDir = join(home, PROFILES_DIR, 'web')
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  mkdirSync(join(home, PROFILES_DIR, 'node_modules'), { recursive: true })
  writeFileSync(
    join(profileDir, 'package.json'),
    `${JSON.stringify({
      name: 'corum-profile-web',
      version: '0.0.0',
      dependencies: {},
      dsh: { profile: { bundles: [TEMPLATE_BUNDLE] } },
    }, null, 2)}\n`,
  )
  process.env.CORUM_HOME = home
  process.env.CORUM_DESKTOP_PROFILE = 'web'
  t.after(() => {
    assert.ok(home.startsWith(realpathSync(tmpdir()) + sep), `临时目录必须在 tmp 下：${home}`)
    rmSync(home, { recursive: true, force: true })
    delete process.env.CORUM_HOME
    delete process.env.CORUM_DESKTOP_PROFILE
  })
  return { home, profileDir }
}

/**
 * 造一个「本地目录」源包（模拟扩展包宿营地 / 用户手选的目录）。
 *
 * @param {string} root 源目录本体（不会被删 —— 这正是要断言的一条）
 * @param {object} [options]
 * @param {string|null} [options.patch] patch 内容；`null` = 不写 patch 文件
 * @param {boolean} [options.declarePatch] package.json 里是否声明 `dsh.bundle.patch`
 * @param {boolean} [options.client] 是否带合法 client 半
 */
function makeLocalPlugin(root, { patch = INSERT_PATCH, declarePatch = true, client = true } = {}) {
  mkdirSync(join(root, 'lib'), { recursive: true })
  const name = '@acme/hello-local'
  const exportsField = {
    '.': './lib/index.js',
    './package.json': './package.json',
    ...(client ? { './client': './lib/client.js' } : {}),
  }
  writeFileSync(
    join(root, 'package.json'),
    `${JSON.stringify({
      name,
      version: '1.0.0',
      type: 'module',
      exports: exportsField,
      // 夹具与 examples/hello-plugin 同形态：dsh.bundle.patch + dsh.client + corum.plugin
      dsh: {
        ...(declarePatch ? { bundle: { patch: 'cordis.patch.yml' } } : {}),
        ...(client ? { client: { platform: 'web', inject: ['@deepseek-ai/dsh-client-ui-slots'] } } : {}),
      },
      corum: { plugin: { api: 1, host: '>=0.6.0 <0.9.0', kind: 'bundle' } },
    }, null, 2)}\n`,
  )
  writeFileSync(join(root, 'lib', 'index.js'), 'export function apply(ctx) { ctx.provide(\'helloLocal\', {}) }\n')
  if (client) writeFileSync(join(root, 'lib', 'client.js'), CLIENT_SOURCE)
  if (patch !== null) writeFileSync(join(root, 'cordis.patch.yml'), patch)
  return name
}

/** 读 profile manifest。 */
function readManifest(profileDir) {
  return JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
}

/** bundles 数组（缺省空数组）。 */
function bundlesOf(profileDir) {
  return readManifest(profileDir).dsh?.profile?.bundles ?? []
}

/** 服务实例 + `runPnpm` 桩（记录命令序列：本地目录支**不该**出现任何 pnpm 调用）。 */
function makeManager() {
  const calls = []
  const manager = new CorumPluginManager(new Context())
  manager.runPnpm = async (args) => {
    calls.push(args)
    return { ok: true, restartRequired: true }
  }
  return { manager, calls }
}

/**
 * 桩掉 loader（`uninstall` 需要按 entryId 解析出包名）。
 *
 * **桩必须校验传入的 id**（2026-11-29 的教训）：第一版写的是 `resolve: () => entry`
 * ——忽略参数，于是「实现里把 id 拼错」在这类单测里**永远不可能失败**
 * （`clearStaleDisabled` 就是这么漏到线上的：`file:` 路径 10 轮只成 2 轮）。
 * 现在只认 `expectedEntryId`，别的 id 一律抛 —— 与真 loader 对未知 id 的行为一致。
 *
 * @param expectedEntryId 真 loader 里该条目的 id（`include:<patch 行的 id>`，**不等于包名**）
 */
function stubLoader(manager, packageName, expectedEntryId) {
  const entry = { options: { name: packageName }, fiber: undefined }
  manager.loader = () => ({
    resolve: (id) => {
      if (id !== expectedEntryId) throw new Error(`cannot resolve entry "${id}"`)
      return entry
    },
    entries: function* () { yield entry },
  })
}

/** 该包在 profile 的 node_modules 里是不是符号链接（= 本地目录安装形态）。 */
function isLink(profileDir, packageName) {
  try {
    return lstatSync(join(profileDir, 'node_modules', packageName)).isSymbolicLink()
  } catch {
    return false
  }
}

// ── D1 ────────────────────────────────────────────────────────────────────────
test('D1：`file:` 安装后包名**进** `dsh.profile.bundles`（装载通道只认它；修前恒不进）', async (t) => {
  const { home, profileDir } = makeHome(t)
  const src = join(home, 'src', 'hello-local')
  const name = makeLocalPlugin(src)
  const { manager, calls } = makeManager()

  assert.deepEqual(bundlesOf(profileDir), [TEMPLATE_BUNDLE], '前置：只有模板自带 bundle')
  const result = await manager.install(`file:${src}`)

  assert.equal(result.ok, true, `本地目录安装应成功：${result.log}`)
  assert.equal(result.restartRequired, true, '装完要向用户要一次重启（进组合发生在 boot）')
  // 判据本体：装载通道只认这个数组（见 plugin-manager.ts 的 unloadableBundleReason 注释）
  assert.ok(
    bundlesOf(profileDir).includes(name),
    `\`file:\` 装完包名必须在 dsh.profile.bundles 里，实际：${JSON.stringify(bundlesOf(profileDir))}`,
  )
  assert.ok(bundlesOf(profileDir).includes(TEMPLATE_BUNDLE), '模板自带 bundle 不许被动到')
  // 记账与链接仍在（D1 的修法只补注册，不许改别的）
  assert.match(readManifest(profileDir).dependencies[name] ?? '', /^link:/, 'dependencies 应记为 link:')
  assert.equal(isLink(profileDir, name), true, '包链接应存在')
  assert.deepEqual(calls, [], '本地目录支不该调用 pnpm（这正是它与 registry 支的区别）')
})

// ── D3 ────────────────────────────────────────────────────────────────────────
test('D3：kind=bundle 但**没有 dsh.bundle.patch** 的本地目录 ⇒ 拒装 + 链接被删', async (t) => {
  const { home, profileDir } = makeHome(t)
  const src = join(home, 'src', 'no-patch')
  const name = makeLocalPlugin(src, { patch: null, declarePatch: false })
  const { manager, calls } = makeManager()

  const result = await manager.install(`file:${src}`)

  assert.equal(result.ok, false, '声明 kind=bundle 却没有 patch 的本地目录必须拒装（修前会被判成功）')
  assert.equal(result.restartRequired, false, '拒装后不该让用户去重启')
  assert.match(result.log, /没有 dsh\.bundle\.patch/, '要说清判据是什么')
  assert.match(result.log, /已回滚本次安装/, '必须回滚，别把半装状态留在盘上')
  assert.match(result.log, /补 dsh\.bundle\.patch/, '修法提示沿用 rejectUnloadableBundle 那套措辞')
  // 回滚的机制判据：**删链接**（pnpm remove 删不掉它 —— 那就是 D2）
  assert.equal(isLink(profileDir, name), false, `拒装后链接必须不存在：${join(profileDir, 'node_modules', name)}`)
  assert.equal(readManifest(profileDir).dependencies[name], undefined, '拒装后 dependencies 不许留条目')
  assert.deepEqual(bundlesOf(profileDir), [TEMPLATE_BUNDLE], '拒装后 bundles 不许留条目')
  assert.deepEqual(calls, [], '回滚不许走 pnpm remove（它删不掉未登记的链接）')
  assert.equal(existsSync(join(src, 'package.json')), true, '回滚不许删用户/扩展包的源目录')
})

test('D3 补充：patch 里**没有 insert 行**的本地目录同样拒装（一套判据，不是只判一种）', async (t) => {
  const { home, profileDir } = makeHome(t)
  const src = join(home, 'src', 'ghost')
  const name = makeLocalPlugin(src, { patch: GHOST_PATCH })
  const { manager } = makeManager()

  const result = await manager.install(`file:${src}`)

  assert.equal(result.ok, false, '幽灵安装形态在本地目录路上同样必须被拒')
  assert.match(result.log, /进不了 composition/, '判据措辞与 registry 支同口径')
  assert.match(result.log, /- insert:/, '修法提示必须是「补 insert 行」')
  assert.equal(isLink(profileDir, name), false, '拒装后链接必须被删掉')
  assert.deepEqual(bundlesOf(profileDir), [TEMPLATE_BUNDLE])
})

// ── D2 ────────────────────────────────────────────────────────────────────────
test('D2：`file:` 装完 uninstall ⇒ 符号链接消失 + dependencies/bundles 都清 + 源目录完好', async (t) => {
  const { home, profileDir } = makeHome(t)
  const src = join(home, 'src', 'hello-local')
  const name = makeLocalPlugin(src)
  const { manager, calls } = makeManager()

  const installed = await manager.install(`file:${src}`)
  assert.equal(installed.ok, true, `前置：安装应成功：${installed.log}`)
  assert.equal(isLink(profileDir, name), true, '前置：链接应存在')

  // 真实 uninstall 只用到「按 entryId 解析出包名」这一步 loader 能力
  stubLoader(manager, name, 'include:hello-local')
  const result = await manager.uninstall(`include:hello-local`)

  assert.equal(result.ok, true, `卸载应成功：${result.log}`)
  assert.equal(
    isLink(profileDir, name),
    false,
    `卸载后符号链接必须消失（修前 pnpm remove 删不掉它）：${join(profileDir, 'node_modules', name)}`,
  )
  assert.equal(readManifest(profileDir).dependencies[name], undefined, '卸载后 dependencies 不许留条目')
  assert.deepEqual(bundlesOf(profileDir), [TEMPLATE_BUNDLE], '卸载后 bundles 必须回到只有模板 bundle')
  assert.deepEqual(calls, [], '链接形态的卸载不许走 pnpm remove（它删不掉这条链接）')
  // 源目录是用户/扩展包的资产：卸载只拆链接，绝不删它
  assert.equal(existsSync(join(src, 'package.json')), true, '源目录 package.json 必须完好')
  assert.equal(existsSync(join(src, 'cordis.patch.yml')), true, '源目录 patch 文件必须完好')
  assert.equal(existsSync(join(src, 'lib', 'index.js')), true, '源目录代码必须完好')
})

// ── 正对照 ────────────────────────────────────────────────────────────────────
test('正对照：合规本地目录 装 → bundles 有 + 链接在；卸 → 三者都清（install/uninstall 闭环）', async (t) => {
  const { home, profileDir } = makeHome(t)
  const src = join(home, 'src', 'hello-local')
  const name = makeLocalPlugin(src)
  const { manager, calls } = makeManager()

  const installed = await manager.install(`file:${src}`)
  assert.equal(installed.ok, true, `合规包必须装得上：${installed.log}`)
  assert.ok(bundlesOf(profileDir).includes(name), '合规包必须进 bundles')
  assert.equal(isLink(profileDir, name), true, '合规包必须有链接')
  assert.match(installed.log, /符号链接安装/, '日志要点明是符号链接安装（不是复制）')

  stubLoader(manager, name, 'include:hello-local')
  const removed = await manager.uninstall(`include:hello-local`)
  assert.equal(removed.ok, true, `卸载应成功：${removed.log}`)
  assert.equal(isLink(profileDir, name), false, '卸载后链接必须消失')
  assert.equal(readManifest(profileDir).dependencies[name], undefined, '卸载后 dependencies 必须清')
  assert.ok(!bundlesOf(profileDir).includes(name), '卸载后 bundles 必须清')
  assert.deepEqual(calls, [], '全程不该调用 pnpm')

  // 再装一次仍应成功（幂等：链接已删、记账已清，不残留任何半状态）
  const again = await manager.install(`file:${src}`)
  assert.equal(again.ok, true, `卸载后再装应成功：${again.log}`)
  assert.ok(bundlesOf(profileDir).includes(name), '二次安装同样要进 bundles')
})

test('口径：`file:` 支与 pnpm 支用**同一个** profile 目录来源（不硬编码 web）', () => {
  const source = readFileSync(new URL('../src/host/plugin-manager.ts', import.meta.url), 'utf8')
  // 单一来源：profileDir() 只允许有一处实现，且读 CORUM_DESKTOP_PROFILE
  const defs = source.match(/private profileDir\(\): string \{/g) ?? []
  assert.equal(defs.length, 1, 'profileDir() 只允许一处定义（第二份定义必然有一处写错 profile）')
  assert.match(
    source,
    /return join\(resolveDesktopHome\(\), PROFILES_DIR, process\.env\.CORUM_DESKTOP_PROFILE \?\? 'web'\)/,
    'profileDir() 必须读 CORUM_DESKTOP_PROFILE（硬编码 web 会在换 profile 时写错 manifest）',
  )
  // `file:` 分支必须走它，而不是自己拼一份
  const installBody = source.slice(source.indexOf("@Remote('install')"), source.indexOf("@Remote('uninstall')"))
  assert.match(installBody, /const dir = this\.profileDir\(\)/, '`file:` 支必须复用 profileDir()')
  assert.match(installBody, /this\.reconcilePlugins\(dir, beforeDeps\)/, '`file:` 支必须做 bundle 注册（D1）')
  // beforeDeps 必须在建链接之前抓（否则差分恒为空）
  const beforeAt = installBody.indexOf('const beforeDeps =')
  const linkAt = installBody.indexOf('linkInstallLocalPlugin(')
  assert.ok(beforeAt >= 0 && linkAt >= 0 && beforeAt < linkAt, 'beforeDeps 必须在链接之前抓')
})

// ── D4：「卸载后立刻重装」时清掉内存里的 disabled 标记 ─────────────────────────
//
// 2026-11-29 实测定位（证据 `docs/user-management/desktop/EVIDENCE/reinstall-client-half.md`）：
// `uninstall()` 会 `entry.update({ disabled: true })` 把 loader 条目打成停用，而 `install()`
// **从不把它清回来**。于是「卸载 → 立刻重装」时，chokidar 的 2s 稳定窗口把两次写盘合并成
// 一帧且内容逐字相同 ⇒ dsh-hmr 早退、不重组合 ⇒ 该行 `disabled` 恒 true
// ⇒ client 侧判据 `fiber !== undefined && !entry.disabled` 不满足 ⇒ **两半都不回来**，
// 而 install 仍返回 ok:true ⇒ 用户完全无感（实测间隔 300ms 时 13/13 卡死）。
//
// 修法 = 装完把那个内存标记清回（等同用户在插件中心「关掉再打开」）。

/**
 * 桩一个「被卸载打成 disabled」的 loader 条目，并记录 update 调用。
 *
 * **桩必须模拟真实 loader 的 id 口径**（2026-11-29 血的教训）：真实 entryId 是
 * `include:<patch 行的 id>`，而**行 id 与包名不保证相等**（`examples/hello-plugin` 的行 id 是
 * `hello-plugin`、包名是 `@corum-examples/hello-plugin`）。
 *
 * 第一版桩写的是 `resolve: () => entry`（**忽略传入的 id**），于是实现里拼错 id
 * （`include:<包名>`）在单测里**不可能失败** —— 真机上 `file:` 路径 10 轮只成 2 轮才暴露。
 * 现在 `resolve` 按真 id 校验、错误 id 直接抛，等价于真 loader。
 */
function stubDisabledEntry(manager, packageName, { rowId = packageName } = {}) {
  const updates = []
  const entry = {
    options: { name: packageName, id: rowId },
    fiber: undefined,
    disabled: true,
    update: async (patch) => { updates.push(patch) },
  }
  const realEntryId = `include:${rowId}`
  manager.loader = () => ({
    resolve: (id) => {
      if (id !== realEntryId) throw new Error(`cannot resolve entry "${id}"`)
      return entry
    },
    // 真实 loader 的 entries() 是 **Generator**
    entries: function* () { yield entry },
  })
  return { entry, updates }
}

test('D4：重装时把上一次卸载打上的 disabled 清回（不清则两半都不回来）', async (t) => {
  const { home, profileDir } = makeHome(t)
  const src = join(home, 'src', 'relink')
  const name = makeLocalPlugin(src)
  const { manager } = makeManager()
  const { updates } = stubDisabledEntry(manager, name)

  const result = await manager.install(`file:${src}`)

  assert.equal(result.ok, true, `安装应成功：${result.log}`)
  assert.deepEqual(
    updates,
    [{ disabled: null }],
    '装完必须把 loader 条目的 disabled 清回 null（与 setEnabled(true) 同形）',
  )
})

test('D4 正对照：条目本来就没被停用时**不动它**（别每次安装都发一次多余 update）', async (t) => {
  const { home } = makeHome(t)
  const src = join(home, 'src', 'fresh')
  const name = makeLocalPlugin(src)
  const { manager } = makeManager()
  const updates = []
  const entry = { options: { name }, fiber: undefined, disabled: false, update: async (p) => { updates.push(p) } }
  manager.loader = () => ({
    resolve: (id) => { if (id !== `include:${name}`) throw new Error(`cannot resolve entry "${id}"`); return entry },
    entries: function* () { yield entry },
  })

  const result = await manager.install(`file:${src}`)

  assert.equal(result.ok, true)
  assert.deepEqual(updates, [], '本来没停用 ⇒ 不该发 update')
})

test('D4 边界：首次安装（loader 里还没有该条目，resolve 抛）不该因此失败', async (t) => {
  const { home } = makeHome(t)
  const src = join(home, 'src', 'brandnew')
  makeLocalPlugin(src)
  const { manager } = makeManager()
  manager.loader = () => ({
    resolve: () => { throw new Error('cannot resolve entry') },
    entries: function* () {},
  })

  const result = await manager.install(`file:${src}`)

  assert.equal(result.ok, true, `首次安装不应因为「loader 里没有条目」而失败：${result.log}`)
})

test('D4b：**行 id ≠ 包名**时也要清回（真机形态；拼 `include:<包名>` 的实现在这条必红）', async (t) => {
  const { home } = makeHome(t)
  const src = join(home, 'src', 'short-row-id')
  const name = makeLocalPlugin(src)
  const { manager } = makeManager()
  // 真机常态：patch 行 id 是短名，包名带 scope（如 examples/hello-plugin 的 id: hello-plugin）
  const { updates } = stubDisabledEntry(manager, name, { rowId: 'short-row-id' })

  const result = await manager.install(`file:${src}`)

  assert.equal(result.ok, true, `安装应成功：${result.log}`)
  assert.deepEqual(
    updates,
    [{ disabled: null }],
    '必须按 entry.options.name 找条目；按包名拼 include: id 会 resolve 失败 ⇒ 静默等于没修',
  )
})
