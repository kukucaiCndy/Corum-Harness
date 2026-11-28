import { buildApp } from './app.js'
import { bootstrapConfig, ConfigError, describeConfigSafely } from './config.js'
import { createAppDb } from './db/client.js'
import { createJobScheduler, resolveTickIntervalMs } from './jobs/index.js'
import { createStorage } from './storage/index.js'

/**
 * 进程入口（**jobs worker 的接线点**，architecture.md §4.5 / BE-7）。
 *
 * 职责只有「起停」，业务一律不写在这里：
 *   · **HTTP 路由** → `src/app.ts`（BE-4 与各域 worker 的写面）
 *   · **job 定义与锁** → `src/jobs/**`（BE-7 独占写面）
 *
 * 启动顺序：加载配置（fail-loud）→ 装配 Fastify → listen → **启动 job 调度（启动即 tick）**。
 * 关闭顺序（刻意如此，不可交换；2026-11-26 修正过一轮）：
 *   1. `scheduler.stop()` —— 先停 tick 并等在建的一 tick 收尾，否则关库后仍可能有 SQL 在路上；
 *   2. `app.close()`       —— 再关 HTTP：Fastify 会等在处理的请求落地，**这些请求还要用连接池**；
 *   3. `db.close()`        —— **最后**放掉连接池；
 *   4. `storage.close()`   —— 对象存储（由本文件建 ⇒ 由本文件关）。排在 `app.close()` 之后：
 *      在处理的下载/头像请求还要读它（与连接池同一条理由）。
 *   旧顺序是「先 db.close 再 app.close」，等于把仍在处理中的请求的连接池提前抽走
 *   （优雅关闭期间的健康检查 / 下载会拿到已关闭的池）；正确方向是「先停止产生新工作，
 *   再等工作做完，最后撤底层资源」。
 *
 * 看门狗（watchdog）：`SHUTDOWN_TIMEOUT_MS` 到点仍未走完就强制 exit(1) —— 否则一个卡住的
 * 请求或一条不返回的 SQL 会让进程**永不退出**（systemd/k8s 只能等超时 SIGKILL，期间丢日志）。
 * 定时器 `unref()`，正常关闭路径上它不会自己把进程撑住。
 */

/** 优雅关闭的总时限（到点强制退出并记日志）。 */
const SHUTDOWN_TIMEOUT_MS = 30_000

async function main(): Promise<void> {
  // fail-loud：缺键/密钥对不合法在这里就炸（错误信息只有键名，无值）
  const config = bootstrapConfig()

  // 对象存储（BE‑5）：**进程级一个实例**，同时交给 HTTP（头像/插件包）与 job
  // （`auth/purge-due` 要删掉注销账户的头像对象）。为什么在这里建：
  // `src/index.ts` 是唯一的运行期装配点，而 `buildApp` 与 `createJobScheduler` 必须拿到
  // **同一个**驱动 —— 各建一个就等于两个 S3 客户端 + 两套生命周期（测试基座里那两个连接池
  // 的事故是同一个形态）。注入给 `buildApp` 之后存储的 `close()` 归本文件（`buildApp` 只在
  // 自己建的时候才负责关）。
  const storage = createStorage(config)

  const app = buildApp({
    config,
    storage,
    // 对外基址（`PUBLIC_BASE_URL`）。**不传** = 回落到 `http://<HOST>:<PORT>`，而生产
    // 环境下 device-code 的 `verificationUri` 必须是 https ⇒ 装配期直接判死、进程起不来。
    // 传了就把三处同源钉住：device-code 的 verificationUri / 邮件链接 / `avatarUrl`。
    ...(config.publicBaseUrl === undefined
      ? {}
      : { publicBaseUrl: config.publicBaseUrl, webBaseUrl: config.publicBaseUrl }),
  })

  // 业务连接（corum_app 角色）：HTTP 与 job 共用同一个池，只建一次
  const db = createAppDb(config)
  const scheduler = createJobScheduler({
    sql: db.sql,
    config,
    storage,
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

    // 看门狗：`unref()` ⇒ 正常路径不会被它拖住；到点说明关闭卡住了，强制退出并留日志
    const watchdog = setTimeout(() => {
      app.log.error({ timeoutMs: SHUTDOWN_TIMEOUT_MS }, '优雅关闭超时，强制退出')
      process.exit(1)
    }, SHUTDOWN_TIMEOUT_MS)
    watchdog.unref()

    void (async () => {
      try {
        await scheduler.stop() // ① 先停调度（等在建 tick 收尾）
        app.log.info({}, '优雅关闭：job 调度已停（在建 tick 已收尾）')
        await app.close() // ② 再关 HTTP（等在处理的请求落地 —— 它们还要用连接池）
        app.log.info({}, '优雅关闭：HTTP 已关闭（在处理中的请求已落地）')
        await db.close() // ③ 最后放数据库连接池
        app.log.info({}, '优雅关闭：数据库连接池已关闭')
        await storage.close() // ④ 对象存储客户端（注入给 buildApp ⇒ 由本文件负责关）
        app.log.info({}, '优雅关闭：对象存储已关闭')
        clearTimeout(watchdog)
        process.exit(0)
      } catch (error) {
        app.log.error({ err: error }, '优雅关闭失败')
        clearTimeout(watchdog)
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