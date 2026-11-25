import { buildApp } from './app.js'
import { bootstrapConfig, ConfigError, describeConfigSafely } from './config.js'

/**
 * 进程入口（**jobs worker 的接线点**）。
 *
 * 归属：本文件由后续 **jobs worker**（BE-7）接线 —— 启动 job 调度循环、注册锁、
 *      优雅停 tick。**HTTP 路由一律加在 `src/app.ts`**，不要加在这里。
 *
 * 本阶段（BE-1）只做：加载配置（fail-loud）→ 装配 Fastify → listen → 优雅关闭。
 */

async function main(): Promise<void> {
  // fail-loud：缺键/密钥对不合法在这里就炸（错误信息只有键名，无值）
  const config = bootstrapConfig()

  const app = buildApp({ config })

  // ── 扩展点：BE-7 的 job 调度在这里启动（`app.close()` 前停） ──
  //   const db = createAppDb(config)
  //   const scheduler = await startJobScheduler({ db, config, logger: app.log })
  //   app.addHook('onClose', async () => { await scheduler.stop() })
  //
  // ── 扩展点：`auth/purge-due` / `stats/purge-events` / `stats/refresh-weekly`
  //    三条 job 的注册在 `src/jobs/`（BE-7 独占），本文件只负责起停。 ──

  await app.listen({ host: config.host, port: config.port })
  app.log.info(describeConfigSafely(config), 'corum-cloud 已启动')

  let closing = false
  const shutdown = (signal: NodeJS.Signals): void => {
    if (closing) return
    closing = true
    app.log.info({ signal }, '收到退出信号，开始优雅关闭')
    app
      .close()
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        app.log.error({ err: error }, '优雅关闭失败')
        process.exit(1)
      })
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