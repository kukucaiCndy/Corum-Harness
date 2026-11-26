import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

import { describe, expect, it } from 'vitest'

import { PKG_ROOT } from '../src/config.js'

/**
 * **「审核状态没有第二条写路径」的静态判据**（ADM‑1a 的纪律守卫，`steps/step-04-market-core.md`
 * 出口门 ‑4 的伴随断言）。
 *
 * ## 为什么这条纪律需要一条机器判据
 *
 * `plugin_versions.audit_status` 的唯一写入口是 `src/domains/market/state-machine.ts` 的
 * `applyVersionTransition()`。它之所以必须唯一，不是洁癖：每条迁移都要**原子地**连带
 * `submitted_at` / `reviewed_at` / `reviewer_id` / `reject_reason` 四列 + 一条 `audit_logs`。
 * 散到各处的第二套写法必然有一处漏掉其中一项，而漏掉的那一项恰好是「谁在什么时候把哪个版本
 * 放了出去」的唯一来源 —— 事后审计与封禁追溯都读它。
 *
 * 状态机文件自己的注释里写着「不许这么干」；**注释拦不住任何东西**。于是这段纪律再落成四条
 * grep 级断言（扫 `src/**` 与 `scripts/**` 的全部 `.ts`，**不含** `test/**`——测试夹具造
 * `approved` 行是在**制造前置条件**，那不是业务动作）。
 *
 * ## 四条判据（每条都写明「变红时该怎么做」）
 *
 * | # | 断言 | 红线意味着 |
 * | - | ---- | ---------- |
 * | A | `update(pluginVersions)` **只**出现在 `state-machine.ts` | 有人开了第二处状态写入 ⇒ 改调 `applyVersionTransition()` |
 * | B | 全仓没有 `.set({ … auditStatus … })` 这种**内联**状态写入 | 同上；状态列只能经 `transitionColumns()` |
 * | C | 除状态机外没有裸 SQL 的 `set audit_status` | tsx 脚本/运维代码里拼 SQL 是最隐蔽的绕行形态 |
 * | D | 全仓没有 `auditStatus: 'approved'` 这种**字面量直写**（insert 也不行） | 「建档即 draft」的前提被绕过 ⇒ 新版本必须落在 draft |
 *
 * 再加两条针对 `scripts/dev-approve.ts` 的自证：它**必须**调 `applyVersionTransition()`
 * 且**不得**出现 `pluginVersions`（连表名都不该出现在它的写入路径里）。
 *
 * ## 计数口径：只匹配**代码行**
 *
 * 判据不扫注释行（整行 `//` 与块注释续行 `*`）。理由很实际：本仓的注释大量在**讨论**这几种
 * 写法（状态机文件头就在举例说明它们不该出现，`dev-approve.ts` 的头注释同理），让注释参与
 * 匹配的唯一结局是这个守卫被当成噪音删掉。**行尾注释不剥离**：宁可误报一次，也不给
 * 「代码 + 行尾注释」留后门。
 *
 * ## 为什么不"聪明"一点（例如按 AST 判定）
 *
 * AST 判据会随格式与重构静默失效；这里的采样面是「全包 66 个 `.ts` 文件 + 4 条正则」，
 * 命中即刻可读。反过来说：**红 ≠ 该降标准**，见上表第三列。
 *
 * **本文件不碰数据库**：纯文本扫描，`vitest run` 里最先跑完的那一类。
 */

/** 扫描面：**生产代码**（`src` + `scripts`）。`test/**` 故意不在内（夹具要造反例数据）。 */
const SCAN_ROOTS = ['src', 'scripts'] as const

/** 唯一允许写 `plugin_versions.audit_status` 的文件（相对包根，`/` 分隔）。 */
const STATE_MACHINE_REL = 'src/domains/market/state-machine.ts'

/** 本步新增的 dev-only 脚本（自证：它也只走状态机）。 */
const DEV_APPROVE_REL = 'scripts/dev-approve.ts'

/** `path.relative` 在 Windows 上返回反斜杠 —— 判据里一律用 `/`，免得三平台漂移。 */
function toRel(absPath: string): string {
  return relative(PKG_ROOT, absPath).split(sep).join('/')
}

/** 递归收集某个根目录下的全部 `.ts` 文件。 */
function collectTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(abs))
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(abs)
    }
  }
  return out
}

/** 只留下代码行（口径见文件头「计数口径」）。 */
function codeLines(text: string): string {
  return text
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim()
      return !trimmed.startsWith('*') && !trimmed.startsWith('//') && !trimmed.startsWith('/*')
    })
    .join('\n')
}

interface ScannedFile {
  readonly rel: string
  /** 去掉注释行后的代码面（全部四条判据都跑在它上面）。 */
  readonly code: string
}

/** 扫描面一次性读进内存（数量级：几十个文件、百 KB）。 */
const SCANNED: readonly ScannedFile[] = SCAN_ROOTS.flatMap((root) =>
  collectTsFiles(join(PKG_ROOT, root)),
).map((abs) => ({ rel: toRel(abs), code: codeLines(readFileSync(abs, 'utf8')) }))

/** 命中某条正则的文件清单（相对路径，升序）。 */
function filesMatching(pattern: RegExp): string[] {
  return SCANNED.filter((file) => pattern.test(file.code))
    .map((file) => file.rel)
    .sort()
}

/** 取一个文件的**代码面**；找不到直接炸（判据应当红，而不是静默退化成空字符串）。 */
function codeOf(rel: string): string {
  const found = SCANNED.find((file) => file.rel === rel)
  if (found === undefined) throw new Error(`扫描面里没有 ${rel}（判据的采样面被改坏了）`)
  return found.code
}

describe('audit_status 写入口守卫（静态判据）', () => {
  it('扫描面是活的：src + scripts 的 .ts 都被读到，且状态机与 dev-approve 都在名单里', () => {
    // 采样面几十个文件；数量掉下来只可能是 collectTsFiles 被改坏（那时后面的"零命中"全是假绿）
    expect(SCANNED.length).toBeGreaterThan(40)
    expect(SCANNED.some((file) => file.rel === STATE_MACHINE_REL)).toBe(true)
    expect(SCANNED.some((file) => file.rel === DEV_APPROVE_REL)).toBe(true)
    // 自证：状态机里真的写着这条写入 —— 否则判据 A 的「唯一命中」会退化成「零命中」而假装通过
    expect(codeOf(STATE_MACHINE_REL)).toMatch(/update\(\s*pluginVersions\s*\)/)
  })

  it('A｜update(pluginVersions) 只出现在状态机里（唯一写入口）', () => {
    expect(filesMatching(/update\(\s*pluginVersions\s*\)/)).toEqual([STATE_MACHINE_REL])
  })

  it('B｜全仓没有 .set({ … auditStatus … }) 这种内联状态写入', () => {
    // dotAll：`.set(` 与 `auditStatus` 常跨行（prettier 会把对象展开成多行）
    expect(filesMatching(/\.set\(\s*\{[^}]*auditStatus/s)).toEqual([])
  })

  it('C｜除状态机外没有裸 SQL 的 set audit_status', () => {
    const offenders = filesMatching(/set\s+audit_status/i).filter((rel) => rel !== STATE_MACHINE_REL)
    expect(offenders).toEqual([])
  })

  it("D｜没有 auditStatus: 'approved' 这种字面量直写（insert 也不行）", () => {
    expect(filesMatching(/auditStatus\s*:\s*['"]approved['"]/)).toEqual([])
  })

  it('scripts/dev-approve.ts 自证：只调 applyVersionTransition，不碰版本表', () => {
    const code = codeOf(DEV_APPROVE_REL)
    // ① 必须过状态机（连 `SYSTEM_ACTOR` 一起：actor 类别是矩阵里的一格，不是自由字符串）
    expect(code).toMatch(/applyVersionTransition\(/)
    expect(code).toMatch(/SYSTEM_ACTOR/)
    // ② 不得直接操作版本表，也不得自己拼状态列
    expect(code).not.toMatch(/pluginVersions/)
    expect(code).not.toMatch(/set\s+audit_status/i)
    expect(code).not.toMatch(/auditStatus\s*:\s*['"]/)
  })
})