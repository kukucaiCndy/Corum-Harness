/**
 * 账户面判据（DT‑5②③ + DT‑6⑦ 的可执行版本）。
 *
 * 拆成两组：
 * - **纯函数**：`editionOf` 的四格覆盖（云端 PRO / 云端免费 / 已登录但未查档位 / 未登录）
 *   与用户菜单文案——这两处错一个是「伪造 PRO」，一个是「登出后名字还在」。
 * - **源码形状**：设置页不许再出现占位件（第三方登录按钮、「即将上线」徽标、`disabled`
 *   假控件），活动栏「升级 PRO」不许再只是 console.debug。这类判据只能对**源码文本**
 *   断言（单测跑不到 UI），而它们正是 DT‑6⑦ / DT‑5③ 的原文判据。
 *
 * @module tests/account-face.spec
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  accountHeadlineOf,
  accountLabelOf,
  editionOf,
  type AccountProfileFace,
  type AccountViewFace,
} from '../src/client/account-face.ts'

const CLIENT = fileURLToPath(new URL('../src/client/', import.meta.url))

/** 一份已登录快照。 */
function signedIn(tier: 'unknown' | 'community' | 'pro', displayName = '甲'): AccountViewFace {
  const profile: AccountProfileFace = {
    id: 'u1',
    email: 'a@b.c',
    emailVerified: true,
    displayName,
    avatarUrl: null,
    bio: null,
    locale: 'zh-CN',
    role: 'user',
    publisherName: null,
    createdAt: '2026-01-01T00:00:00.000Z',
  }
  return { status: 'signedIn', profile, cloudTier: tier, error: null, message: null }
}

/** 一份未登录快照。 */
const SIGNED_OUT: AccountViewFace = { status: 'signedOut', profile: null, cloudTier: 'unknown', error: null, message: null }

describe('editionOf —— 档位两源合一（DT‑5② / R‑5）', () => {
  it('未登录 + 无扩展包 ⇒ 社区版，出处 local', () => {
    expect(editionOf(SIGNED_OUT, false)).toMatchObject({ edition: 'community', label: '社区版', source: 'local' })
    expect(editionOf(null, false).edition).toBe('community')
  })

  it('未登录 + 有扩展包 ⇒ PRO，出处 extension（保持现语义）', () => {
    expect(editionOf(SIGNED_OUT, true)).toMatchObject({ edition: 'pro', source: 'extension' })
  })

  it('云端 PRO entitlement 优先 ⇒ PRO，出处 cloud', () => {
    expect(editionOf(signedIn('pro'), false)).toMatchObject({ edition: 'pro', source: 'cloud' })
    expect(editionOf(signedIn('pro'), true).source).toBe('cloud')
  })

  it('云端明确 community ⇒ 社区版（即使本机有扩展包也不翻 PRO）', () => {
    expect(editionOf(signedIn('community'), true)).toMatchObject({ edition: 'community', source: 'cloud' })
  })

  it('★ 已登录但未查档位（P0 恒此格）⇒ 回落本地语义，**不伪造 PRO**，出处如实标注', () => {
    const noExtension = editionOf(signedIn('unknown'), false)
    expect(noExtension).toMatchObject({ edition: 'community', source: 'account-unknown' })
    expect(noExtension.title).toContain('未查询订阅档位')

    const withExtension = editionOf(signedIn('unknown'), true)
    expect(withExtension).toMatchObject({ edition: 'pro', source: 'account-unknown' })
  })

  it('两个来源的 tooltip 文案必须可区分', () => {
    const cloud = editionOf(signedIn('pro'), false).title
    const extension = editionOf(SIGNED_OUT, true).title
    const unknown = editionOf(signedIn('unknown'), false).title
    expect(cloud).toContain('云端账户订阅')
    expect(extension).toContain('本机扩展包')
    expect(new Set([cloud, extension, unknown]).size).toBe(3)
  })
})

describe('用户菜单文案（DT‑5①）', () => {
  it('未登录恒「未登录」', () => {
    expect(accountLabelOf(SIGNED_OUT)).toBe('未登录')
    expect(accountLabelOf(null)).toBe('未登录')
    expect(accountHeadlineOf(SIGNED_OUT)).toBe('本机使用')
  })

  it('已登录给 displayName；displayName 为空时回落邮箱（不留空白行）', () => {
    expect(accountLabelOf(signedIn('unknown', '甲'))).toBe('甲')
    expect(accountLabelOf(signedIn('unknown', '   '))).toBe('a@b.c')
    expect(accountHeadlineOf(signedIn('unknown'))).toBe('云端账户')
  })
})

describe('设置页占位件清零（DT‑6⑦）', () => {
  const section = readFileSync(join(CLIENT, 'settings/sections/SettingsAccountSection.tsx'), 'utf8')

  it('不存在第三方 OAuth 登录按钮（E‑2：P0 不提供）', () => {
    expect(section).not.toMatch(/GitHub|Google/i)
  })

  it('不存在「即将上线」徽标', () => {
    expect(section.includes('即将上线')).toBe(false)
  })

  it('不存在 disabled 假控件', () => {
    expect(section.includes('disabled')).toBe(false)
  })

  it('不写 console（零 console error 判据的前提）', () => {
    expect(section.includes('console.')).toBe(false)
  })

  it('账户页仍提供桌面登录 + 打开浏览器 + 设备码倒计时三件套', () => {
    expect(section).toContain('桌面登录')
    expect(section).toContain('打开浏览器')
    expect(section).toContain('formatCountdown')
    expect(section).toContain('account.authStart()')
    expect(section).toContain('account.pollDevice(')
  })

  it('已登录态提供资料/身份/设备/安全/我的发布五组', () => {
    for (const title of ['资料', '已绑定身份', '登录设备', '安全', '我的发布']) {
      expect(section, `缺少分组 ${title}`).toContain(title)
    }
  })
})

describe('活动栏「升级 PRO」不再只是日志（DT‑5③）', () => {
  const frame = readFileSync(join(CLIENT, 'AppFrame.tsx'), 'utf8')

  it('requestUpgrade 打开账户页而不是 console.debug', () => {
    const body = frame.slice(frame.indexOf('const requestUpgrade'), frame.indexOf('const requestUpdate'))
    expect(body).toContain("openSettingsSection('account')")
    expect(body).not.toContain('console.debug')
  })

  it('未登录文案与档位徽标都接账户状态源', () => {
    expect(frame).toContain('accountLabelOf(account)')
    expect(frame).toContain('editionOf(account, projectAvailable)')
    expect(frame).toContain('useAccount(a => a)')
  })
})