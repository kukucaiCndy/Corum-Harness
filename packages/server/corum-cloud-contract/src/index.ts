/**
 * `@corum/corum-cloud-contract` — corum 云端的**共享线协议**（wire 类型 + zod schema）。
 *
 * 一个包，两个消费者：
 *   1. `packages/server/corum-cloud`（Fastify 后端）——路由入参/drizzle 落库前的校验；
 *   2. 桌面 `corum-account` / `corum-ui-account`（host 侧出网请求 + 渲染层投影）——
 *      Step 6/7 接线时从这里 import，**不复制第二份 interface**。
 *
 * 两类硬约束（architecture.md §4.1 / risks-redlines.md X‑1）：
 *   - **运行时依赖只有 zod**：零 Node 内置依赖、零 fastify/pg/drizzle ⇒ 被桌面打包闭包
 *     引用不会把服务端依赖拖进 `.app`，也不影响 `pack-macos.mjs` 清空 `dependencies` 的既有行为；
 *   - **纯 schema**：没有 IO、没有进程状态，可以在任何 bundle 里安全 inline。
 *
 * 域划分与 api.md 表号一一对应：
 *   - `auth.ts`    §5.1 A‑a ~ A‑r（P0 不含 OAuth A‑k/A‑l）
 *   - `profile.ts` §5.3 B‑a ~ B‑f
 *   - `market.ts`  §5.4 M‑a ~ M‑j
 *   - `review.ts`  §5.6 R‑a ~ R‑d（+ AD‑g 的隐藏入参）
 *   - `stats.ts`   §5.6 S‑a / S‑b
 *   - `common.ts`  统一错误信封 + 跨域标量（api.md 统一约定）
 *
 * 契约的价值在于「编不过就发不出」（BE‑3③）：在任一 schema 里改字段，后端 typecheck
 * 立刻红，而不是靠文档同步。
 *
 * @module @corum/corum-cloud-contract
 */

export * from './common.ts'
export * from './auth.ts'
export * from './profile.ts'
export * from './market.ts'
export * from './review.ts'
export * from './stats.ts'