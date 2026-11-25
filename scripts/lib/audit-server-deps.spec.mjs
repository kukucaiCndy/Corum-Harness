/**
 * audit-server-deps.spec.mjs —— `scripts/audit-server-deps.mjs` 的回归网（BE-6）。
 *
 * 为什么这条门禁需要自己的测试：它的**失败姿态**本身就是判据的一部分。
 * 三条口径都可能被一次「顺手简化」悄悄改坏，而改坏之后的表现全是**绿**：
 *   ① 拿裸 `startsWith('packages__server')` ⇒ `packages__serverx…` 被误判（多红）；
 *   ② 把 `{"error": …}`（网络失败 / registry 无 audit endpoint）当成「没有漏洞」⇒ 门禁永远绿；
 *   ③ 把空输入 / 非 JSON 当「报告里没有漏洞」⇒ 同上。
 * 所以这里的用例大部分是**反向**的：断言「这种输入必须红，且红的原因点得出名」。
 *
 * 用例覆盖（brief 要求）：server high、server critical、桌面侧-only、空报告、
 * 坏 JSON / 错误输入，以及**退出码形态**（0 干净 / 1 有漏洞 / 2 判据失效）。
 *
 * 本文件由 `scripts/run-script-tests.mjs` 自动收进门禁（枚举 `scripts/lib/*.spec.mjs`），
 * 不需要改任何清单。它**不 spawn 子进程、不联网**：`runAudit` 的 IO 全部可注入。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

import {
  BLOCKING_SEVERITIES,
  EXIT,
  SERVER_SCOPE_PREFIX,
  evaluateAudit,
  isServerScopePath,
  parseAuditReport,
  runAudit,
} from '../audit-server-deps.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, '..', 'audit-server-deps.mjs')

/** 跑一次判据，收回退出码与两路输出（不 spawn、不联网）。 */
function run({ argv = [], stdin = '' } = {}) {
  let stdout = ''
  let stderr = ''
  const exitCode = runAudit({
    argv,
    readStdin: () => stdin,
    writeStdout: text => {
      stdout += text
    },
    writeStderr: text => {
      stderr += text
    },
  })
  return { exitCode, stdout, stderr }
}

/** 造一条 pnpm audit v1 形态的 advisory（字段名照抄真实输出）。 */
function advisory({
  id = 1,
  severity = 'high',
  moduleName = 'undici',
  paths = [],
  vulnerableVersions = '>=6.0.0 <6.19.1',
  patchedVersions = '>=6.19.1',
  title = 'undici: 测试用 advisory',
} = {}) {
  return {
    id,
    severity,
    module_name: moduleName,
    title,
    vulnerable_versions: vulnerableVersions,
    patched_versions: patchedVersions,
    url: 'https://github.com/advisories/GHSA-test',
    findings: [{ version: '6.18.0', paths, dev: false, optional: false, bundled: false }],
  }
}

/** 报告外壳：`metadata.vulnerabilities` 与真实 pnpm 输出同形。 */
function report(advisories, metadataVulnerabilities = undefined) {
  return {
    advisories: Object.fromEntries(advisories.map(entry => [String(entry.id), entry])),
    metadata: {
      vulnerabilities:
        metadataVulnerabilities ?? { info: 0, low: 0, moderate: 0, high: 0, critical: 0 },
      dependencies: 804,
    },
  }
}

const SERVER_PATH = `${SERVER_SCOPE_PREFIX}__corum-cloud>fastify>undici`
const DESKTOP_PATH = 'packages__desktop>electron-builder>app-builder-lib>config-file-ts>glob'

describe('isServerScopePath：前缀边界', () => {
  it('链首恰好是 packages__server 或 packages__server__<包> 才算', () => {
    assert.equal(isServerScopePath('packages__server'), true)
    assert.equal(isServerScopePath(SERVER_PATH), true)
    assert.equal(isServerScopePath(`${SERVER_SCOPE_PREFIX}__corum-cloud-contract>zod`), true)
  })

  it('不做裸 startsWith：packages__serverx / packages__servers 都不算', () => {
    assert.equal(isServerScopePath('packages__serverx>foo'), false)
    assert.equal(isServerScopePath('packages__servers>foo'), false)
    assert.equal(isServerScopePath('packages__server-foo>bar'), false)
  })

  it('桌面侧与「链中间恰好含 server 字样」都不算', () => {
    assert.equal(isServerScopePath(DESKTOP_PATH), false)
    // 真实输出里就有这一串：@deepseek-ai/dsh-sdk-jsonrpc-server 在链中间，属桌面侧
    assert.equal(
      isServerScopePath('packages__desktop>@deepseek-ai/dsh>@deepseek-ai/dsh-sdk-jsonrpc-server>undici'),
      false,
    )
  })

  it('非字符串一律不算（不让脏报告把判据拖红或拖绿）', () => {
    for (const value of [null, undefined, 42, {}, []]) {
      assert.equal(isServerScopePath(value), false)
    }
  })
})

describe('parseAuditReport：输入形态', () => {
  it('合法 v1 报告通过', () => {
    const parsed = parseAuditReport(JSON.stringify(report([advisory({ paths: [SERVER_PATH] })])))
    assert.equal(parsed.ok, true)
  })

  it('空串 / 纯空白 ⇒ 不通过（网络失败就是这个形态）', () => {
    for (const text of ['', '   \n\t ']) {
      const parsed = parseAuditReport(text)
      assert.equal(parsed.ok, false)
      assert.match(parsed.problems.join('\n'), /输入为空/)
    }
  })

  it('非 JSON ⇒ 不通过', () => {
    const parsed = parseAuditReport('npm error code ELIFECYCLE\n')
    assert.equal(parsed.ok, false)
    assert.match(parsed.problems.join('\n'), /不是合法 JSON/)
  })

  it('顶层是数组/标量 ⇒ 不通过（不是报告）', () => {
    assert.equal(parseAuditReport('[]').ok, false)
    assert.equal(parseAuditReport('"high"').ok, false)
    assert.equal(parseAuditReport('null').ok, false)
  })

  it('{"error": {code, message}} ⇒ 不通过且点名 code（网络/无 endpoint）', () => {
    const parsed = parseAuditReport(
      JSON.stringify({
        error: {
          code: 'ERR_PNPM_AUDIT_BAD_RESPONSE',
          message: 'The audit endpoint (at https://registry.npmjs.org/-/npm/v1/security/audits) responded with an invalid JSON',
        },
      }),
    )
    assert.equal(parsed.ok, false)
    const text = parsed.problems.join('\n')
    assert.match(text, /audit 命令本身失败/)
    assert.match(text, /ERR_PNPM_AUDIT_BAD_RESPONSE/)
  })

  it('缺 advisories（含 npm v2 的 vulnerabilities 形态）⇒ 不通过', () => {
    const parsed = parseAuditReport(JSON.stringify({ vulnerabilities: { glob: { severity: 'high' } } }))
    assert.equal(parsed.ok, false)
    assert.match(parsed.problems.join('\n'), /缺少 advisories/)
    assert.match(parsed.problems.join('\n'), /npm v2/)
  })
})

describe('exit 形态：0 = server 面干净', () => {
  it('桌面侧只有 high/critical ⇒ 0，且基线行点名桌面侧的条数', () => {
    const payload = JSON.stringify(
      report(
        [
          advisory({ id: 11, severity: 'high', moduleName: 'glob', paths: [DESKTOP_PATH] }),
          advisory({ id: 12, severity: 'critical', moduleName: 'tar', paths: ['packages__desktop>tar'] }),
        ],
        { info: 0, low: 3, moderate: 4, high: 1, critical: 1 },
      ),
    )
    const { exitCode, stdout, stderr } = run({ stdin: payload })
    assert.equal(exitCode, EXIT.ok)
    assert.equal(stderr, '')
    assert.match(stdout, /全仓基线（不判失败）/)
    assert.match(stdout, /high=1/)
    assert.match(stdout, /critical=1/)
    assert.match(stdout, /✓ server 面没有 high\/critical 漏洞/)
  })

  it('空 advisories ⇒ 0（真的是「没有漏洞」，不是判据失效）', () => {
    const { exitCode, stdout } = run({ stdin: JSON.stringify(report([])) })
    assert.equal(exitCode, EXIT.ok)
    assert.match(stdout, /advisories=0/)
  })

  it('server 面只有 moderate/low ⇒ 0（不判失败，但计数要看得见）', () => {
    const payload = JSON.stringify(
      report([advisory({ id: 21, severity: 'moderate', moduleName: 'fastify', paths: [SERVER_PATH] })]),
    )
    const { exitCode, stdout } = run({ stdin: payload })
    assert.equal(exitCode, EXIT.ok)
    assert.match(stdout, /其中 server 面/)
    assert.match(stdout, /moderate=1/)
  })

  it('严重度大小写/空白不影响判定', () => {
    const payload = JSON.stringify(
      report([advisory({ id: 31, severity: ' HIGH ', moduleName: 'undici', paths: [DESKTOP_PATH] })]),
    )
    assert.equal(run({ stdin: payload }).exitCode, EXIT.ok)
  })

  it('packages__serverx 前缀不算 server 面 ⇒ 0', () => {
    const payload = JSON.stringify(
      report([advisory({ id: 32, severity: 'high', paths: ['packages__serverx>undici'] })]),
    )
    assert.equal(run({ stdin: payload }).exitCode, EXIT.ok)
  })
})

describe('exit 形态：1 = server 面有 high/critical', () => {
  it('server high ⇒ 1，且输出点名模块名、依赖链与修复版', () => {
    const payload = JSON.stringify(
      report(
        [advisory({ id: 41, severity: 'high', moduleName: 'undici', paths: [SERVER_PATH], patchedVersions: '>=6.19.1' })],
        { info: 0, low: 0, moderate: 0, high: 1, critical: 0 },
      ),
    )
    const { exitCode, stderr, stdout } = run({ stdin: payload })
    assert.equal(exitCode, EXIT.vulnerable)
    assert.match(stderr, /server 面（packages__server）有 1 条 high\/critical 漏洞/)
    assert.match(stderr, /undici/)
    assert.match(stderr, />=6\.19\.1/) // 修复版
    assert.ok(stderr.includes(SERVER_PATH)) // 完整依赖链
    assert.match(stdout, /其中 server 面/) // 基线行照旧打印
  })

  it('server critical（深层依赖链）⇒ 1，且 critical 排在 high 之前', () => {
    const payload = JSON.stringify(
      report([
        advisory({ id: 51, severity: 'high', moduleName: 'aaa-high', paths: [`${SERVER_SCOPE_PREFIX}__corum-cloud>aaa-high`] }),
        advisory({
          id: 52,
          severity: 'critical',
          moduleName: 'zzz-critical',
          paths: [`${SERVER_SCOPE_PREFIX}__corum-cloud>fastify>find-my-way>zzz-critical`],
        }),
      ]),
    )
    const { exitCode, stderr } = run({ stdin: payload })
    assert.equal(exitCode, EXIT.vulnerable)
    assert.ok(stderr.indexOf('zzz-critical') < stderr.indexOf('aaa-high'), 'critical 应排在 high 之前')
  })

  it('同一条 advisory 里既有桌面侧又有 server 侧路径 ⇒ 1（只列 server 侧那条）', () => {
    const payload = JSON.stringify(
      report([advisory({ id: 61, severity: 'high', paths: [DESKTOP_PATH, SERVER_PATH] })]),
    )
    const { exitCode, stderr } = run({ stdin: payload })
    assert.equal(exitCode, EXIT.vulnerable)
    assert.ok(stderr.includes(SERVER_PATH))
    assert.ok(!stderr.includes(DESKTOP_PATH), '桌面侧路径不该出现在 server 判据的输出里')
  })

  it('BLOCKING_SEVERITIES 恰好是 high/critical（口径写死，防悄悄放宽）', () => {
    assert.deepEqual([...BLOCKING_SEVERITIES], ['high', 'critical'])
  })
})

describe('exit 形态：2 = 输入不可判定（必须红）', () => {
  it('坏 JSON ⇒ 2', () => {
    const { exitCode, stderr } = run({ stdin: '{ "advisories": ' })
    assert.equal(exitCode, EXIT.invalid)
    assert.match(stderr, /不是合法 JSON/)
    assert.match(stderr, /判据失效/)
  })

  it('空输入 ⇒ 2（不是「零漏洞」）', () => {
    const { exitCode, stderr } = run({ stdin: '' })
    assert.equal(exitCode, EXIT.invalid)
    assert.match(stderr, /输入为空/)
  })

  it('{"error": …} ⇒ 2，且把 code 打进 stderr', () => {
    const { exitCode, stderr } = run({
      stdin: JSON.stringify({ error: { code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND registry.npmjs.org' } }),
    })
    assert.equal(exitCode, EXIT.invalid)
    assert.match(stderr, /ENOTFOUND/)
  })

  it('报告文件不存在 ⇒ 2', () => {
    const { exitCode, stderr } = run({ argv: [join(tmpdir(), 'audit-server-deps-does-not-exist.json')] })
    assert.equal(exitCode, EXIT.invalid)
    assert.match(stderr, /读不到 audit 报告/)
  })

  it('--help ⇒ 0 且列出退出码口径（不误判成漏洞）', () => {
    const { exitCode, stdout } = run({ argv: ['--help'] })
    assert.equal(exitCode, EXIT.ok)
    assert.match(stdout, /退出码/)
    assert.match(stdout, /2 = 输入不可判定/)
  })
})

describe('IO 接法：文件参数 / stdin 两路等价', () => {
  it('文件路径与 stdin 喂同一份报告，退出码与基线一致', () => {
    const dir = mkdtempSync(join(tmpdir(), 'audit-server-deps-'))
    try {
      const payload = JSON.stringify(
        report([advisory({ id: 71, severity: 'high', moduleName: 'undici', paths: [SERVER_PATH] })]),
      )
      const file = join(dir, 'audit.json')
      writeFileSync(file, payload, 'utf8')

      const fromFile = run({ argv: [file] })
      const fromStdin = run({ argv: ['-'], stdin: payload })
      assert.equal(fromFile.exitCode, EXIT.vulnerable)
      assert.equal(fromStdin.exitCode, fromFile.exitCode)
      assert.equal(fromStdin.stdout, fromFile.stdout)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('evaluateAudit：结构化判定（不依赖输出文本）', () => {
  it('区分 server 面与全仓基线，并保留 metadata 计数', () => {
    const verdict = evaluateAudit(
      report(
        [
          advisory({ id: 81, severity: 'high', moduleName: 'undici', paths: [SERVER_PATH] }),
          advisory({ id: 82, severity: 'low', moduleName: 'tiny', paths: [SERVER_PATH] }),
          advisory({ id: 83, severity: 'critical', moduleName: 'glob', paths: [DESKTOP_PATH] }),
        ],
        { info: 0, low: 1, moderate: 0, high: 1, critical: 1 },
      ),
    )
    assert.equal(verdict.ok, false)
    assert.equal(verdict.blocking.length, 1)
    assert.equal(verdict.blocking[0].moduleName, 'undici')
    assert.equal(verdict.server.total, 2)
    assert.equal(verdict.server.bySeverity.high, 1)
    assert.equal(verdict.server.bySeverity.low, 1)
    assert.equal(verdict.baseline.bySeverity.critical, 1)
    assert.deepEqual(verdict.baseline.metadataVulnerabilities, {
      info: 0,
      low: 1,
      moderate: 0,
      high: 1,
      critical: 1,
    })
  })

  it('缺 metadata 也不炸（只影响基线行，不影响判据）', () => {
    const verdict = evaluateAudit({ advisories: {} })
    assert.equal(verdict.ok, true)
    assert.equal(verdict.baseline.metadataVulnerabilities, null)
  })
})

describe('脚本本身：可执行且入口正确', () => {
  it('脚本文件存在且导出 runAudit（防止改名后门禁静默跳过）', () => {
    assert.equal(typeof runAudit, 'function')
    assert.ok(SCRIPT.endsWith('audit-server-deps.mjs'))
  })
})