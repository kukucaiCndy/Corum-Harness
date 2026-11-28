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
  const backup = readFileSync(join(DEPLOY, 'backup.sh'), 'utf8')

  assert.match(backup, /manifest_build_hashed/, 'backup.sh 必须把 sha256 写进清单（否则 restore 无内容可校）')

  assert.match(restore, /manifest_verify_entries/, 'restore.sh ④b 必须逐对象校（用 lib 的纯函数）')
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
