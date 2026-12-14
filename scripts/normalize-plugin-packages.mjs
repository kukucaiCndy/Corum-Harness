/**
 * P0 package-field normalization for the plugin framework
 * (docs/plan/PLAN-2026-10-19-plugin-framework.md §3.2 / §A.3).
 *
 * One idempotent pass over every `packages/plugins/<group>/<name>/package.json`:
 *
 *   - `version`         → the root `package.json` version (single publish line,
 *                         §A.6: plugin packages follow the app version)
 *   - `publishConfig`   → `{ access: "public", registry: "https://registry.npmjs.org" }`
 *                         for every package we intend to publish
 *   - `private`         → removed for publishable packages, kept for the ones in
 *                         NOT_PUBLISHED (test placeholders)
 *   - `main`            → removed (spec §B.4 forbids it; `exports["."]` is the
 *                         single entry)
 *
 * Deliberately out of scope here: `exports` rewriting (the 4 `./src/**` sites are
 * package-specific and were fixed by hand in the same commit) and dependency
 * layering (§B.5). Those get their own guards in P1.
 *
 * Usage:
 *   node scripts/normalize-plugin-packages.mjs            # dry run (default)
 *   node scripts/normalize-plugin-packages.mjs --apply    # write
 *   node scripts/normalize-plugin-packages.mjs --check    # exit 1 when out of spec
 *
 * @module scripts/normalize-plugin-packages
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const PLUGIN_ROOT = join(ROOT, 'packages', 'plugins')
const PUBLISH_CONFIG = { access: 'public', registry: 'https://registry.npmjs.org' }

/**
 * 兼容声明（方案 §C.1）。corum 自己的 48 个包全部 `kind: "builtin"` —— 它们随应用一起
 * 发布、由 `packages/desktop/cordis.patch.yml` 统一挂载，不是第三方 bundle。
 * `api: 1` 覆盖的面见 `docs/PLUGIN-SPEC.md` §11 / 方案 §C.4：改 `definePlugin` 签名、
 * 改 manifest 语义、改公开层导出面、改 slot 注册协议 —— 任一即 `api + 1`。
 *
 * `host` 的 range **必须覆盖当前宿主版本**（宿主 `checkCompat()` 用
 * `semver.satisfies(hostVersion, host)` 判，不满足 ⇒ bundle 进 `skipped[]`、永不加载且零诊断）。
 * 所以它跟着宿主大版本一起走：宿主上 0.9.x 时这里要改成 `>=0.6.0 <1.0.0`（并同步
 * `packages/sdk/corum-plugin-sdk/bin/corum-plugin-init.mjs` 的 `HOST_RANGE`）。
 * 2026-12：`<0.7.0`（宿主已 0.8.3）让全仓 58 个包**全部装不上**，是 P0 缺陷；
 * 门禁 `C.1-HOST-UNSATISFIED`（`scripts/verify-plugin-spec.mjs`）现在是这件事的拦截器。
 * 2026-12-14：v0.9.0 发版时上界没跟上（仍 `<0.9.0`），pr-gate 的 `Plugin spec gate`
 * 报 54 条 `C.1-HOST-UNSATISFIED`、PR #265 三 job 全红 ⇒ 按上面那行改成 `<1.0.0`
 * （0.x 时代不必每次上界都抬一次）。
 */
const COMPAT_DECLARATION = { api: 1, host: '>=0.6.0 <1.0.0', kind: 'builtin' }

/**
 * Packages that stay out of npm forever (§A.2 「不发布」). They keep
 * `private: true` and get no `publishConfig`.
 *
 * The plan listed `corum-selftest-dev` / `corum-selftest-ui-dev` as well, but
 * those packages no longer exist in the tree (2026-10-20 survey: 48 plugin
 * packages, of which these 3 are the test placeholders).
 */
const NOT_PUBLISHED = new Set([
  '@corum/corum-ide-test-conversation-ui',
  '@corum/corum-ide-test-sidebar-ui',
  '@corum/corum-ide-test-statusbar-ui',
])

const args = new Set(process.argv.slice(2))
const apply = args.has('--apply')
const check = args.has('--check')

/** Every plugin package directory that carries a package.json. */
function packageDirs() {
  const out = []
  for (const group of readdirSync(PLUGIN_ROOT)) {
    const groupDir = join(PLUGIN_ROOT, group)
    if (!statSync(groupDir).isDirectory()) continue
    for (const name of readdirSync(groupDir)) {
      const dir = join(groupDir, name)
      if (!statSync(dir).isDirectory()) continue
      try {
        if (!statSync(join(dir, 'package.json')).isFile()) continue
      } catch {
        continue
      }
      out.push(dir)
    }
  }
  return out.sort()
}

/** Stable key order so a dry run and an apply produce the same bytes. */
function serialize(pkg) {
  return `${JSON.stringify(pkg, null, 2)}\n`
}

const rootVersion = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version

const changes = []
const violations = []

for (const dir of packageDirs()) {
  const file = join(dir, 'package.json')
  const before = readFileSync(file, 'utf8')
  const pkg = JSON.parse(before)
  const notes = []
  const publishable = !NOT_PUBLISHED.has(pkg.name)

  if (pkg.version !== rootVersion) {
    notes.push(`version ${pkg.version} → ${rootVersion}`)
    pkg.version = rootVersion
  }

  if (publishable) {
    if (pkg.private === true) {
      notes.push('private true → (removed)')
      delete pkg.private
    }
    if (JSON.stringify(pkg.publishConfig) !== JSON.stringify(PUBLISH_CONFIG)) {
      notes.push(`publishConfig → ${JSON.stringify(PUBLISH_CONFIG)}`)
      pkg.publishConfig = { ...PUBLISH_CONFIG }
    }
  } else {
    if (pkg.private !== true) {
      notes.push('private → true (test placeholder)')
      pkg.private = true
    }
    if (pkg.publishConfig !== undefined) {
      notes.push('publishConfig → (removed)')
      delete pkg.publishConfig
    }
  }

  if (pkg.main !== undefined) {
    notes.push(`main "${pkg.main}" → (removed)`)
    delete pkg.main
  }

  // `files`：不发源码与测试。**已存在的值不动**（个别包可能有 lib 之外的运行时资产）。
  // 依据：48 包全量扫描只有 `lib/`、`src/`、`tests/`、`scripts/`（构建脚本）与配置文件，
  // 无其它运行时资产；且已验证把 src/ 从包里移走后第三方类型解析仍成立
  // （`.d.ts` 里的 `./x.ts` 说明符由 TS 的 bundler 解析映射到 `.d.ts`）。
  if (publishable && pkg.files === undefined) {
    notes.push('files → ["lib"]')
    pkg.files = ['lib']
  }

  if (JSON.stringify(pkg.corum?.plugin) !== JSON.stringify(COMPAT_DECLARATION)) {
    notes.push(`corum.plugin → ${JSON.stringify(COMPAT_DECLARATION)}`)
    pkg.corum = { ...(pkg.corum ?? {}), plugin: { ...COMPAT_DECLARATION } }
  }

  // Not auto-fixable here — reported so a stale path never reads as "clean".
  const exportsText = JSON.stringify(pkg.exports ?? {})
  if (exportsText.includes('./src/')) {
    violations.push(`${pkg.name}: exports still points into ./src/**`)
  }
  if (pkg.exports !== undefined && pkg.exports['./package.json'] === undefined) {
    violations.push(`${pkg.name}: exports lacks "./package.json" (spec §B.4)`)
  }

  if (notes.length === 0) continue
  changes.push({ name: pkg.name, notes })
  if (apply) writeFileSync(file, serialize(pkg))
}

const total = packageDirs().length
for (const change of changes) console.log(`~ ${change.name}: ${change.notes.join('; ')}`)

console.log(
  `\n${apply ? 'APPLIED' : 'DRY RUN'}: ${changes.length} of ${total} package(s) needed changes ` +
  `(root version ${rootVersion}, ${NOT_PUBLISHED.size} kept private).`,
)

if (violations.length > 0) {
  console.log('\nexports violations (fix by hand, spec §B.4):')
  for (const v of violations) console.log(`  ✗ ${v}`)
}

if (check) {
  const drift = changes.length > 0 || violations.length > 0
  if (drift) console.log('\n✗ package fields are out of spec (run with --apply to fix the fields)')
  process.exit(drift ? 1 : 0)
}
