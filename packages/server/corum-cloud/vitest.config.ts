import { defineConfig } from 'vitest/config'

/**
 * corum-cloud 的 vitest 配置（**测试面的唯一入口**，VF-1 的落地形状）。
 *
 * 三条口径：
 *  1. `include` 只收 `test/**\/*.spec.ts` —— 正式用例住 `test/`，`src/` 里不放测试
 *     （服务端包被 `tsc -p tsconfig.json` 直接产出到 `dist/`，测试混进 `src/` 会一起被打包）。
 *  2. **不设 `coverage.thresholds`**：Step 1 阶段 `src/domains/**` 还没有业务代码（域路由属
 *     Step 2..5），现在设阈值只会变成「为了凑数写空断言」。覆盖率只统计 `src/domains/**`，
 *     阈值等 VF-1 把域用例补齐后再定（口径见 step-10-test-contract.md）。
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
      reporter: ['text', 'json-summary'],
    },
  },
})