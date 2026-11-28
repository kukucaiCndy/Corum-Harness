#!/usr/bin/env node
/**
 * scripts/flake-hunt.mjs —— 把一个包的测试连跑 N 次，**任何一次失败都留下失败用例名**
 *
 *   node scripts/flake-hunt.mjs --pkg @corum/corum-cloud --runs 5
 *   node scripts/flake-hunt.mjs --pkg @corum/corum-cloud --runs 20 --out /tmp/flake
 *
 * ## 为什么需要它（本工作线的一次真实教训）
 *
 * 2026‑11‑28 有一轮 corum-cloud 跑出 **911/912**，随后连跑三次全绿，
 * 结果 **没抓到失败用例名** —— 当时用的是 `pnpm test | grep ...` 之类的管道，
 * 失败信息被 grep 模式漏掉、也没落盘。于是那次抖动**永远无法归因**，
 * 只能在交接里如实登记「不声称已确认无害」。
 *
 * 收口办法当初就写好了：**挂 JSON reporter 留档**。本脚本就是那个机制：
 *  · 每次运行都用 `--reporter=json --outputFile=...` 落一份完整结果；
 *  · 跑完逐份解析，**只要有 failed 用例就打印它的 fullName + 错误首行**；
 *  · 全绿也会打印「N 次全绿」，并把 JSON 留在 --out 目录里可复查。
 *
 * ## 设计取舍
 *
 * - **不改被测包的 `test` 脚本**：CI 的判定口径不动，这里只是多绕一层观测。
 * - **失败不早停**（默认）：抖动的特征是偶发，早停会漏掉后面那次。
 *   `--stop-on-fail` 可开，用于「我只想复现一次」。
 * - 退出码：出现过失败 ⇒ 1（可进 CI 当「抖动探测器」）；全绿 ⇒ 0。
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

function parseArgs(argv) {
  const out = { pkg: '', runs: 3, out: '/tmp/corum-flake-hunt', stopOnFail: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--pkg') out.pkg = argv[++i] ?? ''
    else if (a === '--runs') out.runs = Number.parseInt(argv[++i] ?? '3', 10)
    else if (a === '--out') out.out = argv[++i] ?? out.out
    else if (a === '--stop-on-fail') out.stopOnFail = true
    else if (a === '--help' || a === '-h') {
      console.log('用法：node scripts/flake-hunt.mjs --pkg <包名> [--runs N] [--out 目录] [--stop-on-fail]')
      process.exit(0)
    }
  }
  if (out.pkg === '') {
    console.error('必须给 --pkg <包名>（例如 @corum/corum-cloud）')
    process.exit(2)
  }
  if (!Number.isFinite(out.runs) || out.runs < 1) {
    console.error('--runs 必须是 >= 1 的整数')
    process.exit(2)
  }
  return out
}

/** 从一份 vitest JSON 结果里取出失败用例（jest 兼容格式）。 */
function failuresOf(jsonPath) {
  let data
  try {
    data = JSON.parse(readFileSync(jsonPath, 'utf8'))
  } catch {
    return { total: null, failed: [{ name: '（该次运行结果不可解析 —— 可能是进程崩溃/超时）', msg: jsonPath }] }
  }
  const failed = []
  for (const file of data.testResults ?? []) {
    for (const t of file.assertionResults ?? []) {
      if (t.status === 'failed') {
        const msg = (t.failureMessages ?? []).join(' ').split('\n').slice(0, 1).join(' ')
        failed.push({ name: t.fullName ?? t.title ?? '（无名字）', msg })
      }
    }
  }
  return { total: data.numTotalTests ?? null, failed }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  mkdirSync(args.out, { recursive: true })
  for (const f of readdirSync(args.out)) {
    if (f.endsWith('.json')) rmSync(join(args.out, f))
  }

  let anyFail = false
  const seen = new Map()

  for (let run = 1; run <= args.runs; run += 1) {
    const file = join(args.out, `run-${String(run).padStart(2, '0')}.json`)
    let exitCode = 0
    try {
      execFileSync(
        'pnpm',
        ['--filter', args.pkg, 'exec', 'vitest', 'run', '--reporter=json', `--outputFile=${file}`],
        { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' },
      )
    } catch (err) {
      exitCode = err.status ?? 1
      if (exitCode !== 0) {
        process.stdout.write(`  第 ${run} 次：退出码 ${exitCode}${String(err.stderr ?? '').trim() === '' ? '（stderr 空）' : ''}\n`)
      }
    }

    const { total, failed } = failuresOf(file)
    if (failed.length === 0) {
      console.log(`✓ 第 ${run}/${args.runs} 次全绿${total === null ? '' : `（${total} 个用例）`}`)
    } else {
      anyFail = true
      console.log(`✗ 第 ${run}/${args.runs} 次**有 ${failed.length} 个失败**${total === null ? '' : `（共 ${total} 个用例）`}`)
      for (const f of failed) {
        const key = f.name
        seen.set(key, (seen.get(key) ?? 0) + 1)
        console.log(`   · ${f.name}`)
        if (f.msg !== '') console.log(`     ${f.msg.slice(0, 200)}`)
      }
      if (args.stopOnFail) break
    }
  }

  if (anyFail) {
    console.log('\n失败用例汇总（次数 ⇒ 名字）：')
    for (const [name, n] of [...seen.entries()].sort((a, b) => b[1] - a[1])) {
      console.log(`  ${n}× ${name}`)
    }
    console.log(`\n完整 JSON 留在 ${args.out}/ —— 用它们复查，不要把「没复现」当成「没问题」。`)
    process.exit(1)
  }

  console.log(`\n${args.runs} 次全绿。JSON 留在 ${args.out}/。`)
  console.log('注意：全绿**只说明这 N 次没抖**，不等于已证明无抖动；真要归因得上更多轮或拿当时的环境快照。')
}

main()
