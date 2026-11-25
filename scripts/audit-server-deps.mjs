#!/usr/bin/env node
/**
 * audit-server-deps.mjs —— 把「`packages/server` 的依赖树里有没有 high/critical 漏洞」
 * 变成一个**可判定的退出码**（BE-6 的门禁件，VF-1 的 audit 口径）。
 *
 * ## 为什么不直接 `pnpm audit` 退出码说话
 *
 * 本仓是 pnpm workspace，`pnpm audit` 扫的是**整个工作区**（804 个依赖、598 条
 * `packages__desktop` 的路径）。于是两种情形都不可用：
 *   ① 直接拿退出码 ⇒ 桌面侧任何一条 high 都让 server 门禁红 —— 那是另一个归属的问题，
 *      server 的 job 既修不了也不该被它挡住；
 *   ② 加 `|| true` 吞掉 ⇒ 服务端真出漏洞也绿 —— 这正是本条门禁要拦的形态。
 *
 * 所以拆成两件事：**命令负责产出真 JSON，脚本负责给判据**。
 * 判据只有一条：**严重度 ∈ {high, critical} 且路径前缀是 `packages__server`** ⇒ exit 1；
 * 否则打印全仓基线（桌面侧有多少 high 照实写出来，只是不判失败）并 exit 0。
 *
 * ## 为什么必须区分「有漏洞」与「audit 本身失败」
 *
 * `pnpm audit` 在两种**完全不同**的情况下都返回非零：
 *   · 判出漏洞（退出码 1，同时输出**合法 JSON**）—— 这是**预期输入**，不是失败；
 *   · 网络不通 / registry 没有 audit endpoint（`ERR_PNPM_AUDIT_BAD_RESPONSE` 等）——
 *     输出一个 `{"error": …}` 或干脆空串，**必须红**。
 * CI 侧因此不能 `|| true`，也不能把非零退出码当成失败；两者的分流放在本脚本里：
 *   · 输入不是合法 JSON / 是 `{"error": …}` / 缺 `advisories` ⇒ **exit 2**（判据失效，红）；
 *   · server 面有 high/critical ⇒ **exit 1**（有真实漏洞，红）；
 *   · 其余 ⇒ **exit 0**（并打印全仓基线供人读）。
 *
 * ## 路径前缀的形态（实测，2026-11-27）
 *
 * pnpm audit 的 `findings[].paths[]` 是 `>` 连接的依赖链，**链首是工作区项目**，
 * 目录分隔符被压成 `__`：
 *
 *   `packages__desktop>electron-builder>app-builder-lib>config-file-ts>glob`
 *   `packages__server__corum-cloud>fastify>…`
 *
 * 于是「server 面」= 链首恰好是 `packages__server` 或 `packages__server__<包>`
 * —— **不做裸 `startsWith('packages__server')`**：那样 `packages__serverx` 之类会被误吞
 * （见 scripts/lib/audit-server-deps.spec.mjs 的边界用例）。
 *
 * 用法（CI 与本地同一行）：
 *
 *   pnpm audit --audit-level=high --json > /tmp/audit.json || true   # ❌ 不要这么写
 *   pnpm audit --audit-level=high --json > /tmp/audit.json; echo $?  # ✅ 先取退出码再看脚本
 *   node scripts/audit-server-deps.mjs /tmp/audit.json               # 文件
 *   pnpm audit --json | node scripts/audit-server-deps.mjs           # stdin
 *
 * 退出码：0 = server 面干净；1 = server 面有 high/critical；2 = 输入不可判定（必红）。
 *
 * @module scripts/audit-server-deps
 */

import { readFileSync } from 'node:fs'

/** 「server 面」的路径前缀（pnpm 把 `packages/server/x` 写成 `packages__server__x`）。 */
export const SERVER_SCOPE_PREFIX = 'packages__server'

/** 判据覆盖的严重度（低一档不判失败，但仍会记进基线行）。 */
export const BLOCKING_SEVERITIES = Object.freeze(['high', 'critical'])

const SEVERITY_ORDER = Object.freeze(['critical', 'high', 'moderate', 'low', 'info'])

const PREFIX = '[audit-server-deps]'

/** 退出码（写成常量，测试直接断言形态而不是源码里的字面量）。 */
export const EXIT = Object.freeze({
  /** server 面没有 high/critical。 */
  ok: 0,
  /** server 面有 high/critical。 */
  vulnerable: 1,
  /** 输入不是可判定的 audit 报告（网络错误 / 非 JSON / 缺 advisories）。 */
  invalid: 2,
})

/**
 * 一条依赖路径是否落在「server 面」。
 *
 * 只认两种形态：链首**等于** `packages__server`，或**以 `packages__server__` 开头**。
 * `packages__serverx>…` / `packages__servers>…` 一律不算（前缀边界）。
 */
export function isServerScopePath(path, prefix = SERVER_SCOPE_PREFIX) {
  if (typeof path !== 'string') return false
  return path === prefix || path.startsWith(`${prefix}__`)
}

/** 严重度归一（大小写/空白都不该改变判定）。 */
export function normalizeSeverity(severity) {
  return typeof severity === 'string' ? severity.trim().toLowerCase() : 'unknown'
}

/**
 * 解析 audit 的原始文本（**不做 IO**，便于测试直接喂字符串）。
 *
 * @returns {{ok: true, report: object} | {ok: false, problems: string[]}}
 */
export function parseAuditReport(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    return {
      ok: false,
      problems: [
        '输入为空 —— `pnpm audit` 在网络失败 / registry 缺 audit endpoint 时正是这个形态（不是「没有漏洞」）',
      ],
    }
  }

  let report
  try {
    report = JSON.parse(text)
  } catch (error) {
    return {
      ok: false,
      problems: [`输入不是合法 JSON：${error instanceof Error ? error.message : String(error)}`],
    }
  }

  if (report === null || typeof report !== 'object' || Array.isArray(report)) {
    return { ok: false, problems: [`audit 报告的顶层不是对象（拿到 ${Array.isArray(report) ? 'array' : typeof report}）`] }
  }

  // pnpm/npm 在 audit 端点不可用时输出 `{"error": {code, message}}`；退出码同样非零，
  // 但语义是「判据失效」而不是「有漏洞」——必须点名，否则会被误读成后者。
  if ('error' in report) {
    const error = report.error
    const code =
      error !== null && typeof error === 'object' && typeof error.code === 'string'
        ? error.code
        : '(无 code)'
    const message =
      error !== null && typeof error === 'object' && typeof error.message === 'string'
        ? error.message
        : typeof error === 'string'
          ? error
          : '(无 message)'
    return {
      ok: false,
      problems: [
        `audit 命令本身失败（${code}）：${message} —— 网络不通 / registry 无 audit endpoint / 认证失败都走这条，不能当「没有漏洞」`,
      ],
    }
  }

  // npm v2 报告（`{"vulnerabilities": {…}}`，npm 7+）与本脚本吃不下：显式失败而不是静默放行，
  // 否则口径漂移时会变成「永远绿」。
  if (!('advisories' in report) || report.advisories === null || typeof report.advisories !== 'object') {
    const shape = 'vulnerabilities' in report ? 'npm v2（vulnerabilities）' : '未知'
    return {
      ok: false,
      problems: [
        `报告缺少 advisories（识别为 ${shape} 形态）—— 本判据要求 pnpm/npm 的 audit v1 报告；` +
          '请确认 `pnpm audit --json` 原样落盘（不要经 jq 之类的重排）',
      ],
    }
  }

  return { ok: true, report }
}

/**
 * 给报告下判定（纯函数）。
 *
 * @param {object} report 已通过 parseAuditReport 的报告
 * @returns {{
 *   ok: boolean,
 *   blocking: Array<{severity: string, moduleName: string, vulnerableVersions: string, patchedVersions: string, paths: string[], title: string, url: string}>,
 *   server: {total: number, bySeverity: Record<string, number>},
 *   baseline: {advisories: number, bySeverity: Record<string, number>, metadataVulnerabilities: object | null},
 * }}
 */
export function evaluateAudit(report, prefix = SERVER_SCOPE_PREFIX) {
  const advisories = report?.advisories ?? {}
  const baselineBySeverity = Object.fromEntries(SEVERITY_ORDER.map(severity => [severity, 0]))
  const serverBySeverity = Object.fromEntries(SEVERITY_ORDER.map(severity => [severity, 0]))
  const blocking = []
  let advisoriesCount = 0
  let serverTotal = 0

  for (const [id, advisory] of Object.entries(advisories)) {
    if (advisory === null || typeof advisory !== 'object') continue
    advisoriesCount += 1
    const severity = normalizeSeverity(advisory.severity)
    baselineBySeverity[severity] = (baselineBySeverity[severity] ?? 0) + 1

    const paths = []
    for (const finding of Array.isArray(advisory.findings) ? advisory.findings : []) {
      if (finding === null || typeof finding !== 'object') continue
      for (const path of Array.isArray(finding.paths) ? finding.paths : []) {
        if (typeof path === 'string') paths.push(path)
      }
    }

    const serverPaths = [...new Set(paths.filter(path => isServerScopePath(path, prefix)))]
    if (serverPaths.length === 0) continue

    serverTotal += 1
    serverBySeverity[severity] = (serverBySeverity[severity] ?? 0) + 1
    if (!BLOCKING_SEVERITIES.includes(severity)) continue

    blocking.push({
      id: String(advisory.id ?? id),
      severity,
      moduleName: String(advisory.module_name ?? '(未知模块)'),
      vulnerableVersions: String(advisory.vulnerable_versions ?? '(未声明)'),
      patchedVersions: String(advisory.patched_versions ?? '(未声明)'),
      title: String(advisory.title ?? ''),
      url: String(advisory.url ?? ''),
      paths: serverPaths,
    })
  }

  blocking.sort(
    (a, b) =>
      SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) ||
      a.moduleName.localeCompare(b.moduleName) ||
      a.id.localeCompare(b.id),
  )

  const metadataVulnerabilities =
    report?.metadata !== null && typeof report?.metadata === 'object' && typeof report.metadata.vulnerabilities === 'object'
      ? report.metadata.vulnerabilities
      : null

  return {
    ok: blocking.length === 0,
    blocking,
    server: { total: serverTotal, bySeverity: serverBySeverity },
    baseline: { advisories: advisoriesCount, bySeverity: baselineBySeverity, metadataVulnerabilities },
  }
}

/** 严重度计数渲染成 `high=2 critical=1` 形态（顺序固定，便于证据里 grep）。 */
function formatSeverityCounts(counts) {
  return SEVERITY_ORDER.filter(severity => severity in counts || severity === 'high' || severity === 'critical')
    .map(severity => `${severity}=${counts[severity] ?? 0}`)
    .join(' ')
}

/**
 * 主流程（可注入 IO 与 argv —— 测试断言「退出形态」时不 spawn 子进程）。
 *
 * @param {{
 *   argv?: string[],
 *   readStdin?: () => string,
 *   writeStdout?: (text: string) => void,
 *   writeStderr?: (text: string) => void,
 * }} [io]
 * @returns {number} 退出码（见 EXIT）
 */
export function runAudit(io = {}) {
  const argv = io.argv ?? process.argv.slice(2)
  const readStdin = io.readStdin ?? (() => readFileSync(0, 'utf8'))
  const writeStdout = io.writeStdout ?? (text => process.stdout.write(text))
  const writeStderr = io.writeStderr ?? (text => process.stderr.write(text))

  const args = argv.filter(arg => arg !== '--')
  if (args.includes('--help') || args.includes('-h')) {
    writeStdout(
      [
        '用法：node scripts/audit-server-deps.mjs [<audit-report.json> | -]',
        '',
        '  省略路径或给 `-` ⇒ 从 stdin 读（`pnpm audit --json | node scripts/audit-server-deps.mjs`）',
        '',
        '退出码：0 = server 面（packages__server）无 high/critical；',
        '        1 = server 面有 high/critical；',
        '        2 = 输入不可判定（空 / 非 JSON / {"error":…} / 缺 advisories）。',
        '',
        '判据只覆盖 packages/server 的依赖链；桌面侧的漏洞照实打印成「全仓基线」，不判失败。',
        '',
      ].join('\n'),
    )
    return EXIT.ok
  }

  const source = args[0]
  let text
  if (source === undefined || source === '-') {
    try {
      text = readStdin()
    } catch (error) {
      writeStderr(`${PREFIX} ✗ 读 stdin 失败：${error instanceof Error ? error.message : String(error)}\n`)
      return EXIT.invalid
    }
  } else {
    try {
      text = readFileSync(source, 'utf8')
    } catch (error) {
      writeStderr(
        `${PREFIX} ✗ 读不到 audit 报告 ${source}：${error instanceof Error ? error.message : String(error)}\n`,
      )
      return EXIT.invalid
    }
  }

  const parsed = parseAuditReport(text)
  if (!parsed.ok) {
    for (const problem of parsed.problems) writeStderr(`${PREFIX} ✗ ${problem}\n`)
    writeStderr(`${PREFIX} ✗ 判据失效（不是「没有漏洞」）—— CI 必须红\n`)
    return EXIT.invalid
  }

  const verdict = evaluateAudit(parsed.report)
  const { server, baseline } = verdict

  // 基线先行：无论成败都打印，这样「桌面侧 23 条 high」永远可见，不会被当成 server 的问题。
  //
  // ⚠️ 两个口径**必须分开打印**：`pnpm audit --audit-level=high` 的 metadata 统计**全仓全部**
  // 依赖的漏洞条数（本仓实测 low=13 / moderate=34 / high=23 / critical=3），而 `advisories`
  // 只收录达到 `--audit-level` 的那些（同一份报告里 26 条 = high 23 + critical 3）。
  // 拿 advisories 当「全仓基线」会把 moderate/low 报成 0 —— 那是**读数错误**，不是没漏洞。
  const metadataCounts = baseline.metadataVulnerabilities
  writeStdout(
    `${PREFIX} 全仓基线（不判失败）：${
      metadataCounts === null
        ? `${formatSeverityCounts(baseline.bySeverity)}（来自 advisories；本报告无 metadata）`
        : `${formatSeverityCounts(metadataCounts)}（来自 metadata，覆盖全仓依赖）`
    }\n`,
  )
  writeStdout(
    `${PREFIX} 报告收录 advisories=${baseline.advisories}（${formatSeverityCounts(baseline.bySeverity)}）` +
      '—— `--audit-level` 会过滤低档，低档条数以 metadata 行为准\n',
  )
  writeStdout(
    `${PREFIX} 其中 server 面（${SERVER_SCOPE_PREFIX} 前缀）：${formatSeverityCounts(server.bySeverity)}` +
      `（advisories=${server.total}）\n`,
  )

  if (!verdict.ok) {
    writeStderr(
      `${PREFIX} ✗ server 面（${SERVER_SCOPE_PREFIX}）有 ${verdict.blocking.length} 条 high/critical 漏洞：\n`,
    )
    for (const hit of verdict.blocking) {
      writeStderr(
        `${PREFIX}   ${hit.severity}  ${hit.moduleName}  ${hit.vulnerableVersions} → 修复版 ${hit.patchedVersions}\n`,
      )
      writeStderr(`${PREFIX}     ${hit.title}\n`)
      for (const path of hit.paths) writeStderr(`${PREFIX}     · ${path}\n`)
      if (hit.url !== '') writeStderr(`${PREFIX}     ${hit.url}\n`)
    }
    return EXIT.vulnerable
  }

  writeStdout(`${PREFIX} ✓ server 面没有 high/critical 漏洞（桌面侧的基线行不计入门禁）\n`)
  return EXIT.ok
}

const entry = process.argv[1]
if (entry !== undefined && entry.endsWith('audit-server-deps.mjs')) {
  process.exit(runAudit())
}