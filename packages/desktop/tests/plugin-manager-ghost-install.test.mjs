/**
 * **幽灵安装（patch 里没有 `insert:` 行）的安装期兜底：装了也永远加载不到、卸不掉的包
 * 必须被拒装。**
 *
 * ## 这一组测试挡的是什么
 *
 * 宿主的 patch 语义（官方 `applyEntryPatches`）只有两种行：`insert:`（新增组件树行）与
 * id 定向覆盖（`id` + `disabled`/`config`/`name`，**只改已存在**的行，匹配不到即丢弃）。
 * 于是「patch 里只有 `- id: X / disabled: false`」的第三方 bundle：
 *
 * ```
 * 装得上（进 dependencies + dsh.profile.bundles）
 *   → 组合里多不出一行（__DSH_BOOT__.entries 78 → 78，staging 实测）
 *   → 「已装」页读 loader 条目 ⇒ 查无此包、没有「卸载」按钮
 *   → 用户既不能用、也卸不掉
 * ```
 *
 * 同形态还带**越权面**：id 定向覆盖行是有效的，第三方包可以写
 * `- id: <宿主行 id> / disabled: true` 直接关掉宿主功能（隔离实例实测：禁 `corum-ui-account`
 * 后 entries 78 → 77、IDE 壳 17 个组件 pending、主界面 `Failed to load plugins`）。
 * 证据：`docs/user-management/server/EVIDENCE/bundle-patch-privilege.md`。
 *
 * 权威拦截在门禁（`scripts/verify-plugin-spec.mjs` 的 `C.1-BUNDLE-PATCH-NO-INSERT` +
 * `C.1-BUNDLE-PATCH-OVERRIDE-DENIED`）；`plugin-manager.ts` 的
 * `patchWithoutInsertReason()` 是**已上架存量包 / 绕过门禁的安装源**的兜底。
 *
 * ## 为什么直接 new 服务 + 桩掉 runPnpm（不起真 pnpm）
 *
 * 判据面是「`createRequire` 解析刚装包的 manifest + 用 `loadOverlayPatches()` 读 patch」，
 * 与真实 pnpm 无关（与 `plugin-manager-client-shape.test.mjs` 同一手法）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { PROFILES_DIR } from '@deepseek-ai/dsh-app-boot'
import { CorumPluginManager } from '../lib/types/host/plugin-manager.js'

/** 合规 patch：一条不带 id 的 `insert:` 行（追加到组件树根）。 */
const INSERT_PATCH = "- insert:\n    - id: my-plugin\n      name: '@acme/ghost'\n"

/** staging 实测的幽灵安装形态：只有 id 定向覆盖行。 */
const GHOST_PATCH = '- id: acme-ghost\n  disabled: false\n'

/** 越权形态：id 定向覆盖到**宿主**的行（这条本身也说明为什么第三方只许 insert）。 */
const PRIVILEGE_PATCH = "- insert:\n    - id: my-plugin\n      name: '@acme/ghost'\n- id: corum-ui-account\n  disabled: true\n"

/** 一个临时 CORUM_HOME + `profiles/web`，并把它指给本进程。 */
function makeHome(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'corum-ghost-install-')))
  const profileDir = join(home, PROFILES_DIR, 'web')
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(
    join(profileDir, 'package.json'),
    `${JSON.stringify({ name: 'corum-profile-web', version: '0.0.0', dependencies: {} }, null, 2)}\n`,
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
 * 在 profile 的 node_modules 里造一个「已装好」的 bundle 包。
 *
 * @param {string} profileDir profile 目录
 * @param {string} name 包名
 * @param {object} [options]
 * @param {string|null} [options.patch] patch 文件内容；`null` = 不造 patch 文件
 * @param {string} [options.kind] `corum.plugin.kind`
 * @param {string} [options.patchName] `dsh.bundle.patch` 的文件名
 */
function installFake(profileDir, name, { patch = INSERT_PATCH, kind = 'bundle', patchName = 'cordis.patch.yml' } = {}) {
  const dir = join(profileDir, 'node_modules', ...name.split('/'))
  mkdirSync(join(dir, 'lib'), { recursive: true })
  writeFileSync(
    join(dir, 'package.json'),
    `${JSON.stringify({
      name,
      version: '1.0.0',
      type: 'module',
      exports: { '.': './lib/index.js', './package.json': './package.json' },
      dsh: { bundle: { patch: patchName } },
      corum: { plugin: { api: 1, host: '>=0.6.0 <0.9.0', kind } },
    }, null, 2)}\n`,
  )
  writeFileSync(join(dir, 'lib', 'index.js'), 'export const apply = () => {}\n')
  if (patch !== null) writeFileSync(join(dir, patchName), patch)
  return dir
}

/** 服务实例 + `runPnpm` 桩（记录命令序列，永不真跑 pnpm）。 */
function makeManager() {
  const calls = []
  const manager = new CorumPluginManager(new Context())
  manager.runPnpm = async (args) => {
    calls.push(args)
    return { ok: true, restartRequired: true }
  }
  return { manager, calls }
}

test('幽灵安装①：patch 只有 id 定向覆盖行 ⇒ 判据命中，措辞点明「永远加载不到、卸不掉」', async (t) => {
  const { profileDir } = makeHome(t)
  installFake(profileDir, '@acme/ghost', { patch: GHOST_PATCH })
  const { manager } = makeManager()

  const reason = manager.patchWithoutInsertReason('@acme/ghost', profileDir)
  assert.equal(typeof reason, 'string', '没有 insert 的 patch 必须被判据拦下')
  assert.match(reason, /没有任何 insert 行/, '要说清判据是什么')
  // 覆盖行-only 的包现在先命中越权判据；后果要说清（不是「样式丢了」级别）
  assert.match(reason, /进不了 composition/, '要说清后果（不是「样式丢了」级别）')
  assert.match(reason, /装不上、卸不掉/, '要点名用户侧症状：装不上也卸不掉')
})

test('幽灵安装②：`insert: []` 同样命中（空 insert 一行也进不了组件树）', async (t) => {
  const { profileDir } = makeHome(t)
  installFake(profileDir, '@acme/empty-insert', { patch: '- insert: []\n' })
  const { manager } = makeManager()
  assert.equal(typeof manager.patchWithoutInsertReason('@acme/empty-insert', profileDir), 'string')
})

test('幽灵安装③：正对照 —— 块式 insert / 流式 insert / 多 patch 文件其一有 insert 都不误拒', async (t) => {
  const { profileDir } = makeHome(t)
  installFake(profileDir, '@acme/block-insert', { patch: INSERT_PATCH })
  installFake(profileDir, '@acme/flow-insert', {
    patch: "- insert: [{ id: my-plugin, name: '@acme/flow-insert' }]\n",
  })
  // 两个 patch 文件都只放 insert（覆盖行属越权，已不能当「正对照」用）
  installFake(profileDir, '@acme/multi-patch', {
    patch: "- insert:\n    - id: extra-row\n      name: '@acme/multi-patch'\n",
    patchName: 'extra.patch.yml',
  })
  // 第二个文件带 insert ⇒ 合计有 insert（与门禁「逐文件累加」同口径）
  const multiDir = join(profileDir, 'node_modules', '@acme', 'multi-patch')
  writeFileSync(join(multiDir, 'cordis.patch.yml'), INSERT_PATCH)
  writeFileSync(
    join(multiDir, 'package.json'),
    `${JSON.stringify({
      name: '@acme/multi-patch',
      version: '1.0.0',
      type: 'module',
      dsh: { bundle: { patch: ['cordis.patch.yml', 'extra.patch.yml'] } },
      corum: { plugin: { api: 1, host: '>=0.6.0 <0.9.0', kind: 'bundle' } },
    }, null, 2)}\n`,
  )
  const { manager } = makeManager()
  for (const name of ['@acme/block-insert', '@acme/flow-insert', '@acme/multi-patch']) {
    assert.equal(manager.patchWithoutInsertReason(name, profileDir), undefined, `${name} 不该被误拒`)
  }
})

test('幽灵安装④：kind=builtin / patch 解析失败 / 没装 都不判（别把别的错判成「没有 insert」）', async (t) => {
  const { profileDir } = makeHome(t)
  installFake(profileDir, '@acme/builtin', { patch: GHOST_PATCH, kind: 'builtin' })
  installFake(profileDir, '@acme/broken-patch', { patch: 'just a scalar\n' })
  const { manager } = makeManager()
  // kind=builtin：由宿主 patch 挂载，不在 bundle 判据面内
  assert.equal(manager.patchWithoutInsertReason('@acme/builtin', profileDir), undefined)
  // 解析失败是 bad-patch（预检会记 skipped[]），这里不能给错原因
  assert.equal(manager.patchWithoutInsertReason('@acme/broken-patch', profileDir), undefined)
  // 没装上（解析不到 manifest）⇒ 与缺陷 B/C 同口径：不判
  assert.equal(manager.patchWithoutInsertReason('@acme/not-installed', profileDir), undefined)
  // patch 文件不在包里 ⇒ 那是缺陷 B 的判据面（不许在这里报成「没有 insert」）
  installFake(profileDir, '@acme/no-patch-file', { patch: null })
  assert.equal(manager.patchWithoutInsertReason('@acme/no-patch-file', profileDir), undefined)
})

test('幽灵安装⑤：install 拒装 + best-effort 回滚，且给的是「补 insert 行」的修法提示', async (t) => {
  const { profileDir } = makeHome(t)
  installFake(profileDir, '@acme/ghost', { patch: GHOST_PATCH })
  const { manager, calls } = makeManager()

  const result = await manager.install('@acme/ghost@1.0.0')
  assert.equal(result.ok, false, '幽灵安装形态必须拒装')
  assert.equal(result.restartRequired, false, '拒装后不该让用户去重启')
  assert.match(result.log, /进不了 composition/)
  assert.match(result.log, /已回滚本次安装/, 'install 必须回滚（别把半装状态留在盘上）')
  assert.match(result.log, /- insert:/, '修法提示必须是「补 insert 行」（作者据此改）')
  // 不许复用缺陷 B / 缺陷 C 的修法提示（三条判据要改的是完全不同的东西）
  assert.ok(!/dsh\.bundle\.patch/.test(result.log), `不许给缺陷 B 的提示：${result.log}`)
  assert.ok(!/__ModuleLoader__/.test(result.log), `不许给缺陷 C 的提示：${result.log}`)
  // 回滚命令 = remove 这个包名（不带版本）；必须先真的 add 过。
  assert.deepEqual(calls.at(-1), ['remove', '@acme/ghost'], `回滚命令序列不对：${JSON.stringify(calls)}`)
  assert.equal(calls[0][0], 'add', '必须先真的 add 过（判据判的是装好之后的盘上形态）')
})

test('幽灵安装⑥：越权形态（id 定向覆盖到宿主行）**安装期也拒**（不再只靠门禁）', async (t) => {
  const { profileDir } = makeHome(t)
  installFake(profileDir, '@acme/privilege', { patch: PRIVILEGE_PATCH })
  const { manager } = makeManager()
  // 为什么安装期也要拦：composition 顺序是
  //   [bundlePatches, profile.patches, homePatches, overlayRows, …]
  // 第三方安装的 bundle 追加在 bundles[] 末尾 ⇒ 它的 patch 是 bundle 层里最后应用的一份，
  // **高于**宿主行定义。2026-11-28 实机坐实：一条 `- id: corum-ui-account, disabled: true`
  // 就让 entries 78→77、17 个壳层组件 pending、主界面「Failed to load plugins」。
  // 门禁只拦新上传；存量包 / 直接安装仍会进来 ⇒ 安装器必须独立拒（纵深防御）。
  const reason = manager.patchWithoutInsertReason('@acme/privilege', profileDir)
  assert.ok(reason !== undefined, '带 id 定向覆盖行的第三方包必须被拒装')
  assert.match(reason, /覆盖行/, '措辞要点明「覆盖行」而不是「没有 insert」')
  assert.match(reason, /Failed to load plugins|高于/, '要说明后果（越权改宿主行）')
})

test('幽灵安装⑥b：正对照 —— 纯 insert 与 @corum/@deepseek-ai 的覆盖行不误拒', async (t) => {
  const { profileDir } = makeHome(t)
  // 纯 insert：正常第三方包，必须放行
  installFake(profileDir, '@acme/plain', { patch: INSERT_PATCH })
  // @corum/* 与 @deepseek-ai/* 不走这条判据（它们由 cordis.patch.yml 挂载，覆盖行是正当用法）
  installFake(profileDir, '@corum/framework-thing', { patch: PRIVILEGE_PATCH })
  const { manager } = makeManager()
  assert.equal(manager.patchWithoutInsertReason('@acme/plain', profileDir), undefined, '纯 insert 不得误拒')
  assert.equal(
    manager.patchWithoutInsertReason('@corum/framework-thing', profileDir),
    undefined,
    '@corum/* 不是第三方，覆盖行判据不适用于它',
  )
})

test('幽灵安装⑦：宿主侧判据与门禁同源（门禁里的两条规则名与形态判据都还在）', () => {
  // 两份实现（门禁 + `.ts` 安装兜底）必须同时改：任一侧被单独改动时至少有一条测试红。
  // 门禁的实现主体在 `@corum/plugin-spec-verifier`（`scripts/verify-plugin-spec.mjs` 只是
  // 薄兼容转发，判据不在那里），所以这里钉的是**包里的实现**。
  const gate = readFileSync(
    new URL('../../../packages/sdk/corum-plugin-spec-verifier/index.mjs', import.meta.url),
    'utf8',
  )
  assert.match(gate, /C\.1-BUNDLE-PATCH-NO-INSERT/, '门禁规则名不得漂移')
  assert.match(gate, /C\.1-BUNDLE-PATCH-OVERRIDE-DENIED/, '第三方越权判据的规则名不得漂移')
  assert.match(gate, /export function bundlePatchShape/, '门禁的行形态判据不得漂移')
})
