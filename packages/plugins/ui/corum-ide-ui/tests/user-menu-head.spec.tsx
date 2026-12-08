/**
 * 用户菜单**菜单头**的真实渲染判据（公开独立版降级）。
 *
 * ## 缺陷形态（改前）
 *
 * 菜单头第二行恒渲染 `accountLabelOf(account)`，而该函数在 `view === null` 时返回
 * 「未登录」。公开独立版里 `accountState` 服务**根本没装配**（`account === null`
 * 恒成立）⇒ 用户在「本机使用」下面看到一行「未登录」，宣告了一个本构建没有的账户
 * 系统。用户口径：菜单头只显示「本机使用」+ 保留「社区版」徽标，第二行不渲染。
 *
 * ## 为什么判据要带上「服务是否在场」而不是 `account === null`
 *
 * `view === null` 有两种来源：服务**在场**但快照为空（照旧该显示「未登录」）与服务
 * **没装配**（整行不该出现）。两者不可互相顶替（与 AppFrame 里 `accountAvailable`
 * 与 `account` 的区分同源）。
 *
 * ## 本文件钉住什么
 *
 *   ① **真实组件路径**：渲染 `UserMenuHead`（`renderToStaticMarkup`）——服务缺席时
 *      只有「本机使用」+ 徽标、**没有** `data-account-label` 节点、也**没有**「未登录」
 *      这四个字；服务在场 + signedOut 时第二行照旧给「未登录」；已登录给 displayName。
 *   ② 既有隐藏不回归：`accountAvailable === false` 时「账户与用量 / 升级 PRO」整项
 *      不渲染（本文件只钉菜单头，那两行另有 account-face.spec / AppFrame 源码守卫）。
 *   ③ 接线守卫：ActivityBar 真的把 `accountAvailable` 传进 `UserMenuHead`
 *      （不自己另写一份 `account === null` 判据）。
 *
 * ⚠️ 本文件是组件静态渲染级验证，不等于实机点过（本轮不启动实例）。
 *
 * @module tests/user-menu-head.spec
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { UserMenuHead } from '../src/client/AppFrame.tsx'
import { editionOf, type AccountProfileFace, type AccountViewFace } from '../src/client/account-face.ts'

const CLIENT = fileURLToPath(new URL('../src/client/', import.meta.url))

/** 一份已登录快照。 */
function signedIn(displayName: string): AccountViewFace {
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
  return { status: 'signedIn', profile, cloudTier: 'unknown', error: null, message: null }
}

/** 一份未登录快照（服务在场、就是没登录）。 */
const SIGNED_OUT: AccountViewFace = { status: 'signedOut', profile: null, cloudTier: 'unknown', error: null, message: null }

/**
 * 渲染菜单头。
 * @param account - 账户状态快照（服务未装配时传 null）。
 * @param accountAvailable - 账户**服务**是否装配。
 * @returns 静态 HTML。
 */
function render(account: AccountViewFace | null, accountAvailable: boolean): string {
  return renderToStaticMarkup(
    <UserMenuHead
      account={account}
      accountAvailable={accountAvailable}
      edition={editionOf(account, false)}
    />,
  )
}

describe('UserMenuHead —— 账户服务缺席（公开独立版）', () => {
  const html = render(null, false)

  it('★ 菜单头只剩「本机使用」+「社区版」徽标，第二行整行不渲染', () => {
    expect(html).toContain('data-account-headline="本机使用"')
    expect(html).toContain('本机使用')
    expect(html).toContain('社区版')
    // 第二行整行不渲染：既没有那个节点，也没有任何「未登录」字样。
    expect(html).not.toContain('data-account-label')
    expect(html).not.toContain('未登录')
  })

  it('快照再「像已登录」也不改变判据：服务缺席就是整行不渲染', () => {
    const fake = render(signedIn('甲'), false)
    expect(fake).not.toContain('data-account-label')
    expect(fake).not.toContain('甲')
    // 第一行也不许跟着快照翻成「云端账户」（那是 accountHeadlineOf 的既有语义，
    // 而这里刻意喂了一个自相矛盾的组合；判据只看「第二行不渲染」这一条不被绕过）。
    expect(fake).not.toContain('data-account-label')
  })
})

describe('UserMenuHead —— 账户服务在场（正式版）', () => {
  it('未登录 ⇒ 第二行照旧显示「未登录」', () => {
    const html = render(SIGNED_OUT, true)
    expect(html).toContain('data-account-headline="本机使用"')
    expect(html).toContain('data-account-label="未登录"')
    expect(html).toContain('未登录')
  })

  it('已登录 ⇒ 第一行「云端账户」、第二行 displayName', () => {
    const html = render(signedIn('甲'), true)
    expect(html).toContain('data-account-headline="云端账户"')
    expect(html).toContain('data-account-label="甲"')
  })

  it('「服务在场但快照为空」与「服务缺席」不可互相顶替', () => {
    expect(render(null, true)).toContain('data-account-label="未登录"')
    expect(render(null, false)).not.toContain('data-account-label')
  })
})

describe('接线守卫 —— 菜单头只有一个判据实现点', () => {
  const frame = readFileSync(join(CLIENT, 'AppFrame.tsx'), 'utf8')

  it('ActivityBar 把「服务在场」传给 UserMenuHead（不自己从 account === null 反推）', () => {
    expect(frame).toContain('<UserMenuHead account={account} accountAvailable={accountAvailable} edition={edition} />')
    // 菜单头里只有 accountSublineOf 一处判据（不是 ActivityBar 里再写一遍）。
    const head = frame.slice(frame.indexOf('export function UserMenuHead'), frame.indexOf('function ActivityBar'))
    expect(head).toContain('accountSublineOf(account, accountAvailable)')
    expect(head).not.toContain('accountLabelOf(')
  })
})
