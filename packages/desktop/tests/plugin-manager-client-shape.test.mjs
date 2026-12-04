/**
 * **缺陷 C（client 半形态）的安装期兜底：装了会砖掉整个应用的包必须被拒装。**
 *
 * ## 这一组测试挡的是什么
 *
 * client 半的产物必须是 `window.__ModuleLoader__.load({ id, factory })` 形态（门禁
 * `scripts/verify-plugin-spec.mjs` 的 `C.2-CLIENT-NOT-MODULE-LOADER`，权威）。写坏成裸 ESM
 * （顶层 `export`）时 renderer 直接 SyntaxError ⇒ 该 entry 永不 active ⇒ 官方
 * `boot-client.ts` 的 `assertEntriesActive` **全有或全无** ⇒ **整个主界面加载超时、应用
 * 打不开**（真机实测见 `docs/user-management/desktop/EVIDENCE/step7-11-install-uninstall-ui.md`）。
 *
 * `plugin-manager.ts` 的 `unhostableClientReason()` 是**已上架存量包 / 绕过门禁的安装源**的
 * 兜底。它没有任何功能测试覆盖：被删掉、被放到 `if (!result.ok)` 之前、或者
 * `rejectUnloadableBundle()` 里被 `unloadableBundleReason()` 的早退吞掉（缺陷 B 命中后直接
 * `return`），**功能测试仍全绿**（用户只是「装了个包，应用下次起不来」）。所以这里把
 * 「判据 + 拒装 + 回滚形状」钉成机器判据。
 *
 * ## 为什么直接 new 服务 + 桩掉 runPnpm（不起真 pnpm）
 *
 * 判据面是「`createRequire` 解析刚装包的 manifest + 读产物文本」，与真实 pnpm 无关；
 * 真装一次包需要网络与自建源。所以 `runPnpm` 换成记录命令序列的桩（与缺陷 B 的现场夹具
 * `docs/user-management/desktop/EVIDENCE/step11-defect-b.md` §5 同一手法，区别是这里
 * **进仓并常跑**），真判据走真实 `createRequire`（不是 mock）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { PROFILES_DIR } from '@deepseek-ai/dsh-app-boot'
import { CorumPluginManager } from '../lib/types/host/plugin-manager.js'

/** 宿主可装载的 client 产物（`corum-ui-account/lib/client.js` 的最小形态）。 */
const LOADER_CLIENT = 'window.__ModuleLoader__.load({\n\tid: "@acme/x",\n\tfactory: (require) => {}\n})\n'

/** 真机夹具的形态：裸 ESM，全文只有一句 `export function apply() {}`。 */
const BARE_ESM_CLIENT = 'export function apply() {}\n'

/** 仓内的真实形态：inline-css 前缀（IIFE）在前、loader 调用在后（34 个 K2 包都这样）。 */
const INLINE_CSS_PREFIXED_CLIENT =
  ";(function(){if(typeof document!=='undefined'){var s=document.createElement('style');document.head.appendChild(s)}})();\n"
  + LOADER_CLIENT

/** 一个临时 CORUM_HOME + `profiles/web`，并把它指给本进程（`adoptLegacyHomesIfNeeded` 因此早退）。 */
function makeHome(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'corum-client-shape-')))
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
 * 在 profile 的 node_modules 里造一个「已装好」的包。
 *
 * @param {string} profileDir profile 目录
 * @param {string} name 包名（可带 scope）
 * @param {object} [options]
 * @param {string|null} [options.client] `lib/client.js` 的内容；`null`/缺省 = 产物不在包里
 * @param {boolean} [options.dshClient] 是否声明 `dsh.client`（= 有 client 半）
 * @param {string} [options.exportsClient] `exports["./client"]` 的目标；`null` = 不导出
 */
function installFake(profileDir, name, { client, dshClient = true, exportsClient = './lib/client.js' } = {}) {
  const dir = join(profileDir, 'node_modules', ...name.split('/'))
  mkdirSync(join(dir, 'lib'), { recursive: true })
  writeFileSync(
    join(dir, 'package.json'),
    `${JSON.stringify({
      name,
      version: '1.0.0',
      type: 'module',
      exports: {
        '.': './lib/index.js',
        ...(exportsClient === null ? {} : { './client': exportsClient }),
        './package.json': './package.json',
      },
      dsh: dshClient ? { client: { platform: 'web' } } : { bundle: { patch: 'cordis.patch.yml' } },
      corum: { plugin: { api: 1, host: '>=0.6.0 <0.9.0', kind: 'builtin' } },
    }, null, 2)}\n`,
  )
  writeFileSync(join(dir, 'lib', 'index.js'), 'export const apply = () => {}\n')
  if (typeof client === 'string') writeFileSync(join(dir, 'lib', 'client.js'), client)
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

test('缺陷 C①：裸 ESM 的 client 半 ⇒ 判据命中，措辞点明「装上会导致应用无法启动」', async (t) => {
  const { profileDir } = makeHome(t)
  installFake(profileDir, '@acme/bare-esm', { client: BARE_ESM_CLIENT })
  const { manager } = makeManager()

  const reason = manager.unhostableClientReason('@acme/bare-esm', profileDir)
  assert.equal(typeof reason, 'string', '裸 ESM 的 client 产物必须被判据拦下')
  assert.match(reason, /client 半不是宿主可加载的形态/, '要说清是哪一半、为什么')
  assert.match(reason, /__ModuleLoader__\.load\(\{ id, factory \}\)/, '要点名正确形态（作者据此改）')
  assert.match(reason, /装上会导致应用无法启动/, '要说清后果 —— 这不是「样式丢了」级别的错')
})

test('缺陷 C②：判据是「有没有 loader 调用」，不是「有没有 __ModuleLoader__ 字样」', async (t) => {
  const { profileDir } = makeHome(t)
  // 只赋值了全局、从没调用 load()：装载器拿不到模块 ⇒ 与裸 ESM 同样的砖机结果。
  installFake(profileDir, '@acme/stub-only', {
    client: 'window.__ModuleLoader__ = { load: () => {} }\nexport const x = 1\n',
  })
  const { manager } = makeManager()
  assert.equal(
    typeof manager.unhostableClientReason('@acme/stub-only', profileDir),
    'string',
    '只有全局赋值、没有 load() 调用 ⇒ 仍是不可装载形态',
  )
})

test('缺陷 C③：正对照 —— 正确形态 / 无 client 半 / 产物不在包里 / 未安装 都不误拒', async (t) => {
  const { profileDir } = makeHome(t)
  installFake(profileDir, '@acme/loader-form', { client: LOADER_CLIENT })
  installFake(profileDir, '@acme/inline-css-prefixed', { client: INLINE_CSS_PREFIXED_CLIENT })
  installFake(profileDir, '@acme/host-only', { dshClient: false })
  installFake(profileDir, '@acme/unbuilt', { client: null })
  const { manager } = makeManager()

  // 仓内的闭包产物多数以 inline-css 的 IIFE 前缀开头 —— 「以…开头」的判据会把这些全判死。
  for (const name of ['@acme/loader-form', '@acme/inline-css-prefixed', '@acme/host-only', '@acme/unbuilt']) {
    assert.equal(
      manager.unhostableClientReason(name, profileDir),
      undefined,
      `${name} 不该被这条判据拦下（会误杀正确形态）`,
    )
  }
  // 没装上（解析不到 manifest）时什么都不判 —— 与缺陷 B 同口径，别把「没装」判成「装坏了」。
  assert.equal(manager.unhostableClientReason('@acme/not-installed', profileDir), undefined)
})

test('缺陷 C④：install 拒装 + best-effort 回滚，且不复用缺陷 B 的修法提示', async (t) => {
  const { profileDir } = makeHome(t)
  installFake(profileDir, '@acme/bare-esm', { client: BARE_ESM_CLIENT })
  const { manager, calls } = makeManager()

  const result = await manager.install('@acme/bare-esm@1.0.0')
  assert.equal(result.ok, false, '砖机形态必须拒装')
  assert.equal(result.restartRequired, false, '拒装后不该让用户去重启')
  assert.match(result.log, /装上会导致应用无法启动/)
  assert.match(result.log, /已回滚本次安装/, 'install 必须回滚（别把半装状态留在盘上）')
  assert.ok(
    !/dsh\.bundle\.patch/.test(result.log),
    `命中缺陷 C 时不许给缺陷 B 的修法提示（改的是完全不同的东西）：${result.log}`,
  )
  // 回滚命令 = remove 这个包名（不带版本）。
  assert.deepEqual(calls.at(-1), ['remove', '@acme/bare-esm'], `回滚命令序列不对：${JSON.stringify(calls)}`)
  assert.equal(calls[0][0], 'add', '必须先真的 add 过（判据判的是装好之后的盘上形态）')
})

test('缺陷 C⑤：update 同判但不回滚（更新前那个版本是用户已在用的）', async (t) => {
  const { profileDir } = makeHome(t)
  installFake(profileDir, '@acme/bare-esm', { client: BARE_ESM_CLIENT })
  const { manager, calls } = makeManager()

  const result = await manager.update('@acme/bare-esm@1.0.0')
  assert.equal(result.ok, false, 'update 成砖机形态同样要判失败')
  assert.match(result.log, /client 半不是宿主可加载的形态/)
  assert.deepEqual(calls.map((args) => args[0]), ['update'], `update 不得触发 remove：${JSON.stringify(calls)}`)
})

test('缺陷 C⑥：宿主侧判据与门禁同源（门禁脚本里那条规则名与形态判据都还在）', () => {
  // 两份实现（门禁 + `.ts` 安装兜底）必须同时改：这里钉住门禁那侧的规则名与判据，
  // 任一侧被单独改动时至少有一条测试红。门禁的实现主体在
  // `@corum/plugin-spec-verifier`（`scripts/verify-plugin-spec.mjs` 只是薄兼容转发）。
  const gate = readFileSync(
    new URL('../../../packages/sdk/corum-plugin-spec-verifier/index.mjs', import.meta.url),
    'utf8',
  )
  assert.match(gate, /C\.2-CLIENT-NOT-MODULE-LOADER/, '门禁规则名不得漂移')
  assert.match(gate, /window\\s\*\\\.\\s\*__ModuleLoader__\\s\*\\\.\\s\*load\\s\*\\\(/, '门禁的形态判据不得漂移')
  // 两者都必须是「包含该调用」而不是「以它开头」（inline-css 前缀会把它推到文件中部）。
  assert.ok(
    !/startsWith\('window\.__ModuleLoader__/.test(gate),
    '门禁不得改用 startsWith（仓内 K2 包的产物多为 IIFE 前缀开头）',
  )
  assert.ok(existsSync(new URL('../lib/types/host/plugin-manager.js', import.meta.url)), '要跑在构建产物上')
})
