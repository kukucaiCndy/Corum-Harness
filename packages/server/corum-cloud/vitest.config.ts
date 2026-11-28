import { defineConfig } from 'vitest/config'

/**
 * corum-cloud 的 vitest 配置（**测试面的唯一入口**，VF-1 的落地形状）。
 *
 * 三条口径：
 *  1. `include` 只收 `test/**\/*.spec.ts` —— 正式用例住 `test/`，`src/` 里不放测试
 *     （服务端包被 `tsc -p tsconfig.json` 直接产出到 `dist/`，测试混进 `src/` 会一起被打包）。
 *  2. **`coverage.thresholds.lines = 70`（VF‑2 出口门）**：覆盖率只统计 `src/domains/**`，
 *     阈值因此只作用于域代码。Step 1 时这里刻意不设阈值（那时域里还没有业务代码，设了只会
 *     逼出「为了凑数写空断言」）；域用例补齐后按 step-10-test-contract.md 的出口门定成 70% 行覆盖。
 *  3. **不设 `passWithNoTests`**：本包现在有真实用例，`vitest run` 命中 0 个用例就说明
 *     include 面被改坏了 —— 让门禁红，而不是静默通过（与 scripts/run-script-tests.mjs 同一纪律）。
 *
 * 环境：DB / MinIO 类用例**默认 fail-loud** —— 栈没起（`docker-compose up` 没跑 / CI 缺
 * `postgres` service）是一条**真实的红**，不是「自动 skip」。理由：`skipped=N` 常被当通过读，
 * 于是 CI 上一个用例都没跑却全绿。
 *
 * 唯一例外（2026-11-27 定稿）：`test/storage.spec.ts` 的 s3 契约组仍按 `skipIf` 跳过
 * （本机可以不装 MinIO），但**不再**放一条 `it.skip` 记账用例；CI 的 server job 必须提供
 * MinIO，并用 JSON reporter 断言 `numPendingTests === 0` —— 于是「CI 上 S3 静默没跑」
 * 是一条真实的红，而不是一个被当成通过的 skip。
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.spec.ts'],
    // DB / MinIO 用例要真的往返，默认 5s 会误杀（尤其首次建连 + 建桶）
    testTimeout: 20_000,
    hookTimeout: 20_000,
    coverage: {
      provider: 'v8',
      include: ['src/domains/**'],
      // `html` 落 `coverage/index.html`（本地看哪一行没跑到）；`json-summary` 是 CI/证据里
      // 引用的数字源（`coverage/coverage-summary.json` 的 `total.lines.pct`）。
      reporter: ['text', 'html', 'json-summary'],
      /**
       * VF‑2 的出口门：`src/domains/**` **行覆盖 ≥ 70%**（include 已限域 ⇒ 阈值只统计域代码，
       * 不含 HTTP 装配层）。
       *
       * 为什么只定 `lines` 一条：域用例的判据是「这个分支被走过」（行覆盖就是它），
       * 而 `branches`/`functions` 在错误分派与 zod 兜底分支上天然偏低 —— 定高了会逼出
       * 「为了凑数写空断言」，正是本文件第 2 条口径里反对的东西。行覆盖掉到 70% 以下
       * 只可能是「新增了一整个域文件却没有对应用例」，那确实该红。
       */
      thresholds: { lines: 70 },
    },
  },
})