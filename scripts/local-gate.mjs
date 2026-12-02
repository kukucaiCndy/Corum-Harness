#!/usr/bin/env node
/**
 * scripts/local-gate.mjs —— 本地一条命令复刻 CI 的 `pr-gate` 顺序（「这个仓算不算绿」）
 *
 *   node scripts/local-gate.mjs              # 全跑（含 build-all）
 *   node scripts/local-gate.mjs --no-build   # 跳过 build（产物已在时用，快很多）
 *   node scripts/local-gate.mjs 
 *                                            # 额外跑 corum-cloud 覆盖率（需 PG:5433 + MinIO:9000）
 *
 * ## 为什么需要它
 *
 * 2026-11-29 用**全新 clone** 验证可交付性时发现的真实坑：
 * 干净树上直接 `pnpm -r typecheck` 会报 **10 个 TS 错误**（`corum-cloud` 缺契约包 `lib/`、
 * `corum-memory` 缺 `corum-ide-ui` 的声明），把契约包建完还剩 3 个。**那不是改动坏了**，
 * 是构建产物还没生成 —— CI 的顺序本来就是 `Install → Build(all) → Typecheck`。
 *
 * 单个 verify 脚本仓里已有二十多个（`verify:plugin-spec` / `verify:plugin-guide` / …），
 * 但**没有一条聚合命令**，于是「先 build 再 typecheck」只活在 CI yaml 和口口相传里。
 * 本脚本把它变成可执行的一条命令，并与 `.github/workflows/pr-gate.yml` 保持同序。
 *
 * ## 与 CI 的对应关系（改这里时同步改 yml）
 *
 * | 本脚本步骤 | pr-gate.yml |
 * |---|---|
 * | 2. build-all | `Build (all packages)` / `node scripts/build-all.mjs --clean` |
 * | 3. typecheck | `Typecheck (all packages)` |
 * | 4. 单测 | `Unit tests (all packages that define test)` |
 * | 5. 仓库脚本测试 | `Repo script tests` / `run-script-tests.mjs` |
 * | 6. 符号链接迁移 e2e | `Symlink migration e2e` |
 * | —（服务端用例） | **不在本仓**：服务端与其实例依赖的门禁已随源码移入私有仓，本脚本无对应步骤 |
 *
 * ## 不做什么
 *
 * 不替代 CI：这里没有 CI 的干净环境、services 容器矩阵与平台矩阵（ubuntu / macOS / Windows）。
 * 它的用途是**提交前自查**，把「本机绿、CI 红」的概率压到最低。
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const args = new Set(process.argv.slice(2))
const NO_BUILD = args.has('--no-build')
const WITH_SERVER_COV = args.has('')

/**
 * 契约包来自 **registry**（`@corum/corum-cloud-contract@0.8.3`），源码已随服务端移出本仓。
 *
 * 它必须能**真的解析**：桌面侧的 `corum-account` / `corum-ui-account` import 的是它的产物
 * （`lib/index.js` + `lib/index.d.ts`），解析不到时 `typecheck` 会报一整片
 * `Cannot find module '@corum/corum-cloud-contract'` —— 看起来像改动坏了，其实是没装私有包。
 *
 * 判据用 `require.resolve` 而不是硬编码路径：路径取决于安装方式（pnpm 的
 * `node_modules/.pnpm` 布局、registry 包内部结构），写死路径只是在断言安装布局。
 * 解析基准取 `packages/desktop/package.json`（真正的消费者），不是本脚本所在目录。
 */
function contractResolvable() {
  const requireFromDesktop = createRequire(join(ROOT, 'packages', 'desktop', 'package.json'))
  try {
    requireFromDesktop.resolve('@corum/corum-cloud-contract')
    return true
  } catch {
    return false
  }
}

/** @type {{label: string, cmd: string, argv: string[], optional?: boolean}[]} */
const steps = []

if (!NO_BUILD) {
  steps.push({
    label: 'build-all（63 包 + 环上包第二趟）',
    cmd: 'node',
    argv: ['scripts/build-all.mjs'],
  })
} else {
  // --no-build 时必须确认产物真在，否则 typecheck 的 10 个错会让人以为改动坏了
  const must = ['packages/plugins/ui/corum-ide-ui/lib/index.js']
  const missing = must.filter((rel) => !existsSync(join(ROOT, rel)))
  if (missing.length > 0) {
    console.error(
      `[local-gate] --no-build 但构建产物缺失：\n${missing.map((m) => `  - ${m}`).join('\n')}\n` +
        '  去掉 --no-build 重跑（干净 clone 就是这种情况：typecheck 会假红 10 个 TS 错误）。',
    )
    process.exit(2)
  }
  // 契约包已随服务端移出本仓：源码在私有仓，产物由 registry 包提供 ⇒ 判「可解析」而不是文件路径。
  // 它与上面那条的**修法不同**（不是「去掉 --no-build 重建」），所以单独报错，别混进同一份清单。
  if (!contractResolvable()) {
    console.error(
      '[local-gate] --no-build 但 @corum/corum-cloud-contract 解析不到。\n' +
        '  它是 registry 上的私有包（源码已随服务端移出本仓），build-all **不会**产出它。\n' +
        '  需要先 install 私有包：按 README「安装」一节配置 registry 凭据后重跑 `pnpm install`。',
    )
    process.exit(2)
  }
}

steps.push(
  {
    label: 'typecheck（全仓 packages/**）',
    cmd: 'pnpm',
    argv: ['-r', '--filter', './packages/**', 'typecheck'],
  },
  {
    label: '单测（packages/**）',
    cmd: 'pnpm',
    argv: [
      '-r',
      '--filter', './packages/**',
      '--if-present',
      'run', 'test',
    ],
  },
  { label: '仓库脚本测试（scripts/lib）', cmd: 'node', argv: ['scripts/run-script-tests.mjs'] },
  { label: '插件门禁（两档，strict）', cmd: 'node', argv: ['scripts/verify-plugin-spec.mjs', '--strict'] },
  { label: '插件指南 ↔ 实现一致性', cmd: 'node', argv: ['scripts/verify-plugin-guide.mjs'] },
  // 2026-11-29 审计发现：这条 e2e 此前**没有任何调用者**（能跑、3.9s、零外部依赖）。
  // 它验的是 `migrateToLinks`（扩展包插件实体副本 → 符号链接），而该机制现在仍在用。
  { label: '符号链接迁移 e2e（migrateToLinks）', cmd: 'node', argv: ['scripts/verify-symlink-migration-e2e.mjs'] },
)

if (WITH_SERVER_COV) {
  steps.push({
    label: 'corum-cloud 覆盖率（需 PG:5433 + MinIO:9000）',
    cmd: 'pnpm',
    argv: ['--filter', '@corum/corum-cloud', 'exec', 'vitest', 'run', '--coverage'],
  })
}

const results = []
let started = Date.now()

for (const [index, step] of steps.entries()) {
  const n = index + 1
  const t0 = Date.now()
  process.stdout.write(`\n[local-gate ${n}/${steps.length}] ${step.label}\n`)
  const run = spawnSync(step.cmd, step.argv, { cwd: ROOT, stdio: 'inherit', env: process.env })
  const ms = Date.now() - t0
  const ok = run.status === 0
  results.push({ label: step.label, ok, ms })
  if (!ok) {
    // 失败立刻停：后面的步骤多半依赖前一步的产物，继续跑只会制造更多噪音。
    console.error(`\n[local-gate] ✗ 第 ${n} 步失败（${step.label}）—— 后续步骤已跳过`)
    break
  }
}

const total = Date.now() - started
const pad = (s, n) => String(s).padEnd(n)
console.log('\n════════════════════════════════════════════════════════════')
console.log(' local gate 结果（与 pr-gate 同序；不替代 CI 的干净环境与平台矩阵）')
console.log('════════════════════════════════════════════════════════════')
for (const r of results) {
  console.log(` ${r.ok ? '✓' : '✗'} ${pad(r.label, 46)} ${(r.ms / 1000).toFixed(1)}s`)
}
const skipped = steps.length - results.length
if (skipped > 0) console.log(` … 另有 ${skipped} 步因前面的失败被跳过`)
const pass = results.filter((r) => r.ok).length
console.log('────────────────────────────────────────────────────────────')
console.log(` 通过 ${pass} / ${steps.length}　总耗时 ${(total / 1000).toFixed(1)}s`)
if (!WITH_SERVER_COV) {
  console.log(' 未跑：corum-cloud 覆盖率（需 PG/MinIO）—— 加  才跑')
}
console.log('════════════════════════════════════════════════════════════')

process.exit(results.length === steps.length && results.every((r) => r.ok) ? 0 : 1)
