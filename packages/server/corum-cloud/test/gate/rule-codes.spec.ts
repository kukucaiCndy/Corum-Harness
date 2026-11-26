import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import { describe, expect, it } from 'vitest'

import { PKG_ROOT } from '../../src/config.js'

/**
 * MK‑3③ 的**守卫**：生产代码里「规则码只允许出现在门禁适配层的透传/注释里」。
 *
 * ## 这条守卫防的是什么
 *
 * 门禁的规则 id（`B.4-EXPORTS-TO-SRC` / `SEC-9-LIFECYCLE` …）是**脚本**的事实源
 * （`scripts/verify-plugin-spec.mjs`）。适配层若在别处也写一遍字面量，就等于多出一份会
 * 漂移的名单：规则改名后脚本红了、服务端还「按旧码判定」，症状是某个包在仓库里过、
 * 在市场上被拒（或更糟：反过来）。
 *
 * ## 取样面为什么是 `src/` 而不是整个 `packages/server/`
 *
 * `test/**` **必须**能写字面量 —— 用例的判据就是「这条规则码出现在响应里」。把守卫扩到
 * 测试面会让「断言规则码」变成违规，从而逼着后来人写弱断言（`expect(errors.length > 0)`），
 * 那正是 #54 那类假绿的来源。于是守卫的取样面 = 生产代码。
 *
 * ## 为什么允许 `gate/verify-plugin.ts`
 *
 * 它是**唯一**该提到这些码的地方（透传/注释）。当前该文件其实一个都没写（纯搬运），
 * 但保留白名单是为了让「把规则码写进适配层注释」这类正当用法不必为过守卫而绕路。
 */

/** 生产代码根（`src/`）。 */
const SRC_ROOT = join(PKG_ROOT, 'src')

/** 允许出现规则码字面量的文件（相对 `src/`，恒用 `/` 分隔）。 */
const RULE_CODE_ALLOWLIST: readonly string[] = ['gate/verify-plugin.ts']

/**
 * 规则码形态（与脚本里 `record('error', name, '<RULE>', …)` 的第三参数同形）：
 * `A|B|C|D.<数字>-<大写字/数字/连字符>` 或 `SEC-9-<同上>`。
 *
 * 这里刻意**不写任何具体规则码**（连注释里也不写）：本文件处在守卫的「取样面之外」，
 * 但它自己也不该成为「规则码散落」的样板 —— 唯一的两个例外是真正做断言的用例文件
 * （`market-upload.spec.ts` / `verify-plugin.spec.ts`），它们的判据就是「这条码出现在响应里」。
 */
const RULE_CODE_PATTERN = /\b(?:[ABCD]\.\d+(?:-[A-Z0-9]+)+|SEC-9-[A-Z0-9]+(?:-[A-Z0-9]+)*)\b/g

/** 递归列出 `src/**\/*.ts`（相对路径，恒 `/`）。 */
function sourceFiles(dir: string = SRC_ROOT): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...sourceFiles(full))
    else if (entry.name.endsWith('.ts')) out.push(relative(SRC_ROOT, full).split('\\').join('/'))
  }
  return out.sort()
}

describe('MK‑3③ · 规则码守卫（src/ 下只允许适配层提及门禁规则码）', () => {
  it('`src/` 里没有散落的门禁规则码字面量', () => {
    const offenders: string[] = []
    for (const file of sourceFiles()) {
      if (RULE_CODE_ALLOWLIST.includes(file)) continue
      const text = readFileSync(join(SRC_ROOT, file), 'utf8')
      const matches = text.match(RULE_CODE_PATTERN)
      if (matches !== null && matches.length > 0) {
        offenders.push(`${file}: ${[...new Set(matches)].join(', ')}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('适配层本身是「纯透传」：不引用脚本的规则常量，也不判定判据', () => {
    const text = readFileSync(join(SRC_ROOT, 'gate/verify-plugin.ts'), 'utf8')
    // 透传 = 只用脚本返回的记录，不自己造规则名
    expect(text).toContain('verifyPackage')
    // 也不许把脚本的判据表复制进来（lifecycle 键名是 SEC‑4 的 `unpack.ts` 的事，
    // 这里若出现就会形成「第二份 lifecycle 判据」）
    expect(text).not.toContain('postinstall')
    expect(text).not.toContain('LIFECYCLE_SCRIPTS')
  })
})