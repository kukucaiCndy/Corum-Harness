#!/usr/bin/env node
/**
 * check-vitest-report.mjs —— 把「vitest 真跑了、真的全绿、真的没跳过」变成一个退出码。
 *
 * ## 为什么不能只看 `vitest run` 的退出码
 *
 * CI 上最贵的假绿形态是**一个用例都没跑**却全绿：
 *   · `include` 面被改坏（路径少一层）⇒ 0 命中；
 *   · 加了 `--passWithNoTests` ⇒ 0 命中也是 0；
 *   · 服务不可达时 `describe.skipIf` 把整组标成 skipped ⇒ 退出码仍然是 0，
 *     报告里只有一行 `skipped=N` 而**没有人会去读它**。
 * 本仓的判据（test/README、vitest.config.ts）是：**跳过 ≠ 通过**。
 *
 * 所以 server job 额外落一份 JSON reporter 报告，再由本脚本硬断言：
 *   numTotalTests > 0  ∧  numFailedTests === 0  ∧  numPendingTests === 0  ∧  numTodoTests === 0
 *
 * 用法：
 *   node scripts/check-vitest-report.mjs <vitest-json-report.json>
 *   退出码 0 = 判据成立；1 = 判据不成立（或报告文件缺失/不是 JSON —— 不吞这类失败）。
 *
 * @module check-vitest-report
 */

import { readFileSync } from 'node:fs'

const REPORT_ARG = process.argv[2]
const PREFIX = '[vitest-report]'

/** 判据（导出以便 scripts/lib 的回归测试直接断言同一份口径）。 */
export function evaluateReport(report) {
  const total = Number(report?.numTotalTests)
  const failed = Number(report?.numFailedTests)
  const pending = Number(report?.numPendingTests)
  const todo = Number(report?.numTodoTests ?? 0)
  const passed = Number(report?.numPassedTests)

  const problems = []
  if (!Number.isFinite(total) || total <= 0) {
    problems.push(`numTotalTests=${String(report?.numTotalTests)} —— 用例数为 0 说明 include 面被改坏（不是「无事可做」）`)
  }
  if (!Number.isFinite(failed) || failed !== 0) {
    problems.push(`numFailedTests=${String(report?.numFailedTests)} —— 有失败用例`)
  }
  if (!Number.isFinite(pending) || pending !== 0) {
    problems.push(
      `numPendingTests=${String(report?.numPendingTests)} —— 有 skip 的用例；` +
        '本仓口径「跳过 ≠ 通过」，CI 上必须提供依赖服务（PostgreSQL / MinIO）而不是跳过',
    )
  }
  if (!Number.isFinite(todo) || todo !== 0) {
    problems.push(`numTodoTests=${String(report?.numTodoTests)} —— 有 todo 用例（同样不算通过）`)
  }
  return {
    ok: problems.length === 0,
    problems,
    summary: { total, passed, failed, pending, todo },
  }
}

function main() {
  if (REPORT_ARG === undefined) {
    process.stderr.write(`${PREFIX} 用法：node scripts/check-vitest-report.mjs <report.json>\n`)
    process.exit(1)
  }

  let raw
  try {
    raw = readFileSync(REPORT_ARG, 'utf8')
  } catch (error) {
    // 报告文件不存在同样是**判据失效**：没有报告就无法断言「真跑了」，不能当成通过
    process.stderr.write(
      `${PREFIX} 读不到 JSON 报告 ${REPORT_ARG}：${error instanceof Error ? error.message : String(error)}\n`,
    )
    process.exit(1)
    return
  }

  let report
  try {
    report = JSON.parse(raw)
  } catch (error) {
    process.stderr.write(
      `${PREFIX} 报告不是合法 JSON：${error instanceof Error ? error.message : String(error)}\n`,
    )
    process.exit(1)
    return
  }

  const verdict = evaluateReport(report)
  const { total, passed, failed, pending, todo } = verdict.summary
  process.stdout.write(
    `${PREFIX} total=${total} passed=${passed} failed=${failed} skipped=${pending} todo=${todo}\n`,
  )
  if (!verdict.ok) {
    for (const problem of verdict.problems) process.stderr.write(`${PREFIX} ✗ ${problem}\n`)
    process.exit(1)
  }
  process.stdout.write(`${PREFIX} ✓ 用例真跑了、全绿、零跳过\n`)
}

const entry = process.argv[1]
if (entry !== undefined && entry.endsWith('check-vitest-report.mjs')) main()