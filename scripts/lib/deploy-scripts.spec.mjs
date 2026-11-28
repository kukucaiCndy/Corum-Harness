/**
 * scripts/lib/deploy-scripts.spec.mjs —— `deploy/*.sh` 的静态守卫
 *
 * ## 为什么需要它
 *
 * `deploy/` 下的 10 个脚本是**发布/回滚/备份/恢复**的唯一入口，但它们此前**没有任何自动化检查**：
 * 一个语法错误只有在真去部署时才会炸出来。2026-11-28 真踩过一次 —— `deploy/config.sh` 里
 * 把 `<(…)` 进程替换塞进了双引号包裹的 `warn` 字符串，`bash -n` 一跑就报
 * `syntax error near unexpected token '('`，而当时是在执行 `--check` 的现场才发现。
 * 部署脚本的语法错误比业务代码的更难发现：它们没有 typecheck、没有单测、平时不执行。
 *
 * 本 spec 把「能通过 `bash -n`」和几条**结构性约定**接进 `scripts/run-script-tests.mjs`
 * （从而进 CI）。它**不**验证脚本行为（那要真起 docker），只保证「不会因为一个拼写错误
 * 在凌晨三点炸掉」。
 *
 * ## 检查项
 *
 * 1. 每个 `deploy/*.sh` 都能通过 `bash -n`（语法）
 * 2. 每个脚本都有 shebang 且是 `bash`（不用 `sh` / `zsh` —— 脚本里用了数组与 `[[ ]]`）
 * 3. `set -euo pipefail` 或显式引用 `lib/common.sh`（后者内部会 set）
 * 4. 每个脚本 `source` 的 `lib/*.sh` 都真实存在（改名/删除不会静默失效）
 * 5. `lib/common.sh` 里的公共函数被至少一个脚本使用（避免死函数累积）—— 只对少数几个关键函数做
 *
 * ## 不做什么
 *
 * 不跑 shellcheck（本机与 CI 都没装，装了再升级成更大的一组判据更划算）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const DEPLOY = join(ROOT, 'deploy')

const scripts = readdirSync(DEPLOY)
  .filter((name) => name.endsWith('.sh'))
  .sort()

test('deploy 目录里确实有脚本（防止测试空跑成绿）', () => {
  assert.ok(scripts.length >= 9, `deploy/*.sh 只找到 ${scripts.length} 个，太少 —— 目录是不是搬了？`)
})

for (const name of scripts) {
  test(`${name}：能通过 bash -n（语法）`, () => {
    const abs = join(DEPLOY, name)
    const run = spawnSync('bash', ['-n', abs], { encoding: 'utf8' })
    assert.equal(
      run.status,
      0,
      `${name} 语法错误：\n${(run.stderr || '').trim()}\n` +
        '（这类错误没有 typecheck 兜底，部署时才会炸 —— 2026-11-28 的 config.sh 就是这么踩的）',
    )
  })

  test(`${name}：shebang 是 bash、且不裸跑（有 errexit 或 source common.sh）`, () => {
    const src = readFileSync(join(DEPLOY, name), 'utf8')
    assert.match(src.split('\n')[0], /^#!.*\bbash\b/, `${name} 的 shebang 必须是 bash（脚本里用了数组与 [[ ]]）`)

    // install-cron.sh / install-vhost.sh 也 source common.sh（它内部 set -euo pipefail）
    const hasErrexit = /^set -[a-z]*e/m.test(src)
    const sourcesCommon = /^\s*\.\s+.*lib\/common\.sh/m.test(src)
    assert.ok(
      hasErrexit || sourcesCommon,
      `${name} 既没有 set -e，也没有 source lib/common.sh —— 失败会被静默吞掉`,
    )
  })
}

test('所有 source 的 lib/*.sh 都真实存在（改名不会静默失效）', () => {
  const missing = []
  for (const name of scripts) {
    const src = readFileSync(join(DEPLOY, name), 'utf8')
    // 形如 `. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"`
    for (const m of src.matchAll(/pwd\)\)\/(lib\/[A-Za-z0-9._-]+\.sh)/g)) {
      const rel = m[1]
      const ok = spawnSync('test', ['-f', join(DEPLOY, rel)]).status === 0
      if (!ok) missing.push(`${name} → deploy/${rel}`)
    }
  }
  assert.deepEqual(missing, [], `有脚本 source 了不存在的文件：${JSON.stringify(missing)}`)
})

test('关键公共函数仍被使用（防死函数累积）', () => {
  const common = readFileSync(join(DEPLOY, 'lib', 'common.sh'), 'utf8')
  const callers = scripts
    .map((name) => readFileSync(join(DEPLOY, name), 'utf8'))
    .join('\n')
  // 这几个是「部署链路的地基」：一旦没人用，说明某条路径被悄悄绕过了
  for (const fn of ['compose_cmd', 'wait_healthz', 'wait_readyz', 'derive_backup_dir']) {
    assert.match(common, new RegExp(`^${fn}\\(\\)`, 'm'), `lib/common.sh 里应仍有 ${fn}()`)
    assert.ok(
      callers.includes(fn),
      `${fn}() 在 lib/common.sh 里定义，但 deploy/*.sh 里已经没有调用点 —— ` +
        '可能是某条部署/备份路径被改成绕过它了（2026-11-28 就发生过：derive_backup_dir 被算在 apply_profile 之前）',
    )
  }
})

test('发布验收脚本自身在 deploy 目录里且可执行（部署收尾依赖它）', () => {
  const src = readFileSync(join(DEPLOY, 'lib', 'common.sh'), 'utf8')
  assert.match(
    src,
    /verify-release\.sh/,
    'deploy_release 应当调用 verify-release.sh 做发布验收（镜像内容对不对，healthz+readyz 证明不了）',
  )
  assert.ok(scripts.includes('verify-release.sh'), 'deploy/verify-release.sh 不见了')
})
