import type { FastifyInstance } from 'fastify'

import type { MonitoringConfig } from '../config.js'

/**
 * 5xx 错误率告警（OPS‑2 ②）。
 *
 * 事实源：`docs/user-management/steps/step-09-ops-and-docs.md` 的 OPS‑2②；
 * 预审结论是「全 src grep 告警/alert/5xx 无命中 ⇒ 从零做」（研究报告 §4）。
 *
 * ## ① 判据形状：**进程内固定窗口计数**，超阈值告警**一次**
 *
 * 每来一个 `status >= 500` 的响应：窗口内计数 +1。计数**超过** `threshold`
 * （即第 `threshold + 1` 条）时发一次告警，然后本窗口内**不再重复**（`alerted` 置位）——
 * 「一次故障一次告警」比「一次故障 N 次告警」有用：刷屏会把真正的新故障埋掉，而
 * 告警接收方（人 / webhook 频道）本来就不需要被告知 1000 次同一件事。
 *
 * 窗口是**固定窗口**，起点 = 窗口内第一条 5xx 的时刻（不是对齐到整分钟）。选固定窗口
 * 而不是滑动窗口的理由：判据要能被测试**确定性地**复现（注入假时钟即可），而滑动窗口
 * （环形缓冲 / 桶数组）在这个规模下换来的平滑度没有人会用到。窗口过去 ⇒ 计数清零、
 * `alerted` 复位 ⇒ 下一波故障能再告警（用例：窗口重置后可再次触发）。
 *
 * ## ② 触达通道 = 结构化日志（**必选**）+ webhook（可选）
 *
 *  · 结构化日志：`log.error({event:'alert.error_rate', …}, 'ALERT …')`。行的 `event`
 *    字段是稳定判据，日志采集侧按它建规则即可 —— 不依赖任何外部服务，所以**永远可用**；
 *  · webhook：`ALERT_WEBHOOK_URL` 配了才推，`POST` 一条 JSON（与日志同形）。**尽力而为**：
 *    失败只打 warn，绝不重试、绝不抛（告警通道不能把请求路径拖慢，也不能成为故障放大器）。
 *
 * 预审报告把「通道未定」列为 OPS‑2 的唯一外部依赖 —— 上面的组合就是为了**不阻塞**：
 * 日志通道自己就满足「告警真的响一次」，webhook 只是可选的第二跳（部署侧的本地 receiver
 * 就是验证它到达的手段，见 `EVIDENCE/step9-uplink-monitor.md`）。
 *
 * ## ③ 为什么挂在 `onResponse` 而不是错误处理器里
 *
 * 5xx 有两条来源：**未捕获异常**（走 `installErrorHandling` 的 `setErrorHandler`）与
 * **显式 503/500 回包**（如 `/readyz` 的 503、上游不可达的 503）。挂在错误处理器里只能
 * 看到第一种；`onResponse` 看的是**最终状态码**，两条来源天然统一。
 * 这也是「人为造 500 就一定会被记到」的原因。
 *
 * ## ④ 计数窗口的粒度与内存
 *
 * 每个进程一份计数（不跨进程聚合）：本服务是单实例部署（OPS‑1 的 compose 只有一台
 * server 容器），进程内计数就是全局事实。多实例时每个实例各自告警，语义仍是
 * 「这台机器在窗口内 5xx 太多」—— 聚合是采集侧的事，不需要在这里预先折算。
 *
 * @module src/http/error-rate
 */

/** 告警判据（`AppConfig.monitoring.errorRate` 的结构子集）。 */
export interface ErrorRateAlertConfig {
  readonly threshold: number
  readonly windowSeconds: number
  readonly webhookUrl: string | null
}

/** 结构化日志的最小能力面（`app.log` 结构兼容；测试给假 logger 即可）。 */
export interface AlertLog {
  error(obj: Record<string, unknown>, message: string): void
  warn(obj: Record<string, unknown>, message: string): void
}

/** 告警载荷（日志行与 webhook JSON **同形**，只有一个形状要维护）。 */
export interface ErrorRateAlert {
  readonly event: 'alert.error_rate'
  readonly service: string
  /** 本窗口内（含触发这一条）的 5xx 条数。 */
  readonly count: number
  /** 生效阈值（窗口内允许的最大条数；`count > threshold` 才告警）。 */
  readonly threshold: number
  readonly windowSeconds: number
  /** 窗口起点（ISO 8601）。 */
  readonly windowStartedAt: string
  /** 窗口终点（ISO 8601；= 起点 + windowSeconds）。 */
  readonly windowEndsAt: string
  /** 触发这次告警的响应状态码（500/502/503…）。 */
  readonly statusCode: number
  /** 触发这次告警的请求路径（**已去掉 query**：query 里可能有 token/user_code）。 */
  readonly path: string
}

export interface ErrorRateMonitorOptions {
  readonly config: ErrorRateAlertConfig
  readonly service: string
  readonly log: AlertLog
  /** 注入的时钟（测试用假时钟验窗口重置）。 */
  readonly now?: () => number
  /** 注入的 fetch（测试可拦 webhook 推送），缺省全局 `fetch`。 */
  readonly fetchImpl?: (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<Response>
  /** webhook 推送超时（毫秒；缺省 5000）。 */
  readonly webhookTimeoutMs?: number
}

/** 计数快照（排障与用例用：不暴露内部对象）。 */
export interface ErrorRateSnapshot {
  readonly count: number
  readonly windowStartedAt: number | null
  readonly alerted: boolean
}

export interface ErrorRateMonitor {
  /**
   * 记一个 5xx。返回**本次触发**的告警载荷；没触发（未超阈值 / 本窗口已告警 / 非 5xx）
   * 返回 `null`。
   */
  record(input: { readonly statusCode: number; readonly path?: string | undefined }): ErrorRateAlert | null
  /**
   * 只读快照（排障 / 用例用）。
   *
   * 注意：窗口是**惰性**滚动的 —— 判定「这是新窗口」只发生在下一条 5xx 到来时
   * （`record()` 里那一行 `currentMs - windowStartedAt >= windowMs`）。所以窗口时间
   * 已过但一条 5xx 都还没来时，快照里仍是上一窗口的数字（此时它也确实还在承压）。
   */
  snapshot(): ErrorRateSnapshot
  reset(): void
}

/**
 * 请求日志里的路径：去掉 query 与 fragment。
 *
 * 为什么必须去掉：`/device/approve?user_code=…`、带 `?token=` 的链接都可能被记进告警
 * 载荷（进而进日志/webhook）。路径本身足够定位问题，query 只会带来泄漏面。
 */
function pathOf(rawUrl: string): string {
  const cut = rawUrl.search(/[?#]/)
  return cut === -1 ? rawUrl : rawUrl.slice(0, cut)
}

/** 造一个告警监视器（**每个进程一个**：计数挂在实例上）。 */
export function createErrorRateMonitor(options: ErrorRateMonitorOptions): ErrorRateMonitor {
  const { config, service, log } = options
  const now = options.now ?? (() => Date.now())
  const windowMs = config.windowSeconds * 1000
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init as RequestInit))
  const webhookTimeoutMs = options.webhookTimeoutMs ?? 5000

  let count = 0
  let windowStartedAt: number | null = null
  let alerted = false

  /** webhook 推送：尽力而为（失败只 warn；不重试、不抛、不 await 到请求路径上）。 */
  function pushWebhook(alert: ErrorRateAlert): void {
    const url = config.webhookUrl
    if (url === null) return
    void fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(alert),
      signal: AbortSignal.timeout(webhookTimeoutMs),
    })
      .then(async (response) => {
        if (!response.ok) {
          log.warn(
            { url, status: response.status, event: alert.event },
            'alert: webhook 返回非 2xx（告警已记日志，不重试）',
          )
        }
        // 释放连接：调用方不读 body 时 keep-alive 会挂着
        await response.body?.cancel().catch(() => {})
      })
      .catch((error: unknown) => {
        log.warn(
          { url, event: alert.event, err: error instanceof Error ? error.message : String(error) },
          'alert: webhook 推送失败（告警已记日志，不重试）',
        )
      })
  }

  return {
    record(input: { statusCode: number; path?: string | undefined }): ErrorRateAlert | null {
      if (!Number.isInteger(input.statusCode) || input.statusCode < 500) return null

      const currentMs = now()
      if (windowStartedAt === null || currentMs - windowStartedAt >= windowMs) {
        // 新窗口（首条 5xx 或上一窗口已过）
        count = 0
        windowStartedAt = currentMs
        alerted = false
      }
      count += 1
      if (count <= config.threshold || alerted) return null
      alerted = true

      const alert: ErrorRateAlert = {
        event: 'alert.error_rate',
        service,
        count,
        threshold: config.threshold,
        windowSeconds: config.windowSeconds,
        windowStartedAt: new Date(windowStartedAt).toISOString(),
        windowEndsAt: new Date((windowStartedAt ?? currentMs) + windowMs).toISOString(),
        statusCode: input.statusCode,
        path: pathOf(input.path ?? ''),
      }

      log.error(alert as unknown as Record<string, unknown>, 'ALERT 窗口内 5xx 超过阈值')
      pushWebhook(alert)
      return alert
    },

    snapshot(): ErrorRateSnapshot {
      return { count, windowStartedAt, alerted }
    },

    reset(): void {
      count = 0
      windowStartedAt = null
      alerted = false
    },
  }
}

/**
 * 装到 Fastify 实例上（`onResponse` 看**最终状态码**，见文件头③）。
 *
 * 返回监视器：`buildApp` 把它留在闭包里（测试/排障可直接调 `snapshot()`）。
 */
export function installErrorRateAlerting(
  app: FastifyInstance,
  options: {
    readonly config: ErrorRateAlertConfig
    readonly service: string
    readonly now?: (() => number) | undefined
    readonly fetchImpl?: ErrorRateMonitorOptions['fetchImpl']
  },
): ErrorRateMonitor {
  const monitor = createErrorRateMonitor({
    config: options.config,
    service: options.service,
    // `app.log` 在 silent 级别下仍会对 error/warn 打出来 —— 但告警是**必须**可见的，
    // 所以不降级、不带 level 覆盖（ALERT 就该以 error 级别出现）。
    log: app.log,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  })

  app.addHook('onResponse', async (request, reply) => {
    monitor.record({ statusCode: reply.statusCode, path: request.url })
  })

  return monitor
}

/** 从 `AppConfig.monitoring` 取告警配置（避免调用点各写一遍字段路径）。 */
export function errorRateConfigOf(monitoring: MonitoringConfig): ErrorRateAlertConfig {
  return monitoring.errorRate
}