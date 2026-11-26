import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

import { describe, expect, it } from 'vitest'

import { PKG_ROOT } from '../src/config.js'

/**
 * **`audit_logs` 只增不改的第 1 腿**（ADM‑5③ / `reference/data-model.md` §6.5 / F‑12d）。
 *
 * §6.5 要求三件同时做，缺一不算：
 *  1. `corum_app` 只 `SELECT, INSERT`（`src/db/roles.sql` §4）；
 *  2. `BEFORE UPDATE OR DELETE OR TRUNCATE` 触发器（`drizzle/0001_init.sql`）；
 *  3. **服务内无写点**（grep 级判据）—— <b>本文件</b>。
 *
 * 第 3 腿的价值不在于「证明现在没写点」（第 1、2 腿已经让写入在 DB 层失败），而在于
 * **让失败发生在评审时而不是运行期**：一个 `update audit_logs set action=…` 若溜进代码，
 * 它会在生产的第一条真实审计上 500（把审计写失败包装成业务失败），而 grep 判据在 CI 就红。
 *
 * 命中口径（与 ADM‑5③ 的原文一致，并覆盖本仓的两种写法）：
 *  · 裸 SQL：`UPDATE audit_logs …` / `DELETE FROM audit_logs`（大小写不敏感、允许带引号）；
 *  · 常量别名：`const AUDIT_LOGS = `"${getTableName(auditLogs)}"`` ⇒ 再匹配 `update/delete ${AUDIT_LOGS}`；
 *  · drizzle：`update(auditLogs)` / `delete(auditLogs)`。
 *
 * `INSERT` 当然允许（也只允许它和 `SELECT`）。**注释行不参与匹配**（口径与
 * `audit-status-write-surface.spec.ts` 一致：本仓注释大量在讨论这几种写法）。
 *
 * **本文件不碰数据库**：纯文本扫描。
 */

/** 扫描面：生产代码（`src` + `scripts`）。`test/**` 不在内 —— 用例要能造反面素材。 */
const SCAN_ROOTS = ['src', 'scripts'] as const

function collectTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collectTsFiles(abs))
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(abs)
  }
  return out
}

/** 只留代码行（整行 `//`、块注释续行 `*`、`/*` 开头都不算）。 */
function codeLines(text: string): string {
  return text
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim()
      return !trimmed.startsWith('*') && !trimmed.startsWith('//') && !trimmed.startsWith('/*')
    })
    .join('\n')
}

const SCANNED = SCAN_ROOTS.flatMap((root) => collectTsFiles(join(PKG_ROOT, root))).map((abs) => ({
  rel: relative(PKG_ROOT, abs).split(sep).join('/'),
  code: codeLines(readFileSync(abs, 'utf8')),
}))

/** 该文件里指向 `audit_logs` 的常量别名（`const AUDIT_LOGS = `"${getTableName(auditLogs)}"``）。 */
function auditTableAliases(code: string): string[] {
  return [...code.matchAll(/(\w+)\s*=\s*`"\$\{getTableName\(auditLogs\)\}"`/g)]
    .map((match) => match[1])
    .filter((name): name is string => name !== undefined)
}

/** 该文件有没有「改/删审计」的形态？ */
function mutationHits(code: string): string[] {
  const patterns: RegExp[] = [
    /\bupdate\s+"?audit_logs"?\b/i,
    /\bdelete\s+(from\s+)?"?audit_logs"?\b/i,
    /\btruncate\s+(table\s+)?"?audit_logs"?\b/i,
    /\bupdate\(\s*auditLogs\s*\)/,
    /\bdelete\(\s*auditLogs\s*\)/,
  ]
  for (const alias of auditTableAliases(code)) {
    patterns.push(new RegExp(`\\bupdate\\s+\\$\\{${alias}\\}\\b`))
    patterns.push(new RegExp(`\\bdelete\\s+from\\s+\\$\\{${alias}\\}\\b`, 'i'))
  }
  return patterns.filter((pattern) => pattern.test(code)).map(String)
}

describe('audit_logs 只增不改 · 第 1 腿（服务内无写点，静态判据）', () => {
  it('扫描面是活的：src + scripts 的 .ts 都被读到，且别名解析真的解到了东西', () => {
    expect(SCANNED.length).toBeGreaterThan(40)
    const purge = SCANNED.find((file) => file.rel === 'src/jobs/auth-purge-due.ts')
    expect(purge).toBeDefined()
    // 自证：purge job 用常量拼表名 ⇒ 别名解析必须能解到 AUDIT_LOGS，否则下面的「零命中」是假绿
    expect(auditTableAliases(purge?.code ?? '')).toContain('AUDIT_LOGS')
    // 而它**确实**在写审计（insert）—— 证明判据没有把采样面搞成空集
    expect(purge?.code ?? '').toMatch(/insert into \$\{AUDIT_LOGS\}/)
  })

  it('全仓没有任何 UPDATE / DELETE / TRUNCATE audit_logs 的代码路径（0 命中）', () => {
    const offenders = SCANNED.filter((file) => mutationHits(file.code).length > 0).map((file) => ({
      rel: file.rel,
      hits: mutationHits(file.code),
    }))
    expect(offenders).toEqual([])
  })

  it('唯一允许的写入形态是 INSERT（至少一处；且经 `writeAudit` 或 job 的 INSERT 语句）', () => {
    const inserters = SCANNED.filter((file) => /\binsert into \$\{?AUDIT_LOGS/i.test(file.code) || /writeAudit\(/.test(file.code))
    expect(inserters.length).toBeGreaterThan(1)
    // 唯一实现仍在 `domains/auth/audit.ts`（`writeAudit` 只做 insert）
    const auditModule = SCANNED.find((file) => file.rel === 'src/domains/auth/audit.ts')
    expect(auditModule?.code).toMatch(/insert\(auditLogs\)/)
    expect(auditModule?.code).not.toMatch(/update\(auditLogs\)|delete\(auditLogs\)/)
  })
})