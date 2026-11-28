import { describe, expect, it } from 'vitest'

import { installSuccessNotice } from '../src/client/install-notice.ts'

/**
 * 安装结果文案（**只有一句，不分 spec 形态**）。
 *
 * 历史：曾按 spec 分叉 —— registry 包说「重启后出现在启动列表」、`file:` 本地目录说
 * 「（本地目录），重启后生效」。**那个分叉已被两条路径的并列实测推翻**
 * （`docs/user-management/desktop/EVIDENCE/file-vs-registry-timing.md`）：
 * host 半 ≈2.10s(file:) / ≈2.25s(registry) 变 active，client 半同时刻热生效，
 * `__DSH_BOOT__.entries` 两条都只在重启后 +1 ⇒ 行为同构。
 *
 * 这组测试的作用是**守住「不许再按形态分叉」**：一旦有人重新加回「（本地目录）…重启后生效」，
 * 下面的反向断言立刻红。
 */
describe('installSuccessNotice', () => {
  it('registry 包：统一文案', () => {
    expect(installSuccessNotice('@corum-examples/hello-plugin')).toBe(
      '已安装 @corum-examples/hello-plugin。重启后出现在启动列表。',
    )
  })

  it('file: 本地目录：**与 registry 完全相同的句式**（不再有「（本地目录）」分支）', () => {
    expect(installSuccessNotice('file:/Users/me/dev/my-plugin')).toBe(
      '已安装 file:/Users/me/dev/my-plugin。重启后出现在启动列表。',
    )
  })

  it('反向守卫：任何形态都不许出现「重启后生效」或「（本地目录）」', () => {
    for (const spec of ['foo', '@scope/pkg', 'file:/tmp/x', 'https://e.com/x.tgz', 'github:me/repo']) {
      const text = installSuccessNotice(spec)
      expect(text).not.toMatch(/重启后生效/)
      expect(text).not.toMatch(/（本地目录）/)
      // 「重启后出现在启动列表」是唯一允许的重启说法 —— 它说的是**启动表**，不是「生效」
      expect(text).toMatch(/重启后出现在启动列表/)
    }
  })

  it('前后空白会被去掉（输入框里常带空格，否则显示成「已安装   foo」）', () => {
    expect(installSuccessNotice('  foo  ')).toBe('已安装 foo。重启后出现在启动列表。')
  })

  it('大小写不影响：FILE: 也走同一句（不再需要形态判定，所以不存在「判错分支」）', () => {
    expect(installSuccessNotice('FILE:/tmp/x')).toBe('已安装 FILE:/tmp/x。重启后出现在启动列表。')
  })
})
