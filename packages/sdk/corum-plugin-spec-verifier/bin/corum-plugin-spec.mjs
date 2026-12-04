#!/usr/bin/env node
/**
 * corum-plugin-spec —— `@corum/plugin-spec-verifier` 的命令行入口（随包发布）。
 *
 * 用法（判据、规则码、退出码全部在包的 `index.mjs` 里，这里只做「把 argv 交出去 + 决定
 * 仓库根」两件事）：
 *
 *   npx @corum/plugin-spec-verifier                                  # 人读报告（cwd 的 repo 档）
 *   npx @corum/plugin-spec-verifier --strict                         # warn 也判失败
 *   npx @corum/plugin-spec-verifier --json                           # 机器可读（CI）
 *   npx @corum/plugin-spec-verifier --dir=./my-plugin                # 只验一个包目录
 *   npx @corum/plugin-spec-verifier --profile=third-party --dir=.    # 按第三方档验收
 *
 * **仓库根 = `process.cwd()`**（不传 `repoRoot`，让库走缺省）：本包是独立分发的工具，
 * 装到别人的 `node_modules` 之后 `import.meta.dirname` 指的是依赖目录 —— 从那里推仓库根
 * 必然错（见包 README「包根 ≠ 仓库根」）。仓内门禁走 `scripts/verify-plugin-spec.mjs`，
 * 它把 `repoRoot` 固定成仓库根，因此仓库原命令的行为与搬迁前一致。
 *
 * 退出码：0 = 无 error（`--strict` 时无 warn）；1 = 有失败项；2 = 工具自身出错。
 *
 * @module @corum/plugin-spec-verifier/bin/corum-plugin-spec
 */

import { main } from '../index.mjs'

try {
  process.exitCode = main(process.argv.slice(2))
} catch (error) {
  console.error(`✗ corum-plugin-spec 自身出错：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 2
}
