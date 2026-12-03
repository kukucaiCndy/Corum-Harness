/**
 * build-clean.spec.mjs —— `build-all.mjs --clean` 缓存残留判据的回归网。
 *
 * 为什么必须有它（2026-12-03 实测）：`--clean` 声称「删光全部构建中间产物」，但旧实现
 * 只认包根上的 `*.tsbuildinfo`。四个 UI 包把缓存指到 `.cache/tsconfig.tsbuildinfo`，
 * 于是 `--clean` 之后 `tsc -b` 打印
 *   `Project 'tsconfig.json' is up to date because newest input … older than output '.cache/tsconfig.tsbuildinfo'`
 * 并 exit 0 **零产出** ⇒ `tsdown` 报 `[UNRESOLVED_ENTRY] Cannot resolve entry module
 * lib/types/index.js` ⇒ 26 个包级联红，**连着两趟都红**（缓存删不掉，自己永远不会好）。
 *
 * 判据面一旦写成「枚举已知写法」，下一次换写法就会重演；所以这里连同「换写法也要抓到」
 * 一起钉住：递归兜底那条腿必须真的在扫。
 *
 * 运行：`node --test scripts/lib/build-clean.spec.mjs`（或整体 `node scripts/run-script-tests.mjs`）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { collectStaleBuildInfo, declaredBuildInfoFile } from './build-clean.mjs'

/** 造一个临时的「包目录」，返回 { dir, write, cleanup }。 */
function makePackage(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'build-clean-'))
  for (const [relative, content] of Object.entries(files)) {
    const full = join(dir, relative)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  return {
    dir,
    write(relative, content = '{}') {
      const full = join(dir, relative)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, content)
      return full
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

/** 包根 tsconfig（含注释与尾逗号，模拟真实文件的 JSONC 形态）。 */
const TSCONFIG_WITH_CACHE = `{
  // 注释：真实 tsconfig 一定会有
  "extends": "../../../../tsconfig.base.json",
  "compilerOptions": {
    "outDir": "lib/types",
    "tsBuildInfoFile": ".cache/tsconfig.tsbuildinfo",
  },
  "include": ["src"],
}
`

// ─────────────────────────────────────────────────────────────────────────────
// ① tsconfig 声明的真实位置（`.cache/` 形态 —— 本次事故的根因）
// ─────────────────────────────────────────────────────────────────────────────

test('tsconfig 声明的 tsBuildInfoFile 按该 tsconfig 所在目录解析（不是 cwd）', () => {
  const pkg = makePackage({ 'tsconfig.json': TSCONFIG_WITH_CACHE })
  try {
    assert.equal(
      declaredBuildInfoFile(join(pkg.dir, 'tsconfig.json')),
      join(pkg.dir, '.cache', 'tsconfig.tsbuildinfo'),
    )
  } finally {
    pkg.cleanup()
  }
})

test('没声明 tsBuildInfoFile 时返回 undefined（不瞎猜路径）', () => {
  const pkg = makePackage({ 'tsconfig.json': '{ "compilerOptions": { "outDir": "lib" } }' })
  try {
    assert.equal(declaredBuildInfoFile(join(pkg.dir, 'tsconfig.json')), undefined)
  } finally {
    pkg.cleanup()
  }
})

test('.cache/ 里的缓存必须被发现，且父目录被列出来（供删空壳）', () => {
  const pkg = makePackage({ 'tsconfig.json': TSCONFIG_WITH_CACHE })
  try {
    const cache = pkg.write('.cache/tsconfig.tsbuildinfo')
    const { files, parents } = collectStaleBuildInfo(pkg.dir)
    assert.deepEqual(files, [cache])
    assert.deepEqual(parents, [join(pkg.dir, '.cache')])
  } finally {
    pkg.cleanup()
  }
})

test('包根上的 tsbuildinfo 仍要发现（旧形态不许因为它们改了就漏）', () => {
  const pkg = makePackage({ 'tsconfig.json': '{ "compilerOptions": {} }' })
  try {
    const rootCache = pkg.write('tsconfig.spec.tsbuildinfo')
    const { files, parents } = collectStaleBuildInfo(pkg.dir)
    assert.deepEqual(files, [rootCache])
    // 包根本身不该进 parents（那是整包目录，删了就是灾难）
    assert.deepEqual(parents, [])
  } finally {
    pkg.cleanup()
  }
})

// ─────────────────────────────────────────────────────────────────────────────
// ② 递归兜底：换写法也要抓到（判据不能是「枚举已知三种写法」）
// ─────────────────────────────────────────────────────────────────────────────

test('tsconfig 里没声明的自定义路径缓存，靠递归兜底也要发现', () => {
  const pkg = makePackage({ 'tsconfig.json': '{}' })
  try {
    const nested = pkg.write('build/cache/whatever.tsbuildinfo')
    const { files } = collectStaleBuildInfo(pkg.dir)
    assert.ok(files.includes(nested), `递归兜底没扫描到：${JSON.stringify(files)}`)
  } finally {
    pkg.cleanup()
  }
})

test('node_modules 里的 tsbuildinfo 不算本包缓存（依赖不是产物）', () => {
  const pkg = makePackage({ 'tsconfig.json': '{}' })
  try {
    pkg.write('node_modules/dep/tsconfig.tsbuildinfo')
    const { files } = collectStaleBuildInfo(pkg.dir)
    assert.deepEqual(files, [])
  } finally {
    pkg.cleanup()
  }
})

test('声明了路径但文件不存在 ⇒ 不报（clean 不该因为「本来就没有」而多删）', () => {
  const pkg = makePackage({ 'tsconfig.json': TSCONFIG_WITH_CACHE })
  try {
    const { files, parents } = collectStaleBuildInfo(pkg.dir)
    assert.deepEqual(files, [])
    assert.deepEqual(parents, [])
  } finally {
    pkg.cleanup()
  }
})

// ─────────────────────────────────────────────────────────────────────────────
// ③ 真实仓库形态自检：本仓四个 `.cache/` 包必须被判据覆盖
// ─────────────────────────────────────────────────────────────────────────────

test('真实仓库里 tsBuildInfoFile 指向子目录的包，都能被 collectStaleBuildInfo 定位', () => {
  const repoRoot = join(import.meta.dirname, '..', '..')
  // 这四个包是 2026-12-03 事故的直接载体；判据面只要还能看见它们，
  // 就不会退化成「只认包根」。
  const packages = [
    'packages/plugins/ui/corum-ui-base',
    'packages/plugins/ui/corum-rpc-client',
    'packages/plugins/ui/corum-ide-ui',
    'packages/plugins/ui/corum-ide-integrations-pages-ui',
  ]
  for (const relative of packages) {
    const pkgDir = join(repoRoot, relative)
    const declared = declaredBuildInfoFile(join(pkgDir, 'tsconfig.json'))
    assert.equal(
      declared,
      join(pkgDir, '.cache', 'tsconfig.tsbuildinfo'),
      `${relative} 的 tsBuildInfoFile 形态变了（判据会因此失效，请同步本 spec）`,
    )
    // 不看文件在不在（clean 之后本来就可能不在），只断言「路径被算出来且落在包内」。
    assert.equal(basename(dirname(declared)), '.cache')
  }
})
