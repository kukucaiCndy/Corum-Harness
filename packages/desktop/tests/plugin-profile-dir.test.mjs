/**
 * **profile 目录单一来源**回归网（2026-12 修：同一概念两处实现）。
 *
 * ## 这一组挡的是什么
 *
 * profile 目录 = `$CORUM_HOME/profiles/<CORUM_DESKTOP_PROFILE|web>`。它的路径此前有**两份**
 * 实现：
 *
 * | 位置 | 路径来源 | 换 profile 时 |
 * |---|---|---|
 * | `plugin-manager.ts` 的 `runPnpm` / `reconcilePlugins` / `rejectUnloadableBundle` | `profileDir()`（读环境变量） | 跟着变 ✅ |
 * | `plugin-link-install.ts` 的四处（包链接 / 卸载链接 / manifest 读写 / 迁移） | **硬编码 `profiles/web`** | 不变 ❌ |
 *
 * ⇒ `CORUM_DESKTOP_PROFILE` 不是 `web` 时：**链接写进 `profiles/web/`，而 `reconcilePlugins`
 * 写进 `profiles/<别的>/`** ⇒ 「安装成功但重启永不加载」，而且**零报错**（两处各写各的，
 * 谁都不觉得错）。与早前修过的 `derive_backup_dir` 被算在 `apply_profile` 之前是同一类跨概念
 * 漂移：一份状态有两个写入者/两个路径来源。
 *
 * ## 用例怎么保证「有人改回硬编码」会变红
 *
 *  - **A/B/C/E 是行为判据**：传入/设成 `alt` profile，断言链接、manifest、bundles 全落在
 *    `profiles/alt`，且 `profiles/web` 一处都没被写。把任一处改回 `web` ⇒ 断言直接红。
 *  - **D 是口径判据**：直接读源码断言 `plugin-link-install.ts` 里**没有任何 `'web'` 字面量**
 *    —— 行为断言只能覆盖被走到的那几个分支，源码判据覆盖「新加第五处硬编码」。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { PROFILES_DIR } from '@deepseek-ai/dsh-app-boot'
import { CorumPluginManager } from '../lib/types/host/plugin-manager.js'

const LINK_MODULE = pathToFileURL(join(import.meta.dirname, '..', 'lib', 'types', 'host', 'plugin-link-install.js')).href

/** 模板自带的 bundle（非依赖）—— reconcile 绝不能碰它。 */
const TEMPLATE_BUNDLE = '@deepseek-ai/dsh-base'

/** 合规 patch：一条 `insert:` 挂载行（与 `examples/hello-plugin` 同形态）。 */
const INSERT_PATCH = "- insert:\n    - id: hello-local\n      name: '@acme/hello-local'\n"

/** 合法 client 半：宿主形态的 `window.__ModuleLoader__.load({ id, factory })`。 */
const CLIENT_SOURCE = "window.__ModuleLoader__.load({ id: '@acme/hello-local', factory: (require) => {} })\n"

/** 当前 profile 名（本组用例的主角：**不是** `web`，这样硬编码 `web` 必红）。 */
const ALT = 'alt'

/**
 * 造一个 home：`profiles/node_modules`（依赖面）、`profiles/web`、`profiles/alt` 各一套。
 *
 * 两个 profile 都造出来是**刻意的**：判据是「写对了 alt ∧ 没写 web」，缺了 web 那一份，
 * 「误写到 web」就只是 ENOENT（噪声），而不是一条明确的断言。
 */
function makeHome(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'corum-profile-dir-')))
  mkdirSync(join(home, PROFILES_DIR, 'node_modules'), { recursive: true })
  for (const profile of ['web', ALT]) {
    const dir = join(home, PROFILES_DIR, profile)
    mkdirSync(join(dir, 'node_modules'), { recursive: true })
    writeFileSync(
      join(dir, 'package.json'),
      `${JSON.stringify({
        name: `corum-profile-${profile}`,
        version: '0.0.0',
        dependencies: {},
        dsh: { profile: { bundles: [TEMPLATE_BUNDLE] } },
      }, null, 2)}\n`,
    )
  }
  process.env.CORUM_HOME = home
  process.env.CORUM_DESKTOP_PROFILE = ALT
  t.after(() => {
    assert.ok(home.startsWith(realpathSync(tmpdir()) + sep), `临时目录必须在 tmp 下：${home}`)
    rmSync(home, { recursive: true, force: true })
    delete process.env.CORUM_HOME
    delete process.env.CORUM_DESKTOP_PROFILE
  })
  return {
    home,
    altDir: join(home, PROFILES_DIR, ALT),
    webDir: join(home, PROFILES_DIR, 'web'),
  }
}

/** 造一个「本地目录」形式的插件源（模拟扩展包宿营地 / 用户手选的目录）。 */
function makeLocalPlugin(root) {
  const name = '@acme/hello-local'
  mkdirSync(join(root, 'lib'), { recursive: true })
  writeFileSync(
    join(root, 'package.json'),
    `${JSON.stringify({
      name,
      version: '1.0.0',
      type: 'module',
      exports: { '.': './lib/index.js', './package.json': './package.json', './client': './lib/client.js' },
      dsh: {
        bundle: { patch: 'cordis.patch.yml' },
        client: { platform: 'web', inject: ['@deepseek-ai/dsh-client-ui-slots'] },
      },
      corum: { plugin: { api: 1, host: '>=0.6.0 <0.9.0', kind: 'bundle' } },
    }, null, 2)}\n`,
  )
  writeFileSync(join(root, 'lib', 'index.js'), 'export function apply(ctx) {}\n')
  writeFileSync(join(root, 'lib', 'client.js'), CLIENT_SOURCE)
  writeFileSync(join(root, 'cordis.patch.yml'), INSERT_PATCH)
  return name
}

/**
 * 只留代码行（去掉 `//` 行注释与 `/** … *\/` 块注释的行）。
 *
 * 注释里提到 `'web'` 是在**解释这个坑**，不该算成「一处路径来源」；但代码里出现就是新的一份实现。
 */
function codeOnly(source) {
  return source
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim()
      return !trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('/*')
    })
    .join('\n')
}

/** 读 profile manifest。 */
function readManifest(profileDir) {
  return JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
}

/** 该包在 profile 的 node_modules 里是不是符号链接。 */
function isLink(profileDir, packageName) {
  try {
    return lstatSync(join(profileDir, 'node_modules', packageName)).isSymbolicLink()
  } catch {
    return false
  }
}

/** 该路径在盘上存在吗（`lstat` 口径，不跟随链接）。 */
function exists(path) {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

// ── A：模块层（不动 pnpm、不走 manager） ──────────────────────────────────────
test('A：`profileDir` 指向 alt ⇒ 包链接落在 profiles/alt/node_modules，profiles/web 一字不动', async (t) => {
  const { linkInstallLocalPlugin } = await import(LINK_MODULE)
  const { home, altDir, webDir } = makeHome(t)
  const src = join(home, 'src', 'hello-local')
  const name = makeLocalPlugin(src)

  const r = linkInstallLocalPlugin({ home, profileDir: altDir, dir: src })
  assert.equal(r.ok, true, r.log)

  // 正判据：链接 + 记账都在 alt
  assert.equal(
    isLink(altDir, name),
    true,
    `包链接必须落在传入的 profile 目录里：${join(altDir, 'node_modules', name)}`,
  )
  assert.match(
    readManifest(altDir).dependencies[name] ?? '',
    /^link:/,
    'manifest 必须读写**同一个** profile 目录（否则一次 pnpm install 就把链接换回副本）',
  )

  // 反判据：web 一份都不许被写（这就是「装成功但重启永不加载」的那个静默形态）
  assert.equal(
    exists(join(webDir, 'node_modules', name)),
    false,
    `不许写到另一个 profile：${join(webDir, 'node_modules', name)}（硬编码 web 的实现在这条必红）`,
  )
  assert.equal(
    readManifest(webDir).dependencies[name],
    undefined,
    `不许把依赖记到另一个 profile 的 manifest：${join(webDir, 'package.json')}`,
  )
})

// ── B：卸载同源 ───────────────────────────────────────────────────────────────
test('B：卸载从**同一个** profile 目录删链接（不许去删另一个 profile 里的同名链接）', async (t) => {
  const { linkInstallLocalPlugin, linkUninstallLocalPlugin } = await import(LINK_MODULE)
  const { home, altDir, webDir } = makeHome(t)
  const src = join(home, 'src', 'hello-local')
  const name = makeLocalPlugin(src)

  assert.equal(linkInstallLocalPlugin({ home, profileDir: altDir, dir: src }).ok, true)
  // web 里放一条同名的「干扰链接」：卸载若从 web 删，就会删掉它而不是 alt 那条
  mkdirSync(join(webDir, 'node_modules', '@acme'), { recursive: true })
  symlinkSync(src, join(webDir, 'node_modules', name), 'dir')

  const r = linkUninstallLocalPlugin({ profileDir: altDir, packageName: name })
  assert.equal(r.ok, true)
  assert.equal(r.changed, true, 'alt 里那条链接必须被删掉（changed=true）')
  assert.equal(isLink(altDir, name), false, 'alt 的链接必须消失')
  assert.equal(
    exists(join(webDir, 'node_modules', name)),
    true,
    'web 里那条不是本次安装建的，删除操作不许波及它（说明删的是传入的 profile 目录）',
  )
})

// ── C：端到端（`CORUM_DESKTOP_PROFILE=alt` 走 manager.install） ────────────────
test('C：`CORUM_DESKTOP_PROFILE=alt` 时 install(file:) ⇒ 链接/依赖/bundles 全落 alt，web 未被写', async (t) => {
  const { home, altDir, webDir } = makeHome(t)
  const src = join(home, 'src', 'hello-local')
  const name = makeLocalPlugin(src)

  const calls = []
  const manager = new CorumPluginManager(new Context())
  manager.runPnpm = async (args) => {
    calls.push(args)
    return { ok: true, restartRequired: true }
  }

  const result = await manager.install(`file:${src}`)
  assert.equal(result.ok, true, `本地目录安装应成功：${result.log}`)

  // 链接与记账（plugin-link-install 那一侧）
  assert.equal(isLink(altDir, name), true, `链接必须在 profiles/${ALT}/node_modules 下：${join(altDir, 'node_modules', name)}`)
  assert.match(readManifest(altDir).dependencies[name] ?? '', /^link:/, 'alt 的 dependencies 必须记为 link:')
  // 装载通道（reconcilePlugins 那一侧）—— 两侧**必须**是同一个目录，否则「装了永不加载」
  assert.ok(
    (readManifest(altDir).dsh?.profile?.bundles ?? []).includes(name),
    `alt 的 dsh.profile.bundles 必须含该包，实际：${JSON.stringify(readManifest(altDir).dsh?.profile?.bundles)}`,
  )

  // 反判据：web 的**两份**记录都没被碰
  assert.equal(exists(join(webDir, 'node_modules', name)), false, `不许在 profiles/web 下留链接：${join(webDir, 'node_modules', name)}`)
  assert.equal(readManifest(webDir).dependencies[name], undefined, '不许把依赖写进 profiles/web/package.json')
  assert.deepEqual(
    readManifest(webDir).dsh?.profile?.bundles ?? [],
    [TEMPLATE_BUNDLE],
    '不许把包名写进 profiles/web 的 bundles',
  )
  assert.deepEqual(calls, [], '本地目录支不该调用 pnpm')
})

// ── E：每次启动跑的迁移也要修**当前** profile ────────────────────────────────
test('E：`migrateToLinks` 只修传入的那个 profile（实体副本 → 链接）', async (t) => {
  const { migrateToLinks } = await import(LINK_MODULE)
  const { home, altDir, webDir } = makeHome(t)
  const src = join(home, 'extension-packs', 'demo-pack', 'plugins-src', 'hello-local')
  const name = makeLocalPlugin(src)
  // 两个 profile 里都放「旧版 pnpm 留下的实体副本」
  for (const dir of [altDir, webDir]) {
    const copy = join(dir, 'node_modules', name)
    mkdirSync(join(copy, 'lib'), { recursive: true })
    writeFileSync(join(copy, 'package.json'), JSON.stringify({ name }), 'utf8')
    assert.equal(isLink(dir, name), false, '前置：两个 profile 里都是实体副本')
  }

  const migrated = migrateToLinks({ home, profileDir: altDir })
  assert.equal(migrated.length, 1, `只该修 alt 那一份，实际修了 ${migrated.length} 个`)
  assert.equal(migrated[0].name, name)
  assert.equal(isLink(altDir, name), true, 'alt 的实体副本必须被换成链接')
  assert.equal(isLink(webDir, name), false, 'web 不在本次修复范围（换了 profile 也不许去动它）')
})

// ── D：口径判据（冻住「新加第五处硬编码」） ───────────────────────────────────
test('D：路径来源只剩一处 —— `plugin-link-install.ts` 里没有任何 `\'web\'` 字面量', () => {
  const linkSource = readFileSync(new URL('../src/host/plugin-link-install.ts', import.meta.url), 'utf8')
  assert.deepEqual(
    linkSource.match(/['"]web['"]/g) ?? [],
    [],
    '`plugin-link-install.ts` 不许再写 profile 名的字面量：profile 目录由调用方以 `profileDir` 传入'
      + '（硬编码 web ⇒ 换 CORUM_DESKTOP_PROFILE 后链接与 reconcile 写进两个目录，装成功但永不加载）',
  )
  // profile 选择只允许留在 manager 的 profileDir() 一处
  const managerSource = codeOnly(readFileSync(new URL('../src/host/plugin-manager.ts', import.meta.url), 'utf8'))
  const webLiterals = managerSource.match(/['"]web['"]/g) ?? []
  assert.equal(
    webLiterals.length,
    1,
    `profile 名只允许出现在 profileDir() 的兜底里，实际 ${webLiterals.length} 处：`
      + '多出来的那处必然是一份新的路径来源（同一概念两处实现）',
  )
  const profileDirBody = managerSource.slice(managerSource.indexOf('private profileDir(): string {'))
  assert.match(
    profileDirBody.slice(0, profileDirBody.indexOf('}')),
    /CORUM_DESKTOP_PROFILE \?\? 'web'/,
    '唯一那处必须是 profileDir() 读环境变量的兜底',
  )
})
