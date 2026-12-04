/**
 * 「可选条目装配失败」启动后自查的行为契约（2026-11-28 第三方 bundle `failed to import` 事故）。
 *
 * ## 事故一句话
 *
 * 第三方 bundle 的宿主半只有 `export const name`（没有 `inject` / `apply`）时，
 * `import()` **成功**、失败发生在 cordis **装配**；vendor 的 `entry.ts::_init()` 把装配放在
 * try 之外、`startupLogs` 只挂在 `StartupError` 上（只有**必需**条目失败才抛）⇒ 可选条目的
 * 真实错误被丢弃，最后打印字面量 `failed to import`（方向完全错）。
 * 证据：`docs/user-management/server/EVIDENCE/third-party-import-failure.md`。
 *
 * ## 这里钉住什么
 *
 * ① 模块能 import 但没有 `apply` ⇒ 诊断**点名**缺 apply（且明说「不是 import 失败」）；
 * ② 模块有 `apply` ⇒ **不误报**成缺 apply（换成 inject / Config / apply 抛错的成因清单）；
 * ③ 健康条目（fiber 存在）、`disabled` 条目、官方 `@deepseek-ai/*` 与 `@corum/*` 一律不进诊断
 *    （不改 disabled 行的过滤语义，也不抢 vendor 对必需条目的失败语义）；
 * ④ 自查**本身**失败不影响启动：import 抛错如实标 import-failed，遍历异常 / 无 loader 一律返回空数组、绝不抛；
 * ⑤ 诊断落盘走**合并**：boot 之前写的那份 `skipped` 不能被 boot 之后的自查覆盖掉。
 * @module corum-desktop/tests/assembly-diagnose
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  diagnoseAssemblyFailures,
  formatAssemblyFailure,
  hasCordisApply,
  unwrapModuleExports,
  defaultIsThirdParty,
} from '../lib/types/host/assembly-diagnose.js'
import { reportAssemblyFailures } from '../lib/types/host/boot.js'
import { BOOT_DIAGNOSTICS_FILENAME } from '../lib/types/host/profile-precheck.js'

/** 应用版本：从 desktop/package.json 读，避免每次发版后测试因硬编码版本号变红。 */
const APP_VERSION = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')
).version

/** 一个 Loader 条目的最小形态（`fiber === undefined` = 从未装配成功）。 */
function entry(name, overrides = {}) {
  return { disabled: false, options: { id: name, name }, fiber: undefined, ...overrides }
}

/** 固定返回某个模块命名空间的 import 替身。 */
const importing = (namespace) => async () => namespace

test('缺 apply 的模块 ⇒ 诊断点名「装配失败（不是 import 失败）」+ 缺 apply', async () => {
  // 1.0.1 夹具的真实形态：已发布宿主半全文只有一行 `export const name = '…'`
  const failures = await diagnoseAssemblyFailures([entry('corum-8443-install-probe')], {
    importModule: importing({ name: 'corum-8443-install-probe' }),
  })

  assert.equal(failures.length, 1)
  const [failure] = failures
  assert.equal(failure.cause, 'no-apply')
  assert.equal(failure.hasApply, false)
  assert.equal(failure.packageName, 'corum-8443-install-probe')
  // 关键区分：装配失败 vs import 失败 —— 这正是旧日志把方向带偏的地方
  assert.match(failure.reason, /装配失败/)
  assert.match(failure.reason, /不是\*\* import 失败|\*\*不是\*\* import 失败/)
  // 可行动：成因清单必须直说「缺 export function apply」并指向模板
  const causes = failure.causes.join('\n')
  assert.match(causes, /export function apply/)
  assert.match(causes, /examples\/hello-plugin/)
  // 取证：命名空间键就是判断依据（缺 apply 时通常只有 name）
  assert.deepEqual([...failure.namespaceKeys], ['name'])

  const text = formatAssemblyFailure('corum-desktop', failure)
  assert.match(text, /插件装配失败（不是 import 失败）：corum-8443-install-probe/)
  assert.match(text, /模块命名空间键：name/)
})

test('有 apply 的模块 ⇒ 不误报成缺 apply（改报 inject / Config / apply 抛错）', async () => {
  // 有 apply 却仍装配失败：成因清单必须换成另一组，不能把作者引向「缺 apply」
  const legacy = await diagnoseAssemblyFailures([entry('probe/function-export')], {
    importModule: importing(() => {}), // 函数形态 = 合法插件
  })
  assert.equal(legacy[0].cause, 'assembly-other')
  assert.equal(legacy[0].hasApply, true)
  assert.doesNotMatch(legacy[0].causes.join('\n'), /没有 `export function apply`/)
  assert.match(legacy[0].causes.join('\n'), /inject/)

  // 对象形态 { name, inject, apply }（含默认导出）同样算「有 apply」
  const objectForm = await diagnoseAssemblyFailures([entry('probe/default-object')], {
    importModule: importing({
      __esModule: true,
      default: { name: 'probe/default-object', inject: ['web'], apply() {} },
    }),
  })
  assert.equal(objectForm[0].cause, 'assembly-other')
  assert.equal(objectForm[0].hasApply, true)
  assert.match(objectForm[0].inject ?? '', /web/)
})

test('unwrapExports / hasCordisApply 与 cordis registry 同口径', () => {
  // 函数 = 合法
  assert.equal(hasCordisApply(() => {}), true)
  // 对象带 apply = 合法
  assert.equal(hasCordisApply({ name: 'x', apply() {} }), true)
  // 只有 name 的对象 = 非法（本次事故的形状）
  assert.equal(hasCordisApply({ name: 'x' }), false)
  // 非对象/非函数
  assert.equal(hasCordisApply(undefined), false)
  assert.equal(hasCordisApply('x'), false)
  // ESM 默认导出的两种形态
  assert.equal(unwrapModuleExports({ __esModule: true, default: { name: 'x', apply() {} } }).name, 'x')
  assert.equal(typeof unwrapModuleExports({ __esModule: true, default: () => {} }), 'function')
  // 无 default ⇒ 命名空间本身
  assert.deepEqual(Object.keys(unwrapModuleExports({ name: 'x' })), ['name'])
})

test('健康 / disabled / 官方 / 本仓条目一律不进诊断', async () => {
  const entries = [
    // fiber 存在 = 装配过（active / pending / failed 都由 vendor 报真实错误）
    entry('healthy', { fiber: { state: 'active' } }),
    // disabled 行的过滤语义不许改：这类条目本来就不该装载
    entry('disabled-probe', { disabled: true }),
    // 官方底座与 corum 自己编译进闭包的包不在「第三方」诊断范围
    entry('@deepseek-ai/some-official-pkg'),
    entry('@corum/corum-agent'),
  ]
  const looked = []
  const failures = await diagnoseAssemblyFailures(entries, {
    importModule: async (name) => { looked.push(name); return { name } },
  })

  assert.deepEqual(failures, [])
  assert.deepEqual(looked, [], '本轮不该对任何条目做 import 复现')
  assert.equal(defaultIsThirdParty('corum-8443-install-probe'), true)
  assert.equal(defaultIsThirdParty('@deepseek-ai/dsh-base'), false)
  assert.equal(defaultIsThirdParty('@corum/corum-ui-base'), false)
})

test('disabled 表达式抛错的条目：跳过，不冒充装配失败（vendor 会把它记成失败）', async () => {
  const hostile = {
    get disabled() { throw new Error('disabled 表达式抛错') },
    options: { id: 'bad-expr', name: 'probe/bad-expr' },
  }
  const failures = await diagnoseAssemblyFailures([hostile], { importModule: importing({ name: 'x' }) })
  assert.deepEqual(failures, [])
})

test('真 import 失败 ⇒ 如实标 import-failed（不冒充装配失败）', async () => {
  const failures = await diagnoseAssemblyFailures([entry('probe/missing-dep')], {
    importModule: async () => { throw new Error('Cannot find module "left-pad"') },
  })
  assert.equal(failures.length, 1)
  assert.equal(failures[0].cause, 'import-failed')
  assert.equal(failures[0].hasApply, false)
  assert.match(failures[0].reason, /import 失败/)
  assert.match(failures[0].reason, /不是装配失败/)
  assert.match(failures[0].reason, /Cannot find module "left-pad"/)
})

test('自查本身绝不抛：无 loader tree / 畸形条目 / 空清单', async () => {
  // 没有 parent.tree ⇒ 复现不了 import，如实记成 import-failed，不抛
  const noTree = await diagnoseAssemblyFailures([entry('probe/no-tree')])
  assert.equal(noTree.length, 1)
  assert.equal(noTree[0].cause, 'import-failed')
  assert.match(noTree[0].reason, /loader tree 不可用/)

  // options 缺失 / name 非字符串 ⇒ 直接跳过
  const junk = await diagnoseAssemblyFailures([
    { disabled: false },
    { disabled: false, options: { id: 'x', name: 42 } },
    { disabled: false, options: { id: 'y', name: '' } },
  ], { importModule: importing({ name: 'x' }) })
  assert.deepEqual(junk, [])

  // 空清单
  assert.deepEqual(await diagnoseAssemblyFailures([]), [])
})

test('reportAssemblyFailures：写日志 + 合并进 boot-diagnostics，且绝不抛', async () => {
  const home = mkdtempSync(join(tmpdir(), 'corum-assembly-diagnose-'))
  const previousHome = process.env.DSH_HOME
  const previousCorumHome = process.env.CORUM_HOME
  process.env.DSH_HOME = home
  process.env.CORUM_HOME = home
  try {
    // boot() 之前预检写下的那份：自查的合并**不许**把它抹掉
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, BOOT_DIAGNOSTICS_FILENAME), JSON.stringify({
      generatedAt: 'ts',
      hostVersion: '0.0.0-fixture',
      profileName: 'web',
      supportedApis: [1],
      skipped: [{ packageName: 'bad-bundle', reason: 'no-insert', detail: 'patch 里没有 insert 行' }],
      undeclared: ['bad-bundle'],
    }))

    const warnings = []
    const ctx = {
      loader: {
        entries: () => [entry('corum-8443-install-probe', {
          parent: { tree: { import: async () => ({ name: 'corum-8443-install-probe' }) } },
        })],
      },
      logger: { warn: (line) => warnings.push(String(line)) },
    }

    const failures = await reportAssemblyFailures(ctx)
    assert.equal(failures.length, 1)
    assert.equal(failures[0].cause, 'no-apply')
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /装配失败（不是 import 失败）/)

    const written = JSON.parse(readFileSync(join(home, BOOT_DIAGNOSTICS_FILENAME), 'utf8'))
    assert.equal(written.assemblyFailures.length, 1)
    assert.equal(written.assemblyFailures[0].packageName, 'corum-8443-install-probe')
    assert.equal(written.assemblyFailures[0].cause, 'no-apply')
    assert.match(written.assemblyFailures[0].reason, /装配失败/)
    // 预检那份还在（合并而不是覆盖）
    assert.deepEqual(written.skipped.map(s => s.packageName), ['bad-bundle'])
    assert.deepEqual(written.undeclared, ['bad-bundle'])
    assert.equal(written.hostVersion, APP_VERSION)

    // 自查自身失败（loader 直接抛）⇒ 空数组，不抛到启动路径
    const broken = { loader: { entries: () => { throw new Error('loader 炸了') } }, logger: { warn() {} } }
    assert.deepEqual(await reportAssemblyFailures(broken), [])
    // 连 loader 都没有 ⇒ 空数组
    assert.deepEqual(await reportAssemblyFailures({}), [])

    // 干净启动（无可疑条目）⇒ 不写文件、不产生日志
    const clean = { loader: { entries: () => [] }, logger: { warn: () => { throw new Error('不该有日志') } } }
    assert.deepEqual(await reportAssemblyFailures(clean), [])
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousCorumHome === undefined) delete process.env.CORUM_HOME
    else process.env.CORUM_HOME = previousCorumHome
    rmSync(home, { recursive: true, force: true })
  }
})
