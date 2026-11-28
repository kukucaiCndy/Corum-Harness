/**
 * SEC‑9 / DT‑8 / MK‑9 的可单测契约（Step 7）。
 *
 * ## 这一组测试挡的是什么
 *
 * **SEC‑9 是 F‑1（critical）**：第三方包在客户端不许跑 lifecycle 脚本。落法是两层
 * （`steps/EVIDENCE/step0-sp1.md` §4）：`spawnPnpm` 的参数层 + profile 的
 * `pnpm-workspace.yaml` 配置层。两层里**任何一层被静默删掉**，功能测试全绿、只有
 * 「恶意包真的带来了副作用」时才暴露 —— 所以这里把两层都钉成机器判据。
 *
 * 另外两条是换源后最容易静默失真的地方：
 *   · `--registry`（裸形态）必须**逐次显式给**（SP‑3 §4.2：profile 目录没有自己的 `.npmrc`，
 *     不显式给就会打到用户默认 registry，于是自建源的包装不上、还报得像「包不存在」）；
 *   · 市场基址只认 `CORUM_CLOUD_BASE_URL`（与 `corum-account` 同一个 env，不是第二套配置口）；
 *   · `remove`/`update` 只能走 `--config.registry`（裸 flag 不认）且**按需**注入
 *     （profile 有本源 registry 依赖才加；MK‑UP 的上游透传落地后换源不再撞年龄策略硬错）。
 *
 * ## 为什么断言的是「源码里有这一处注入」而不是跑真 pnpm
 *
 * `spawnPnpm` 要真起进程、真装包，单测里不适合。而这里真正会写错的逻辑是**注入点在哪**
 * —— add/remove/update 三条路径必须共用同一处（照判据：一处注入覆盖三路径）。函数体
 * 抽取成纯函数没有意义（它就是一次 args 拼接），所以用源码结构断言 + 两个纯函数单测。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mod = await import('../lib/types/host/plugin-manager.js')
const {
  ensureProfileIgnoreScripts,
  resolveMarketBaseUrl,
  IGNORE_SCRIPTS_FLAG,
  MARKET_PATHS,
  mutationRegistryFlags,
  isLocalDependencySpec,
  hasRegistryDependency,
  dedupeMinimumReleaseAgeExclude,
} = mod

const SOURCE = new URL('../src/host/plugin-manager.ts', import.meta.url)

/** 临时 profile 目录（用完即删）。 */
function withProfile(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'corum-sec9-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('SEC-9①：注入项是 pnpm 的通用配置透传形态（裸 --ignore-scripts 会让 remove 报错）', () => {
  // pnpm 11.7.0 实测：`pnpm remove x --ignore-scripts` ⇒ [ERROR] Unknown option。
  // 所以注入项**必须**是 --config.* 形态；这条断言防的是「有人图好看改回裸 flag」。
  assert.equal(IGNORE_SCRIPTS_FLAG, '--config.ignore-scripts=true')
  assert.ok(!/^--ignore-scripts$/.test(IGNORE_SCRIPTS_FLAG), '不得退回裸 --ignore-scripts')
})

test('SEC-9②：唯一出口 spawnPnpm 前置注入，且 add/remove/update 三条路径都过它', () => {
  const src = readFileSync(SOURCE, 'utf8')
  // 注入只允许出现在 spawnPnpm 里（不允许每处调用点各写一遍 —— 那必然漏一条）。
  const spawnBody = src.slice(src.indexOf('private spawnPnpm('))
  // 注入必须发生在 spawnPnpm 内部（而不是每处调用点各写一遍 —— 那必然漏一条）。
  assert.match(spawnBody, /IGNORE_SCRIPTS_FLAG, \.\.\.args/, 'spawnPnpm 必须把开关前置注入到 args')
  assert.match(spawnBody, /spawn\('pnpm', spawnArgs/, '真正传给子进程的必须是注入后的 args')
  // registry：裸 `--registry` 只允许出现在 install 的 add 参数里（remove 不认）。
  // `--config.registry` 只允许经 spawnPnpm 里的 `mutationRegistryFlags(...)` **按需**注入
  // （add/update/remove 都过这里 ⇒ 一处注入；MK‑UP 落地后换源不再撞年龄策略硬错）。
  assert.ok(!/marketRegistryFlag\(\)/.test(spawnBody), 'registry 只允许出现在 install 的 add 参数里')
  assert.match(
    spawnBody,
    /mutationRegistryFlags\(args, this\.readProfileDeps\(cwd\)\)/,
    'remove/update 的市场源必须由 spawnPnpm 按需注入（单一注入点）',
  )
  // 调用点一处都不许自己拼这两个开关（否则「一处注入覆盖三路径」这条不变式就破了）。
  const callSites = src.match(/this\.runPnpm\(\[[^\]]*\]\)/g) ?? []
  for (const site of callSites) {
    assert.ok(!site.includes('ignore-scripts'), `调用点不得自己注入 ignore-scripts：${site}`)
  }

  // 三条路径共用的入口：runPnpm 是唯一调用 spawnPnpm 的地方。
  const runPnpmCalls = src.match(/this\.runPnpm\(/g) ?? []
  assert.ok(runPnpmCalls.length >= 3, `add/remove/update 都应走 runPnpm，实际 ${runPnpmCalls.length} 处`)
  const spawnPnpmCalls = src.match(/this\.spawnPnpm\(/g) ?? []
  assert.equal(spawnPnpmCalls.length, 1, 'spawnPnpm 只允许被 runPnpm 调用（单入口）')
})

test('SEC-9③：profile 的 pnpm-workspace.yaml 补 ignoreScripts，且幂等', () => {
  withProfile((dir) => {
    const file = join(dir, 'pnpm-workspace.yaml')
    writeFileSync(file, "packages:\n  - .\n\nnodeLinker: hoisted\n")
    assert.equal(ensureProfileIgnoreScripts(dir), true, '首次应补上这个键')
    const after = readFileSync(file, 'utf8')
    assert.match(after, /^ignoreScripts: true$/m, 'yaml 顶层必须有 ignoreScripts: true')
    // 既有内容一字不动（pnpm 自己也写这个文件，重写会丢它刚写的键）。
    assert.ok(after.startsWith('packages:\n  - .\n\nnodeLinker: hoisted\n'), '既有字节必须保持原样')
    // 第二次调用不写（幂等 + 不重复堆注释）。
    assert.equal(ensureProfileIgnoreScripts(dir), false, '已有该键时必须 no-op')
    assert.equal(readFileSync(file, 'utf8'), after, 'no-op 时文件不得变化')
  })
})

test('SEC-9④：目录/文件缺失时不动磁盘（profile 由 dsh profile init负责）', () => {
  withProfile((dir) => {
    assert.equal(ensureProfileIgnoreScripts(dir), false, '没有 yaml 时什么都不做')
    assert.equal(existsSync(join(dir, 'pnpm-workspace.yaml')), false, '不得替用户创建 profile 配置')
  })
})

test('年龄策略白名单：同一包名两条 ⇒ 收敛成一条（pnpm 11.7.0 实测：同名两条让豁免失效）', () => {
  withProfile((dir) => {
    const yaml = join(dir, 'pnpm-workspace.yaml')
    writeFileSync(
      yaml,
      "packages:\n  - .\n\nignoreScripts: true\nminimumReleaseAgeExclude:\n"
        + "  - '@corum/plugin-sdk@0.7.0'\n  - corum-market-probe@1.0.0\n  - corum-market-probe@1.0.1\n"
        + "\n# 尾注必须原样保留\n",
    )
    // 锁文件说当前解析到 1.0.1 ⇒ 保留 1.0.1（校验阶段检查的就是它）
    writeFileSync(join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\npackages:\n\n  corum-market-probe@1.0.1:\n    resolution: {integrity: sha512-x}\n")
    assert.equal(dedupeMinimumReleaseAgeExclude(dir), true, '有重复包名时必须动手')
    const after = readFileSync(yaml, 'utf8')
    assert.equal(
      (after.match(/corum-market-probe@/g) ?? []).length,
      1,
      `同一包名只允许一条，实际：\n${after}`,
    )
    assert.match(after, /^ {2}- corum-market-probe@1\.0\.1$/m, '保留锁文件里解析到的那个版本')
    assert.match(after, /^ {2}- '@corum\/plugin-sdk@0\.7\.0'$/m, '其它条目一字不动（含引号形态）')
    assert.match(after, /^ignoreScripts: true$/m, '别的键一字不动')
    assert.match(after, /^# 尾注必须原样保留$/m, '注释/尾注一字不动')
    // 幂等：再跑一次不再写
    assert.equal(dedupeMinimumReleaseAgeExclude(dir), false, '已收敛后必须 no-op')
    assert.equal(readFileSync(yaml, 'utf8'), after, 'no-op 时文件不得变化')
  })
})

test('年龄策略白名单：无重复 / 无该键 / 无文件 ⇒ 一个字都不动', () => {
  withProfile((dir) => {
    const yaml = join(dir, 'pnpm-workspace.yaml')
    writeFileSync(yaml, "packages:\n  - .\nminimumReleaseAgeExclude:\n  - left-pad@1.3.0\n")
    const before = readFileSync(yaml, 'utf8')
    assert.equal(dedupeMinimumReleaseAgeExclude(dir), false, '每个包名一条时 no-op')
    assert.equal(readFileSync(yaml, 'utf8'), before)

    writeFileSync(yaml, "packages:\n  - .\n")
    assert.equal(dedupeMinimumReleaseAgeExclude(dir), false, '没有该键时 no-op')
    rmSync(join(dir, 'pnpm-workspace.yaml'))
    assert.equal(
      dedupeMinimumReleaseAgeExclude(dir),
      false,
      '缺 yaml 时什么都不做（不替用户造 profile 配置）',
    )
  })
})

test('DT-8：市场基址只认 CORUM_CLOUD_BASE_URL（与 corum-account 同一个 env）', () => {
  assert.equal(resolveMarketBaseUrl({}), 'http://127.0.0.1:8787', '缺省指向本机联调后端')
  assert.equal(resolveMarketBaseUrl({ CORUM_CLOUD_BASE_URL: '  ' }), 'http://127.0.0.1:8787', '空白按缺省')
  assert.equal(
    resolveMarketBaseUrl({ CORUM_CLOUD_BASE_URL: 'https://cloud.example.com/' }),
    'https://cloud.example.com',
    '尾部 / 必须去掉（拼路径时否则会出 //api）',
  )
  // 三条端点路径是 SP‑3 / api.md 的定值，改动会直接影响能否装上。
  assert.equal(MARKET_PATHS.search, '/api/v1/market/search')
  assert.equal(MARKET_PATHS.registry, '/api/v1/registry')
  assert.equal(MARKET_PATHS.installEvents, '/api/v1/market/install-events')
})

test('DT-8：install 显式带 --registry（SP-3：profile 没有自己的 .npmrc）', () => {
  const src = readFileSync(SOURCE, 'utf8')
  assert.match(src, /runPnpm\(\['add', spec, marketRegistryFlag\(\)\]\)/, 'add 必须逐次显式带 --registry 指向自建源')
  assert.match(
    src,
    /export function marketRegistryFlag[\s\S]{0,120}?--registry=\$\{baseUrl\}\$\{MARKET_PATHS\.registry\}/,
    'marketRegistryFlag 必须拼出 {base}/api/v1/registry',
  )
  // 反向断言：spawnPnpm 里不许出现裸 `--registry`（remove 会判未知选项）；`--config.registry`
  // 只能经 `mutationRegistryFlags(...)` 按需注入，且注入点仍然只有这一处。
  const spawnBody = src.slice(src.indexOf('private spawnPnpm('))
  assert.ok(!spawnBody.includes('marketRegistryFlag'), 'spawnPnpm 不得注入裸 --registry（remove 会报未知选项）')
  assert.match(spawnBody, /mutationRegistryFlags\(args, this\.readProfileDeps\(cwd\)\)/, 'spawnPnpm 必须按需注入市场源')
})

test('DT-8：remove/update 的 `--config.registry` 是**按需**注入（profile 有本源 registry 依赖才加）', () => {
  const market = 'http://127.0.0.1:8787/api/v1/registry'
  // 有 registry 依赖 ⇒ 注入（否则本源包只在自建源里，remove 会 404）
  assert.deepEqual(
    mutationRegistryFlags(['remove', 'corum-market-probe'], { 'corum-market-probe': '1.0.1' }),
    [`--config.registry=${market}`],
  )
  assert.deepEqual(
    mutationRegistryFlags(['update', 'corum-market-probe@1.0.1'], { 'corum-market-probe': '^1.0.0' }),
    [`--config.registry=${market}`],
  )
  // 只有本地目录依赖（扩展包 link:）⇒ 不必换源（不把一次本地卸载押在后端可达上）
  assert.deepEqual(
    mutationRegistryFlags(['remove', '@corum/x'], { '@corum/x': 'link:/tmp/ext/plugins-src/x' }),
    [],
  )
  assert.deepEqual(
    mutationRegistryFlags(['remove', '@corum/y'], { '@corum/y': 'file:../y' }),
    [],
  )
  // add 自己有裸 `--registry`（marketRegistryFlag）⇒ 这里不重复注入
  assert.deepEqual(mutationRegistryFlags(['add', 'pkg@1.0.0'], { pkg: '1.0.0' }), [])
  // 依赖表读不出来 / 空 ⇒ 不注入
  assert.deepEqual(mutationRegistryFlags(['remove', 'pkg'], {}), [])
  // 纯函数判据（`link:`/`file:` 是本地目录依赖，其它形态都算 registry 解析）
  assert.equal(isLocalDependencySpec('link:../a'), true)
  assert.equal(isLocalDependencySpec('file:../a'), true)
  assert.equal(isLocalDependencySpec('1.0.1'), false)
  assert.equal(hasRegistryDependency({}), false)
  assert.equal(hasRegistryDependency({ a: 'link:../a' }), false)
  assert.equal(hasRegistryDependency({ a: 'link:../a', b: '^0.3.0' }), true)
})

test('MK-9：安装上报是 best-effort（catch 全吞）+ 体含 installId/name/version', () => {
  const src = readFileSync(SOURCE, 'utf8')
  const start = src.indexOf('private reportInstallEvent(')
  assert.ok(start > 0, 'reportInstallEvent 必须存在')
  const body = src.slice(start, src.indexOf('\n  /**', start) > 0 ? src.indexOf('\n  /**', start) : undefined)
  assert.ok(body.includes('installId'), '上报体必须含 installId（去重键 installId+name+version）')
  assert.ok(/catch\s*\(/.test(body), '必须有 catch（后端不可达是预期路径）')
  assert.ok(!/throw /.test(body), '上报路径不得抛（安装不能被它拖下水）')
  // 调用点：只有安装成功才报，且不 await（`void` 或未 await 的调用形态）。
  // ⚠️ 2026-11 修正（此前这条断言红在**既有**代码上，与本轮无关）：install() 的失败早退
  // 形态是 `if (!result.ok) return result` + 之后的裸调用，不是 `if (result.ok) …`。
  // 判据的本意不变：上报必须发生在「已确认成功」之后，且不得 await / 抛。
  const installStart = src.indexOf('async install(')
  assert.ok(installStart > 0, 'install 必须存在')
  const installEnd = src.indexOf('\n  /**', installStart)
  const installBody = src.slice(installStart, installEnd > 0 ? installEnd : undefined)
  const okGuard = installBody.indexOf('if (!result.ok) return result')
  const reportAt = installBody.indexOf('this.reportInstallEvent(spec)')
  assert.ok(okGuard >= 0, 'install 必须先判 result.ok（失败早退）')
  assert.ok(reportAt > okGuard, '只在上报安装成功时触发（失败早退之后才上报）')
  assert.ok(!/await this\.reportInstallEvent/.test(installBody), '上报不得 await（不能拖住安装返回）')
})