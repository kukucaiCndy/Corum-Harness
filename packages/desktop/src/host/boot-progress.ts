/**
 * 启动长阶段的**心跳**（纯模块，不 import 任何重依赖，便于单测）。
 *
 * ## 为什么需要它（2026-12-11 Windows 实测缺陷）
 *
 * `bridge-client` 的 ready 等待是**空闲超时**：宿主连续 60 秒没有任何输出就判死
 * （`HOST_READY_IDLE_TIMEOUT_MS`）。这个判据的前提是**宿主会自己报告进度**——
 * 而 `boot.ts` 原来的 `t()` 只在每个阶段**完成后**写一行，于是 `boot()`
 * （config-tree 挂载整棵插件树）整段**完全静默**。
 *
 * 实测（win10-box）：安装器刚写完 1.5GB、Defender 全量扫描时，`heal` 30.3 秒 +
 * `config-tree` 超过 60 秒无输出 ⇒ 宿主在正常推进却被判成卡死杀掉，用户看到
 * 「后台启动超时」。**这正是「退出时安装」会必然踩到的场景**——每次升级后的首次
 * 启动都是冷盘。
 *
 * ## 判据的边界（诚实说明）
 *
 * 心跳只证明「进程还活着、还在这个阶段里」，**不能**证明 `boot()` 内部没有死锁。
 * 真死锁时，兜底的是 bridge-client 的**绝对上限**（`HOST_READY_HARD_CAP_MS` = 10 分钟），
 * 而不是 60 秒空闲超时。这是刻意的取舍：宁可让真死锁多等几分钟，也不能把正常
 * 的慢启动判死。
 *
 * @module corum-desktop/host/boot-progress
 */

/**
 * 心跳间隔（毫秒）。
 *
 * 必须**显著小于**空闲超时（60s），留出调度与管道缓冲的余量：本模块的
 * `assertHeartbeatFitsIdleWindow` 把这条不变式钉成可执行断言。
 */
export const BOOT_HEARTBEAT_MS = 15_000

/**
 * 空闲超时（毫秒）——与 `bridge-client` 的 `HOST_READY_IDLE_TIMEOUT_MS` 同值。
 *
 * ⚠️ **两处必须同步**：改这里就要改 `bridge-client.ts`。本模块不 import
 * bridge-client（那会把 electron 侧的依赖拉进 host 启动路径），所以用
 * `assertHeartbeatFitsIdleWindow` 在单测里对齐两边的数值关系。
 */
export const IDLE_TIMEOUT_MS = 60_000

/**
 * 断言「心跳足够密」：一个空闲窗口内至少要能落下 3 次心跳。
 *
 * 少于 3 次时，一次调度抖动或管道缓冲就可能让整段心跳落进同一个空闲窗口里被
 * 判死 —— 那等于心跳没起作用。
 *
 * @param heartbeatMs - 心跳间隔。
 * @param idleMs - 空闲超时。
 * @throws 关系不成立时抛错（供单测与启动自检使用）。
 */
export function assertHeartbeatFitsIdleWindow(heartbeatMs: number, idleMs: number): void {
  if (!Number.isFinite(heartbeatMs) || !Number.isFinite(idleMs)) {
    throw new Error(`heartbeat/idle must be finite numbers, got ${String(heartbeatMs)} / ${String(idleMs)}`)
  }
  if (heartbeatMs <= 0 || idleMs <= 0) {
    throw new Error(`heartbeat/idle must be positive, got ${heartbeatMs} / ${idleMs}`)
  }
  if (heartbeatMs * 3 > idleMs) {
    throw new Error(
      `心跳过疏：每 ${heartbeatMs}ms 一次，而空闲超时是 ${idleMs}ms —— `
      + `一个空闲窗口内落不下 3 次心跳，宿主会被误判成卡死。`,
    )
  }
}

/** 心跳的写入目标（默认 `process.stderr`；单测可注入收集器）。 */
export interface HeartbeatSink {
  write(chunk: string): void
}

/**
 * 启动一个心跳：立即写一行「开始」，之后每 `intervalMs` 写一行「进行中」。
 *
 * @param label - 阶段名（进日志，便于定位卡在哪一段）。
 * @param elapsedMs - 返回「距启动已过多少毫秒」的函数（显式传入，便于单测）。
 * @param intervalMs - 心跳间隔。
 * @param sink - 写入目标；缺省 `process.stderr`。
 * @returns 停止函数（幂等；**必须**在阶段结束的两条路径上都调用）。
 */
export function startBootHeartbeat(
  label: string,
  elapsedMs: () => number,
  intervalMs: number = BOOT_HEARTBEAT_MS,
  sink: HeartbeatSink = process.stderr,
): () => void {
  sink.write(`[boot-perf] ${label} 开始: +${elapsedMs()}ms\n`)
  const timer = setInterval(() => {
    sink.write(`[boot-perf] ${label} 进行中… +${elapsedMs()}ms\n`)
  }, intervalMs)
  let stopped = false
  return () => {
    // 幂等：失败路径与成功路径可能都调用（try/finally + 显式 stop）。
    if (stopped) return
    stopped = true
    clearInterval(timer)
  }
}
