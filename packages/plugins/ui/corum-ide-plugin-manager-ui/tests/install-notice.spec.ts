import { describe, expect, it } from 'vitest'

import { installSuccessNotice, isFileSpec } from '../src/client/install-notice.ts'

/**
 * 安装结果文案的分叉判据。
 *
 * 背景：registry 包装完约 2.2 s 内自动热生效（只有静态启动表要重启），而 `file:` 本地目录
 * 只建符号链接、不碰 loader ⇒ 必须重启。**两种情况给同一句话就是对其中一种撒谎**。
 * 这段逻辑原先内联在组件 hook 里、该包又零测试，于是抽成纯函数钉住。
 */
describe('isFileSpec', () => {
  it('file: 开头的 spec 判为本地目录', () => {
    expect(isFileSpec('file:/Users/me/dev/my-plugin')).toBe(true)
    expect(isFileSpec('file:./packages/x')).toBe(true)
  })

  it('registry 包名 / tarball / git 都不是本地目录', () => {
    expect(isFileSpec('@corum-examples/hello-plugin')).toBe(false)
    expect(isFileSpec('https://example.com/x.tgz')).toBe(false)
    expect(isFileSpec('github:me/repo')).toBe(false)
  })

  it('大小写敏感（pnpm 只认小写 file:；大写是用户输入错误，不该被当成合法本地目录承诺）', () => {
    expect(isFileSpec('FILE:/Users/me/dev/x')).toBe(false)
  })

  it('前后空白不影响判断（输入框里常带空格）', () => {
    expect(isFileSpec('  file:/tmp/demo  ')).toBe(true)
  })
})

describe('installSuccessNotice', () => {
  it('registry 包：说「重启后出现在启动列表」，不说「重启后生效」', () => {
    const text = installSuccessNotice('@corum-examples/hello-plugin')
    expect(text).toBe('已安装 @corum-examples/hello-plugin。重启后出现在启动列表。')
    // 反向守卫：这两个字不能出现在 registry 包的文案里 —— 实测它 ~2.2s 就生效了，
    // 说「重启后生效」是误导（2026-11-28 定论实验，install-effect-timing.md）。
    expect(text).not.toMatch(/重启后生效/)
  })

  it('file: 本地目录：明确说「重启后生效」（确实只建了符号链接）', () => {
    const text = installSuccessNotice('file:/Users/me/dev/my-plugin')
    expect(text).toBe('已安装 file:/Users/me/dev/my-plugin（本地目录），重启后生效')
  })

  it('两种情况的文案必须不同（同句 = 对其中一种撒谎）', () => {
    expect(installSuccessNotice('foo')).not.toBe(installSuccessNotice('file:/x'))
  })

  it('spec 带前后空白时文案里用去空白后的值（否则会显示成「已安装   foo」）', () => {
    expect(installSuccessNotice('  foo  ')).toBe('已安装 foo。重启后出现在启动列表。')
  })
})
