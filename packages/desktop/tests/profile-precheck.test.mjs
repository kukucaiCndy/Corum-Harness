import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  precheckProfileBundles,
  loadProfileWithSkip,
  writeBootDiagnostics,
  removeBundleFromManifest,
  checkCompat,
  BOOT_DIAGNOSTICS_FILENAME,
} from '../lib/types/host/profile-precheck.js'

/**
 * 预检层是「第三方装错插件不该整机起不来」的唯一保障。它的失败形态是
 * **静默放行坏 bundle**（然后 boot 内部 fail-hard，用户看到卡住的启动页），
 * 所以四关必须逐个钉死，而不是只测「能跑」。
 */

const HOST_VERSION = '0.6.0'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'corum-precheck-'))
  const anchorDir = join(root, 'anchor')
  const profileDir = join(root, 'profiles', 'web')
  mkdirSync(anchorDir, { recursive: true })
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  writeFileSync(join(anchorDir, 'package.json'), JSON.stringify({ name: 'anchor', version: HOST_VERSION }))
  return { root, anchorDir, anchor: join(anchorDir, 'package.json'), profileDir }
}

/**
 * 合规 patch 的默认形态：一条**不带 id** 的 `insert:` 行（追加到组件树根）。
 * 关 5（`no-insert`，2026-11-28 幽灵安装）要求第三方 bundle 至少有这一行。
 */
const INSERT_PATCH = "- insert:\n    - id: fixture-row\n      name: '@fixture/good'\n"

function writeBundle(ctx, name, { patch = 'cordis.patch.yml', patchBody = INSERT_PATCH, compat } = {}) {
  const dir = join(ctx.anchorDir, 'node_modules', name)
  mkdirSync(dir, { recursive: true })
  // `patch: null` = 刻意「不声明 dsh.bundle」（`undefined` 会落回默认值，测不出关 2）
  const manifest = { name, version: '0.1.0', ...(patch === null ? {} : { dsh: { bundle: { patch } } }) }
  if (compat !== undefined) manifest.corum = { plugin: compat }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  if (patch !== null && patchBody !== null) writeFileSync(join(dir, patch), patchBody)
  return dir
}

function writeProfile(ctx, bundles) {
  writeFileSync(
    join(ctx.profileDir, 'package.json'),
    JSON.stringify({ name: 'web', dsh: { profile: { bundles } }, corum: { marker: 'keep-me' } }),
  )
}

test('关 1：包解析不到 ⇒ skipped[unresolved]，其余照常', () => {
  const ctx = fixture()
  writeBundle(ctx, '@fixture/good', { compat: { api: 1, host: '>=0.6.0 <0.7.0', kind: 'bundle' } })
  writeProfile(ctx, ['@fixture/good', '@fixture/ghost'])
  const result = precheckProfileBundles({
    binName: 'test',
    profileDir: ctx.profileDir,
    installAnchor: ctx.anchor,
    hostVersion: HOST_VERSION,
  })
  assert.deepEqual(result.accepted.map(b => b.packageName), ['@fixture/good'])
  assert.equal(result.skipped.length, 1)
  assert.equal(result.skipped[0].packageName, '@fixture/ghost')
  assert.equal(result.skipped[0].reason, 'unresolved')
  rmSync(ctx.root, { recursive: true, force: true })
})

test('关 2：包在但没声明 dsh.bundle.patch ⇒ skipped[not-a-bundle]', () => {
  const ctx = fixture()
  writeBundle(ctx, '@fixture/lib', { patch: null })
  writeProfile(ctx, ['@fixture/lib'])
  const result = precheckProfileBundles({
    binName: 'test', profileDir: ctx.profileDir, installAnchor: ctx.anchor, hostVersion: HOST_VERSION,
  })
  assert.equal(result.accepted.length, 0)
  assert.equal(result.skipped[0].reason, 'not-a-bundle')
  rmSync(ctx.root, { recursive: true, force: true })
})

test('关 3：patch 文件不存在 / 解析失败 ⇒ skipped[bad-patch]', () => {
  const ctxMissing = fixture()
  writeBundle(ctxMissing, '@fixture/broken', { patch: 'nope.yml', patchBody: null, compat: { api: 1, host: '>=0.6.0 <0.7.0' } })
  writeProfile(ctxMissing, ['@fixture/broken'])
  const missing = precheckProfileBundles({
    binName: 'test', profileDir: ctxMissing.profileDir, installAnchor: ctxMissing.anchor, hostVersion: HOST_VERSION,
  })
  assert.equal(missing.skipped[0].reason, 'bad-patch')
  assert.match(missing.skipped[0].detail, /不存在/)
  rmSync(ctxMissing.root, { recursive: true, force: true })

  const ctxBad = fixture()
  // YAML 结构非法（顶层必须是数组）——loadOverlayPatches 会抛。
  writeBundle(ctxBad, '@fixture/bad-yaml', { patchBody: 'just a scalar\n', compat: { api: 1, host: '>=0.6.0 <0.7.0' } })
  writeProfile(ctxBad, ['@fixture/bad-yaml'])
  const bad = precheckProfileBundles({
    binName: 'test', profileDir: ctxBad.profileDir, installAnchor: ctxBad.anchor, hostVersion: HOST_VERSION,
  })
  assert.equal(bad.accepted.length, 0)
  assert.equal(bad.skipped[0].reason, 'bad-patch')
  rmSync(ctxBad.root, { recursive: true, force: true })
})

test('关 4：api 不在支持集 / host 不满足 ⇒ skipped[incompatible]', () => {
  const ctx = fixture()
  writeBundle(ctx, '@fixture/newer', { compat: { api: 2, host: '>=0.6.0 <0.7.0', kind: 'bundle' } })
  writeBundle(ctx, '@fixture/future', { compat: { api: 1, host: '>=0.7.0 <0.8.0', kind: 'bundle' } })
  writeProfile(ctx, ['@fixture/newer', '@fixture/future'])
  const result = precheckProfileBundles({
    binName: 'test', profileDir: ctx.profileDir, installAnchor: ctx.anchor, hostVersion: HOST_VERSION,
  })
  assert.equal(result.accepted.length, 0)
  assert.deepEqual(result.skipped.map(s => s.reason), ['incompatible', 'incompatible'])
  assert.match(result.skipped[0].detail, /api 2/)
  assert.match(result.skipped[1].detail, /0\.7\.0/)
  rmSync(ctx.root, { recursive: true, force: true })
})

test('关 5：第三方 bundle 的 patch 没有 insert 行 ⇒ skipped[no-insert]（幽灵安装，2026-11-28）', () => {
  const ctx = fixture()
  // staging 实测的形态：patch 全文只有 `- id: X / disabled: false`
  writeBundle(ctx, '@fixture/ghost-install', {
    patchBody: '- id: ghost-install\n  disabled: false\n',
    compat: { api: 1, host: '>=0.6.0 <0.7.0', kind: 'bundle' },
  })
  // `insert: []` 同样进不了组件树 ⇒ 同判
  writeBundle(ctx, '@fixture/empty-insert', {
    patchBody: '- insert: []\n',
    compat: { api: 1, host: '>=0.6.0 <0.7.0', kind: 'bundle' },
  })
  writeProfile(ctx, ['@fixture/ghost-install', '@fixture/empty-insert'])
  const result = precheckProfileBundles({
    binName: 'test', profileDir: ctx.profileDir, installAnchor: ctx.anchor, hostVersion: HOST_VERSION,
  })
  assert.equal(result.accepted.length, 0, '没有 insert 的包不该被接受（它的 patch 一行也进不了组合）')
  assert.deepEqual(result.skipped.map(s => s.reason), ['no-insert', 'no-insert'])
  // 原因要人能读：说清「看不到 / 卸不掉」与正确写法（启动页直接展示这段文字）
  assert.match(result.skipped[0].detail, /永远不会进 composition/)
  assert.match(result.skipped[0].detail, /卸载/)
  assert.match(result.skipped[0].detail, /- insert:/)
  rmSync(ctx.root, { recursive: true, force: true })
})

test('关 5 正对照：带 insert 行的第三方包 / 宿主自带的 id 定向 patch 都照常接受', () => {
  const ctx = fixture()
  writeBundle(ctx, '@fixture/with-insert', { compat: { api: 1, host: '>=0.6.0 <0.7.0', kind: 'bundle' } })
  // 官方基座包与运行期 bundle 靠 id 定向的 disabled 行工作：必须放行，否则宿主自己就被判死。
  writeBundle(ctx, '@deepseek-ai/dsh-base', { patchBody: '- id: whatever\n  disabled: true\n' })
  writeBundle(ctx, 'corum-desktop-runtime', { patchBody: '- id: whatever\n  disabled: true\n' })
  writeProfile(ctx, ['@fixture/with-insert', '@deepseek-ai/dsh-base', 'corum-desktop-runtime'])
  const result = precheckProfileBundles({
    binName: 'test', profileDir: ctx.profileDir, installAnchor: ctx.anchor, hostVersion: HOST_VERSION,
  })
  assert.deepEqual(
    result.accepted.map(b => b.packageName),
    ['@fixture/with-insert', '@deepseek-ai/dsh-base', 'corum-desktop-runtime'],
  )
  assert.equal(result.skipped.length, 0)
  rmSync(ctx.root, { recursive: true, force: true })
})

test('关 5 与 loadProfileWithSkip 串联：幽灵包进 skipped[] 并被排除出 layer 栈', () => {
  const ctx = fixture()
  writeBundle(ctx, '@fixture/ghost-install', { patchBody: '- id: ghost-install\n  disabled: true\n' })
  writeBundle(ctx, '@fixture/good', { compat: { api: 1, host: '>=0.6.0 <0.7.0', kind: 'bundle' } })
  writeProfile(ctx, ['@fixture/good', '@fixture/ghost-install'])
  const result = loadProfileWithSkip({
    binName: 'test', profileName: 'web', installAnchor: ctx.anchor, hostVersion: HOST_VERSION, home: ctx.root,
  })
  assert.equal(result.filtered, true, '有 skip 时必须走自建 layer 栈（把幽灵包剔出去）')
  assert.deepEqual(result.profile.layers.map(layer => layer.packageName), ['@fixture/good'])
  assert.deepEqual(result.skipped.map(s => s.reason), ['no-insert'])
  // 官方 Profile.skippedBundles 投影同样带上原因（启动页从诊断文件读这条）
  assert.equal(result.profile.skippedBundles.length, 1)
  assert.match(result.profile.skippedBundles[0].reason, /no-insert/)
  rmSync(ctx.root, { recursive: true, force: true })
})

test('无 corum.plugin 声明 ⇒ 放行 + 记入 undeclared（legacy 兼容）', () => {
  const ctx = fixture()
  writeBundle(ctx, '@fixture/legacy')
  writeProfile(ctx, ['@fixture/legacy'])
  const result = precheckProfileBundles({
    binName: 'test', profileDir: ctx.profileDir, installAnchor: ctx.anchor, hostVersion: HOST_VERSION,
  })
  assert.deepEqual(result.accepted.map(b => b.packageName), ['@fixture/legacy'])
  assert.deepEqual(result.undeclared, ['@fixture/legacy'])
  assert.equal(result.skipped.length, 0)
  rmSync(ctx.root, { recursive: true, force: true })
})

test('checkCompat：语义化范围与非法声明逐条判', () => {
  const ctx = { hostVersion: HOST_VERSION, supportedApis: [1] }
  assert.equal(checkCompat({ api: 1, host: '>=0.6.0 <0.7.0', kind: 'bundle' }, ctx), undefined)
  assert.match(checkCompat(undefined, ctx), /不是对象/)
  assert.match(checkCompat({ host: '>=0.6.0' }, ctx), /api 缺失/)
  assert.match(checkCompat({ api: 1 }, ctx), /host 缺失/)
  assert.match(checkCompat({ api: 1, host: 'not-a-range' }, ctx), /不是合法 semver range/)
  assert.match(checkCompat({ api: 1, host: '*', kind: 'weird' }, ctx), /kind/)
})

test('loadProfileWithSkip：有坏 bundle 时 filtered=true 且 layer 栈里没有它', () => {
  const ctx = fixture()
  writeBundle(ctx, '@fixture/good', { compat: { api: 1, host: '>=0.6.0 <0.7.0', kind: 'bundle' } })
  writeProfile(ctx, ['@fixture/ghost', '@fixture/good'])
  const loaded = loadProfileWithSkip({
    binName: 'test',
    profileName: 'web',
    installAnchor: ctx.anchor,
    hostVersion: HOST_VERSION,
    home: ctx.root,
  })
  assert.equal(loaded.filtered, true)
  assert.deepEqual(loaded.profile.layers.map(l => l.packageName), ['@fixture/good'])
  assert.equal(loaded.skipped.length, 1)
  assert.equal(loaded.profile.name, 'web')
  rmSync(ctx.root, { recursive: true, force: true })
})

test('loadProfileWithSkip：全绿时走官方路径（filtered=false）', () => {
  const ctx = fixture()
  writeBundle(ctx, '@fixture/good', { compat: { api: 1, host: '>=0.6.0 <0.7.0', kind: 'bundle' } })
  writeProfile(ctx, ['@fixture/good'])
  const loaded = loadProfileWithSkip({
    binName: 'test',
    profileName: 'web',
    installAnchor: ctx.anchor,
    hostVersion: HOST_VERSION,
    home: ctx.root,
  })
  assert.equal(loaded.filtered, false)
  assert.deepEqual(loaded.profile.layers.map(l => l.packageName), ['@fixture/good'])
  rmSync(ctx.root, { recursive: true, force: true })
})

test('诊断文件：写入可读、内容含 skipped 明细', () => {
  const ctx = fixture()
  const path = writeBootDiagnostics(ctx.root, {
    generatedAt: '2026-10-21T00:00:00.000Z',
    hostVersion: HOST_VERSION,
    profileName: 'web',
    supportedApis: [1],
    skipped: [{ packageName: '@fixture/ghost', reason: 'unresolved', detail: 'cannot resolve' }],
    undeclared: [],
  })
  assert.equal(path, join(ctx.root, BOOT_DIAGNOSTICS_FILENAME))
  const parsed = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(parsed.skipped[0].packageName, '@fixture/ghost')
  assert.equal(parsed.hostVersion, HOST_VERSION)
  rmSync(ctx.root, { recursive: true, force: true })
})

test('removeBundleFromManifest：摘掉目标包、保留其余、不改入参', () => {
  const manifest = { name: 'web', dsh: { profile: { bundles: ['a', 'bad', 'b'] } }, corum: { marker: 'keep-me' } }
  const result = removeBundleFromManifest(manifest, 'bad')
  assert.equal(result.removed, true)
  assert.deepEqual(result.manifest.dsh.profile.bundles, ['a', 'b'])
  // 无关字段必须原样保留（旧夹具用的是已废弃的 patchReload，见 issue #244 缺陷 3）
  assert.equal(result.manifest.corum.marker, 'keep-me')
  // 入参一字未动（纯函数）
  assert.deepEqual(manifest.dsh.profile.bundles, ['a', 'bad', 'b'])
})

test('removeBundleFromManifest：目标不在列表 ⇒ removed=false 且原样返回', () => {
  const manifest = { dsh: { profile: { bundles: ['a'] } } }
  const result = removeBundleFromManifest(manifest, 'ghost')
  assert.equal(result.removed, false)
  assert.equal(result.manifest, manifest)
})

test('removeBundleFromManifest：没有 bundles 字段 ⇒ 安全返回', () => {
  assert.equal(removeBundleFromManifest({}, 'a').removed, false)
  assert.equal(removeBundleFromManifest({ dsh: {} }, 'a').removed, false)
})
