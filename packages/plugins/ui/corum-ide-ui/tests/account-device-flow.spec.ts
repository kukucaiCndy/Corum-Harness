/**
 * device‑code 状态机单测（DT‑6 的五条硬语义）。
 *
 * 这些语义错一条就是用户可感知的坏体验：**瞬时网络失败废码** = 每次抖动都要从头再来；
 * **`slow_down` 写死 5 秒** = 服务端换基准就静默错速；**只信后端过期** = 断网时界面永远
 * 停在「等待中」；**拒绝后不能重试** = 用户点错一次就得重启应用。故全部钉成纯函数单测。
 */
import { describe, expect, it } from 'vitest'

import {
  MAX_POLL_INTERVAL_SECONDS,
  advanceDeviceFlow,
  deviceFlowRemainingSeconds,
  formatCountdown,
  idleDeviceFlow,
  pollBackoffSeconds,
  startDeviceFlow,
  tickDeviceFlow,
} from '../src/client/account-device-flow.ts'
import type { AccountResult, AuthPollFace, AuthStartFace } from '../src/client/account-face.ts'

const NOW = 1_700_000_000_000

/** 构造一份 `authStart` 结果（基准 interval 可指定）。 */
function start(interval = 5, expiresIn = 600): AuthStartFace {
  return {
    deviceCode: 'device-code-1',
    userCode: 'ABCD-1234',
    verificationUri: 'https://cloud.example/device',
    verificationUriComplete: 'https://cloud.example/device?code=ABCD-1234',
    expiresIn,
    interval,
  }
}

const PENDING: AccountResult<AuthPollFace> = { ok: true, data: { status: 'pending' } }

describe('startDeviceFlow / tickDeviceFlow', () => {
  it('pending 态记下 userCode、绝对到期时刻与基准间隔', () => {
    const state = startDeviceFlow(start(7), NOW)
    expect(state.phase).toBe('pending')
    expect(state.prompt?.userCode).toBe('ABCD-1234')
    expect(state.prompt?.expiresAt).toBe(NOW + 600_000)
    expect(state.prompt?.intervalSeconds).toBe(7)
    expect(state.nextPollInSeconds).toBe(7)
  })

  it('倒计时按本地时钟走；未到期返回**同一个引用**（避免无谓重渲染）', () => {
    const state = startDeviceFlow(start(), NOW)
    expect(tickDeviceFlow(state, NOW + 1_000)).toBe(state)
    expect(deviceFlowRemainingSeconds(state, NOW + 60_000)).toBe(540)
    expect(formatCountdown(540)).toBe('09:00')
  })

  it('本地时钟到点即过期（断网时后端回不了 expired_token，必须自己兜底）', () => {
    const state = startDeviceFlow(start(), NOW)
    const expired = tickDeviceFlow(state, NOW + 600_001)
    expect(expired.phase).toBe('expired')
    expect(expired.code).toBe('expired_token')
    expect(deviceFlowRemainingSeconds(expired, NOW + 600_001)).toBe(0)
  })
})

describe('advanceDeviceFlow —— 瞬时失败不废码', () => {
  it('network / timeout 全部保持 pending，deviceCode 不变', () => {
    const state = startDeviceFlow(start(), NOW)
    for (const code of ['network', 'timeout', 'transport']) {
      const next = advanceDeviceFlow(state, { ok: false, error: code, message: '连不上' }, NOW)
      expect(next.phase, `${code} 不该废码`).toBe('pending')
      expect(next.prompt?.deviceCode).toBe('device-code-1')
      expect(next.code).toBe(code)
    }
  })

  it('连续瞬时失败的退避 2→4→8→10 封顶，成功一次即归零', () => {
    expect(pollBackoffSeconds(1)).toBe(2)
    expect(pollBackoffSeconds(2)).toBe(4)
    expect(pollBackoffSeconds(3)).toBe(8)
    expect(pollBackoffSeconds(4)).toBe(10)
    expect(pollBackoffSeconds(9)).toBe(10)

    let state = startDeviceFlow(start(), NOW)
    state = advanceDeviceFlow(state, { ok: false, error: 'network', message: '断网' }, NOW)
    expect(state.nextPollInSeconds).toBe(2)
    state = advanceDeviceFlow(state, { ok: false, error: 'network', message: '断网' }, NOW)
    expect(state.nextPollInSeconds).toBe(4)
    state = advanceDeviceFlow(state, PENDING, NOW)
    expect(state.retries).toBe(0)
    expect(state.nextPollInSeconds).toBe(5)
    expect(state.code).toBeUndefined()
  })
})

describe('advanceDeviceFlow —— slow_down 基准 +5', () => {
  it('基准 5 ⇒ 下一次 10', () => {
    const state = startDeviceFlow(start(5), NOW)
    const next = advanceDeviceFlow(state, { ok: true, data: { status: 'slow_down', interval: 10 } }, NOW)
    expect(next.phase).toBe('pending')
    expect(next.prompt?.intervalSeconds).toBe(10)
    expect(next.nextPollInSeconds).toBe(10)
  })

  it('基准不是 5 时**不写死 5**（基准 8 ⇒ 13，不是 10）', () => {
    const state = startDeviceFlow(start(8), NOW)
    const next = advanceDeviceFlow(state, { ok: true, data: { status: 'slow_down', interval: 13 } }, NOW)
    expect(next.prompt?.intervalSeconds).toBe(13)
    expect(next.nextPollInSeconds).toBe(13)
  })

  it('有天花板：基准 58 + 5 被夹到 60', () => {
    const state = startDeviceFlow(start(58), NOW)
    const next = advanceDeviceFlow(state, { ok: true, data: { status: 'slow_down', interval: 999 } }, NOW)
    expect(next.nextPollInSeconds).toBe(MAX_POLL_INTERVAL_SECONDS)
  })
})

describe('advanceDeviceFlow —— 终结态', () => {
  it('批准 ⇒ authorized（用户面由 accountState 服务接手）', () => {
    const state = startDeviceFlow(start(), NOW)
    const next = advanceDeviceFlow(state, {
      ok: true,
      data: {
        status: 'authorized',
        user: {
          id: 'u1',
          email: 'a@b.c',
          emailVerified: true,
          displayName: '甲',
          avatarUrl: null,
          bio: null,
          locale: 'zh-CN',
          role: 'user',
          publisherName: null,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        accessExpiresAt: NOW + 900_000,
      },
    }, NOW)
    expect(next.phase).toBe('authorized')
  })

  it('浏览器拒绝 ⇒ denied，且可重新开始（重新 authStart 后 eq 新票）', () => {
    const denied = advanceDeviceFlow(
      startDeviceFlow(start(), NOW),
      { ok: false, error: 'access_denied', message: '用户拒绝' },
      NOW,
    )
    expect(denied.phase).toBe('denied')
    const restarted = startDeviceFlow({ ...start(), deviceCode: 'device-code-2', userCode: 'WXYZ-9999' }, NOW)
    expect(restarted.phase).toBe('pending')
    expect(restarted.prompt?.deviceCode).toBe('device-code-2')
  })

  it('后端回 expired_token ⇒ expired', () => {
    const next = advanceDeviceFlow(
      startDeviceFlow(start(), NOW),
      { ok: false, error: 'expired_token', message: '票过期' },
      NOW,
    )
    expect(next.phase).toBe('expired')
  })

  it('未知错误码 ⇒ failed（绝不停在 pending 空转）', () => {
    const next = advanceDeviceFlow(
      startDeviceFlow(start(), NOW),
      { ok: false, error: 'bad-request', message: '入参不合法' },
      NOW,
    )
    expect(next.phase).toBe('failed')
  })

  it('迟到的响应不能把终结态拉回 pending', () => {
    const denied = advanceDeviceFlow(
      startDeviceFlow(start(), NOW),
      { ok: false, error: 'access_denied', message: '用户拒绝' },
      NOW,
    )
    expect(advanceDeviceFlow(denied, PENDING, NOW)).toBe(denied)
    expect(advanceDeviceFlow(denied, PENDING, NOW).phase).toBe('denied')
  })

  it('idle 态收到 poll 结果原样返回', () => {
    const idle = idleDeviceFlow()
    expect(advanceDeviceFlow(idle, PENDING, NOW)).toBe(idle)
  })
})