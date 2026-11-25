import { buildApp } from './app.js'
import { bootstrapConfig, ConfigError, describeConfigSafely } from './config.js'
import { createAppDb } from './db/client.js'
import { createJobScheduler, resolveTickIntervalMs } from './jobs/index.js'

/**
 * 进程入口（**jobs worker 的接线点**，architecture.md §4.5 / BE-7）。
 *
 * 职责只有「起停」，业务一律不写在这里：
 *   · **HTTP 路由** → `src/app.ts`（BE-4 与各域 worker 的写面）
 *   · **job 定义与锁** → `src/jobs/**`（BE-7 独占写面）
 *
 * 启动顺序：加载配置（fail-loud）→ 装配 Fastify → listen → **启动 job 调度（启动即 tick）**。
 * 关闭顺序（刻意如此，不可交换）：
 *   1. `scheduler.stop()` —— 先停 tick 并等在建的一 tick 收尾，否则关库后仍可能有 SQL 在路上；
 *   2. `db.close()`        —— 放掉连接池（job 与 HTTP 共用 `DATABASE_URL_APP`）；
 *   3. `app.close()`       —— 最后关 HTTP（仍在处理中的请求先落地）。
 */

async function main(): Promise<void> {
  // fail-loud：缺键/密钥对不合法在这里就炸（错误信息只有键名，无值）
  const config = bootstrapConfig()

  const app = buildApp({ config })

  // 业务连接（corum_app 角色）：HTTP 与 job 共用同一个池，只建一次
  const db = createAppDb(config)
  const scheduler = createJobScheduler({
    sql: db.sql,
    config,
    logger: app.log,
    tickIntervalMs: resolveTickIntervalMs(config),
  })

  await app.listen({ host: config.host, port: config.port })
  app.log.info(describeConfigSafely(config), 'corum-cloud 已启动')

  // 启动即 tick（BE-7①：日志里立刻能看到 `job tick`）
  scheduler.start()

  let closing = false
  const shutdown = (signal: NodeJS.Signals): void => {
    if (closing) return
    closing = true
    app.log.info({ signal, ticks: scheduler.tickCount }, '收到退出信号，开始优雅关闭')
    void (async () => {
      try {
        await scheduler.stop() // ① 先停调度（等在建 tick 收尾）
        app.log.info({}, '优雅关闭：job 调度已停（在建 tick 已收尾）')
        await db.close() // ② 再放数据库连接池
        app.log.info({}, '优雅关闭：数据库连接池已关闭')
        await app.close() // ③ 最后关 HTTP
        process.exit(0)
      } catch (error) {
        app.log.error({ err: error }, '优雅关闭失败')
        process.exit(1)
      }
    })()
  }
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => shutdown(signal))
  }
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    // 只有键名与原因，没有任何值
    process.stderr.write(`[corum-cloud] 启动失败：${error.message}\n`)
    process.exit(1)
    return
  }
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
  process.stderr.write(`[corum-cloud] 启动失败：${detail}\n`)
  process.exit(1)
})