/**
 * `diagnoseCorumDepDrift` 的行为契约（`C.1-CORUM-DEP-SHOULD-BE-PEER` 的运行期那一半）。
 *
 * ## 这条诊断要防的是「静默失真」
 *
 * 真机事实（`docs/user-management/desktop/EVIDENCE/step7-11-realdep-e2e.md`）：
 * 第三方插件把 `@corum/plugin-sdk` 写进 `dependencies` ⇒ 它真被装进
 * `profiles/web/node_modules/@corum/plugin-sdk`；但每次 boot 的
 * `pruneShadowingProfileModules()` 会把这个副本删掉（三次重启三次复现），插件回落到**闭包
 * 那一份**。闭包 0.8.0 对插件写的 `^0.7.0` 不满足时，插件照跑、**零诊断** —— 这条诊断就是
 * 那个「说话的人」。
 *
 * ## 这里钉住什么
 *
 * ① range 不被闭包版本满足 ⇒ 一条 drift（包名 / dependency / range / actual 都在）；
 * ② 满足 ⇒ 空（诊断不许对健康形态喊狼来了）；
 * ③ 闭包里**没有**该包 ⇒ 空（prune 不会删它，插件用自己那份，不存在替换）；
 * ④ range 不是合法 semver（`workspace:*` / `link:`）⇒ 空（判不了就不猜）；
 * ⑤ 非 `@corum/*` 的依赖、以及宿主自己的包（`@corum/*` 包自己的 dependencies）⇒ 空；
 * ⑥ profiles 目录不存在 / 包没有 package.json ⇒ 空，**不抛**（诊断不许影响启动）；
 * ⑦ 同一插件在多个 profile 里装着同一种错 ⇒ 只记一条（日志不刷屏）。
 * @module corum-desktop/tests/corum-dep-drift
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const { diagnoseCorumDepDrift } = await import('../lib/types/host/corum-dep-drift.js')

/** 造过的临时目录，测试结束统一清掉。 */
const created = []
process.on('exit', () => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

/** 写一个最小 package.json 到 `dir`。 */
function writePkg(dir, manifest) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
}

/**
 * 造一个 home 的 `profiles/` 根：
 * `plugins` = [{ profile, name, manifest }]，`closure` = { 包名: 版本 }（模拟安装闭包）。
 */
function makeHome({ plugins = [], closure = {}, profiles = ['web'] } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'corum-dep-drift-'))
  created.push(home)
  const profilesRoot = join(home, 'profiles')
  mkdirSync(profilesRoot, { recursive: true })
  for (const profile of profiles) mkdirSync(join(profilesRoot, profile, 'node_modules'), { recursive: true })
  for (const { profile = 'web', name, manifest } of plugins) {
    writePkg(join(profilesRoot, profile, 'node_modules', name), { name, ...manifest })
  }
  // 闭包目录：真的是磁盘上的目录（诊断要读它的 version），造在 home/closure 下。
  const closureMap = new Map()
  for (const [name, version] of Object.entries(closure)) {
    const dir = join(home, 'closure', name)
    writePkg(dir, { name, version })
    closureMap.set(name, dir)
  }
  return { home, profilesRoot, closure: closureMap }
}

const THIRD_PARTY = {
  name: 'acme-plugin',
  version: '1.0.0',
  dependencies: { '@corum/plugin-sdk': '^0.7.0' },
}

test('① 闭包版本不满足插件声明的 range ⇒ 一条 drift（带包名 + range + 实际版本）', () => {
  const { profilesRoot, closure } = makeHome({
    plugins: [{ name: 'acme-plugin', manifest: THIRD_PARTY }],
    closure: { '@corum/plugin-sdk': '0.8.0' },
  })
  const drift = diagnoseCorumDepDrift(profilesRoot, closure)
  assert.equal(drift.length, 1, JSON.stringify(drift))
  assert.deepEqual(drift[0], {
    profile: 'web',
    plugin: 'acme-plugin',
    dependency: '@corum/plugin-sdk',
    range: '^0.7.0',
    actual: '0.8.0',
  })
})

test('② 正对照：闭包版本满足 range ⇒ 空（健康形态不许喊狼来了）', () => {
  const { profilesRoot, closure } = makeHome({
    plugins: [{ name: 'acme-plugin', manifest: THIRD_PARTY }],
    closure: { '@corum/plugin-sdk': '0.7.4' },
  })
  assert.deepEqual(diagnoseCorumDepDrift(profilesRoot, closure), [])
})

test('③ 闭包里没有该包 ⇒ 空（prune 不会删它，插件用自己那份）', () => {
  const { profilesRoot, closure } = makeHome({
    plugins: [{ name: 'acme-plugin', manifest: THIRD_PARTY }],
    closure: {},
  })
  assert.deepEqual(diagnoseCorumDepDrift(profilesRoot, closure), [])
})

test('④ 非 semver range（workspace:* / link:）⇒ 空（判不了就不猜）', () => {
  for (const range of ['workspace:*', 'link:../sdk', 'file:./vendor/sdk', '']) {
    const { profilesRoot, closure } = makeHome({
      plugins: [{ name: 'acme-plugin', manifest: { name: 'acme-plugin', dependencies: { '@corum/plugin-sdk': range } } }],
      closure: { '@corum/plugin-sdk': '0.8.0' },
    })
    assert.deepEqual(diagnoseCorumDepDrift(profilesRoot, closure), [], `range=${JSON.stringify(range)}`)
  }
})

test('⑤ 非 @corum/* 的依赖 / 宿主自己的包 / peer 位置 ⇒ 空', () => {
  const nonCorum = makeHome({
    plugins: [{ name: 'acme-plugin', manifest: { name: 'acme-plugin', dependencies: { lodash: '^4.0.0' } } }],
    closure: { lodash: '5.0.0' },
  })
  assert.deepEqual(diagnoseCorumDepDrift(nonCorum.profilesRoot, nonCorum.closure), [], '非 @corum/* 不判')

  // profile 里的 @corum/* 包是宿主自己的包：它的 dependencies 是闭包内部的事。
  const hostOwn = makeHome({
    plugins: [{ name: '@corum/corum-platform', manifest: { name: '@corum/corum-platform', dependencies: { '@corum/plugin-sdk': '^7.0.0' } } }],
    closure: { '@corum/plugin-sdk': '0.8.0' },
    profiles: ['web'],
  })
  assert.deepEqual(diagnoseCorumDepDrift(hostOwn.profilesRoot, hostOwn.closure), [], '宿主自己的包不扫')

  // 正确形态：写在 peerDependencies ⇒ 根本不进判据（诊断只看 dependencies）。
  const inPeer = makeHome({
    plugins: [{ name: 'acme-plugin', manifest: { name: 'acme-plugin', peerDependencies: { '@corum/plugin-sdk': '^0.7.0' } } }],
    closure: { '@corum/plugin-sdk': '0.8.0' },
  })
  assert.deepEqual(diagnoseCorumDepDrift(inPeer.profilesRoot, inPeer.closure), [], 'peer 是正确形态')
})

test('⑥ 目录不存在 / 包目录没有 package.json ⇒ 空，不抛（诊断不许影响启动）', () => {
  assert.deepEqual(diagnoseCorumDepDrift(join(tmpdir(), 'corum-dep-drift-does-not-exist'), new Map()), [])
  const { profilesRoot, closure, home } = makeHome({
    plugins: [{ name: 'acme-plugin', manifest: THIRD_PARTY }],
    closure: { '@corum/plugin-sdk': '0.8.0' },
  })
  // 半装状态：目录在、manifest 坏了
  writeFileSync(join(home, 'profiles', 'web', 'node_modules', 'acme-plugin', 'package.json'), '{ 坏 json')
  assert.deepEqual(diagnoseCorumDepDrift(profilesRoot, closure), [])
})

test('⑦ 同一插件在两个 profile 里同一种错 ⇒ 只记一条（日志不刷屏），profile 字段保留第一个', () => {
  const { profilesRoot, closure } = makeHome({
    profiles: ['web', 'work'],
    plugins: [
      { profile: 'web', name: 'acme-plugin', manifest: THIRD_PARTY },
      { profile: 'work', name: 'acme-plugin', manifest: THIRD_PARTY },
    ],
    closure: { '@corum/plugin-sdk': '0.8.0' },
  })
  const drift = diagnoseCorumDepDrift(profilesRoot, closure)
  assert.equal(drift.length, 1, JSON.stringify(drift))
  assert.equal(drift[0].plugin, 'acme-plugin')
})

test('⑧ scope 包（@acme/plugin）也扫得到；profiles/node_modules 这一层不算 profile', () => {
  const { profilesRoot, closure } = makeHome({
    plugins: [{ name: '@acme/plugin', manifest: { name: '@acme/plugin', dependencies: { '@corum/plugin-sdk': '^0.6.0' } } }],
    closure: { '@corum/plugin-sdk': '0.8.0' },
  })
  assert.equal(diagnoseCorumDepDrift(profilesRoot, closure).length, 1)

  // `profiles/node_modules` 是闭包软链层，不是 profile：里面的东西不该被当成插件扫。
  const withClosureLayer = makeHome({
    plugins: [{ profile: 'node_modules', name: 'acme-plugin', manifest: THIRD_PARTY }],
    closure: { '@corum/plugin-sdk': '0.8.0' },
  })
  assert.deepEqual(diagnoseCorumDepDrift(withClosureLayer.profilesRoot, withClosureLayer.closure), [])
})
