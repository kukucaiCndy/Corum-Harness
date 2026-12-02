import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * **「安装 / 卸载 / 更新」结果提示与实测时序一致性的文本守卫。**
 *
 * 事实源：`私有仓 Corum-Harness-Project 的 desktop/EVIDENCE/install-effect-wording.md`（2026-11-28 实测）。
 *
 * - 安装：RPC 返回 +5 ms 时 host/client 半都还没有该条目；约 **2.15–2.22 s** 后两者自动热生效
 *   （`fiberPhase:"active"` + client marker），**不需要重启**；唯一要重启的是静态启动表
 *   （`__DSH_BOOT__.entries` 78 → 79）。所以「已安装 X，重启后生效」对 host/client 半是**假话**。
 * - 卸载：`uninstall` 在 RPC 返回前就 `entry.update({disabled:true})` ⇒ 采样 +4 ms 时已
 *   `enabled:false`/`fiberPhase:null`（fiber 已拆），**不是「当前仍在运行」**；条目约 +2.18 s
 *   从 `pluginManager/list` 消失；只有静态启动表里那一行要重启才清。
 * - 更新：client 半 **≤113 ms** 就换成新产物，而 host 半的 fiber 在 5 s @30 ms 采样里
 *   **零状态变化**（没有重建 ⇒ 宿主仍是旧代码）⇒ 只有宿主侧要重启才换。
 *
 * 这是文本级的**回归网**：文案被改回被实测否证的说法时立刻变红。它不是渲染测试 ——
 * 本包的既有测试同样只在类型/源码层，不加载 React 组件。
 */

/** 本 spec 在 `packages/plugins/ui/<pkg>/tests/` 下 ⇒ `../../` = `packages/plugins/ui/`。 */
const SRC = new URL('../../', import.meta.url)

const files = {
  pluginsPage: 'corum-ide-integrations-ui/src/client/PluginsPage.tsx',
  marketPage: 'corum-ide-integrations-pages-ui/src/client/MarketPage.tsx',
  panel: 'corum-ide-plugin-manager-ui/src/client/PluginManagerPanel.tsx',
} as const

const read = (rel: string): string => readFileSync(new URL(rel, SRC), 'utf8')

/** 被实测**否证**的说法 + 它们**不允许**出现的文件。 */
const FALSIFIED: Array<{ name: string; re: RegExp; banned: Array<keyof typeof files> }> = [
  // 安装：host/client 半约 2.2 s 内就自动生效，说「重启后生效」会让用户以为现在没在工作。
  // （面板里**只允许**本地目录选择器那一处保留该说法，由下面最后一条用例单独守卫。）
  { name: '安装提示又说「重启后生效」', re: /已安装 \$\{[^}]+\}，重启后生效/, banned: ['pluginsPage', 'marketPage'] },
  // 更新：界面半实测 ≤113 ms 已换新。
  { name: '更新提示又说「重启后生效」', re: /已更新到 \$\{[^}]+\}，重启后生效/, banned: ['pluginsPage', 'marketPage'] },
  // 卸载：fiber 在 RPC 返回前就停了（+4 ms 采样已是 enabled:false / fiberPhase:null）。
  { name: '卸载提示仍称「当前仍在运行」', re: /重启后移除（当前仍在运行）/, banned: ['pluginsPage'] },
  { name: '卸载提示又说「重启后生效」', re: /已卸载 \$\{[^}]+\}，重启后生效/, banned: ['pluginsPage'] },
]

describe('安装/卸载/更新结果提示 ⇄ 实测时序', () => {
  for (const { name, re, banned } of FALSIFIED) {
    it(`源码里不再出现被实测否证的说法：${name}`, () => {
      const hit = banned.filter(key => re.test(read(files[key])))
      expect(hit).toEqual([])
    })
  }

  it('安装提示统一成一句，**不许再按 spec 形态分叉**', () => {
    // 2026-11-29：曾经 `file:` 走「（本地目录），重启后生效」这一支。两条路径的并列实测
    // （私有仓 Corum-Harness-Project 的 desktop/EVIDENCE/file-vs-registry-timing.md）证明它们**行为同构**：
    // host 半 ≈2.10s(file:) / ≈2.25s(registry) 变 active、client 半同时刻热生效、
    // 启动表两条都只在重启后 +1。所以那一支是假话，已删。
    const notice = read('corum-ide-plugin-manager-ui/src/client/install-notice.ts')
    // **只对代码断言**：文件头注释里会（也应该）提到历史口径「（本地目录）…重启后生效」来解释
    // 为什么删掉它。把注释剥掉，否则守卫会因为「解释性的历史说明」自己红（第一版就这么红的）。
    const noticeCode = notice
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
    expect(noticeCode).toContain('重启后出现在启动列表')
    // 反向守卫：代码里不许再出现「（本地目录）」或「重启后生效」这种分叉
    expect(noticeCode).not.toMatch(/（本地目录）/)
    expect(noticeCode).not.toMatch(/重启后生效/)
    // 面板的三个安装入口都必须调它，不许内联
    const panel = read(files.panel)
    expect(panel.match(/installSuccessNotice\(/g)?.length).toBeGreaterThanOrEqual(3)
    // 另外两个页面仍是内联（它们只装 registry 包）
    for (const rel of [files.pluginsPage, files.marketPage]) {
      expect(read(rel)).toContain('重启后出现在启动列表')
    }
  })

  it('卸载提示与 pendingRemoval 状态/提示同口径（已停用 + 从启动列表移除）', () => {
    const plugins = read(files.pluginsPage)
    expect(plugins).toContain('已卸载 ${shortName(entry.moduleName)}，已停用（重启后从启动列表移除）')
    // 5 处 = ① renderInstalledActions 的底行提示 + ② 市场详情「状态」行 + ③ 个人范围「状态」行
    //        + ④ 已装详情「状态」行 + ⑤ 已装详情底行提示（④⑤ 是「已装卡详情面接 pendingRemoval」补的，
    //        该面原先只抑制更新按钮、不显示待定态 ⇒ 卸载后仍给一颗可点的「卸载」）。
    // 上一轮这里曾与「当前仍在运行」自相矛盾；句数变化时**必须**同步这一条，不许放过。
    expect(plugins.match(/已卸载，已停用（重启后从启动列表移除）/g)?.length).toBe(5)
  })

  it('已装详情面接了 pendingRemoval（待移除时不给任何操作）', () => {
    const plugins = read(files.pluginsPage)
    // 详情面用一个旗标同时管三处：更新按钮抑制、状态行、底行操作区。
    expect(plugins).toContain('const pendingRemovalNow = pendingRemoval.has(entry.entryId)')
    expect(plugins).toContain('&& !pendingRemovalNow')
    // 待移除标记三处：renderInstalledActions 的底行 + 已装详情的状态行 + 已装详情的底行。
    expect(plugins.match(/data-pending-removal="true"/g)?.length).toBe(3)
  })

  it('面板里**不再内联**任何安装文案（三个入口全部走纯函数）', () => {
    const panel = read(files.panel)
    // 2026-11-29：原先三处各自内联；先抽出纯函数，最后一处（原生目录选择器分支）也收进来了。
    // 现在面板里**不该再出现**内联的安装成功文案 —— 出现即代表又漂移了。
    expect(panel.match(/已安装 \$\{[^}]+\}，重启后生效/g) ?? []).toEqual([])
    expect(panel.match(/已安装 \$\{[^}]+\}。重启后出现在启动列表。/g) ?? []).toEqual([])
    // 三个安装入口都调纯函数：市场卡 / 手填 spec / 原生目录选择器
    expect(panel.match(/installSuccessNotice\(/g)?.length).toBeGreaterThanOrEqual(3)
  })
})
