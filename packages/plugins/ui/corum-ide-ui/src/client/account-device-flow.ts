/**
 * device‑code 轮询状态机（**UI 侧**，DT‑6 的唯一进度源）。
 *
 * ## 为什么这台机器住在壳里，而不是账户插件包里
 *
 * 它是**界面自己的计时器**：谁排 `setTimeout`、谁在每个 tick 读时钟，谁就持有这台
 * 状态机。宿主侧另有一份同语义的纯函数（`@corum/corum-account` 的 `device-flow.ts`），
 * 那份给 host 的 `authPoll` 编排用。
 *
 * 为什么不能直接 import 账户插件包里的那份实现：`@corum/corum-ui-account` 是**插件包**，
 * 它的 `exports["./client"]` 指向 loader 闭包产物（`lib/client.js`，内容是
 * `window.__ModuleLoader__.load(...)`）—— 把它 import 进壳的 bundle 会打进第二份插件
 * 注册（同 id 重复装载）。真正该共享的是**类型**（`account-face.ts` 的窄接口）与
 * **cordis 服务实例**（`ctx.accountState`），不是模块。故这台机器在壳里独立一份，
 * 语义与 host 侧逐条对齐：
 *
 * | 后端回答 | 本地状态 | 下一次轮询 |
 * |---|---|---|
 * | `authorization_pending` | 保持 `pending`，**同一 `deviceCode`** | `interval` |
 * | `slow_down` | 保持 `pending`，interval = **基准 + 5**（上限 60） | 新的 `interval` |
 * | `network` / `timeout` / `rpc-error` / `transport` | 保持 `pending`，**不废码** | 退避 2→4→8→10 封顶 |
 * | 成功（`authorized`） | `authorized` | — |
 * | `access_denied` | `denied`（**可重试**：重新 authStart） | — |
 * | `expired_token` | `expired` | — |
 * | 其它 | `failed` | — |
 *
 * 纯函数、零 IO、零定时器：所有「现在几点」由调用方传 `nowMs`，所有「等多久」由本模块
 * 算出秒数交给调用方排 `setTimeout`。这样四条语义可以被单测完整钉住，不用等真实时间。
 *
 * `slow_down` 必须「基准 + 5」而不是写死 5：服务端下发的 `interval` 可以不是 5，
 * 写死就变成「整体放慢到 5 秒」或「越退越快」这类静默错误。
 *
 * @module corum-ide-ui/client/account-device-flow
 */

import type { AccountResult, AuthPollFace, AuthStartFace } from './account-face.ts'

/** `slow_down` 的步长（秒，RFC 8628 同值）。 */
export const SLOW_DOWN_STEP_SECONDS = 5

/** 轮询间隔上限（秒）——`slow_down` 的累积也要有天花板。 */
export const MAX_POLL_INTERVAL_SECONDS = 60

/** 瞬时失败退避封顶（秒）。 */
export const POLL_BACKOFF_MAX_SECONDS = 10

/** 瞬时失败码：**不废码**、沿用同一 `deviceCode` 温和重试。 */
export const TRANSIENT_POLL_ERRORS: readonly string[] = ['network', 'timeout', 'rpc-error', 'transport', 'aborted']

/** 轮询阶段。 */
export type DeviceFlowPhase =
  /** 没开始（UI 显示「桌面登录」按钮）。 */
  | 'idle'
  /** 已拿到 `userCode`，倒计时中。 */
  | 'pending'
  /** 浏览器已批准（账户状态由 accountState 服务接管）。 */
  | 'authorized'
  /** 浏览器点了「拒绝」。可重试。 */
  | 'denied'
  /** 票过期（10 分钟）。必须重新开始。 */
  | 'expired'
  /** 其它非瞬时失败（例如后端 400）。 */
  | 'failed'

/** 一次授权会话的不可变事实。 */
export interface DeviceFlowPrompt {
  readonly deviceCode: string
  readonly userCode: string
  readonly verificationUri: string
  readonly verificationUriComplete: string
  /** 本地绝对到期时刻（epoch ms）——用本地时钟判过期，不信响应到达时间。 */
  readonly expiresAt: number
  /** 当前轮询间隔（秒）；`slow_down` 会改它。 */
  readonly intervalSeconds: number
}

/** 状态机状态（不可变；每次转移产生新对象，便于 React 对比引用）。 */
export interface DeviceFlowState {
  readonly phase: DeviceFlowPhase
  readonly prompt?: DeviceFlowPrompt
  /** 连续瞬时失败次数（任意一次成功响应归零）。 */
  readonly retries: number
  /** 下一次轮询前等多少秒（UI 据此排定时器）。 */
  readonly nextPollInSeconds: number
  /** 失败/终结原因（人话，**不含 token**）。 */
  readonly message?: string
  /** 失败码（仅供 UI 分支与日志定位）。 */
  readonly code?: string
}

/**
 * 初始态。
 * @returns `idle` 状态。
 */
export function idleDeviceFlow(): DeviceFlowState {
  return { phase: 'idle', retries: 0, nextPollInSeconds: 0 }
}

/**
 * 退避秒数：`min(10, 2 ** min(retries, 4))` ⇒ 2→4→8→10。
 * @param retries - 第几次瞬时失败（从 1 起）。
 * @returns 下一次轮询前的等待秒数。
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
export function startDeviceFlow(start: AuthStartFace, nowMs: number): DeviceFlowState {
  return {
    phase: 'pending',
    prompt: {
      deviceCode: start.deviceCode,
      userCode: start.userCode,
      verificationUri: start.verificationUri,
      verificationUriComplete: start.verificationUriComplete,
      expiresAt: nowMs + Math.max(1, start.expiresIn) * 1000,
      intervalSeconds: Math.max(1, start.interval),
    },
    retries: 0,
    nextPollInSeconds: Math.max(1, start.interval),
  }
}

/**
 * `authStart` 本身失败 ⇒ 直接进 `failed`（还没拿到票，无码可废）。
 * @param code - 失败码。
 * @param message - 人话。
 * @returns `failed` 态。
 */
export function failDeviceFlow(code: string, message: string): DeviceFlowState {
  return { phase: 'failed', retries: 0, nextPollInSeconds: 0, code, message }
}

/**
 * 取消 / 收起：回到 `idle`。
 * @returns `idle` 态。
 */
export function cancelDeviceFlow(): DeviceFlowState {
  return idleDeviceFlow()
}

/**
 * 本地时钟判过期（UI 每次重排定时器前调一次）。
 *
 * 后端也会回 `expired_token`，但**不能只靠它**：断网时轮询根本发不出去，界面会停在
 * 「等待中」不动——倒计时归零必须由本地时钟兜底。
 *
 * @param state - 当前状态。
 * @param nowMs - 当前时刻。
 * @returns 过期后的状态（未过期 / 非 pending 则原样返回同一个引用）。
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
    message: '设备码已过期（10 分钟），请重新开始桌面登录',
  }
}

/**
 * 去掉上一次失败留下的 `code` / `message`。
 *
 * 写成解构而不是 `code: undefined`：`exactOptionalPropertyTypes` 下可选字段**不能**被
 * 显式赋 `undefined`（那会把「没有这个字段」变成「有这个字段且为空」）。
 *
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
 * 喂一次 `authPoll` 的结果，得到下一个状态。
 *
 * 幂等：非 `pending` 态收到新结果时**原样返回**（迟到的响应不能把已批准 / 已过期的
 * 会话拉回来）。
 *
 * @param state - 当前状态。
 * @param result - `account/authPoll` 的信封。
 * @param nowMs - 当前时刻。
 * @returns 下一个状态。
 */
export function advanceDeviceFlow(
  state: DeviceFlowState,
  result: AccountResult<AuthPollFace>,
  nowMs: number,
): DeviceFlowState {
  const current = tickDeviceFlow(state, nowMs)
  if (current.phase !== 'pending' || current.prompt === undefined) return current
  const prompt = current.prompt
  if (!result.ok) {
    const code = result.error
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
    return { ...withoutNotice(current), retries: 0, nextPollInSeconds: prompt.intervalSeconds }
  }
  if (data.status === 'slow_down') {
    // 基准 +5（不写死 5）：取「本地基准 +5」与「服务端给的 interval」中较慢者。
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

/**
 * `mm:ss` 形态的倒计时文案（界面上那个「剩 09:58」）。
 * @param seconds - 剩余秒数。
 * @returns `mm:ss` 字符串。
 */
export function formatCountdown(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds))
  const mm = String(Math.floor(safe / 60)).padStart(2, '0')
  const ss = String(safe % 60).padStart(2, '0')
  return `${mm}:${ss}`
}