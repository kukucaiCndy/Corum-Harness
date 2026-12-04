/**
 * 集成中心页签的**真实 occupant** 判据（公开独立版降级）。
 *
 * ## 缺陷形态（改前）
 *
 * 子导航把五个页签写死（插件 · MCP 服务器 · 技能 · 扩展包 · 市场），而内容页由
 * 五个可选内容包的 occupant 提供。公开发行组合里只装本地三个内容包
 * （mcp / skills / extensions）⇒ 「插件」「市场」两个页签点开是**空白面板**
 * （不是错误提示，就是一片空）。用户口径：没内容的页签不该出现。
 *
 * ## 本文件钉住什么
 *
 *   ① 纯判据 `currentAvailableSections` 的三格：只有本地三包 / 正式五包齐 / 全无；
 *   ② 纯判据 `resolveIntegrationsSection`：选中项失效回落首项、全无给 undefined；
 *   ③ **真实组件路径**：渲染 `IntegrationsFrame`（`renderToStaticMarkup`），断言
 *      子导航只出可用页签、内容区渲染的是选中槽、全无时是空态说明而不是白屏。
 *
 * ⚠️ 本文件是源码级 + 组件静态渲染级验证，不等于实机点过（本轮不启动实例）。
 *
 * @module tests/integrations-availability.spec
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

import {
  IntegrationsFrame,
  currentAvailableSections,
  resolveIntegrationsSection,
  type IntegrationsOccupied,
  type IntegrationsSection,
  type IntegrationsSectionSlot,
} from '../src/client/IntegrationsFrame.tsx'

/** 全无 occupant（公开壳最坏情况：一个内容包都没装）。 */
const NONE: IntegrationsOccupied = { plugins: false, mcp: false, skills: false, extensions: false, market: false }
/** 正式发行组合：五个内容包全在。 */
const ALL: IntegrationsOccupied = { plugins: true, mcp: true, skills: true, extensions: true, market: true }
/** 公开独立版：只有本地三个内容包。 */
const LOCAL_THREE: IntegrationsOccupied = { plugins: false, mcp: true, skills: true, extensions: true, market: false }

describe('currentAvailableSections —— 页签集合 = 真实 occupant', () => {
  it('只装本地三个内容包 ⇒ 三页签，且保持原顺序（mcp → skills → extensions）', () => {
    expect(currentAvailableSections(LOCAL_THREE)).toEqual(['mcp', 'skills', 'extensions'])
  })

  it('正式五包齐 ⇒ 五页签，顺序不变（插件 · MCP · 技能 · 扩展包 · 市场）', () => {
    expect(currentAvailableSections(ALL)).toEqual(['plugins', 'mcp', 'skills', 'extensions', 'market'])
  })

  it('一个 occupant 都没有 ⇒ 空数组（调用方渲染空态，不是白屏）', () => {
    expect(currentAvailableSections(NONE)).toEqual([])
  })

  it('单个 occupant ⇒ 单页签（增删 occupant 即时反映，不做「至少 N 个」的假设）', () => {
    expect(currentAvailableSections({ ...NONE, market: true })).toEqual(['market'])
  })
})

describe('resolveIntegrationsSection —— 选中项失效时回落首项', () => {
  it('选中项仍可用 ⇒ 用它', () => {
    expect(resolveIntegrationsSection('skills', ['mcp', 'skills', 'extensions'])).toBe('skills')
  })

  it('选中项已被卸载/未装 ⇒ 回落第一个可用项（不是空白面板）', () => {
    // 典型现场：默认选中 'plugins'，而公开发行没有 plugins occupant。
    expect(resolveIntegrationsSection('plugins', ['mcp', 'skills', 'extensions'])).toBe('mcp')
    // 用着市场页时 occupant 被停用。
    expect(resolveIntegrationsSection('market', ['plugins', 'mcp'])).toBe('plugins')
  })

  it('一个都不可用 ⇒ undefined（由组件渲染空态）', () => {
    expect(resolveIntegrationsSection('plugins', [])).toBeUndefined()
  })
})

describe('IntegrationsFrame —— 子导航只列可用页签（真实 props 路径）', () => {
  /**
   * 渲染面板并收集「内容区渲染了哪个槽」。
   * @param section - 调用方持有的选中项。
   * @param available - 可用页签集合。
   * @returns 静态 HTML + renderSlot 的调用记录。
   */
  function render(section: IntegrationsSection, available: readonly IntegrationsSection[]) {
    const rendered: IntegrationsSectionSlot[] = []
    const html = renderToStaticMarkup(
      <IntegrationsFrame
        section={section}
        availableSections={available}
        onSelectSection={() => {}}
        onClose={() => {}}
        renderSlot={(key) => {
          rendered.push(key)
          return <span data-content-slot={key} />
        }}
      />,
    )
    return { html, rendered }
  }

  it('公开发行组合：只有「MCP 服务器 / 技能 / 扩展包」三个页签，内容区渲染 mcp 槽', () => {
    const { html, rendered } = render('plugins', currentAvailableSections(LOCAL_THREE))

    expect(html).toContain('MCP 服务器')
    expect(html).toContain('技能')
    expect(html).toContain('扩展包')
    // 空槽页签不出现（这是本轮的核心判据）。
    expect(html).not.toContain('>插件<')
    expect(html).not.toContain('>市场<')
    // 选中项 'plugins' 不可用 ⇒ 内容区渲染第一个可用项（mcp），不是空面板。
    expect(rendered).toEqual(['corum.integrations.mcp'])
    expect(html).toContain('data-content-slot="corum.integrations.mcp"')
  })

  it('正式五包齐：五个页签原顺序，内容区渲染选中的 plugins 槽', () => {
    const { html, rendered } = render('plugins', currentAvailableSections(ALL))

    for (const label of ['插件', 'MCP 服务器', '技能', '扩展包', '市场']) expect(html).toContain(label)
    expect(rendered).toEqual(['corum.integrations.plugins'])
    // 顺序：插件在 MCP 之前（原设计稿顺序不因可用性判定而变）。
    expect(html.indexOf('插件')).toBeLessThan(html.indexOf('MCP 服务器'))
  })

  it('点中的页签是可用项 ⇒ 内容区跟随（不由可用性判定改写用户选择）', () => {
    const { rendered } = render('skills', currentAvailableSections(LOCAL_THREE))
    expect(rendered).toEqual(['corum.integrations.skills'])
  })

  it('一个 occupant 都没有 ⇒ 空态说明，不渲染任何内容槽（不白屏）', () => {
    const onSelect = vi.fn()
    const rendered: IntegrationsSectionSlot[] = []
    const html = renderToStaticMarkup(
      <IntegrationsFrame
        section="plugins"
        availableSections={[]}
        onSelectSection={onSelect}
        onClose={() => {}}
        renderSlot={(key) => {
          rendered.push(key)
          return <span data-content-slot={key} />
        }}
      />,
    )

    expect(rendered).toEqual([])
    expect(html).toContain('当前构建没有安装集成内容')
    // 子导航没有任何项（不显示点开是空白的页签）。
    expect(html).not.toContain('aria-pressed')
  })
})

describe('接线守卫 —— 页签集合来自真实槽占用，不是写死的五项', () => {
  const CLIENT = fileURLToPath(new URL('../src/client/', import.meta.url))
  const read = (rel: string): string => readFileSync(join(CLIENT, rel), 'utf8')

  it('index.tsx 的 hooks.integrationsOccupied 读五个槽的真实占用', () => {
    const text = read('index.tsx')
    expect(text).toContain('integrationsOccupied:')
    // 五个槽逐个判占用（entriesOfSlot 长度 > 0），并且五个都订上变更。
    expect(text).toContain('entriesOfSlot(INTEGRATIONS_SECTION_SLOTS.plugins)')
    expect(text).toContain('entriesOfSlot(INTEGRATIONS_SECTION_SLOTS.market)')
    expect(text).toContain('ctx.slots.getVersion(INTEGRATIONS_SECTION_SLOTS[key])')
  })

  it('AppFrame 把可用页签集合下发给面板（不再让 frame 自己写死五项）', () => {
    const text = read('AppFrame.tsx')
    expect(text).toContain('currentAvailableSections(integrationsOccupied)')
    expect(text).toContain('availableSections={availableIntegrationSections}')
  })
})
