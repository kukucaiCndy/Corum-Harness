/**
 * verify-plugin-spec.spec.mjs —— `scripts/verify-plugin-spec.mjs` 的自动化测试
 * （用户管理系统 Step 0 · SP-2）。
 *
 * 覆盖：
 *   1. **import 无副作用**：被 import 时零输出、退出码不变、不扫盘
 *   2. `verifyPackage(dir, opts)` 是**纯函数式**的：只读 manifest + 产物存在性，
 *      **不执行被验包代码**；`errors`/`warns` 是每次调用的局部状态
 *   3. `repo` / `third-party` 两档差异：包名、版本线、发布字段（private / publishConfig /
 *      registry）只在 repo 档判；包结构 / exports / 构建产物 / 兼容声明两档都判
 *   4. `SEC-9-LIFECYCLE`：preinstall / install / postinstall / prepare **各一种**都判 error，两档同开
 *   5. 兼容声明 `corum.plugin`（缺声明 / api 必须整数 / host 必须合法 semver range /
 *      **host 必须覆盖当前宿主版本**（`C.1-HOST-UNSATISFIED`，含「宿主版本未知 ⇒ 跳过」的
 *      降级路径）/ kind）
 *   6. `D.5-VERSION-METADATA`：禁 prerelease / build metadata
 *   7. CLI：`--json` 的键与形状、`--dir` / `--profile`、参数错误 exit 2、
 *      仓内 repo 档基线（0 error；warn 只剩「产物未构建」这一档）
 *   8. review 点名的 7 条判据逐条实证（`B.7-NO-BUILD` / `B.7-NO-INLINE-CSS` /
 *      `B.4-EXPORTS-DOT` / `B.4-EXPORTS-DOT-TARGET` / `B.1-CLIENT-ORPHAN` /
 *      `A.3-NO-FILES` / `A.3-PUBLISH-REGISTRY`），每条都带正对照（合法形态不命中）
 *
 * 全部夹具用 `mkdtemp` 合成（路径一律 `join`，Windows 同样成立），跑完即删；
 * 不依赖本仓 `node_modules`（不 import 任何 workspace 包、不跑 pnpm）。
 *
 * 运行：`node --test scripts/lib/verify-plugin-spec.spec.mjs`
 *      （或仓库级 `node scripts/run-script-tests.mjs`）
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { satisfies } from 'semver'

import {
  LIFECYCLE_SCRIPTS,
  PROFILES,
  SUBPATH_DICTIONARY,
  hostVersion,
  parseArgs,
  summarize,
  verifyPackage,
} from '../../scripts/verify-plugin-spec.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
const SCRIPT = join(ROOT, 'scripts', 'verify-plugin-spec.mjs')
const PLUGIN_ROOT = join(ROOT, 'packages', 'plugins')

/** 建过的夹具目录，测试结束统一清掉（Windows 上也能删：没开句柄）。 */
const created = []
after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

/**
 * 一个「基线就合法」的第三方包 manifest：任何一条判据都不该命中。
 * （`@acme/*` 的包名在 repo 档必然判 B.2-*，这是**故意**的：仓内约定不认识外部包名。）
 *
 * `host` 写成**开放上界** `>=0.6.0` 也是**故意**的：`C.1-HOST-UNSATISFIED` 判的是「是否覆盖
 * 当前宿主版本」，写死一个上界会让整套夹具在宿主升 0.x 大版本时集体变红（那是夹具腐化，不是
 * 真回归）。「不覆盖当前宿主 ⇒ error」「宿主版本读不到 ⇒ 跳过」由 5b 的两条专项用例显式
 * 传 `opts.hostVersion` 覆盖，判据本身不会因为夹具而失去验证。
 */
function baselineManifest(overrides = {}) {
  return {
    name: '@acme/hello-plugin',
    version: '1.4.0',
    description: '测试夹具：合法的第三方插件 manifest',
    type: 'module',
    exports: {
      '.': { types: './lib/types/index.d.ts', default: './lib/index.js' },
      './client': { types: './lib/types/client/index.d.ts', default: './lib/client.js' },
      './package.json': './package.json',
    },
    dsh: { client: { platform: 'web' }, bundle: { patch: 'cordis.patch.yml' } },
    corum: { plugin: { api: 1, host: '>=0.6.0', kind: 'bundle' } },
    files: ['lib', 'cordis.patch.yml'],
    scripts: { build: 'tsc -b && tsdown && corum-inline-css', typecheck: 'tsc -b --pretty false' },
    ...overrides,
  }
}

/**
 * 仓内档「也是干净的」manifest：包名 = `@corum/<目录名>`（默认目录 `corum-fixture`）、
 * 版本跟随根 package.json、`publishConfig` 齐备、`kind: builtin`（§A.4）。
 * 用来证明 repo 档判据**没有**被这次改动放宽。
 */
function repoSafeManifest(overrides = {}) {
  return {
    ...baselineManifest(),
    name: '@corum/corum-fixture',
    version: JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version,
    publishConfig: { access: 'public', registry: 'https://registry.npmjs.org' },
    corum: { plugin: { api: 1, host: '>=0.6.0', kind: 'builtin' } },
    ...overrides,
  }
}

/**
 * 合成一个包目录（目录名默认 `corum-fixture`，repo 档需要它等于包名后缀）。
 * `artifacts: false` 时**不**造 `lib/`（模拟未构建的树 / 缺产物的 tarball）。
 * `files` = 额外要造的相对路径（如 `src/style.css`，用来触发 CSS 内联判据）。
 * `bundlePatchFile` = 是否按 manifest 的 `dsh.bundle.patch` 造出 patch 文件（默认造）。
 * 一个**合规的**第三方 bundle 包本就该带着它的 patch（`C.1-BUNDLE-PATCH-MISSING` 判据），
 * 所以默认形态是「声明了就有文件」；要造「忘了把 patch 打进 files」的形态传 `false`。
 * `patchContent` = 那个 patch 文件的**内容**（默认造**合规形态**：一条不带 id 的 `insert:` 行
 * ——`C.1-BUNDLE-PATCH-NO-INSERT` 判据要求至少有它；要造幽灵安装 / 越权形态就显式传）。
 * `clientSource` = `lib/client.js` 的内容（默认造**正确形态**：`window.__ModuleLoader__.load(...)`，
 * 否则每个夹具都会命中 `C.2-CLIENT-NOT-MODULE-LOADER`）；传 `null` = 不造这个产物
 * （模拟「还没构建」/ `files` 里没带 lib）。
 * 返回目录的绝对路径（调用方一律用 join 拼，跨平台）。
 */
function makePackage(
  manifest,
  { artifacts = true, dirName = 'corum-fixture', files = [], bundlePatchFile = true, clientSource, patchContent } = {},
) {
  const parent = mkdtempSync(join(tmpdir(), 'corum-spec-'))
  created.push(parent)
  const dir = join(parent, dirName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  const rawPatch = manifest?.dsh?.bundle?.patch
  const declaredPatches = (typeof rawPatch === 'string'
    ? [rawPatch]
    : Array.isArray(rawPatch) ? rawPatch.filter(entry => typeof entry === 'string') : [])
    .filter(entry => entry !== '')
  // 合规 patch 的默认形态：一条**不带 id** 的 `insert:` 行（追加到组件树根，不需要知道
  // 宿主任何 row id）。`C.1-BUNDLE-PATCH-NO-INSERT` 判据要求至少有这一行。
  const defaultPatch = "- insert:\n    - id: fixture\n      name: '@acme/hello-plugin'\n"
  const extra = [...files, ...(bundlePatchFile ? declaredPatches : [])]
  for (const rel of extra) {
    const abs = join(dir, rel)
    mkdirSync(dirname(abs), { recursive: true })
    const isDeclaredPatch = declaredPatches.includes(rel)
    writeFileSync(abs, isDeclaredPatch ? (patchContent ?? defaultPatch) : '/* 夹具附加文件 */\n')
  }
  if (artifacts) {
    const client = clientSource === undefined
      ? `window.__ModuleLoader__.load({\n\tid: ${JSON.stringify(manifest.name ?? '@acme/fixture')},\n\tfactory: (require) => {}\n})\n`
      : clientSource
    const produced = { 'lib/index.js': '// 夹具产物\n' }
    if (client !== null) produced['lib/client.js'] = client
    for (const rel of [
      ...Object.keys(produced),
      'lib/types/index.d.ts',
      'lib/types/client/index.d.ts',
    ]) {
      const abs = join(dir, rel)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, produced[rel] ?? '// 夹具产物\n')
    }
  }
  return dir
}

/** 某次结果里的规则集合（只看一个 level）。 */
const rulesOf = (result, level = 'error') =>
  [...new Set(result[level === 'error' ? 'errors' : 'warns'].map(entry => entry.rule))].sort()

/** 跑 CLI（子进程，真退出码，不污染当前进程）。 */
function runCli(args, opts = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: opts.cwd ?? ROOT,
    encoding: 'utf8',
    // --json 的调用方经常直接 JSON.parse(stdout)，所以 stdout 必须干净
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

/** 解析 `--json` 输出（键形状也在此断言，避免「静默改报告格式」）。 */
function runJson(args = []) {
  const proc = runCli([...args, '--json'])
  assert.equal(proc.status, 0, `--json 应以 0 退出；stderr=${proc.stderr}`)
  const parsed = JSON.parse(proc.stdout)
  assert.deepEqual(Object.keys(parsed), ['errors', 'warns', 'summary', 'strict'])
  return parsed
}

// ── 1. import 无副作用 ───────────────────────────────────────────────────
test('import 本模块：零输出、零副作用、退出码 0', () => {
  const proc = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(SCRIPT).href)})`],
    { cwd: ROOT, encoding: 'utf8' },
  )
  assert.equal(proc.status, 0, `import 应为 0 退出；stderr=${proc.stderr}`)
  assert.equal(proc.stdout, '', 'import 不该打印任何报告（报告只属于 CLI）')
  assert.equal(proc.stderr, '', 'import 不该写 stderr')
})

test('经符号链接直接执行同样生效（门禁不许因为链接而静默不跑）', { skip: process.platform === 'win32' }, () => {
  const fixture = makePackage(baselineManifest())
  const linkDir = mkdtempSync(join(tmpdir(), 'corum-spec-link-'))
  created.push(linkDir)
  const link = join(linkDir, 'verify-plugin-spec.mjs')
  symlinkSync(SCRIPT, link)
  const proc = spawnSync(process.execPath, [link, '--profile=third-party', `--dir=${fixture}`], { encoding: 'utf8' })
  assert.equal(proc.status, 0, proc.stderr)
  assert.match(proc.stdout, /profile=third-party/, '符号链接路径下也必须打印报告（argv[1] ≠ import.meta.url 的字面比较会静默变哑巴）')
})

test('库里导出的规则表与 API 都在（CLI 与测试共用同一份）', () => {
  assert.deepEqual(PROFILES, ['repo', 'third-party'])
  assert.deepEqual(LIFECYCLE_SCRIPTS, ['preinstall', 'install', 'postinstall', 'prepare'])
  for (const subpath of ['.', './client', './package.json']) {
    assert.equal(typeof SUBPATH_DICTIONARY[subpath], 'string')
  }
  assert.equal(typeof verifyPackage, 'function')
})

// ── 2. 基线：合法第三方包两档都干净 ──────────────────────────────────────
test('基线夹具：两档都是 0 error 0 warn（repo 档用仓内形态夹具）', () => {
  const thirdParty = verifyPackage(makePackage(baselineManifest()), { profile: 'third-party' })
  assert.deepEqual(thirdParty.errors, [], 'third-party 档不该有 error')
  assert.deepEqual(thirdParty.warns, [], 'third-party 档不该有 warn')
  assert.equal(thirdParty.kind, 'K2')

  const repo = verifyPackage(makePackage(repoSafeManifest()), { profile: 'repo' })
  assert.deepEqual(repo.errors, [], `repo 档不该有 error：${JSON.stringify(repo.errors)}`)
  assert.deepEqual(repo.warns, [], `repo 档不该有 warn：${JSON.stringify(repo.warns)}`)
  assert.equal(repo.kind, 'K2')
})

test('不执行被验包的代码：产物里的顶层副作用没被跑过', () => {
  const dir = makePackage(baselineManifest())
  const marker = join(dir, 'EXECUTED-BY-VERIFIER')
  writeFileSync(join(dir, 'lib', 'index.js'), `// 若被 require/import 会写下 marker\n`)
  const result = verifyPackage(dir, { profile: 'third-party' })
  assert.deepEqual(result.errors, [])
  assert.equal(existsSync(marker), false, 'verifyPackage 不许执行被验包')
})

test('errors / warns 是调用局部状态：连续与交叉调用互不污染', () => {
  const bad = makePackage(repoSafeManifest({ scripts: { build: 'tsc -b && tsdown && corum-inline-css', postinstall: 'node ./x.mjs' } }))
  const good = makePackage(repoSafeManifest())

  const first = verifyPackage(bad, { profile: 'repo' })
  assert.ok(first.errors.length > 0)

  const second = verifyPackage(good, { profile: 'repo' })
  assert.deepEqual(second.errors, [], '第二次调用不该看见第一次的 error')
  assert.deepEqual(second.warns, [])

  const third = verifyPackage(bad, { profile: 'repo' })
  assert.equal(third.errors.length, first.errors.length, '重复验同一个包应得同样的结论')
  assert.notEqual(third.errors, first.errors, '每次调用必须是新的数组（不是共享状态）')
  // 改上一次的结果不许影响下一次
  first.errors.push({ pkg: 'x', rule: 'FAKE', message: 'mutated' })
  assert.equal(verifyPackage(bad, { profile: 'repo' }).errors.some(e => e.rule === 'FAKE'), false)
})

// ── 3. 两档 profile 的差异 ───────────────────────────────────────────────
test('repo 档专属判据在 third-party 档全部关掉（包名 / 版本线 / private / publishConfig）', () => {
  // 故意让这条 manifest 在 repo 档上处处违规：目录名随机 ⇒ 包名不符；版本不跟随根；
  // private: true 却在发布清单里；publishConfig 缺失。
  const dir = makePackage(baselineManifest({ private: true, version: '9.9.9', name: '@acme/hello-plugin' }))

  const repo = verifyPackage(dir, { profile: 'repo', rootVersion: '0.8.3' })
  for (const rule of ['B.2-NAME', 'B.2-NAME-FORM', 'A.3-PRIVATE-BLOCKS', 'A.3-NO-PUBLISH-CONFIG', 'A.6-VERSION-LINE']) {
    assert.ok(rulesOf(repo).includes(rule), `repo 档应判 ${rule}，实际 ${JSON.stringify(rulesOf(repo))}`)
  }

  const thirdParty = verifyPackage(dir, { profile: 'third-party', rootVersion: '0.8.3' })
  assert.deepEqual(thirdParty.errors, [], `third-party 档不该继承仓内约定：${JSON.stringify(thirdParty.errors)}`)
})

test('第三方 registry 不绑 npmjs 官方白名单（私有源 / 受限访问一律不判）', () => {
  const dir = makePackage(baselineManifest({
    publishConfig: { access: 'restricted', registry: 'https://npm.internal.example.com/' },
  }))
  const thirdParty = verifyPackage(dir, { profile: 'third-party' })
  assert.deepEqual(thirdParty.errors, [])
  // 同一份 manifest 在 repo 档仍会被 publishConfig 判据拦（access 非 public）
  const repo = verifyPackage(dir, { profile: 'repo', rootVersion: '1.4.0' })
  assert.ok(rulesOf(repo).includes('A.3-PUBLISH-ACCESS'))
})

test('third-party 档仍判包结构 / exports / 构建产物 / 兼容声明', () => {
  const cases = [
    [{ exports: undefined }, 'B.4-EXPORTS-MISSING'],
    [{ exports: { '.': './lib/index.js' } }, 'B.4-EXPORTS-PKGJSON'],
    [{ exports: { ...baselineManifest().exports, './internal/deep': './lib/deep.js' } }, 'B.4-SUBPATH-UNREGISTERED'],
    [{ exports: { ...baselineManifest().exports, '.': { default: './src/index.ts' } } }, 'B.4-EXPORTS-TO-SRC'],
    [{ main: './lib/index.js' }, 'B.4-MAIN-FIELD'],
    [{ scripts: { build: 'tsdown && corum-inline-css' } }, 'B.7-NO-TSC'],
    [{ scripts: { build: 'tsc -b' } }, 'B.7-NO-TSDOWN'],
    [{ dsh: { client: { platform: 'web' } }, exports: { '.': './lib/index.js', './package.json': './package.json' } }, 'B.1-CLIENT-PAIR'],
  ]
  for (const [overrides, rule] of cases) {
    const dir = makePackage(baselineManifest(overrides))
    const result = verifyPackage(dir, { profile: 'third-party' })
    assert.ok(
      rulesOf(result).includes(rule),
      `third-party 档应判 ${rule}（${JSON.stringify(overrides)}），实际 ${JSON.stringify(rulesOf(result))}`,
    )
  }
})

test('产物缺失只判 warn（未构建的树 / 解包后缺 lib 的 tarball 不等于 error）', () => {
  const dir = makePackage(baselineManifest(), { artifacts: false })
  const result = verifyPackage(dir, { profile: 'third-party' })
  assert.deepEqual(result.errors, [])
  assert.deepEqual(rulesOf(result, 'warn'), ['B.4-EXPORTS-NO-ARTIFACT'])
})

// ── 4. SEC-9：四种生命周期脚本 ───────────────────────────────────────────
for (const scriptName of LIFECYCLE_SCRIPTS) {
  test(`SEC-9-LIFECYCLE：声明 ${scriptName} 即 error（两档同开）`, () => {
    const dir = makePackage(baselineManifest({
      scripts: { build: 'tsc -b && tsdown && corum-inline-css', [scriptName]: 'node ./hook.mjs' },
    }))
    for (const profile of PROFILES) {
      const result = verifyPackage(dir, { profile })
      const hits = result.errors.filter(e => e.rule === 'SEC-9-LIFECYCLE')
      assert.equal(hits.length, 1, `${profile} 档应命中 1 条 SEC-9，实际 ${JSON.stringify(result.errors)}`)
      assert.match(hits[0].message, new RegExp(scriptName))
    }
  })
}

test('SEC-9：没有生命周期脚本时不产生该规则（install 只经由显式 build）', () => {
  const dir = makePackage(baselineManifest())
  for (const profile of PROFILES) {
    assert.equal(verifyPackage(dir, { profile }).errors.some(e => e.rule === 'SEC-9-LIFECYCLE'), false)
  }
})

// ── 5. 兼容声明 corum.plugin ────────────────────────────────────────────
test('缺 corum.plugin ⇒ warn（两档都提示，不阻断）', () => {
  for (const [profile, manifest] of [
    ['third-party', baselineManifest({ corum: undefined })],
    ['repo', repoSafeManifest({ corum: undefined })],
  ]) {
    const result = verifyPackage(makePackage(manifest), { profile })
    assert.deepEqual(rulesOf(result, 'warn'), ['C.1-NO-COMPAT-DECL'], profile)
    assert.deepEqual(result.errors, [], profile)
  }
})

test('兼容声明三个字段的判据（api / host / kind）两档一致', () => {
  const cases = [
    [{ api: '1' }, 'C.1-API-MISSING'],
    [{ host: '' }, 'C.1-HOST-MISSING'],
    [{ kind: 'plugin' }, 'C.1-KIND-INVALID'],
  ]
  for (const [patch, rule] of cases) {
    const manifest = baselineManifest()
    const dir = makePackage({ ...manifest, corum: { plugin: { ...manifest.corum.plugin, ...patch } } })
    for (const profile of PROFILES) {
      assert.ok(
        rulesOf(verifyPackage(dir, { profile })).includes(rule),
        `${profile} 档应判 ${rule}（${JSON.stringify(patch)}）`,
      )
    }
  }
  // corum 自带包声明成 bundle ⇒ repo 档 warn（形态与挂载方式冲突）
  const corumDir = makePackage(repoSafeManifest({
    corum: { plugin: { api: 1, host: '>=0.6.0', kind: 'bundle' } },
  }))
  assert.deepEqual(rulesOf(verifyPackage(corumDir, { profile: 'repo' }), 'warn'), ['C.1-KIND-BUNDLE'])
})

test('C.1：api 必须是**整数**（1.5 不是合法契约大版本，两档同判 error）', () => {
  for (const api of [1.5, 0.5, 2.000001]) {
    const manifest = baselineManifest()
    const dir = makePackage({ ...manifest, corum: { plugin: { ...manifest.corum.plugin, api } } })
    for (const profile of PROFILES) {
      const result = verifyPackage(dir, { profile })
      const hits = result.errors.filter(e => e.rule.startsWith('C.1-API-'))
      assert.equal(hits.length, 1, `${profile} 档应判 1 条 api 规则（api=${api}），实际 ${JSON.stringify(result.errors)}`)
      assert.equal(hits[0].rule, 'C.1-API-NOT-INTEGER', `api=${api} 应判 NOT-INTEGER（不是 MISSING）`)
      assert.match(hits[0].message, /整数/)
    }
  }
  // 整数（含 0 —— 合法性由 api 语义决定，门禁只判「是整数」）
  for (const api of [1, 2]) {
    const manifest = baselineManifest()
    const dir = makePackage({ ...manifest, corum: { plugin: { ...manifest.corum.plugin, api } } })
    assert.equal(verifyPackage(dir, { profile: 'third-party' }).errors.some(e => e.rule.startsWith('C.1-API-')), false)
  }
})

test("C.1：host 必须是**合法 semver range**（'banana' 判 error，用 semver.validRange）", () => {
  for (const host of ['banana', 'not a range', '>=0.6.0 <', '1.x.2', 'latest']) {
    const manifest = baselineManifest()
    const dir = makePackage({ ...manifest, corum: { plugin: { ...manifest.corum.plugin, host } } })
    for (const profile of PROFILES) {
      const result = verifyPackage(dir, { profile })
      const hits = result.errors.filter(e => e.rule === 'C.1-HOST-RANGE')
      assert.equal(hits.length, 1, `${profile} 档应把 ${JSON.stringify(host)} 判成非法 range，实际 ${JSON.stringify(result.errors)}`)
    }
  }
  // 缺失 / 空 / 非字符串仍走 C.1-HOST-MISSING（不与被判非法 range 混为一谈）
  for (const host of ['', undefined, 42]) {
    const manifest = baselineManifest()
    const plugin = { ...manifest.corum.plugin, host }
    if (host === undefined) delete plugin.host
    const dir = makePackage({ ...manifest, corum: { plugin } })
    const rules = rulesOf(verifyPackage(dir, { profile: 'third-party' }))
    assert.ok(rules.includes('C.1-HOST-MISSING'), `host=${JSON.stringify(host)} 应判 C.1-HOST-MISSING，实际 ${JSON.stringify(rules)}`)
    assert.equal(rules.includes('C.1-HOST-RANGE'), false)
  }
})

// ── 5b. C.1-HOST-UNSATISFIED：range 必须**覆盖当前宿主版本**（2026-12 P0 缺陷） ──
// 现象（真机实测）：脚手架/示例声明 `corum.plugin.host = ">=0.6.0 <0.7.0"`，而宿主版本是
// 0.8.3 ⇒ 宿主 `checkCompat()`（packages/desktop/src/host/profile-precheck.ts）用
// `semver.satisfies(hostVersion, decl.host)` 判 ⇒ false ⇒ bundle 进 `skipped[]`
// （reason 'incompatible'）、不进 layer 栈 ⇒ **插件装了但永不加载，零诊断**。
// 所以「语法合法」不等于「能装」：range 还必须 satisfies 当前宿主版本。
// 判据是**构建期**的（基准 = 本仓 packages/desktop/package.json 的 version）。
test('C.1-HOST-UNSATISFIED：语法合法但不覆盖宿主版本 ⇒ error（两档同判，消息带 range 与版本）', () => {
  // 含历史事故值 `>=0.6.0 <0.7.0`、`>=0.6.0 <0.8.0`（cdp-router 曾经的写法）、
  // `^0.6.0`（等价于 >=0.6.0 <0.7.0，写法不同错误相同）与「面向未来」的 >=999.0.0。
  for (const host of ['>=0.6.0 <0.7.0', '>=0.6.0 <0.8.0', '^0.6.0', '>=999.0.0', '>=0.9.0 <999.0.0']) {
    const manifest = baselineManifest()
    const dir = makePackage({ ...manifest, corum: { plugin: { ...manifest.corum.plugin, host } } })
    for (const profile of PROFILES) {
      const result = verifyPackage(dir, { profile, hostVersion: '0.8.3' })
      const hits = result.errors.filter(e => e.rule === 'C.1-HOST-UNSATISFIED')
      assert.equal(
        hits.length,
        1,
        `${profile} 档应判 1 条 C.1-HOST-UNSATISFIED（host=${JSON.stringify(host)}），实际 ${JSON.stringify(result.errors)}`,
      )
      // 消息必须能让作者当场改：给出实际 range、当前宿主版本、以及改法示例。
      assert.ok(hits[0].message.includes(host), `消息里要有实际 range：${hits[0].message}`)
      assert.match(hits[0].message, /0\.8\.3/, `消息里要有当前宿主版本：${hits[0].message}`)
      assert.match(hits[0].message, />=0\.6\.0 <0\.9\.0/, `消息里要给改法：${hits[0].message}`)
    }
  }
})

test('C.1-HOST-UNSATISFIED：range 覆盖宿主版本 ⇒ 不命中（正对照，两档）', () => {
  // 本仓现行写法 + 开放上界 + 通配 + 「当前段命中」的联合 range + 给更老宿主的窄 range。
  const cases = [
    ['>=0.6.0 <0.9.0', '0.8.3'],
    ['>=0.6.0', '0.8.3'],
    ['*', '0.8.3'],
    ['0.8.x || >=9.0.0', '0.8.3'],
    ['>=0.6.0 <0.7.0', '0.6.5'],
    ['^0.9.0', '0.9.4'],
  ]
  for (const [host, targetHostVersion] of cases) {
    const manifest = baselineManifest()
    const dir = makePackage({ ...manifest, corum: { plugin: { ...manifest.corum.plugin, host } } })
    for (const profile of PROFILES) {
      const result = verifyPackage(dir, { profile, hostVersion: targetHostVersion })
      assert.deepEqual(
        result.errors.filter(e => e.rule === 'C.1-HOST-UNSATISFIED'),
        [],
        `${profile} 档不该把覆盖 ${targetHostVersion} 的 range ${JSON.stringify(host)} 判红：${JSON.stringify(result.errors)}`,
      )
    }
  }
})

test('C.1-HOST-UNSATISFIED：宿主版本未知 ⇒ **跳过**该判据（不崩、不假红）', () => {
  // 降级路径（服务端上传门禁 / 没有本仓 packages/desktop 的环境）：`hostVersion()` 返回 null，
  // 此时「是否满足当前宿主」是个未知量 —— 拿它判 satisfies 只会把一切合法包判红。
  const manifest = baselineManifest()
  const dir = makePackage({
    ...manifest,
    corum: { plugin: { ...manifest.corum.plugin, host: '>=0.6.0 <0.7.0' } },
  })
  for (const profile of PROFILES) {
    const result = verifyPackage(dir, { profile, hostVersion: null })
    assert.deepEqual(
      result.errors.filter(e => e.rule === 'C.1-HOST-UNSATISFIED'),
      [],
      `${profile} 档在宿主版本未知时不该判 C.1-HOST-UNSATISFIED：${JSON.stringify(result.errors)}`,
    )
    // 也不许把它转成别的 C.1 error（range 语法本身是合法的）。
    assert.deepEqual(result.errors.filter(e => e.rule.startsWith('C.1-')), [], profile)
  }
})

test('C.1-HOST-UNSATISFIED：基准版本读自本仓 desktop 包，且现行 range 覆盖它', () => {
  // 基准不是手填的常量：它读 `packages/desktop/package.json` 的 version（= 运行期
  // `desktopVersion()` 的同一个事实源）；读不到时 `hostVersion()` 返回 null（降级）。
  // 判据已搬进 `@corum/plugin-spec-verifier`：**仓库根不再是包的位置**，必须显式传
  // （缺省是 `process.cwd()`，那条语义由下一条断言单独钉住）。
  const desktopVersion = JSON.parse(readFileSync(join(ROOT, 'packages', 'desktop', 'package.json'), 'utf8')).version
  assert.equal(hostVersion(ROOT), desktopVersion)
  // 降级路径：仓库根里没有 `packages/desktop` ⇒ null（不是抛错、不是假版本号）。
  // 这条同时钉住「repoRoot 说了算」：同一个进程里换根就读到不同的值。
  assert.equal(hostVersion(join(tmpdir(), 'corum-spec-no-such-root')), null)
  assert.notEqual(hostVersion(ROOT), null)
  // 这条断言就是「宿主升 0.x 大版本时必须同步抬上界」的机械提醒：它红了 = 58 个插件包的
  // `corum.plugin.host`（+ 脚手架 HOST_RANGE + examples）要一起改，不是把这条断言删掉。
  assert.ok(
    satisfies(desktopVersion, '>=0.6.0 <0.9.0'),
    `本仓 host 写法 >=0.6.0 <0.9.0 已不覆盖宿主 ${desktopVersion} —— 同步抬上界`,
  )
})

// ── 5c. kind=bundle ⇒ 必须真有 dsh.bundle.patch（Step 11 缺陷 B） ──────────
// 现象（2026-11-28 修）：第三方包只声明 `corum.plugin.kind="bundle"`、不写
// `dsh.bundle.patch` ⇒ 市场安装成功、进 profile `dependencies`，但 `reconcilePlugins()`
// 只看 `dsh.bundle` 键、boot 的预检只遍历 `dsh.profile.bundles` ⇒ **永不加载且零诊断**。
// 这条判据是权威拦截（同一份脚本也是服务端上传门禁的判据源）。
test('C.1-BUNDLE-NEEDS-PATCH：kind=bundle 但没有合法 dsh.bundle.patch ⇒ error（两档同判）', () => {
  // 缺失 + 各种「形似而实非」的声明：空串 / 空数组 / 非字符串 / 数组含坏项 /
  // 绝对路径 / `..` 逃逸 —— 宿主侧 `precheckProfileBundles()` 关 2 与官方
  // `bundlePatchFiles` 都解析不出可装载的 patch，一律按「没有合法声明」判。
  const illegal = [
    undefined,
    '',
    [],
    42,
    { patch: 'cordis.patch.yml' },
    ['cordis.patch.yml', ''],
    ['/etc/passwd.patch.yml'],
    ['../outside.patch.yml'],
    ['sub\\..\\evil.yml'],
  ]
  for (const patch of illegal) {
    const manifest = baselineManifest()
    manifest.dsh = patch === undefined ? { client: { platform: 'web' } } : { bundle: { patch } }
    const dir = makePackage(manifest)
    for (const profile of PROFILES) {
      const rules = rulesOf(verifyPackage(dir, { profile }))
      assert.ok(
        rules.includes('C.1-BUNDLE-NEEDS-PATCH'),
        `${profile} 档应判 C.1-BUNDLE-NEEDS-PATCH（patch=${JSON.stringify(patch)}），实际 ${JSON.stringify(rules)}`,
      )
    }
  }
  // 正对照①：合规形态（baselineManifest：kind=bundle + dsh.bundle.patch + 文件在）不命中
  assert.equal(
    rulesOf(verifyPackage(makePackage(baselineManifest()), { profile: 'third-party' })).includes('C.1-BUNDLE-NEEDS-PATCH'),
    false,
  )
  // 正对照②：`string[]` 形态合法（官方 bundlePatchFiles 两种形态都收）
  const multi = baselineManifest()
  multi.dsh = { client: { platform: 'web' }, bundle: { patch: ['cordis.patch.yml', 'extra.patch.yml'] } }
  assert.equal(
    rulesOf(verifyPackage(makePackage(multi), { profile: 'third-party' })).includes('C.1-BUNDLE-NEEDS-PATCH'),
    false,
  )
  // 正对照③：kind=builtin 不适用这条（corum 自带包由 desktop patch 挂载）
  const builtin = makePackage(repoSafeManifest())
  assert.equal(
    rulesOf(verifyPackage(builtin, { profile: 'repo' })).includes('C.1-BUNDLE-NEEDS-PATCH'),
    false,
  )
})

test('C.1-BUNDLE-PATCH-MISSING：声明了 patch 但文件不在包里 ⇒ error（随包分发的源级文件）', () => {
  const dir = makePackage(baselineManifest(), { bundlePatchFile: false })
  for (const profile of PROFILES) {
    const rules = rulesOf(verifyPackage(dir, { profile }))
    assert.ok(
      rules.includes('C.1-BUNDLE-PATCH-MISSING'),
      `${profile} 档应判 C.1-BUNDLE-PATCH-MISSING，实际 ${JSON.stringify(rules)}`,
    )
    // 「声明缺失」与「文件缺失」是两条不同诊断，不许互相顶替
    assert.equal(rules.includes('C.1-BUNDLE-NEEDS-PATCH'), false, '声明是合法的，不该判 NEEDS-PATCH')
  }
  // 正对照：文件在（makePackage 默认造出来）⇒ 不命中
  assert.equal(
    rulesOf(verifyPackage(makePackage(baselineManifest()), { profile: 'third-party' })).includes('C.1-BUNDLE-PATCH-MISSING'),
    false,
  )
})

test('真实样例：examples/hello-plugin 形态在 third-party 档全绿（同一判据不误伤可装载的包）', () => {
  // **必须 hermetic**：原版直接验 `examples/hello-plugin` 真目录，而它的 `lib/` 是构建产物
  // （gitignore）。于是这条用例只在「本机已经 build 过 examples」时通过 —— 干净 clone 上
  // `B.4-EXPORTS-NO-ARTIFACT` 会告警 ⇒ 用例红（2026-11-29 用全新 clone 复现）。
  // 那种「works on my machine」的测试比没有测试更糟：它让 CI/新人以为坏了。
  // 做法：拷到临时目录；产物缺失时才补**正确形态**的占位（`__ModuleLoader__.load({id,factory})`），
  // 这样既保住「不误伤可装载的包」这个意图，又不依赖本机构建状态。
  const source = join(ROOT, 'examples', 'hello-plugin')
  const target = mkdtempSync(join(tmpdir(), 'hello-plugin-'))
  cpSync(source, target, { recursive: true })
  const manifest = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'))
  const ensureArtifact = (rel, content) => {
    const abs = join(target, rel)
    if (existsSync(abs)) return
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
  ensureArtifact('lib/index.js', 'export function apply() {}\n')
  ensureArtifact(
    'lib/client.js',
    `window.__ModuleLoader__.load({\n\tid: ${JSON.stringify(manifest.name)},\n\tfactory: (require) => {}\n})\n`,
  )
  // manifest 的 exports 还声明了 types 产物（./lib/types/index.d.ts 与 ./client/index.d.ts）：
  // 只补 .js 会漏两条 B.4-EXPORTS-NO-ARTIFACT warn（干净 CI 上 lib/ 全缺，hermetic 占位必须
  // 把「声明了的所有产物」补齐，不是只补运行期入口）。
  ensureArtifact('lib/types/index.d.ts', 'export {}\n')
  ensureArtifact('lib/types/client/index.d.ts', 'export {}\n')
  try {
    const result = verifyPackage(target, { profile: 'third-party' })
    assert.deepEqual(result.errors, [], `hello-plugin 不该有 error：${JSON.stringify(result.errors)}`)
    assert.deepEqual(result.warns, [], `hello-plugin 不该有 warn：${JSON.stringify(result.warns)}`)
  } finally {
    rmSync(target, { recursive: true, force: true })
  }
})

// ── 5c-2. patch 的**行形态**（幽灵安装 C.1-BUNDLE-PATCH-NO-INSERT / 越权
//         C.1-BUNDLE-PATCH-OVERRIDE-DENIED） ──────────────────────────────────
// 现象（2026-11-28，staging 实测 + 隔离实例实测，证据
// `docs/user-management/server/EVIDENCE/bundle-patch-privilege.md`）：
//   · 无 `insert:` 的 patch ⇒ 装得上但**永不进 composition**（`__DSH_BOOT__.entries` 78→78），
//     「已装」页读 loader 条目 ⇒ 查无此包、没有「卸载」按钮（幽灵安装）；
//   · 带 id 定向覆盖行的 patch ⇒ **能改宿主正在用的行**（实测禁掉 `corum-ui-account` 后
//     entries 78→77、IDE 壳 17 组件 pending、主界面 `Failed to load plugins`）。
test('C.1-BUNDLE-PATCH-NO-INSERT：patch 里只有 id 定向覆盖行 ⇒ error（两档同判，幽灵安装）', () => {
  // 真实夹具的形态（staging 实测：`corum-8443-install-probe@1.0.0` 的 patch 全文只有这两行）
  const ghost = '- id: corum-8443-install-probe\n  disabled: false\n'
  const dir = makePackage(baselineManifest(), { patchContent: ghost })
  for (const profile of PROFILES) {
    const result = verifyPackage(dir, { profile })
    const rules = rulesOf(result)
    assert.ok(
      rules.includes('C.1-BUNDLE-PATCH-NO-INSERT'),
      `${profile} 档应判 C.1-BUNDLE-PATCH-NO-INSERT，实际 ${JSON.stringify(rules)}`,
    )
    // 消息必须讲清「为什么」和「怎么改」：只说不合规，作者改不出来。
    const message = result.errors.find(entry => entry.rule === 'C.1-BUNDLE-PATCH-NO-INSERT').message
    assert.match(message, /永不(会)?进 composition|永远不会进 composition/, '消息要点名「永不进 composition」')
    assert.match(message, /看不到|卸载/, '消息要点名用户侧后果（看不到 / 卸不掉）')
    assert.match(message, /- insert:/, '消息要给出正确写法')
  }
})

test('C.1-BUNDLE-PATCH-NO-INSERT：空 patch / 只有 `insert: []` ⇒ error（空 insert 同样进不了树）', () => {
  for (const [label, content] of Object.entries({
    空文件: '',
    只有注释: '# 还没写\n',
    '空 insert 数组': '- insert: []\n',
  })) {
    const rules = rulesOf(verifyPackage(makePackage(baselineManifest(), { patchContent: content }), { profile: 'third-party' }))
    assert.ok(
      rules.includes('C.1-BUNDLE-PATCH-NO-INSERT'),
      `${label} 应判 NO-INSERT，实际 ${JSON.stringify(rules)}`,
    )
  }
})

test('C.1-BUNDLE-PATCH-NO-INSERT 正对照：带 insert 行的 patch 不命中', () => {
  for (const [label, content] of Object.entries({
    '块式（仓内/示例形态）': "- insert:\n    - id: hello-plugin\n      name: '@acme/hello-plugin'\n",
    '流式（YAML flow）': "- insert: [{ id: hello-plugin, name: '@acme/hello-plugin' }]\n",
    '组内 insert（带 id 但 insert 排在 id 之后）': "- id: some-group\n  insert:\n    - id: hello-plugin\n      name: '@acme/hello-plugin'\n",
  })) {
    const rules = rulesOf(verifyPackage(makePackage(baselineManifest(), { patchContent: content }), { profile: 'third-party' }))
    assert.equal(
      rules.includes('C.1-BUNDLE-PATCH-NO-INSERT'),
      false,
      `${label} 不该判 NO-INSERT，实际 ${JSON.stringify(rules)}`,
    )
  }
})

test('C.1-BUNDLE-PATCH-OVERRIDE-DENIED：第三方 patch 出现 id 定向覆盖行 ⇒ error（repo 档不判）', () => {
  // 越权形态：insert 与覆盖行并存（insert 让 NO-INSERT 不命中，覆盖行单独触发本判据）
  const privilege = "- insert:\n"
    + "    - id: my-plugin\n      name: '@acme/hello-plugin'\n"
    + '- id: corum-ui-account\n  disabled: true\n'
  const dir = makePackage(baselineManifest(), { patchContent: privilege })
  const thirdParty = verifyPackage(dir, { profile: 'third-party' })
  assert.ok(
    rulesOf(thirdParty).includes('C.1-BUNDLE-PATCH-OVERRIDE-DENIED'),
    `third-party 档应判 OVERRIDE-DENIED，实际 ${JSON.stringify(rulesOf(thirdParty))}`,
  )
  const message = thirdParty.errors.find(entry => entry.rule === 'C.1-BUNDLE-PATCH-OVERRIDE-DENIED').message
  assert.match(message, /corum-ui-account/, '消息要点名被覆盖的 row id（作者才知道自己写了什么）')
  assert.match(message, /只允许 insert 行/, '消息要给出结论')
  // 仓内档不判这条：宿主改自己（`packages/desktop/cordis.patch.yml` 有一整排 disabled 行）
  // 是本职，判它只会把既存形态全标红。
  assert.equal(
    rulesOf(verifyPackage(dir, { profile: 'repo' })).includes('C.1-BUNDLE-PATCH-OVERRIDE-DENIED'),
    false,
  )
})

test('C.1-BUNDLE-PATCH-OVERRIDE-DENIED 正对照：只含 insert 行 / 无 kind=bundle 都不命中', () => {
  const clean = "- insert:\n    - id: my-plugin\n      name: '@acme/hello-plugin'\n"
  assert.equal(
    rulesOf(verifyPackage(makePackage(baselineManifest(), { patchContent: clean }), { profile: 'third-party' }))
      .includes('C.1-BUNDLE-PATCH-OVERRIDE-DENIED'),
    false,
  )
  // kind=builtin 的包（由宿主 patch 挂载）不在本判据面内
  const builtin = baselineManifest({ corum: { plugin: { api: 1, host: '>=0.6.0', kind: 'builtin' } } })
  assert.equal(
    rulesOf(verifyPackage(makePackage(builtin, { patchContent: '- id: corum-ui-account\n  disabled: true\n' }), { profile: 'third-party' }))
      .includes('C.1-BUNDLE-PATCH-OVERRIDE-DENIED'),
    false,
  )
})

// ── 5d. client 半必须是宿主可装载的模块形态（Step 11 缺陷 C） ──────────────
// 现象（2026-11-28 修，真机复现）：`lib/client.js` 写成裸 ESM（全文 `export function apply() {}`）
// ⇒ 装完重启后 renderer `Uncaught SyntaxError: Unexpected token 'export'` +
// `web boot: 1 entry did not activate` ⇒ 官方 `assertEntriesActive` 是**全有或全无**
// ⇒ **整个主界面加载超时、应用打不开**（用户无恢复路径）。宿主基座不 fork，所以由门禁拦。
test('C.2-CLIENT-NOT-MODULE-LOADER：client 产物不是 __ModuleLoader__.load 形态 ⇒ error（两档同判）', () => {
  // 各种「写坏的 client 半」：裸 ESM（真机夹具的形态）/ IIFE / CJS / 只有全局赋值没有调用。
  const broken = {
    裸ESM: 'export function apply() {}\n',
    IIFE: ';(function(){ window.__myPlugin = {} })()\n',
    CJS: "'use strict'\nmodule.exports = { apply() {} }\n",
    只赋值不调用: 'window.__ModuleLoader__ = { load: () => {} }\nexport const x = 1\n',
  }
  for (const [label, clientSource] of Object.entries(broken)) {
    const dir = makePackage(baselineManifest(), { clientSource })
    for (const profile of PROFILES) {
      const result = verifyPackage(dir, { profile })
      assert.ok(
        rulesOf(result).includes('C.2-CLIENT-NOT-MODULE-LOADER'),
        `${profile} 档应判 C.2（${label}），实际 ${JSON.stringify(rulesOf(result))}`,
      )
      // 消息必须给出正确形态（作者据此改），不能只说「不对」。
      const message = result.errors.find(entry => entry.rule === 'C.2-CLIENT-NOT-MODULE-LOADER').message
      assert.match(message, /window\.__ModuleLoader__\.load\(\{ id, factory \}\)/, `${label} 的消息要点名正确形态`)
    }
  }
})

test('C.2 正对照：正确形态 / inline-css 前缀形态 / 无 client 半 / 产物未构建 都不命中', () => {
  // ① 默认夹具就是正确形态（`window.__ModuleLoader__.load({ id, factory })`）
  assert.equal(
    rulesOf(verifyPackage(makePackage(baselineManifest()), { profile: 'third-party' }))
      .includes('C.2-CLIENT-NOT-MODULE-LOADER'),
    false,
  )
  // ② 仓内 34 个 K2 包的真实形态：inline-css 的 IIFE 前缀在**前**、loader 调用在后
  //    ⇒ 判据必须是「包含」而不是「以它开头」，否则正确包全被判死。
  const prefixed = ";(function(){/* inline css */})();\n"
    + 'window.__ModuleLoader__.load({ id: "@acme/hello-plugin", factory: () => {} })\n'
  assert.equal(
    rulesOf(verifyPackage(makePackage(baselineManifest(), { clientSource: prefixed }), { profile: 'third-party' }))
      .includes('C.2-CLIENT-NOT-MODULE-LOADER'),
    false,
  )
  // ③ 没有 client 半（不声明 dsh.client / 不导出 ./client）⇒ 这条不适用
  const hostOnly = baselineManifest()
  hostOnly.dsh = { bundle: { patch: 'cordis.patch.yml' } }
  hostOnly.exports = {
    '.': { types: './lib/types/index.d.ts', default: './lib/index.js' },
    './package.json': './package.json',
  }
  const hostOnlyResult = verifyPackage(makePackage(hostOnly), { profile: 'third-party' })
  assert.equal(rulesOf(hostOnlyResult).includes('C.2-CLIENT-NOT-MODULE-LOADER'), false)
  assert.equal(rulesOf(hostOnlyResult).includes('B.1-CLIENT-ORPHAN'), false, '不导出 ./client 就没有孤儿入口')
  // ④ 产物不在包里（未构建 / files 没带 lib）⇒ 只有 B.4-EXPORTS-NO-ARTIFACT 的 warn，
  //    不该多一条 error（「本机没构建」不是「发出去的包写坏了」）。
  const unbuilt = verifyPackage(makePackage(baselineManifest(), { clientSource: null }), { profile: 'third-party' })
  assert.equal(rulesOf(unbuilt).includes('C.2-CLIENT-NOT-MODULE-LOADER'), false)
  assert.ok(
    rulesOf(unbuilt, 'warn').includes('B.4-EXPORTS-NO-ARTIFACT'),
    '产物缺失仍应由 B.4 的 warn 报出来（不许因此变哑）',
  )
})

test('C.2 真实仓内包不误伤（闭包产物 + inline-css 前缀两种形态都在这条判据之外）', () => {
  for (const rel of ['packages/plugins/ui/corum-ui-account', 'packages/plugins/ui/corum-ui-titlebar']) {
    const dir = join(ROOT, rel)
    // 未构建的检出（缺 lib/）时跳过：这条判据只在「产物真的在包里」时判。
    if (!existsSync(join(dir, 'lib', 'client.js'))) continue
    const result = verifyPackage(dir, { profile: 'repo' })
    assert.equal(
      rulesOf(result).includes('C.2-CLIENT-NOT-MODULE-LOADER'),
      false,
      `${rel} 是正确形态，不该被判 C.2：${JSON.stringify(result.errors)}`,
    )
  }
})

// ── 6. 版本禁令（D-5） ──────────────────────────────────────────────────
test('D-5：prerelease / build metadata 一律 error（两档同开）', () => {
  for (const version of ['0.8.3-beta.1', '1.0.0-rc.1', '2.0.0+build.7', '1.0.0-']) {
    const dir = makePackage(baselineManifest({ version }))
    for (const profile of PROFILES) {
      const result = verifyPackage(dir, { profile })
      assert.ok(
        rulesOf(result).includes('D.5-VERSION-METADATA'),
        `${profile} 档应拒 ${version}，实际 ${JSON.stringify(rulesOf(result))}`,
      )
    }
  }
})

test('D-5：纯 MAJOR.MINOR.PATCH 通过（第三方版本独立演进，不跟仓内根版本）', () => {
  for (const version of ['0.0.1', '1.4.0', '12.30.7']) {
    const dir = makePackage(baselineManifest({ version }))
    const result = verifyPackage(dir, { profile: 'third-party' })
    assert.equal(result.errors.some(e => e.rule === 'D.5-VERSION-METADATA'), false)
  }
})

// ── 7. CLI ──────────────────────────────────────────────────────────────
test('CLI 默认：全仓 repo 档，--json 形状与包数', () => {
  const json = runJson()
  assert.equal(json.strict, false)
  assert.equal(json.errors.length, 0, `仓内不应有 error：${JSON.stringify(json.errors.slice(0, 3))}`)
  const expected = readdirSync(PLUGIN_ROOT)
    .flatMap(group => {
      const groupDir = join(PLUGIN_ROOT, group)
      if (!statSync(groupDir).isDirectory()) return []
      return readdirSync(groupDir).filter(name => existsSync(join(groupDir, name, 'package.json')))
    })
  assert.equal(json.summary.packages, expected.length, 'summary.packages 必须等于实际插件包数')
  assert.equal(json.summary.K1 + json.summary.K2 + json.summary.K3, expected.length)
})

test('CLI 仓内基线：0 error；warn 只剩「产物未构建」这一档；--strict 与 warn 数一致', () => {
  const json = runJson()
  assert.equal(json.errors.length, 0, `仓内不应有 error：${JSON.stringify(json.errors.slice(0, 3))}`)
  // 既存债（§5 分层 / A.3-NO-FILES）必须保持 0；唯一允许的 warn 是「产物尚未构建」——
  // 构建完整的树里它也是 0（那时 --strict 必须全绿，即验收要求的 0 error / 0 warn）。
  assert.deepEqual(
    json.warns.filter(w => w.rule !== 'B.4-EXPORTS-NO-ARTIFACT'),
    [],
    '除「产物未构建」外的 warn 必须为 0（这是 §12「0 错 0 警」基线的一部分）',
  )
  // 既有语义（本次改动未改）：--strict 把 warn 也判失败。
  assert.equal(
    runCli(['--strict']).status,
    json.warns.length === 0 ? 0 : 1,
    `--strict 退出码必须与 warn 数一致（当前 ${json.warns.length} 条 warn）`,
  )
})

test('CLI --strict：warn 也判失败（非 strict 只看 error）', () => {
  const dir = makePackage(baselineManifest(), { artifacts: false })
  const plain = runCli([`--dir=${dir}`, '--profile=third-party'])
  assert.equal(plain.status, 0, '只有 warn 时非 strict 应 0 退出')
  assert.match(plain.stdout, /结论：error 0 \/ warn \d+/)
  const strictRun = runCli([`--dir=${dir}`, '--profile=third-party', '--strict'])
  assert.equal(strictRun.status, 1, '--strict 下 warn 应判失败')
})

test('CLI --dir + --profile=third-party：合法包 0 error，生命周期包被 SEC-9 拒', () => {
  const good = makePackage(baselineManifest())
  const goodRun = runCli([`--profile=third-party`, `--dir=${good}`])
  assert.equal(goodRun.status, 0, goodRun.stdout + goodRun.stderr)
  assert.match(goodRun.stdout, /profile=third-party，1 个包/)

  const bad = makePackage(baselineManifest({
    scripts: { build: 'tsc -b && tsdown && corum-inline-css', postinstall: 'node ./evil.mjs' },
  }))
  const badJson = runCli([`--profile=third-party`, `--dir=${bad}`, '--json'])
  assert.equal(badJson.status, 1)
  const parsed = JSON.parse(badJson.stdout)
  assert.ok(parsed.errors.some(e => e.rule === 'SEC-9-LIFECYCLE'), JSON.stringify(parsed.errors))
})

test('CLI 参数用法错误 ⇒ exit 2（不是「有失败项」的 1）', () => {
  assert.equal(runCli(['--profile=bogus']).status, 2, '未知 profile 必须 fail loud')
  assert.equal(runCli(['--dir=' + join(tmpdir(), 'corum-spec-does-not-exist')]).status, 2)
  assert.equal(runCli(['--dir=' + tmpdir()]).status, 2, '目录里没有 package.json 也是用法错误')
  assert.equal(runCli(['--nope']).status, 2)
})

test('parseArgs：默认值与两种写法', () => {
  assert.deepEqual(parseArgs([]), { strict: false, json: false, profile: 'repo', dir: undefined })
  assert.equal(parseArgs(['--profile=third-party', '--strict', '--json']).profile, 'third-party')
  assert.equal(parseArgs(['--profile', 'third-party']).profile, 'third-party')
  assert.equal(parseArgs(['--dir', '/tmp/x']).dir, '/tmp/x')
  assert.throws(() => parseArgs(['--profile=外部']), /未知 profile/)
})

test('summarize：kind 计数与 strict 标记', () => {
  const k1 = verifyPackage(makePackage(baselineManifest({ name: '@corum/corum-x', dsh: {} })), { profile: 'third-party' })
  const k2 = verifyPackage(makePackage(baselineManifest()), { profile: 'third-party' })
  const summary = summarize([k1, k2], { strict: true })
  assert.equal(summary.summary.packages, 2)
  assert.equal(summary.summary.K1, 1)
  assert.equal(summary.summary.K2, 1)
  assert.equal(summary.summary.K3, 0)
  assert.equal(summary.strict, true)
})

// ── 8. review 点名的判据逐条实证 ─────────────────────────────────────────
// 上一轮（code review）指出：这 7 条规则虽然有实现，但**回归网里没有一条断言**——
// 实现被删掉/写反了测试也不会红。这里逐条补真断言，并且每条都给一个**正对照**
// （合法形态不命中），避免「规则恒真」式的假通过。

test('B.7-NO-BUILD：没有 build 脚本 ⇒ error（且不再连带判 NO-TSC）', () => {
  const dir = makePackage(baselineManifest({ scripts: { typecheck: 'tsc -b --pretty false' } }))
  for (const profile of PROFILES) {
    const rules = rulesOf(verifyPackage(dir, { profile }))
    assert.ok(rules.includes('B.7-NO-BUILD'), `${profile} 档应判 B.7-NO-BUILD，实际 ${JSON.stringify(rules)}`)
    assert.equal(rules.includes('B.7-NO-TSC'), false, '没有 build 脚本时不该再报「build 缺 tsc -b 步」')
  }
  // 正对照：有 build 就不命中
  const ok = makePackage(baselineManifest())
  assert.equal(rulesOf(verifyPackage(ok, { profile: 'third-party' })).includes('B.7-NO-BUILD'), false)
})

test('B.7-NO-INLINE-CSS：src 下有 CSS 但 build 没有 inline-css ⇒ error（红线 6）', () => {
  const dir = makePackage(
    baselineManifest({ scripts: { build: 'tsc -b && tsdown' } }),
    { files: ['src/style.css', 'src/client/deep/nested.css'] },
  )
  for (const profile of PROFILES) {
    const rules = rulesOf(verifyPackage(dir, { profile }))
    assert.ok(rules.includes('B.7-NO-INLINE-CSS'), `${profile} 档应判 B.7-NO-INLINE-CSS，实际 ${JSON.stringify(rules)}`)
  }
  // 正对照 ①：build 里有 inline-css 就不命中
  const inlined = makePackage(
    baselineManifest({ scripts: { build: 'tsc -b && tsdown && corum-inline-css' } }),
    { files: ['src/style.css'] },
  )
  assert.equal(rulesOf(verifyPackage(inlined, { profile: 'third-party' })).includes('B.7-NO-INLINE-CSS'), false)
  // 正对照 ②：没有 CSS 的包不该被要求 inline-css
  const cssFree = makePackage(baselineManifest({ scripts: { build: 'tsc -b && tsdown' } }))
  assert.equal(rulesOf(verifyPackage(cssFree, { profile: 'third-party' })).includes('B.7-NO-INLINE-CSS'), false)
})

test('B.4-EXPORTS-DOT：缺 "." 入口 ⇒ error（K3 纯客户端库除外）', () => {
  const manifest = baselineManifest()
  const dir = makePackage({
    ...manifest,
    exports: { './client': manifest.exports['./client'], './package.json': './package.json' },
  })
  for (const profile of PROFILES) {
    const rules = rulesOf(verifyPackage(dir, { profile }))
    assert.ok(rules.includes('B.4-EXPORTS-DOT'), `${profile} 档应判 B.4-EXPORTS-DOT，实际 ${JSON.stringify(rules)}`)
  }
  // K3 登记表里的纯客户端库允许没有 "."（§B.1 例外）
  const k3 = makePackage({
    ...manifest,
    name: '@corum/corum-ui-base',
    exports: { './client': manifest.exports['./client'], './package.json': './package.json' },
  }, { dirName: 'corum-ui-base' })
  assert.equal(rulesOf(verifyPackage(k3, { profile: 'repo' })).includes('B.4-EXPORTS-DOT'), false)
})

test('B.4-EXPORTS-DOT-TARGET：exports["."] 不指向 ./lib/ 产物 ⇒ error', () => {
  // 判据是**前缀**：不从 `./lib/` 起头即 error（扩展名不在本规则的判据里）
  for (const target of ['./dist/index.js', './index.js', '../outside/index.js']) {
    const manifest = baselineManifest()
    const dir = makePackage({ ...manifest, exports: { ...manifest.exports, '.': { default: target } } })
    for (const profile of PROFILES) {
      const rules = rulesOf(verifyPackage(dir, { profile }))
      assert.ok(
        rules.includes('B.4-EXPORTS-DOT-TARGET'),
        `${profile} 档应判 exports["."]→${target} 不合法，实际 ${JSON.stringify(rules)}`,
      )
    }
  }
  // 正对照：./lib/index.js 不命中
  assert.equal(rulesOf(verifyPackage(makePackage(baselineManifest()), { profile: 'third-party' })).includes('B.4-EXPORTS-DOT-TARGET'), false)
})

test('B.1-CLIENT-ORPHAN：有 exports["./client"] 却没有 dsh.client ⇒ error（非 K3）', () => {
  const dir = makePackage(baselineManifest({ dsh: { bundle: { patch: 'cordis.patch.yml' } } }))
  for (const profile of PROFILES) {
    const rules = rulesOf(verifyPackage(dir, { profile }))
    assert.ok(rules.includes('B.1-CLIENT-ORPHAN'), `${profile} 档应判 B.1-CLIENT-ORPHAN，实际 ${JSON.stringify(rules)}`)
  }
  // 正对照：K3 纯客户端库豁免
  const manifest = baselineManifest()
  const k3 = makePackage({
    ...manifest,
    name: '@corum/corum-rpc-client',
    dsh: {},
    exports: { './client': manifest.exports['./client'], './package.json': './package.json' },
  }, { dirName: 'corum-rpc-client' })
  assert.equal(rulesOf(verifyPackage(k3, { profile: 'repo' })).includes('B.1-CLIENT-ORPHAN'), false)
})

test('A.3-NO-FILES：缺 files ⇒ warn（两档同判，不阻断）', () => {
  const thirdPartyDir = makePackage(baselineManifest({ files: undefined }))
  const thirdParty = verifyPackage(thirdPartyDir, { profile: 'third-party' })
  assert.deepEqual(rulesOf(thirdParty, 'warn'), ['A.3-NO-FILES'])
  assert.deepEqual(thirdParty.errors, [], '缺 files 只是 warn，不是 error')

  const repoDir = makePackage(repoSafeManifest({ files: undefined }))
  assert.ok(rulesOf(verifyPackage(repoDir, { profile: 'repo' }), 'warn').includes('A.3-NO-FILES'))
  // 正对照：有 files 就不命中
  assert.equal(rulesOf(verifyPackage(makePackage(baselineManifest()), { profile: 'third-party' }), 'warn').includes('A.3-NO-FILES'), false)
})

test('A.3-PUBLISH-REGISTRY：repo 档 publishConfig.registry 缺失/非 https ⇒ error（第三方档不判）', () => {
  for (const publishConfig of [{ access: 'public' }, { access: 'public', registry: 'http://npm.internal/' }, { access: 'public', registry: '' }]) {
    const dir = makePackage(repoSafeManifest({ publishConfig }))
    const repo = verifyPackage(dir, { profile: 'repo' })
    assert.ok(
      rulesOf(repo).includes('A.3-PUBLISH-REGISTRY'),
      `repo 档应判 A.3-PUBLISH-REGISTRY（${JSON.stringify(publishConfig)}），实际 ${JSON.stringify(rulesOf(repo))}`,
    )
    // 同一份 manifest 在第三方档不该被「发到哪个 registry」判死
    const thirdParty = verifyPackage(dir, { profile: 'third-party' })
    assert.equal(rulesOf(thirdParty).includes('A.3-PUBLISH-REGISTRY'), false)
  }
  // 正对照：https registry 不命中
  assert.equal(
    rulesOf(verifyPackage(makePackage(repoSafeManifest()), { profile: 'repo' })).includes('A.3-PUBLISH-REGISTRY'),
    false,
  )
})

// ── C.1-CORUM-DEP-SHOULD-BE-PEER（`@corum/*` 是宿主提供的库，第三方应放 peer） ──
//
// 事实来源：`docs/user-management/desktop/EVIDENCE/step7-11-realdep-e2e.md` ——
// `dependencies: {"@corum/plugin-sdk": "^0.7.0"}` 的第三方插件，装完 SDK **真落地**进
// `profiles/web/node_modules/@corum/plugin-sdk`，但每次 boot 的 `pruneShadowingProfileModules()`
// 会把它删掉（三次重启三次复现），插件改从闭包解析。「装了又被 prune、版本可能被闭包
// 静默替换」这件事**必须有人说话**，所以判 warn（不判 error：装了确实能用，只是不可靠）。
test('C.1-CORUM-DEP-SHOULD-BE-PEER：third-party 档 @corum/* 在 dependencies ⇒ warn', () => {
  const dir = makePackage(baselineManifest({
    dependencies: { '@corum/plugin-sdk': '^0.7.0' },
  }))
  const result = verifyPackage(dir, { profile: 'third-party' })
  assert.deepEqual(result.errors, [], `只是 warn，不该有 error：${JSON.stringify(result.errors)}`)
  assert.deepEqual(rulesOf(result, 'warn'), ['C.1-CORUM-DEP-SHOULD-BE-PEER'])

  const [hit] = result.warns
  // 消息必须自己说清三件事：是哪个包哪个 range、为什么不行、正确做法是什么。
  assert.match(hit.message, /@corum\/plugin-sdk@\^0\.7\.0/, '带包名 + 声明的 range')
  assert.match(hit.message, /prune/, '说明「装了又被 prune 删掉」')
  assert.match(hit.message, /静默/, '说明「版本可能被闭包静默替换」')
  assert.match(hit.message, /peerDependencies/, '给出正确做法')
})

test('C.1-CORUM-DEP-SHOULD-BE-PEER：多个 / mixed scope 的 dependencies 计数与列举都对', () => {
  const multi = makePackage(baselineManifest({
    dependencies: {
      '@corum/plugin-sdk': '^0.7.0',
      '@corum/corum-ui-base': '^0.7.0',
      '@acme/gizmo': '^1.2.3',
      semver: '^7.6.3',
    },
  }))
  const result = verifyPackage(multi, { profile: 'third-party' })
  const hits = result.warns.filter(w => w.rule === 'C.1-CORUM-DEP-SHOULD-BE-PEER')
  assert.equal(hits.length, 1, `同类命中收成 1 条（按包聚合）：${JSON.stringify(result.warns)}`)
  assert.match(hits[0].message, /2 个/, '只数 @corum/*，非 corum 的第三方依赖不计')
  assert.equal(rulesOf(result, 'warn').includes('B.5-DSH-IN-DEPS'), false, '@acme/* / semver 不该命中 dsh 判据')

  // 正对照：一条 @corum/* 都没有 ⇒ 该规则完全不出现
  assert.equal(
    rulesOf(verifyPackage(makePackage(baselineManifest({
      dependencies: { '@acme/gizmo': '^1.2.3' },
    })), { profile: 'third-party' }), 'warn').includes('C.1-CORUM-DEP-SHOULD-BE-PEER'),
    false,
  )
})

test('C.1-CORUM-DEP-SHOULD-BE-PEER 正对照：放 peerDependencies / devDependencies 都不命中', () => {
  const inPeer = makePackage(baselineManifest({
    peerDependencies: { '@corum/plugin-sdk': '^0.7.0' },
  }))
  const peerResult = verifyPackage(inPeer, { profile: 'third-party' })
  assert.deepEqual(peerResult.warns, [], `peer 是正确形态，不该有 warn：${JSON.stringify(peerResult.warns)}`)
  assert.deepEqual(peerResult.errors, [])

  // devDependencies 也不判：那是**构建期**用 SDK 编译，不进安装树、不会被 prune 删。
  const inDev = makePackage(baselineManifest({
    devDependencies: { '@corum/plugin-sdk': '^0.7.0' },
  }))
  assert.deepEqual(rulesOf(verifyPackage(inDev, { profile: 'third-party' }), 'warn'), [])
})

test('C.1-CORUM-DEP-SHOULD-BE-PEER：repo 档不判（仓内 workspace:* 是正常的构建期依赖）', () => {
  const dir = makePackage(repoSafeManifest({
    dependencies: { '@corum/corum-ui-base': 'workspace:*', '@corum/corum-rpc-client': 'workspace:*' },
  }))
  const repo = verifyPackage(dir, { profile: 'repo' })
  assert.deepEqual(repo.errors, [], `repo 档不该因这条出新 error：${JSON.stringify(repo.errors)}`)
  assert.equal(
    rulesOf(repo, 'warn').includes('C.1-CORUM-DEP-SHOULD-BE-PEER'),
    false,
    '仓内包用 workspace:* 是正常的构建期依赖（同一棵树 = 同一份源码），不该判',
  )
})

test('C.1-CORUM-DEP-SHOULD-BE-PEER：CLI 真输出里能看见（warn 不阻断，--strict 才失败）', () => {
  const dir = makePackage(baselineManifest({ dependencies: { '@corum/plugin-sdk': '^0.7.0' } }))
  const plain = runCli([`--profile=third-party`, `--dir=${dir}`])
  assert.equal(plain.status, 0, `warn 不该让非 strict 失败：\n${plain.stdout}${plain.stderr}`)
  assert.match(plain.stdout, /C\.1-CORUM-DEP-SHOULD-BE-PEER/)
  assert.match(plain.stdout, /结论：error 0 \/ warn 1/)
  assert.equal(runCli([`--profile=third-party`, `--dir=${dir}`, '--strict']).status, 1, '--strict 下这条 warn 应判失败')
})
