/**
 * scripts/lib/deploy-scripts.spec.mjs —— `deploy/*.sh` 的静态守卫
 *
 * ## 为什么需要它
 *
 * `deploy/` 下的 10 个脚本是**发布/回滚/备份/恢复**的唯一入口，但它们此前**没有任何自动化检查**：
 * 一个语法错误只有在真去部署时才会炸出来。2026-11-28 真踩过一次 —— `deploy/config.sh` 里
 * 把 `<(…)` 进程替换塞进了双引号包裹的 `warn` 字符串，`bash -n` 一跑就报
 * `syntax error near unexpected token '('`，而当时是在执行 `--check` 的现场才发现。
 * 部署脚本的语法错误比业务代码的更难发现：它们没有 typecheck、没有单测、平时不执行。
 *
 * 本 spec 把「能通过 `bash -n`」和几条**结构性约定**接进 `scripts/run-script-tests.mjs`
 * （从而进 CI）。它**不**验证脚本行为（那要真起 docker），只保证「不会因为一个拼写错误
 * 在凌晨三点炸掉」。
 *
 * ## 检查项
 *
 * 1. 每个 `deploy/*.sh` 都能通过 `bash -n`（语法）
 * 2. 每个脚本都有 shebang 且是 `bash`（不用 `sh` / `zsh` —— 脚本里用了数组与 `[[ ]]`）
 * 3. `set -euo pipefail` 或显式引用 `lib/common.sh`（后者内部会 set）
 * 4. 每个脚本 `source` 的 `lib/*.sh` 都真实存在（改名/删除不会静默失效）
 * 5. `lib/common.sh` 里的公共函数被至少一个脚本使用（避免死函数累积）—— 只对少数几个关键函数做
 *
 * ## 2026-11-29 追加：对象清单的**内容**校验（这是本次补的真缺口）
 *
 * 演练如实暴露过：对象清单每条只有 `{key, size}`，restore 侧只校「字节总和」+「键集合 ⊆」
 * ⇒ **同大小但内容损坏**的对象两条判据都过，恢复演练静默判绿。
 * 现在清单每条是 `{key, size, sha256}`，比对逻辑抽进 `deploy/lib/object-manifest.sh` 的纯函数，
 * 由本文件**直接驱动执行**（spawn `bash -c` + source 那个 lib）。
 * 这样「解析 + 哈希比对」只有一份实现（在 bash 里，被真脚本用），测试不另写一份等价逻辑 ——
 * 否则测试绿而脚本坏是最坏的组合。
 *
 * 覆盖的用例（brief 指定的四条 + 备份侧生成）：
 *   · 正常一致 ⇒ 过
 *   · 同 size 不同 sha ⇒ **判失败**（本次要抓的那条）
 *   · 旧清单无 sha ⇒ 过，但把「未校内容」的对象数报出来（+ 静态断言 restore 会打印那句提示）
 *   · 清单缺某个键（快照里没有该文件）⇒ 失败
 *   · 备份侧：原始列举 + 快照 ⇒ 生成带 sha256 的清单（size 不符时不写出半成品）
 *
 * ## 不做什么
 *
 * 不跑 shellcheck（本机与 CI 都没装，装了再升级成更大的一组判据更划算）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const DEPLOY = join(ROOT, 'deploy')
const OBJ_LIB = join(DEPLOY, 'lib', 'object-manifest.sh')


const scripts = readdirSync(DEPLOY)
  .filter((name) => name.endsWith('.sh'))
  .sort()

test('deploy 目录里确实有脚本（防止测试空跑成绿）', () => {
  assert.ok(scripts.length >= 9, `deploy/*.sh 只找到 ${scripts.length} 个，太少 —— 目录是不是搬了？`)
})

for (const name of scripts) {
  test(`${name}：能通过 bash -n（语法）`, () => {
    const abs = join(DEPLOY, name)
    const run = spawnSync('bash', ['-n', abs], { encoding: 'utf8' })
    assert.equal(
      run.status,
      0,
      `${name} 语法错误：\n${(run.stderr || '').trim()}\n` +
        '（这类错误没有 typecheck 兜底，部署时才会炸 —— 2026-11-28 的 config.sh 就是这么踩的）',
    )
  })

  test(`${name}：shebang 是 bash、且不裸跑（有 errexit 或 source common.sh）`, () => {
    const src = readFileSync(join(DEPLOY, name), 'utf8')
    assert.match(src.split('\n')[0], /^#!.*\bbash\b/, `${name} 的 shebang 必须是 bash（脚本里用了数组与 [[ ]]）`)

    // install-cron.sh / install-vhost.sh 也 source common.sh（它内部 set -euo pipefail）
    const hasErrexit = /^set -[a-z]*e/m.test(src)
    const sourcesCommon = /^\s*\.\s+.*lib\/common\.sh/m.test(src)
    assert.ok(
      hasErrexit || sourcesCommon,
      `${name} 既没有 set -e，也没有 source lib/common.sh —— 失败会被静默吞掉`,
    )
  })
}

test('所有 source 的 lib/*.sh 都真实存在（改名不会静默失效）', () => {
  const missing = []
  for (const name of scripts) {
    const src = readFileSync(join(DEPLOY, name), 'utf8')
    // 形如 `. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"`
    for (const m of src.matchAll(/pwd\)\)\/(lib\/[A-Za-z0-9._-]+\.sh)/g)) {
      const rel = m[1]
      const ok = spawnSync('test', ['-f', join(DEPLOY, rel)]).status === 0
      if (!ok) missing.push(`${name} → deploy/${rel}`)
    }
  }
  assert.deepEqual(missing, [], `有脚本 source 了不存在的文件：${JSON.stringify(missing)}`)
})

test('关键公共函数仍被使用（防死函数累积）', () => {
  const common = readFileSync(join(DEPLOY, 'lib', 'common.sh'), 'utf8')
  const callers = scripts
    .map((name) => readFileSync(join(DEPLOY, name), 'utf8'))
    .join('\n')
  // 这几个是「部署链路的地基」：一旦没人用，说明某条路径被悄悄绕过了
  for (const fn of ['compose_cmd', 'wait_healthz', 'wait_readyz', 'derive_backup_dir']) {
    assert.match(common, new RegExp(`^${fn}\\(\\)`, 'm'), `lib/common.sh 里应仍有 ${fn}()`)
    assert.ok(
      callers.includes(fn),
      `${fn}() 在 lib/common.sh 里定义，但 deploy/*.sh 里已经没有调用点 —— ` +
        '可能是某条部署/备份路径被改成绕过它了（2026-11-28 就发生过：derive_backup_dir 被算在 apply_profile 之前）',
    )
  }
})

test('发布验收脚本自身在 deploy 目录里且可执行（部署收尾依赖它）', () => {
  const src = readFileSync(join(DEPLOY, 'lib', 'common.sh'), 'utf8')
  assert.match(
    src,
    /verify-release\.sh/,
    'deploy_release 应当调用 verify-release.sh 做发布验收（镜像内容对不对，healthz+readyz 证明不了）',
  )
  assert.ok(scripts.includes('verify-release.sh'), 'deploy/verify-release.sh 不见了')
})

// ── 对象清单：解析 + 逐对象内容校验（2026-11-29 真缺口）─────────────────────
//
// 这一组**真的把 bash 函数跑起来**（不是看源码里有没有字符串）：
// 逻辑只有一份（deploy/lib/object-manifest.sh），脚本与测试走同一条路径。

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

/** 每条 `{key, size, sha256}` 走一遍「清单文件 → bash 解析 → 比对」，返回 {code, out}。 */
function runVerify({ entries, files }) {
  const dir = mkdtempSync(join(tmpdir(), 'corum-objman-'))
  try {
    const snap = join(dir, 'snapshot')
    mkdirSync(snap, { recursive: true })
    for (const [key, content] of Object.entries(files)) {
      const abs = join(snap, key)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, content)
    }
    const manifest = join(dir, 'objects-TEST.json')
    writeFileSync(manifest, entries.map((e) => JSON.stringify(e)).join('\n') + '\n')
    const ts = join(dir, 'entries.tsv')
    // 直接调 lib 的两个函数：解析 + 比对（与 restore.sh ④b 同一路径）
    const run = spawnSync(
      'bash',
      ['-c', `. '${OBJ_LIB}' && manifest_entries '${manifest}' > '${ts}' && manifest_verify_entries '${ts}' '${snap}'`],
      { encoding: 'utf8' },
    )
    return { code: run.status, out: run.stdout ?? '', err: run.stderr ?? '' }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const KEY_A = 'plugins/aaa/1.0.0/probe-1.0.0.tgz'
const KEY_B = 'plugins/bbb/1.0.0/README.md'
const CONTENT_A = 'same-bytes-A' // 12 字节
const CONTENT_B = 'README-BBBB\n'

/** 汇总行取值：SUMMARY \t checked \t legacy \t failed */
function summary(out) {
  const line = out.split('\n').find((l) => l.startsWith('SUMMARY\t'))
  assert.ok(line, `没有 SUMMARY 行，输出是：\n${out}`)
  const [, checked, legacy, failed] = line.split('\t')
  return { checked: Number(checked), legacy: Number(legacy), failed: Number(failed) }
}

test('清单校验：正常一致 ⇒ 过（size + sha256 全中）', () => {
  const r = runVerify({
    entries: [
      { key: KEY_A, size: Buffer.byteLength(CONTENT_A), sha256: sha256(CONTENT_A) },
      { key: KEY_B, size: Buffer.byteLength(CONTENT_B), sha256: sha256(CONTENT_B) },
    ],
    files: { [KEY_A]: CONTENT_A, [KEY_B]: CONTENT_B },
  })
  assert.equal(r.code, 0, `应当通过，实际输出：\n${r.out}\n${r.err}`)
  const s = summary(r.out)
  assert.deepEqual(s, { checked: 2, legacy: 0, failed: 0 })
})

test('清单校验：**同 size 不同内容** ⇒ 判失败并点名该对象（本次要抓的那条）', () => {
  // 关键点：篡改后的内容与清单里的 **字节数一模一样**，只有 sha256 不同。
  // 这正是旧判据（字节总和）看不见的那一格：它能过、新的这条必须不过。
  const tampered = 'same-bytes-Z'
  assert.equal(Buffer.byteLength(tampered), Buffer.byteLength(CONTENT_A), '用例前提：篡改前后字节数必须相同')
  const r = runVerify({
    entries: [
      { key: KEY_A, size: Buffer.byteLength(CONTENT_A), sha256: sha256(CONTENT_A) },
      { key: KEY_B, size: Buffer.byteLength(CONTENT_B), sha256: sha256(CONTENT_B) },
    ],
    files: { [KEY_A]: tampered, [KEY_B]: CONTENT_B },
  })
  assert.equal(r.code, 1, `同大小不同内容**必须**判失败（这正是演练暴露的假绿），实际输出：\n${r.out}`)
  const s = summary(r.out)
  assert.equal(s.failed, 1)
  assert.equal(s.checked, 2)
  const hashLine = r.out.split('\n').find((l) => l.startsWith('HASH\t'))
  assert.ok(hashLine, `失败行里应当有一条 HASH（不是 SIZE —— 字节数是对的）：\n${r.out}`)
  assert.equal(hashLine.split('\t')[1], KEY_A, '必须点名是哪个对象坏了')
  assert.ok(!r.out.includes('\tSIZE\t') && !/^SIZE\t/m.test(r.out), '这条不该被误报成 SIZE（size 是相等的）')
})

test('清单校验：旧清单无 sha256 ⇒ 过，但把「未校内容」的对象数报出来', () => {
  // 旧格式 = `mc ls --json` 的原始行，只有 key/size/etag，没有 sha256
  const legacyLine = (key, content) =>
    JSON.stringify({
      status: 'success',
      type: 'file',
      lastModified: '2026-11-28T15:41:18.382Z',
      size: Buffer.byteLength(content),
      key,
      etag: 'irrelevant',
      url: 'http://minio:9000/bucket/',
    })
  const dir = mkdtempSync(join(tmpdir(), 'corum-objlegacy-'))
  try {
    const snap = join(dir, 'snapshot')
    mkdirSync(join(snap, 'plugins/aaa/1.0.0'), { recursive: true })
    mkdirSync(join(snap, 'plugins/bbb/1.0.0'), { recursive: true })
    writeFileSync(join(snap, KEY_A), CONTENT_A)
    writeFileSync(join(snap, KEY_B), CONTENT_B)
    const manifest = join(dir, 'objects-OLD.json')
    writeFileSync(manifest, [legacyLine(KEY_A, CONTENT_A), legacyLine(KEY_B, CONTENT_B)].join('\n') + '\n')
    const ts = join(dir, 'entries.tsv')
    const run = spawnSync(
      'bash',
      ['-c', `. '${OBJ_LIB}' && manifest_entries '${manifest}' > '${ts}' && manifest_verify_entries '${ts}' '${snap}'`],
      { encoding: 'utf8' },
    )
    assert.equal(run.status, 0, `旧清单应仍能过（只按 size 校），实际：\n${run.stdout}\n${run.stderr}`)
    const s = summary(run.stdout)
    assert.deepEqual(s, { checked: 2, legacy: 2, failed: 0 }, '旧清单必须把自己「没校内容」的事实报出来（legacy=2）')
    assert.ok(!/^HASH\t/m.test(run.stdout), '旧清单没有哈希可校，不该假装校过了内容')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('清单校验：某条键在快照里没有 ⇒ 判失败并点名', () => {
  const r = runVerify({
    entries: [
      { key: KEY_A, size: Buffer.byteLength(CONTENT_A), sha256: sha256(CONTENT_A) },
      { key: KEY_B, size: Buffer.byteLength(CONTENT_B), sha256: sha256(CONTENT_B) },
    ],
    // 快照里**故意**只放 A：清单引用的 B 不在
    files: { [KEY_A]: CONTENT_A },
  })
  assert.equal(r.code, 1, `清单引用了快照里不存在的键 ⇒ 必须失败，实际：\n${r.out}`)
  const missing = r.out.split('\n').find((l) => l.startsWith('MISSING\t'))
  assert.ok(missing, `应当有一条 MISSING：\n${r.out}`)
  assert.equal(missing.split('\t')[1], KEY_B)
  assert.equal(summary(r.out).failed, 1)
})

test('备份侧：原始列举 + 快照 ⇒ 生成带 sha256 的清单（保留 size）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'corum-objbuild-'))
  try {
    const snap = join(dir, 'objects-TEST')
    mkdirSync(join(snap, 'plugins/aaa/1.0.0'), { recursive: true })
    writeFileSync(join(snap, KEY_A), CONTENT_A)
    // 原始列举 = mc ls --json 的行（只有 key/size，没有 sha256）
    const raw = join(dir, 'raw.jsonl')
    writeFileSync(
      raw,
      JSON.stringify({ status: 'success', size: Buffer.byteLength(CONTENT_A), key: KEY_A }) + '\n',
    )
    const out = join(dir, 'objects-TEST.json')
    const run = spawnSync('bash', ['-c', `. '${OBJ_LIB}' && manifest_build_hashed '${raw}' '${snap}' '${out}'`], {
      encoding: 'utf8',
    })
    assert.equal(run.status, 0, `生成清单失败：\n${run.stdout}\n${run.stderr}`)
    const built = JSON.parse(readFileSync(out, 'utf8').trim())
    assert.equal(built.key, KEY_A)
    assert.equal(built.size, Buffer.byteLength(CONTENT_A), 'size 必须保留（旧清单/旧脚本还在读它）')
    assert.equal(built.sha256, sha256(CONTENT_A), 'sha256 必须是快照里真实字节的哈希')

    // 反向：清单 size 与快照不一致 ⇒ 不写出半成品清单、返回非 0（mirror 截断要在备份当场暴露）
    const badRaw = join(dir, 'raw-bad.jsonl')
    writeFileSync(
      badRaw,
      JSON.stringify({ status: 'success', size: Buffer.byteLength(CONTENT_A) + 7, key: KEY_A }) + '\n',
    )
    const badOut = join(dir, 'objects-BAD.json')
    const bad = spawnSync('bash', ['-c', `. '${OBJ_LIB}' && manifest_build_hashed '${badRaw}' '${snap}' '${badOut}'`], {
      encoding: 'utf8',
    })
    assert.notEqual(bad.status, 0, 'size 与快照不符时生成必须失败')
    assert.ok(!existsSync(badOut), '失败时不许留下半成品清单')
    assert.match(bad.stdout, /^SIZE\t/m, '要说明是哪条对象、什么对不上')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('restore.sh 的 ④b/④c 确实用上了内容校验（不是只加了个函数没人调）', () => {
  const restore = readFileSync(join(DEPLOY, 'restore.sh'), 'utf8')
  const guards = readFileSync(join(DEPLOY, 'lib', 'restore-guards.sh'), 'utf8')
  const backup = readFileSync(join(DEPLOY, 'backup.sh'), 'utf8')

  assert.match(backup, /manifest_build_hashed/, 'backup.sh 必须把 sha256 写进清单（否则 restore 无内容可校）')

  // 2026-11-29：④b 的判定体挪进 lib 的纯函数（顺序问题见下一组测试），restore.sh 只负责**调用**。
  // 所以「逐对象校」这句话要在 lib 里成立、restore.sh 里要真的调它 —— 两边都断言，避免只剩一边。
  assert.match(restore, /restore_snapshot_gate/, 'restore.sh 必须调 lib 的 restore_snapshot_gate（快照自洽的唯一入口）')
  assert.match(
    guards,
    /manifest_verify_entries/,
    'lib/restore-guards.sh 的快照自洽校验必须逐对象校（用 object-manifest.sh 的纯函数）',
  )
  assert.match(
    restore,
    /旧清单无内容哈希，内容未校验/,
    '旧清单（无 sha256）走 size 通道时必须**明确打印**这句话 —— 静默降级正是本次要堵的假绿',
  )
  // ④b 的失败必须是 die（判失败），不能是 warn —— 演练里 warn 等于「看见了但放过去」。
  // （旧清单的 warn 是**另一条**分支：那条是「没东西可校」，必须说，但不能把演练判死）
  assert.match(restore, /die "④b 对象快照与清单\*\*不一致 —— 判失败\*\*/, '④b 不一致必须 die（不是 warn）')
  assert.match(restore, /die "④c 读回校验\*\*失败\*\*/, '④c 读回不一致必须 die（不是 warn）')
  assert.match(restore.slice(restore.indexOf('④c 对象已放回 bucket')), /sha256sum/, '④c 放回后要读回再核一次 sha256')
})

// ── 2026-11-29 真机演练暴露的四个缺陷（第 1 项是安全级）────────────────────────
//
// 演练坐实的三件事，本组测试逐条钉住：
//   ① 真恢复路径**先毁后验**：DROP/pg_restore 在前、快照自洽判据在后 ⇒ 快照坏了也已经把业务库换掉，
//      而 die 又发生在拉起 server 之前（业务库被替换 + server 停着，不会自愈）；
//   ② `--stop-server` 却给 `--target-db` != 源库 ⇒ 静默降级成「又演练一次」，退出码 0；
//   ③ `--dir` 在带 `--staging` 时被 apply_profile 静默覆盖；
//   ④ 真恢复时判据③「= 源库 N」比的是同一个库（恒真式）。
//
// 判定逻辑都在 `deploy/lib/restore-guards.sh` 里（restore.sh 只负责顺序），这里 spawn `bash -c`
// 直接驱动那些函数 —— **不**在测试里重写一份实现。

const GUARDS_LIB = join(DEPLOY, 'lib', 'restore-guards.sh')

/** 在 bash 里 source 两个 lib 后跑一段脚本（stdout/stderr/status 都回传）。 */
function runBash(script, env = {}) {
  const run = spawnSync('bash', ['-c', `. '${OBJ_LIB}' && . '${GUARDS_LIB}' && ${script}`], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
  return { code: run.status, out: run.stdout ?? '', err: run.stderr ?? '' }
}

test('② --stop-server 但目标库≠源库 ⇒ 报错（不许静默降级成演练）', () => {
  const bad = runBash(`restore_stop_server_conflict 1 'corum_staging_restore' 'corum_staging'`)
  assert.equal(bad.code, 1, `这种组合必须报错，实际输出：\n${bad.out}${bad.err}`)
  assert.match(bad.out, /--stop-server 只能配合\*\*真恢复\*\*/, '要直接点出 --stop-server 的前提')
  assert.match(bad.out, /corum_staging_restore/, '要说出调用者实际给的库名')
  assert.match(bad.out, /corum_staging/, '要说出源库名（正确的 --target-db 该写什么）')
  assert.match(bad.out, /演练而不是真恢复/, '要说清「这会变成演练」，不是真恢复')
  assert.match(bad.out, /去掉 --stop-server/, '要给可执行的处置')

  // 目标库 == 源库 ⇒ 没有冲突（真恢复的正规形态），且不打印任何东西
  const ok = runBash(`restore_stop_server_conflict 1 'corum_staging' 'corum_staging'`)
  assert.equal(ok.code, 0, `真恢复（目标库==源库）不该报错：\n${ok.out}${ok.err}`)
  assert.equal(ok.out.trim(), '', '没冲突时不该打印（否则真恢复日志里全是噪音）')

  // 没给 --stop-server ⇒ 与目标库无关（演练随便挑库名）
  for (const target of ['corum_staging_restore', 'whatever']) {
    const drill = runBash(`restore_stop_server_conflict 0 '${target}' 'corum_staging'`)
    assert.equal(drill.code, 0, `演练模式（无 --stop-server）不该报错：${drill.out}${drill.err}`)
    assert.equal(drill.out.trim(), '')
  }
})

/** 造一份对象快照 + 清单，返回 runGate 用的目录；篡改由 files 直接给。 */
function gateFixture({ entries, files }) {
  const dir = mkdtempSync(join(tmpdir(), 'corum-gate-'))
  const snap = join(dir, 'objects-TEST')
  mkdirSync(snap, { recursive: true })
  for (const [key, content] of Object.entries(files)) {
    const abs = join(snap, key)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
  const manifest = join(dir, 'objects-TEST.json')
  writeFileSync(manifest, entries.map((e) => JSON.stringify(e)).join('\n') + '\n')
  const entriesOut = join(dir, 'entries.tsv')
  return { dir, snap, manifest, entriesOut }
}

/** 跑真的 restore_snapshot_gate；返回 {code, out, err}。 */
function runGate(fixture) {
  return runBash(`restore_snapshot_gate '${fixture.snap}' '${fixture.manifest}' '${fixture.entriesOut}'`)
}

const GATE_A = 'plugins/aaa/1.0.0/a.tgz'
const GATE_B = 'plugins/bbb/1.0.0/README.md'
const GATE_C_A = 'bytes-A' // 7 字节
const GATE_C_B = 'README-BBBB\n'

test('① 快照自洽：一致 ⇒ 通过（size+sha256+条目数==文件数）', () => {
  const fx = gateFixture({
    entries: [
      { key: GATE_A, size: Buffer.byteLength(GATE_C_A), sha256: sha256(GATE_C_A) },
      { key: GATE_B, size: Buffer.byteLength(GATE_C_B), sha256: sha256(GATE_C_B) },
    ],
    files: { [GATE_A]: GATE_C_A, [GATE_B]: GATE_C_B },
  })
  try {
    const r = runGate(fx)
    assert.equal(r.code, 0, `应当自洽，实际：\n${r.out}${r.err}`)
    assert.match(r.out, /^SUMMARY\t2\t0\t2$/m, 'SUMMARY 要报：校过 2 个 / 旧清单 0 / 快照文件 2')
  } finally {
    rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('① 快照自洽：**同字节数不同内容** ⇒ 不自洽（这条曾是整条恢复链的盲区）', () => {
  const tampered = 'bytes-Z' // 与 GATE_C_A 同长度
  assert.equal(Buffer.byteLength(tampered), Buffer.byteLength(GATE_C_A), '用例前提：篡改前后字节数相同')
  const fx = gateFixture({
    entries: [
      { key: GATE_A, size: Buffer.byteLength(GATE_C_A), sha256: sha256(GATE_C_A) },
      { key: GATE_B, size: Buffer.byteLength(GATE_C_B), sha256: sha256(GATE_C_B) },
    ],
    files: { [GATE_A]: tampered, [GATE_B]: GATE_C_B },
  })
  try {
    const r = runGate(fx)
    assert.equal(r.code, 1, `同大小不同内容必须判不自洽：\n${r.out}`)
    assert.match(r.out, /^OBJFAIL$/m)
    const hashLine = r.out.split('\n').find((l) => l.startsWith('HASH\t'))
    assert.ok(hashLine, `要有一条 HASH 明细：\n${r.out}`)
    assert.equal(hashLine.split('\t')[1], GATE_A, '必须点名坏掉的是哪个对象')
    assert.ok(!/^SIZE\t/m.test(r.out), '不该误报成 SIZE（字节数是相等的）')
  } finally {
    rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('① 快照自洽：清单条目数 ≠ 快照文件数 ⇒ 不自洽（清单漏列 = 有文件没被任何判据覆盖）', () => {
  const fx = gateFixture({
    entries: [{ key: GATE_A, size: Buffer.byteLength(GATE_C_A), sha256: sha256(GATE_C_A) }],
    // 快照里多一个清单没列的文件：它**没有任何判据在看它**，这正是要被判死的形态
    files: { [GATE_A]: GATE_C_A, [GATE_B]: GATE_C_B },
  })
  try {
    const r = runGate(fx)
    assert.equal(r.code, 1, `清单漏列必须不自洽：\n${r.out}`)
    const countLine = r.out.split('\n').find((l) => l.startsWith('COUNT\t'))
    assert.ok(countLine, `要有一条 COUNT 明细：\n${r.out}`)
    assert.match(countLine, /\t1\t2$/, 'COUNT 要报「清单 1 条 / 快照 2 个文件」')
  } finally {
    rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('① 快照自洽：清单引用的对象在快照里没有 ⇒ 不自洽（MISSING）', () => {
  const fx = gateFixture({
    entries: [
      { key: GATE_A, size: Buffer.byteLength(GATE_C_A), sha256: sha256(GATE_C_A) },
      { key: GATE_B, size: Buffer.byteLength(GATE_C_B), sha256: sha256(GATE_C_B) },
    ],
    files: { [GATE_A]: GATE_C_A },
  })
  try {
    const r = runGate(fx)
    assert.equal(r.code, 1)
    const missing = r.out.split('\n').find((l) => l.startsWith('MISSING\t'))
    assert.ok(missing, `要有一条 MISSING：\n${r.out}`)
    assert.equal(missing.split('\t')[1], GATE_B)
  } finally {
    rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('① 快照自洽：旧清单无 sha256 ⇒ 通过但报 legacy（不静默降级）', () => {
  const fx = gateFixture({
    entries: [
      { status: 'success', size: Buffer.byteLength(GATE_C_A), key: GATE_A, etag: 'x' },
      { status: 'success', size: Buffer.byteLength(GATE_C_B), key: GATE_B, etag: 'y' },
    ],
    files: { [GATE_A]: GATE_C_A, [GATE_B]: GATE_C_B },
  })
  try {
    const r = runGate(fx)
    assert.equal(r.code, 0, `旧清单只能按 size 校（应通过）：\n${r.out}`)
    assert.match(r.out, /^SUMMARY\t2\t2\t2$/m, 'legacy 计数必须是 2（两个对象都没校内容）')
    assert.ok(!/^HASH\t/m.test(r.out), '没有哈希可校时不许假装校过内容')
  } finally {
    rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('① 安全级：快照不自洽 ⇒ 主流程在**任何 DROP 之前**退出（DROP 一次都没被调用）', () => {
  // 驱动脚本按 restore.sh 的顺序走：快照自洽 ⇒ 停 server ⇒ 基線 ⇒ DROP ⇒ 还原。
  // 快照坏 ⇒ 必须在 DROP/停 server 之前就停手（真恢复时这一步一旦放过，业务库就没了）。
  const fx = gateFixture({
    entries: [{ key: GATE_A, size: Buffer.byteLength(GATE_C_A), sha256: sha256(GATE_C_A) }],
    files: { [GATE_A]: 'bytes-Z' }, // 同大小、内容被换
  })
  const log = join(fx.dir, 'calls.log')
  const driver = `
    CALLS='${log}'
    compose_stop() { printf 'STOP_SERVER\\n' >> "$CALLS"; }
    drop_db()      { printf 'DROP\\n' >> "$CALLS"; }
    psql_in()      { printf 'PSQL %s\\n' "$*" >> "$CALLS"; }
    if ! out="$(restore_snapshot_gate '${fx.snap}' '${fx.manifest}' '${fx.entriesOut}')"; then
      printf 'GATE-FAILED\\n'
      exit 1
    fi
    compose_stop; drop_db; printf 'RESTORE-RAN\\n'
  `
  try {
    const r = runBash(driver)
    assert.equal(r.code, 1, `快照坏了必须退出：\n${r.out}${r.err}`)
    assert.match(r.out, /GATE-FAILED/)
    assert.ok(!r.out.includes('RESTORE-RAN'), '快照不自洽时不许走到还原')
    const calls = existsSync(log) ? readFileSync(log, 'utf8') : ''
    assert.ok(!calls.includes('DROP'), `**DROP 一次都不许发生**，实际调用记录：\n${calls}`)
    assert.ok(!calls.includes('STOP_SERVER'), `连 server 都不该停，实际调用记录：\n${calls}`)
    assert.equal(calls.includes('PSQL'), false, `快照自洽校验**不该碰业务库**（psql 一次都不调）：\n${calls}`)
  } finally {
    rmSync(fx.dir, { recursive: true, force: true })
  }
})

test('① 安全级：restore.sh 的源码顺序 —— 快照自洽调用在 DROP 与停 server **之前**', () => {
  // 上面那条测的是「gate 失败 ⇒ 驱动不往下走」；这一条钉住**真脚本里的顺序**：
  // 只要有人把 gate 挪回 DROP 后面（本次修的正是这个），这里立刻红。
  const src = readFileSync(join(DEPLOY, 'restore.sh'), 'utf8')
  const gateAt = src.indexOf('gate_out="$(restore_snapshot_gate')
  const dropAt = src.indexOf('psql_in postgres -c "DROP DATABASE IF EXISTS \\"$TARGET_DB\\" WITH (FORCE)"')
  const stopAt = src.indexOf('compose_cmd stop server >')

  assert.ok(gateAt > 0, 'restore.sh 里应当有 restore_snapshot_gate 的调用（否则快照根本没校）')
  assert.ok(dropAt > 0, 'restore.sh 里应当有 DROP DATABASE（真恢复/重建目标库）')
  assert.ok(stopAt > 0, 'restore.sh 里应当有 compose_cmd stop server（真恢复先停应用）')
  assert.ok(gateAt < dropAt, `快照自洽必须在 DROP 之前（gate@${gateAt} vs DROP@${dropAt}）—— 这就是「先毁后验」`)
  assert.ok(
    gateAt < stopAt,
    `快照自洽必须在**停 server** 之前（gate@${gateAt} vs stop@${stopAt}）—— 校验失败时连 server 都不该停`,
  )
})

// 假 psql：按 SQL 形状回话（**不**碰真库）。与 restore_baseline_capture/compare 的取值一一对应。
const FAKE_PSQL = `
psql_in() {
  local sql="$3"
  case "$sql" in
    *"count(*) FROM information_schema.tables"*) printf '%s\\n' "\${FAKE_TABLES_N:-2}" ;;
    *"table_name FROM information_schema.tables"*) printf 'plugins\\nusers\\n' ;;
    *'FROM "users"'*) printf '%s\\n' "\${FAKE_USERS:-3}" ;;
    *'FROM "plugins"'*) printf '%s\\n' "\${FAKE_PLUGINS:-1}" ;;
    *) printf 'UNEXPECTED-SQL %s\\n' "$sql" >&2; return 1 ;;
  esac
}
`

test('④ 恢复前基線：先存「表数+每表行数」，恢复后逐表比（一致 ⇒ 通过）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'corum-base-'))
  const base = join(dir, 'baseline.tsv')
  try {
    const r = runBash(`${FAKE_PSQL}
      restore_baseline_capture psql_in testdb '${base}' || exit 90
      printf '%s' '--- CAPTURED ---\n'; cat '${base}'
      restore_baseline_compare psql_in testdb '${base}'`)
    assert.equal(r.code, 0, `基線一致应当通过：\n${r.out}${r.err}`)
    assert.match(r.out, /^__tables__\t2$/m, '第一行必须是表数（最快说清「整体形状变了」）')
    assert.match(r.out, /^users\t3$/m)
    assert.match(r.out, /^plugins\t1$/m)
    assert.match(r.out, /^OK\t/m, '一致时要给一行 OK（调用方把它写进日志）')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('④ 基線比对：**行数不同 ⇒ 判失败**并点名（真恢复里「与源库比」是不可能发现这一点的）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'corum-base-'))
  const base = join(dir, 'baseline.tsv')
  try {
    const r = runBash(`${FAKE_PSQL}
      restore_baseline_capture psql_in testdb '${base}' || exit 90
      FAKE_USERS=4 restore_baseline_compare psql_in testdb '${base}'`)
    assert.equal(r.code, 1, `行数变了必须判失败：\n${r.out}${r.err}`)
    const row = r.out.split('\n').find((l) => l.startsWith('ROW\t'))
    assert.ok(row, `要有一条 ROW 明细：\n${r.out}`)
    assert.match(row, /users/, '要点名是哪个表')
    assert.match(row, /恢复后=4/, '要报恢复后的行数')
    assert.match(row, /恢复前=3/, '要报基線里的行数（否则看日志的人不知道该信谁）')
    assert.ok(!/^OK\t/m.test(r.out), '判失败时不许再打印 OK')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('④ 基線比对：表数不同 / 基線文件缺失 ⇒ 判失败（不许静默当通过）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'corum-base-'))
  const base = join(dir, 'baseline.tsv')
  try {
    const tables = runBash(`${FAKE_PSQL}
      restore_baseline_capture psql_in testdb '${base}' || exit 90
      FAKE_TABLES_N=3 restore_baseline_compare psql_in testdb '${base}'`)
    assert.equal(tables.code, 1, `表数变了必须判失败：\n${tables.out}`)
    assert.match(tables.out, /^TABLES\t恢复前=2 恢复后=3$/m)

    const missing = runBash(`restore_baseline_compare psql_in testdb '${join(dir, 'nope.tsv')}'`)
    assert.equal(missing.code, 1, '没有基線就不能说「一致」')
    assert.match(missing.out, /^NOBASE\t/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('③ --dir 与 --staging：显式 --dir 必须**赢**（此前被 apply_profile 静默覆盖）', () => {
  const restore = readFileSync(join(DEPLOY, 'restore.sh'), 'utf8')
  // 静默忽略的根因是「解析期直接写 BACKUP_DIR，随后 apply_profile → derive_backup_dir 覆盖它」。
  // 现在的写法：--dir 存进独立变量、导出 CORUM_BACKUP_DIR，derive_backup_dir 认它。
  assert.match(restore, /--dir\)[\s\S]{0,400}?BACKUP_DIR_OPT="/, '--dir 必须存进独立变量（不能直接写 BACKUP_DIR）')
  assert.match(
    restore,
    /CORUM_BACKUP_DIR="\$BACKUP_DIR_OPT"[\s\S]{0,80}?export CORUM_BACKUP_DIR/,
    '--dir 必须导出成 CORUM_BACKUP_DIR（derive_backup_dir 只认它）',
  )
  assert.ok(
    restore.indexOf('CORUM_BACKUP_DIR="$BACKUP_DIR_OPT"') < restore.indexOf('apply_profile staging'),
    '--dir 的落点必须在 apply_profile **之前**定，否则档位推导会把它覆盖',
  )
})

test('③ --dir + --staging 真的生效（derive_backup_dir 尊重显式落点）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'corum-dir-'))
  const common = join(DEPLOY, 'lib', 'common.sh')
  try {
    // 显式落点 ⇒ 用它（与档位无关）
    const explicit = spawnSync(
      'bash',
      ['-c', `. '${common}' && apply_profile staging && printf '%s' "$BACKUP_DIR"`],
      { encoding: 'utf8', env: { ...process.env, CORUM_BACKUP_DIR: dir, HOME: dir } },
    )
    assert.equal(explicit.status, 0, explicit.stderr)
    assert.equal(explicit.stdout, dir, '显式 CORUM_BACKUP_DIR（= --dir 的实现）必须原样生效')

    // 没显式落点 ⇒ 仍按项目分目录（staging 不能写进 prod 的目录）
    const derived = spawnSync('bash', ['-c', `. '${common}' && apply_profile staging && printf '%s' "$BACKUP_DIR"`], {
      encoding: 'utf8',
      env: { ...process.env, CORUM_BACKUP_DIR: '', HOME: dir },
    })
    assert.equal(derived.status, 0, derived.stderr)
    assert.match(derived.stdout, /corum-cloud-staging$/, '没有显式落点时必须还按项目分目录（防跨项目污染）')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('preflight 打印的部署命令必须带 --no-build（否则会覆盖已验镜像）', () => {
  // 2026-11-29 真踩过：preflight 打印的是 `prod.sh --tag <tag>`，不带 --no-build。
  // 而 prod.sh 在无 --no-build 时会 `build_image "$tag"` —— 用**同一 tag 重新构建**，
  // 覆盖掉 staging 刚验过的那个镜像（新 image ID ⇒「已在 staging 验过」的保证作废），
  // 而命令行看起来完全正常。这条守卫生在源码层，谁把 --no-build 去掉立刻红。
  const src = readFileSync(new URL('../../deploy/preflight-prod-redeploy.sh', import.meta.url), 'utf8')
  const suggestions = [...src.matchAll(/echo "\s+cd \/opt\/corum && \.\/deploy\/prod\.sh([^"]*)"/g)]
    .map(m => m[1])
  assert.ok(suggestions.length >= 1, 'preflight 里应当至少打印一条部署命令建议')
  for (const args of suggestions) {
    assert.match(args, /--no-build/, `部署命令建议必须带 --no-build，实际是：${args.trim()}`)
  }
})
