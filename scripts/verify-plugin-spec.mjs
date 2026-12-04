#!/usr/bin/env node
/**
 * verify-plugin-spec.mjs —— **薄兼容层**：仓库门禁的既有入口，实现主体已搬到
 * `packages/sdk/corum-plugin-spec-verifier`（可独立分发的 `@corum/plugin-spec-verifier`）。
 *
 * ## 为什么保留这个文件而不是直接改调用方
 *
 * 它是**已发布的命令面**：根 `package.json` 的 `verify:plugin-spec` / `verify:plugin-spec:strict`、
 * `scripts/local-gate.mjs`、`scripts/publish.mjs` 的关 1、CI workflow、`docs/` 里的所有
 * 「怎么跑门禁」都写着这个路径。搬实现**不能**顺带搬命令 —— 否则每一个调用点都要改一次，
 * 而漏掉的那一个就是「门禁没跑却报绿」。
 *
 * 所以本文件只做三件事，**不含任何判据**（规则表只有一份，在包里）：
 *   1. `export *` 转发包的全部 API（既有 import 本文件的测试与脚本无需改）；
 *   2. 直接执行时调用包里的 `main()`，并把 `repoRoot` **固定成仓库根**
 *      —— 与搬迁前「仓库根 = 脚本所在目录的上一级」逐字等价，因此在任意 cwd 下跑
 *      仓库原命令，扫的都是这棵树；
 *   3. 保留**直接执行守卫**（realpath 比较，符号链接路径下同样生效）。
 *
 * 用法与退出码（`--strict` / `--json` / `--dir` / `--profile`，0 / 1 / 2）完全不变；
 * 规则的「为什么」与「怎么判」见包内 `index.mjs` 文件头。
 *
 * @module scripts/verify-plugin-spec
 */

import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { main } from '@corum/plugin-spec-verifier'

export * from '@corum/plugin-spec-verifier'

/** 仓库根 = 本脚本所在目录的上一级（**不是**包的安装位置，故这里显式传下去）。 */
const ROOT = resolve(import.meta.dirname, '..')

// ── 直接执行守卫 ─────────────────────────────────────────────────────────
// 被 import（测试 / 其它脚本）时**什么都不做**：不扫盘、不打印、不改退出码。
//
// 比较用**真路径**而不是字面比较：`import.meta.url` 被 Node 解析成真路径，而 argv[1] 可能是
// 符号链接路径（npm link、符号链接的 worktree）⇒ 字面比较会**静默认为没人调用**，
// 脚本什么都不打印、退出码 0 ——「门禁没跑却报绿」是最坏的一种失败。
function isSelfEntry(entry) {
  if (entry === undefined) return false
  const self = fileURLToPath(import.meta.url)
  try {
    return realpathSync(resolve(entry)) === realpathSync(self)
  } catch {
    return resolve(entry) === resolve(self)
  }
}

if (isSelfEntry(process.argv[1])) {
  try {
    process.exitCode = main(process.argv.slice(2), { repoRoot: ROOT })
  } catch (error) {
    console.error(`✗ verify-plugin-spec 自身出错：${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
  }
}
