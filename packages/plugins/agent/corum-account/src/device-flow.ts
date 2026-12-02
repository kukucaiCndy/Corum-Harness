/**
 * device‑code 轮询状态机（DT‑1 的 host 侧语义 + DT‑6 的唯一蓝本）。
 *
 * **纯函数、零 IO、零定时器**：所有「现在几点」由调用方传 `nowMs`，所有「下一次什么时候问」
 * 由本模块算出秒数交给 UI 去排 `setTimeout`。这样轮询语义可以被单测完整钉住
 * （瞬时失败不废码 / slow_down 基准 +5 / 10min 过期 / 拒绝可重试），
 * 而不用在测试里等真实时间。
 *
 * 语义来源（逐条对齐 `reference/api.md` §5.2 与 `IssueReporter.tsx` 的实测结论）：
 *
 * | 后端回答（`error.code` 或成功态） | 本地状态 | 下一次轮询 |
 * |---|---|---|
 * | `authorization_pending` | 保持 `pending`，**同一 `deviceCode`** | `interval` |
 * | `slow_down` | 保持 `pending`，interval = **基准 + 5**（上限 60） | 新的 `interval` |
 * | `network` / `timeout` / `rpc-error` | 保持 `pending`，**不废码** | 退避 2→4→8→10 封顶 |
 * | 成功 | `authorized` | — |
 * | `expired_token` | `expired` | — |
 * | `access_denied` | `denied`（可重试：重新 authStart） | — |
 * | 其余错误 | `failed` | — |
 *
 * `slow_down` 为什么必须「基准 + 5」而不是写死 5：服务端下发的 `interval` 可以不是 5
 * （A‑m 是 `interval` 字段），写死就变成「整体放慢到 5 秒」或「越退越快」这类静默错误。
 *
 * @module @corum/corum-account/device-flow
 */

import { isFailure, type Envelope } from './envelope.ts'
import type { AuthPollData, AuthStartData } from './types.ts'

/** `slow_down` 的步长（秒）。RFC 8628 同值，AUTH‑7 同值。 */
export const SLOW_DOWN_STEP_SECONDS = 5

/** 轮询间隔上限（秒）。api.md A‑n 裁决：基准 +5 的累积也要有天花板。 */
export const MAX_POLL_INTERVAL_SECONDS = 60

/** 退避封顶（秒），照 `IssueReporter.tsx:131-136` 的 2→4→8→10。 */
export const POLL_BACKOFF_MAX_SECONDS = 10

/**
 * 瞬时失败码：**不废码**、沿用同一 `deviceCode` 温和重试。
 *
 * 这是实测结论（`IssueReporter.tsx:128` 的注释：一次网络抖动连废四枚码），
 * 所以它进的是本模块的**状态机**而不是某处的 `try/catch`。
 */
export const TRANSIENT_POLL_ERRORS: readonly string[] = ['network', 'timeout', 'rpc-error', 'aborted']

/** 轮询阶段。 */
export type DeviceFlowPhase =
  /** 没开始（UI 显示「桌面登录」按钮）。 */
  | 'idle'
  /** 已拿到 `userCode`，倒计时中。 */
  | 'pending'
  /** 浏览器已批准，token 已落盘。 */
  | 'authorized'
  /** 浏览器点了「拒绝」。可重试。 */
  | 'denied'
  /** 票过期（10min）。必须重新 authStart。 */
  | 'expired'
  /** 其它非瞬时失败（例如后端 400 bad-request）。 */
  | 'failed'

/** 一次授权会话的不可变事实（`authStart` 的返回值 + 本地到期时刻）。 */
export interface DeviceFlowPrompt {
  readonly deviceCode: string
  readonly userCode: string
  readonly verificationUri: string
  readonly verificationUriComplete: string
  /** 本地绝对到期时刻（epoch ms）——用本地时钟判过期，不信任响应到达时间。 */
  readonly expiresAt: number
  /** 当前轮询间隔（秒）；`slow_down` 会改它。 */
  readonly intervalSeconds: number
}

/** 状态机状态（不可变；每次转移产生新对象，便于 UI 对比引用）。 */
export interface DeviceFlowState {
  readonly phase: DeviceFlowPhase
  readonly prompt?: DeviceFlowPrompt
  /** 连续瞬时失败次数（任意一次成功响应归零）。 */
  readonly retries: number
  /** 下一次轮询的等待秒数（仅为展示/测试；UI 自己排定时器）。 */
  readonly nextPollInSeconds: number
  /** 失败/终结原因（人话，不含 token）。 */
  readonly message?: string
  /** 失败码（`denied` / `expired` / `failed` 时给 UI 分支用）。 */
  readonly code?: string
}

/** 初始态。 */
export function idleDeviceFlow(): DeviceFlowState {
  return { phase: 'idle', retries: 0, nextPollInSeconds: 0 }
}

/**
 * 去掉上一次失败留下的 `code` / `message`。
 *
 * 写成解构而不是 `code: undefined`：`exactOptionalPropertyTypes` 下可选字段
 * **不能**被显式赋 `undefined`（那会把「没有这个字段」变成「有这个字段且为空」）。
 * @param state - 当前状态。
 * @returns 不带 notice 的新状态。
 */
function withoutNotice(state: DeviceFlowState): DeviceFlowState {
  const { code, message, ...rest } = state
  void code
  void message
  return rest
}

/**
 * 退避秒数（照 `IssueReporter.tsx:131-136`）：`min(10, 2 ** min(retries, 4))` ⇒ 2→4→8→10。
 * @param retries - 第几次瞬时失败（从 1 起）。
 * @returns 下一次轮询前应等多少秒。
 */
export function pollBackoffSeconds(retries: number): number {
  return Math.min(POLL_BACKOFF_MAX_SECONDS, 2 ** Math.min(Math.max(retries, 0), 4))
}

/**
 * 从 `authStart` 的成功结果开一个会话。
 * @param start - `authStart` 的 `data`。
 * @param nowMs - 当前时刻（epoch ms）。
 * @returns `pending` 态。
 */
export function startDeviceFlow(start: AuthStartData, nowMs: number): DeviceFlowState {
  return {
    phase: 'pending',
    prompt: {
      deviceCode: start.deviceCode,
      userCode: start.userCode,
      verificationUri: start.verificationUri,
      verificationUriComplete: start.verificationUriComplete,
      expiresAt: nowMs + start.expiresIn * 1000,
      intervalSeconds: start.interval,
    },
    retries: 0,
    nextPollInSeconds: start.interval,
  }
}

/** `authStart` 本身失败 ⇒ 直接进 `failed`（还没拿到票，无码可废）。 */
export function failDeviceFlow(code: string, message: string): DeviceFlowState {
  return { phase: 'failed', retries: 0, nextPollInSeconds: 0, code, message }
}

/** 取消/收面板：回到 `idle`。 */
export function cancelDeviceFlow(): DeviceFlowState {
  return idleDeviceFlow()
}

/**
 * 本地时钟判过期（UI 每次重排定时器前调一次）。
 *
 * 后端也会回 `expired_token`，但**不能只靠它**：断网时轮询根本发不出去，
 * 面板会停在「等待中」不动——倒计时归零必须由本地时钟兜底。
 *
 * @param state - 当前状态。
 * @param nowMs - 当前时刻。
 * @returns 过期后的状态（未过期/非 pending 则原样返回）。
 */
export function tickDeviceFlow(state: DeviceFlowState, nowMs: number): DeviceFlowState {
  if (state.phase !== 'pending' || state.prompt === undefined) return state
  if (nowMs < state.prompt.expiresAt) return state
  return {
    phase: 'expired',
    prompt: state.prompt,
    retries: state.retries,
    nextPollInSeconds: 0,
    code: 'expired_token',
    message: '设备码已过期（10 分钟），请重新开始登录',
  }
}

/**
 * 喂一次 `authPoll` 的结果，得到下一个状态。
 *
 * 幂等性：非 `pending` 态收到新结果时**原样返回**（迟到的响应不能把已批准/已过期的会话拉回来）。
 *
 * @param state - 当前状态。
 * @param result - `corumAccount/authPoll` 的信封。
 * @param nowMs - 当前时刻。
 * @returns 下一个状态。
 */
export function advanceDeviceFlow(state: DeviceFlowState, result: Envelope<AuthPollData>, nowMs: number): DeviceFlowState {
  const current = tickDeviceFlow(state, nowMs)
  if (current.phase !== 'pending' || current.prompt === undefined) return current
  const prompt = current.prompt
  if (isFailure(result)) {
    const code = String(result.error)
    if (TRANSIENT_POLL_ERRORS.includes(code)) {
      const retries = current.retries + 1
      return {
        ...current,
        retries,
        nextPollInSeconds: pollBackoffSeconds(retries),
        code,
        message: result.message,
      }
    }
    if (code === 'access_denied') {
      return { ...current, phase: 'denied', retries: 0, nextPollInSeconds: 0, code, message: result.message }
    }
    if (code === 'expired_token') {
      return { ...current, phase: 'expired', retries: 0, nextPollInSeconds: 0, code, message: result.message }
    }
    return { ...current, phase: 'failed', retries: 0, nextPollInSeconds: 0, code, message: result.message }
  }
  const data = result.data
  if (data.status === 'pending') {
    return {
      ...withoutNotice(current),
      retries: 0,
      nextPollInSeconds: prompt.intervalSeconds,
    }
  }
  if (data.status === 'slow_down') {
    // 基准 +5（不写死 5）：data.interval 由 host 按它能看到的基准算出来，这里取较慢者兜底。
    const next = Math.min(
      MAX_POLL_INTERVAL_SECONDS,
      Math.max(prompt.intervalSeconds + SLOW_DOWN_STEP_SECONDS, data.interval),
    )
    return {
      ...withoutNotice(current),
      retries: 0,
      prompt: { ...prompt, intervalSeconds: next },
      nextPollInSeconds: next,
    }
  }
  return { ...withoutNotice(current), phase: 'authorized', retries: 0, nextPollInSeconds: 0 }
}

/**
 * 倒计时（秒，向上取整，最小 0）——UI 直接显示这个数。
 * @param state - 当前状态。
 * @param nowMs - 当前时刻。
 * @returns 剩余秒数。
 */
export function deviceFlowRemainingSeconds(state: DeviceFlowState, nowMs: number): number {
  if (state.prompt === undefined) return 0
  return Math.max(0, Math.ceil((state.prompt.expiresAt - nowMs) / 1000))
}