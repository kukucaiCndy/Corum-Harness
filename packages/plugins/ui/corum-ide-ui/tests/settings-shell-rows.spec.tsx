/**
 * 设置壳**导航行过滤**的判据（公开独立版降级）。
 *
 * ## 缺陷形态（改前）
 *
 * 壳只按「插件中心有没有 occupant」过滤 `plugin-center` 一行。其余两行是本轮暴露的：
 *
 *   ① `account`：账户服务缺席时那一页只能渲染「账户服务未装配」的事实陈述，而
 *      「账户页回跳」守卫（`OPEN_SETTINGS_SECTION_EVENT` handler）本来就不开面板
 *      ⇒ 导航里留着一个**点不进去**的入口。
 *   ② `privacy`：整页三项（匿名使用统计 / 崩溃报告 / 敏感文件排除）**全部 `disabled`
 *      + 「未上线」徽标、没有任何写路径**（遥测真控制只在环境变量层）⇒ 点进去什么都
 *      做不了。用户口径：不要入口（不是禁用按钮），公开与正式构建都隐藏，直到未来
 *      真有可用实现。
 *
 * 分组标题相应从「数据与隐私」改成「数据」/「Data」（隐私页不再出现，组名不许继续
 * 宣称「隐私」）。
 *
 * ## 本文件钉住什么
 *
 *   ① **纯函数 `visibleSettingsRows`** 的八格：account 缺席/在场 × plugin manager
 *      缺席/在场，privacy 恒隐藏，`data` / `session-management` 恒保留，顺序不变；
 *   ② **纯函数 `navGroupsOf`**：真实 `zh` / `en` 字典下的分组标题（第 4 组 = 数据 /
 *      Data，两份字典逐键一致），空分组整组不渲染；
 *   ③ **真实注册面**：`SECTION_DEFS` 里三行的注册**不动**（占槽与入口可见性解耦），
 *      且 `data` / `session-management` 两行确实在册；
 *   ④ 接线守卫：壳的 `useMemo` 用的就是这两个纯函数（不是另写一份内联判据），
 *      `PRIVACY_SECTION_IMPLEMENTED` 是显式常量、**不按构建渠道判断**。
 *
 * ⚠️ 本文件是源码级 + 纯函数级验证，不等于实机点过（本轮不启动实例）。
 *
 * @module tests/settings-shell-rows.spec
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { navGroupsOf, visibleSettingsRows } from '../src/client/SettingsShell.tsx'
import type { SettingsSectionRow } from '../src/client/shell-contract.ts'
import { SECTION_DEFS } from '../src/client/settings/SettingsSections.tsx'
import { en, zh, type SettingsKey } from '../src/client/settings-locales.ts'

const CLIENT = fileURLToPath(new URL('../src/client/', import.meta.url))
const read = (rel: string): string => readFileSync(join(CLIENT, rel), 'utf8')

/** 账本投影出的全部导航行（真实 `SECTION_DEFS` 的 id / order，label 取字典）。 */
const ALL_ROWS: readonly SettingsSectionRow[] = SECTION_DEFS.map(def => ({
  id: def.id,
  order: def.order,
  label: zh[def.label],
}))

/** 取某行的 id 列表（断言用）。 */
const ids = (rows: readonly SettingsSectionRow[]): string[] => rows.map(r => r.id)

describe('visibleSettingsRows —— account 入口', () => {
  it('★ 账户服务缺席 ⇒ account 整行过滤（不留一个点不进去的入口）', () => {
    const rows = visibleSettingsRows(ALL_ROWS, false, true)
    expect(ids(rows)).not.toContain('account')
  })

  it('账户服务在场 ⇒ account 行照旧出现（正式版不回归）', () => {
    const rows = visibleSettingsRows(ALL_ROWS, true, true)
    expect(ids(rows)).toContain('account')
  })

  it('账户过滤只认「服务是否在场」这一个参数，与插件中心能力互不耦合', () => {
    expect(ids(visibleSettingsRows(ALL_ROWS, false, false))).not.toContain('account')
    expect(ids(visibleSettingsRows(ALL_ROWS, true, false))).toContain('account')
  })
})

describe('visibleSettingsRows —— plugin-center 入口（既有能力，不回归）', () => {
  it('插件中心能力缺席 ⇒ plugin-center 整行过滤', () => {
    expect(ids(visibleSettingsRows(ALL_ROWS, true, false))).not.toContain('plugin-center')
  })

  it('插件中心能力在场 ⇒ plugin-center 行照旧出现', () => {
    expect(ids(visibleSettingsRows(ALL_ROWS, true, true))).toContain('plugin-center')
  })
})

describe('visibleSettingsRows —— privacy 入口（公开与正式都隐藏）', () => {
  it('★ privacy 在任何能力组合下都不出现（不按构建渠道判断）', () => {
    for (const account of [false, true]) {
      for (const pluginManager of [false, true]) {
        expect(ids(visibleSettingsRows(ALL_ROWS, account, pluginManager))).not.toContain('privacy')
      }
    }
  })

  it('隐私页的三项确实全 disabled + 未上线（隐藏它不是误伤可用功能）', () => {
    // 去掉注释后再断言：文档里提到环境变量名是合法的说明，判据只看**代码**。
    const code = read('settings/sections/SettingsPrivacySection.tsx')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '')
    // 三项的控件都是 disabled，且没有真源可写。
    expect(code).toContain('<Switch checked={false} onChange={noop} disabled />')
    expect(code).toContain('<GlassButton disabled>编辑</GlassButton>')
    expect(code).toContain('未上线')
    // 没有任何写路径（遥测真控制只在环境变量层）。
    expect(code).not.toMatch(/DSH_TELEMETRY|window\.corumDesktop|remote\.|\.mutate\(/)
  })
})

describe('visibleSettingsRows —— 数据与隐私组保留两行', () => {
  it('★ data（数据管理）与 session-management（会话管理）恒保留', () => {
    for (const account of [false, true]) {
      for (const pluginManager of [false, true]) {
        const rows = ids(visibleSettingsRows(ALL_ROWS, account, pluginManager))
        expect(rows).toContain('data')
        expect(rows).toContain('session-management')
      }
    }
  })

  it('无账户服务 + 无插件中心（公开独立版）⇒ 数据组只剩这两行', () => {
    const rows = visibleSettingsRows(ALL_ROWS, false, false)
    const dataGroup = navGroupsOf(rows, key => zh[key as SettingsKey])
      .find(g => g.title === zh['group.data'])
    expect(ids(dataGroup?.items ?? [])).toEqual(['data', 'session-management'])
  })

  it('过滤不改顺序、不改对象引用（只做减法）', () => {
    const rows = visibleSettingsRows(ALL_ROWS, true, true)
    expect(ids(rows)).toEqual(ids(ALL_ROWS).filter(id => id !== 'privacy'))
    for (const row of rows) expect(ALL_ROWS).toContain(row)
  })
})

describe('navGroupsOf —— 分组标题中英同步', () => {
  // 记忆两行由 @corum/corum-memory 插件自注册（不在 SECTION_DEFS 里），这里补上
  // 让分组投影覆盖全部 6 组（壳的实际运行态 = 壳自有 section + 插件自注册 section）。
  const rows = visibleSettingsRows(
    [
      ...ALL_ROWS,
      { id: 'memory-settings', order: 60, label: '记忆 · 全局设置' },
      { id: 'memory-agent', order: 61, label: '记忆 · 智能体记忆' },
    ],
    false,
    false,
  )

  it('★ 第 4 组标题 = 「数据」/「Data」（不再宣称「隐私」）', () => {
    const zhTitles = navGroupsOf(rows, key => zh[key as SettingsKey]).map(g => g.title)
    const enTitles = navGroupsOf(rows, key => en[key as SettingsKey]).map(g => g.title)
    expect(zhTitles).toContain('数据')
    expect(enTitles).toContain('Data')
    expect(zhTitles).not.toContain('数据与隐私')
    expect(enTitles).not.toContain('Data & Privacy')
    // 中英分组一一对应（顺序与个数都一致）。
    expect(zhTitles.length).toBe(enTitles.length)
  })

  it('分组标题跟随传入的字典（不是写死的中文）', () => {
    const zhGroups = navGroupsOf(rows, key => zh[key as SettingsKey])
    const enGroups = navGroupsOf(rows, key => en[key as SettingsKey])
    expect(zhGroups.map(g => g.title)).toEqual(['通用', '智能体', '记忆', '数据', '扩展', '高级'])
    expect(enGroups.map(g => g.title)).toEqual(['General', 'Agents', 'Memory', 'Data', 'Extensions', 'Advanced'])
  })

  it('空分组整组不渲染（没有内容的组名不出现）', () => {
    const only = navGroupsOf([{ id: 'data', order: 1, label: '数据管理' }], key => zh[key as SettingsKey])
    expect(only.map(g => g.title)).toEqual(['数据'])
  })

  it('zh / en 两份字典的 group.* 键集一致（en 是 satisfies Record<SettingsKey>）', () => {
    const zhGroupKeys = Object.keys(zh).filter(k => k.startsWith('group.'))
    const enGroupKeys = Object.keys(en).filter(k => k.startsWith('group.'))
    expect(enGroupKeys).toEqual(zhGroupKeys)
    for (const key of zhGroupKeys) expect(en[key as SettingsKey]).toBeTruthy()
  })
})

describe('接线守卫 —— 注册不动、壳只做减法', () => {
  it('SECTION_DEFS 仍注册 account / privacy / plugin-center 三行（占槽与可见性解耦）', () => {
    const registered = SECTION_DEFS.map(d => d.id)
    expect(registered).toContain('account')
    expect(registered).toContain('privacy')
    expect(registered).toContain('plugin-center')
    // 数据组两行确实在册（过滤不是靠「没注册」实现的）。
    expect(registered).toContain('data')
    expect(registered).toContain('session-management')
    // 三行的归属分组仍是 data（隐藏只发生在壳的导航投影里）。
    for (const id of ['account', 'privacy', 'data', 'session-management']) {
      expect(SECTION_DEFS.find(d => d.id === id)?.navGroup).toBe('data')
    }
  })

  it('壳的 useMemo 调用的就是 visibleSettingsRows（不是另写一份内联判据）', () => {
    const shell = read('SettingsShell.tsx')
    expect(shell).toMatch(/visibleSettingsRows\(allRows,\s*accountFace !== null,\s*pluginManagerAvailable\)/)
    expect(shell).toMatch(/\[\s*allRows,\s*accountFace,\s*pluginManagerAvailable\s*\]/)
    // 面板的分组投影也走纯函数。
    expect(shell).toContain('navGroupsOf(filteredRows, t)')
  })

  it('privacy 用显式常量、不硬编码构建渠道', () => {
    const shell = read('SettingsShell.tsx')
    expect(shell).toContain('const PRIVACY_SECTION_IMPLEMENTED = false')
    expect(shell).toContain('row.id === PRIVACY_SECTION_ID')
    // 不按渠道判断：壳里没有任何渠道判断的痕迹。
    expect(shell).not.toMatch(/import\.meta\.env|process\.env|isPublicBuild|publicBuild|channel/i)
    // 也不为此另造一个「隐私可用性服务」（那只会多一份恒 false 的状态）。
    expect(shell).not.toMatch(/privacyAvailability|usePrivacyAvailable/i)
  })

  it('无账户服务时「账户」页回跳仍不开设置面板（既有守卫不回归）', () => {
    expect(read('SettingsShell.tsx')).toMatch(/id === ACCOUNT_SECTION_ID && accountFace === null\)\s*return/)
  })
})
