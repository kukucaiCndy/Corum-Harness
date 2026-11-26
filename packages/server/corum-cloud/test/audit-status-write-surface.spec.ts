import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

import { describe, expect, it } from 'vitest'

import { PKG_ROOT } from '../src/config.js'

/**
 * **「审核状态没有第二条写路径」的静态判据**（ADM‑1a 的纪律守卫，`steps/step-04-market-core.md`
 * 出口门 ‑4 的伴随断言；**ADM‑1b 收口**：堵掉带引号/模板变量形态的绕行 + 显式豁免名单）。
 *
 * ## 为什么这条纪律需要一条机器判据
 *
 * `plugin_versions.audit_status` 的唯一写入口是 `src/domains/market/state-machine.ts` 的
 * `applyVersionTransition()`。它之所以必须唯一，不是洁癖：每条迁移都要**原子地**连带
 * `submitted_at` / `reviewed_at` / `reviewer_id` / `reject_reason` 四列 + 一条 `audit_logs`。
 * 散到各处的第二套写法必然有一处漏掉其中一项，而漏掉的那一项恰好是「谁在什么时候把哪个版本
 * 放了出去」的唯一来源 —— 事后审计与封禁追溯都读它。
 *
 * 状态机文件自己的注释里写着「不许这么干」；**注释拦不住任何东西**。于是这段纪律落成下面
 * 五条 grep 级断言（扫 `src/**` 与 `scripts/**` 的全部 `.ts`，**不含** `test/**`——测试夹具
 * 造 `approved` 行是在**制造前置条件**，那不是业务动作）。
 *
 * ## 五条判据（每条都写明「变红时该怎么做」）
 *
 * | # | 断言 | 红线意味着 |
 * | - | ---- | ---------- |
 * | A | `update(pluginVersions)` **只**出现在 `state-machine.ts` | 有人开了第二处状态写入 ⇒ 改调 `applyVersionTransition()` |
 * | B | 全仓没有 `.set({ … auditStatus … })` 这种**内联**状态写入 | 同上；状态列只能经 `transitionColumns()` |
 * | C | 除「状态机 + 豁免名单」外没有裸 SQL 的 `set audit_status`（**含带引号形态** `set "audit_status"` 与**表/列别名形态** `` set ${VERSIONS_AUDIT} ``） | tsx 脚本/运维代码里拼 SQL 是最隐蔽的绕行形态 |
 * | D | 全仓没有 `auditStatus: 'approved'` 这种**字面量直写**（insert 也不行） | 「建档即 draft」的前提被绕过 ⇒ 新版本必须落在 draft |
 * | E | insert 期 `auditStatus: '<x>'` 字面量**只**在 `versions.ts` 出现、且只写 `'draft'` | 有人在上传路径直接造 `submitted`/`reviewing` ⇒ 绕过作者的显式提交动作 |
 *
 * 再加两条针对 `scripts/dev-approve.ts` 的自证：它**必须**调 `applyVersionTransition()`
 * 且**不得**出现 `pluginVersions`（连表名都不该出现在它的写入路径里）。
 *
 * ## ADM‑1b 修的是哪一处假绿（这一段是判据 C 的病史，别删）
 *
 * 收口前的 C 是 `/set\s+audit_status/i`：而 `src/jobs/auth-purge-due.ts` 的写法是
 * `` `update ${VERSIONS} set ${VERSIONS_AUDIT} = 'yanked'` `` —— 源码里**没有** `audit_status`
 * 这七个字母（表名/列名都是 `` getTableName() `` / `.name` 拼出来的常量）。于是判据在
 * 「明明有一处裸 SQL 写状态」的时候**全绿**。修法两条腿：
 *  1. 判据 C 同时匹配**带引号形态**与**同文件内的别名形态**（把 `const VERSIONS = …` /
 *     `const VERSIONS_AUDIT = …` 解析成本文件的别名集合，再拿别名去匹配 `update ${X} set ${Y}`）；
 *  2. 该处**保留裸 SQL**（理由：账户级整体归档要对任意状态批量置 yanked，状态机里没有那些边，
 *     见 `src/jobs/auth-purge-due.ts` 的 `YANK_VERSIONS_SQL` 注释），但必须进
 *     `WRITE_SURFACE_EXEMPTIONS` **显式豁免名单**，且名单另有自证（见下）。
 *
 * 豁免名单的两条自证（**防它烂成一句注释**）：
 *  · 「豁免仍然命中写模式」——某个豁免文件如果哪天不再写状态（重构掉了），这条断言变红，
 *    逼人把它从名单里删掉（名单只许缩短，不许留空壳）；
 *  · 「豁免数量恰好是 N」——加第三处豁免必须同时改这个数字，于是「顺手加个豁免」不是
 *    一次静默操作。
 *
 * ## 计数口径：只匹配**代码行**
 *
 * 判据不扫注释行（整行 `//` 与块注释续行 `*`）。理由很实际：本仓的注释大量在**讨论**这几种
 * 写法（状态机文件头就在举例说明它们不该出现，`dev-approve.ts` 与 `auth-purge-due.ts` 的头注释
 * 同理），让注释参与匹配的唯一结局是这个守卫被当成噪音删掉。**行尾注释不剥离**：宁可误报一次，
 * 也不给「代码 + 行尾注释」留后门。
 *
 * ## 为什么不"聪明"一点（例如按 AST 判定）
 *
 * AST 判据会随格式与重构静默失效；这里的采样面是「全包几十个 `.ts` 文件 + 5 条判据」，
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

/** 建档即 `draft` 的**唯一**写点（ADM‑1b 登记为「建档写入，非迁移」）。 */
const CREATE_VERSION_REL = 'src/domains/market/versions.ts'

/**
 * **裸 SQL 写 `audit_status` 的显式豁免名单**（ADM‑1b 的交付物之一）。
 *
 * 进这张名单的条件（三条缺一不可，写在 `reason` 里，评审要能只读名单就判断该不该豁免）：
 *  ① 语义与状态机管的「一次审核迁移」**不同**；
 *  ② 需要对任意当前状态批量写（状态机矩阵里不存在那些边）；
 *  ③ 审计由**同事务里的另一条动作名**承载（不是伪造逐版本的审核记录）。
 */
const WRITE_SURFACE_EXEMPTIONS: ReadonlyArray<{ rel: string; reason: string }> = [
  {
    rel: 'src/jobs/auth-purge-due.ts',
    reason:
      'account.anonymized 的账户级整体下架（data-model §6.3）：要对任意状态批量置 yanked，' +
      '状态机里没有 draft/submitted/reviewing/rejected → yanked 这些边；审计由同事务的 ' +
      'account.anonymized 一条承载（metadata.versionsYanked）。见该文件 YANK_VERSIONS_SQL 注释',
  },
]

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
  /** 去掉注释行后的代码面（全部判据都跑在它上面）。 */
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

/**
 * 该文件里**指向 `plugin_versions` 表的标识符**（`const VERSIONS = `"${getTableName(pluginVersions)}"``）。
 *
 * 解析别名而不是直接匹配 `audit_status` 的原因见文件头「ADM‑1b 修的是哪一处假绿」：
 * 裸 SQL 的表名/列名常常是常量拼的，字面量根本不出现在源码里。
 */
function pluginVersionTableAliases(code: string): string[] {
  return [...code.matchAll(/(\w+)\s*=\s*`"\$\{getTableName\(pluginVersions\)\}"`/g)]
    .map((match) => match[1])
    .filter((name): name is string => name !== undefined)
}

/** 该文件里**指向 `audit_status` 列**的标识符（`const VERSIONS_AUDIT = `"${pluginVersions.auditStatus.name}"``）。 */
function auditStatusColumnAliases(code: string): string[] {
  return [...code.matchAll(/(\w+)\s*=\s*`"\$\{pluginVersions\.auditStatus\.name\}"`/g)]
    .map((match) => match[1])
    .filter((name): name is string => name !== undefined)
}

/**
 * **判据 C 的命中集合**：这个文件里有没有「写 `audit_status`」的形态？
 *
 * 五种写法都要抓到（前两种是文本直写，后两种是常量别名拼的，最后一种是 drizzle 对象形态）：
 *  1. `set audit_status`（裸列名）；
 *  2. `set "audit_status"`（带引号 —— 收口前判据漏掉的正是这一类）；
 *  3. `update plugin_versions set …`（裸表名）；
 *  4. `` update ${VERSIONS} set … ``（同文件内解析出的**表别名**）；
 *  5. `` set ${VERSIONS_AUDIT} ``（同文件内解析出的**列别名**）。
 */
function auditStatusWriteHits(code: string): string[] {
  const patterns: RegExp[] = [
    /\bset\s+"audit_status"/i,
    /\bset\s+audit_status/i,
    /\bupdate\s+"?plugin_versions"?\s+set\b/i,
  ]
  for (const alias of pluginVersionTableAliases(code)) {
    patterns.push(new RegExp(`\\bupdate\\s+\\$\\{${alias}\\}\\s+set\\b`))
  }
  for (const alias of auditStatusColumnAliases(code)) {
    patterns.push(new RegExp(`\\bset\\s+\\$\\{${alias}\\}`))
  }
  const hits: string[] = []
  for (const pattern of patterns) {
    if (pattern.test(code)) hits.push(String(pattern))
  }
  return hits
}

/** 命中的文件清单（相对路径，升序）。 */
function filesWritingAuditStatusBySql(): string[] {
  return SCANNED.filter((file) => auditStatusWriteHits(file.code).length > 0)
    .map((file) => file.rel)
    .sort()
}

describe('audit_status 写入口守卫（静态判据）', () => {
  it('扫描面是活的：src + scripts 的 .ts 都被读到，且状态机 / dev-approve / purge job 都在名单里', () => {
    // 采样面几十个文件；数量掉下来只可能是 collectTsFiles 被改坏（那时后面的"零命中"全是假绿）
    expect(SCANNED.length).toBeGreaterThan(40)
    expect(SCANNED.some((file) => file.rel === STATE_MACHINE_REL)).toBe(true)
    expect(SCANNED.some((file) => file.rel === DEV_APPROVE_REL)).toBe(true)
    // 自证：状态机里真的写着这条写入 —— 否则判据 A 的「唯一命中」会退化成「零命中」而假装通过
    expect(codeOf(STATE_MACHINE_REL)).toMatch(/update\(\s*pluginVersions\s*\)/)
    // 自证（ADM‑1b）：别名解析真的解到了东西 —— 否则判据 C 对 purge job 又是假绿
    const purgeCode = codeOf('src/jobs/auth-purge-due.ts')
    expect(pluginVersionTableAliases(purgeCode)).toContain('VERSIONS')
    expect(auditStatusColumnAliases(purgeCode)).toContain('VERSIONS_AUDIT')
  })

  it('A｜update(pluginVersions) 只出现在状态机里（唯一写入口）', () => {
    expect(filesMatching(/update\(\s*pluginVersions\s*\)/)).toEqual([STATE_MACHINE_REL])
  })

  it('B｜全仓没有 .set({ … auditStatus … }) 这种内联状态写入', () => {
    // dotAll：`.set(` 与 `auditStatus` 常跨行（prettier 会把对象展开成多行）
    expect(filesMatching(/\.set\(\s*\{[^}]*auditStatus/s)).toEqual([])
  })

  it('C｜裸 SQL 写 audit_status 只允许状态机 + 显式豁免名单（含带引号与别名形态）', () => {
    const offenders = filesWritingAuditStatusBySql().filter(
      (rel) => rel !== STATE_MACHINE_REL && !WRITE_SURFACE_EXEMPTIONS.some((e) => e.rel === rel),
    )
    expect(offenders).toEqual([])
  })

  it('C‑豁免自证：名单里每一处**仍然**真的在写 audit_status（否则名单已过时，必须删掉它）', () => {
    for (const exemption of WRITE_SURFACE_EXEMPTIONS) {
      const hits = auditStatusWriteHits(codeOf(exemption.rel))
      expect(hits, `豁免已失效（该文件不再写 audit_status）：${exemption.rel}`).not.toEqual([])
    }
    // 名单只许缩短、不许顺手加：加一处豁免必须同时改这个数字（不是一次静默操作）
    expect(WRITE_SURFACE_EXEMPTIONS).toHaveLength(1)
  })

  it("D｜没有 auditStatus: 'approved' 这种字面量直写（insert 也不行）", () => {
    expect(filesMatching(/auditStatus\s*:\s*['"]approved['"]/)).toEqual([])
  })

  it("E｜auditStatus 的字符串字面量只能是 'draft'（建档初值非迁移；顺带钉住 'approved' 以外的其余四态）", () => {
    // 全仓（src + scripts）任何 `auditStatus: '<字面量>'` 的取值集合
    const literals = new Set<string>()
    for (const file of SCANNED) {
      for (const match of file.code.matchAll(/auditStatus\s*:\s*['"](\w+)['"]/g)) {
        const value = match[1]
        if (value !== undefined) literals.add(value)
      }
    }
    // 只允许建档初值 `draft`：`submitted`/`reviewing`/`approved`/`rejected`/`yanked` 五种
    // 都必须是**迁移的产物**（状态机唯一写入口），出现字面量即绕行。
    expect([...literals]).toEqual(['draft'])
    // 登记处（CREATE_VERSION_REL）确实是「建档即 draft」的那一处
    expect(codeOf(CREATE_VERSION_REL)).toMatch(/auditStatus\s*:\s*'draft'/)
  })

  it('scripts/dev-approve.ts 自证：只调 applyVersionTransition，不碰版本表', () => {
    const code = codeOf(DEV_APPROVE_REL)
    // ① 必须过状态机（连 `SYSTEM_ACTOR` 一起：actor 类别是矩阵里的一格，不是自由字符串）
    expect(code).toMatch(/applyVersionTransition\(/)
    expect(code).toMatch(/SYSTEM_ACTOR/)
    // ② 不得直接操作版本表，也不得自己拼状态列
    expect(code).not.toMatch(/pluginVersions/)
    expect(code).not.toMatch(/set\s+"?audit_status/i)
    expect(code).not.toMatch(/auditStatus\s*:\s*['"]/)
  })
})