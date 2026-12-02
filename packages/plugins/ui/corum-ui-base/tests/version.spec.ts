import { describe, expect, it } from 'vitest'

import { compareSemver, isNewerVersion } from '../src/client/version.ts'

/**
 * `compareSemver` 的判据网。
 *
 * 三条纪律都各有一条断言，因为它们在 UI 上的后果不同：
 *  · **数值比**（不是字典序）—— 比错会漏掉真实更新（「1.9.0 → 1.10.0」不出现按钮）；
 *  · **缺段按 0** —— 已装条目常写 `1.1`，市场写 `1.1.0`，比错会给出假更新；
 *  · **prerelease 更低 / 解析失败恒 0** —— 比错会给出错误的更新动作（宁可不给按钮）。
 */
describe('compareSemver · 版本号次序（无依赖纯函数）', () => {
  it('相等：同一串、前导 v、缺段补 0、build metadata 忽略', () => {
    expect(compareSemver('1.0.1', '1.0.1')).toBe(0)
    expect(compareSemver('v1.0.1', '1.0.1')).toBe(0)
    expect(compareSemver('1.2', '1.2.0')).toBe(0)
    expect(compareSemver('1.2.0', '1.2')).toBe(0)
    expect(compareSemver('1.0.1+build.7', '1.0.1')).toBe(0)
    expect(compareSemver(' 1.0.1 ', '1.0.1')).toBe(0)
  })

  it('主/次/补丁段逐段按数值比较（不是字符串字典序）', () => {
    expect(compareSemver('1.0.0', '1.0.1')).toBe(-1)
    expect(compareSemver('1.0.1', '1.0.0')).toBe(1)
    expect(compareSemver('2.0.0', '1.99.99')).toBe(1)
    // 字典序陷阱：'1.10.0' < '1.9.0' 是错的。
    expect(compareSemver('1.9.0', '1.10.0')).toBe(-1)
    expect(compareSemver('1.10.0', '1.9.0')).toBe(1)
  })

  it('多一位少一位（缺段按 0）：1.0 < 1.0.0.1，1.0.0.1 > 1.0', () => {
    expect(compareSemver('1.0', '1.0.0.1')).toBe(-1)
    expect(compareSemver('1.0.0.1', '1.0')).toBe(1)
    expect(compareSemver('1.0.0', '1.0.0.0')).toBe(0)
  })

  it('prerelease 后缀一律更低（核心段相同时）', () => {
    expect(compareSemver('1.0.1-beta', '1.0.1')).toBe(-1)
    expect(compareSemver('1.0.1', '1.0.1-beta')).toBe(1)
    expect(compareSemver('1.0.1-rc.1', '1.0.1-rc.2')).toBe(0) // 两侧都带后缀 ⇒ 不比
  })

  it('核心段更高时，prerelease 不压过数值次序（1.0.1-beta > 1.0.0）', () => {
    expect(compareSemver('1.0.1-beta', '1.0.0')).toBe(1)
    expect(compareSemver('1.0.0', '1.0.1-beta')).toBe(-1)
  })

  it('解析失败一律返回 0（不比，不抛错）', () => {
    expect(compareSemver('', '1.0.0')).toBe(0)
    expect(compareSemver('1.0.0', '')).toBe(0)
    expect(compareSemver('latest', '1.0.0')).toBe(0)
    expect(compareSemver('1.0.x', '1.0.0')).toBe(0)
    expect(compareSemver('1..0', '1.0.0')).toBe(0)
    expect(compareSemver('-beta', '1.0.0')).toBe(0)
    expect(compareSemver('1.0.0', 'undefined')).toBe(0)
  })
})

describe('isNewerVersion · 更新按钮的唯一判据', () => {
  it('latest 更高 ⇒ true', () => {
    expect(isNewerVersion('1.0.1', '1.0.0')).toBe(true)
    expect(isNewerVersion('v1.0.1', '1.0.0')).toBe(true)
  })

  it('相等 / 更低 / prerelease ⇒ false（不给出「降级」按钮）', () => {
    expect(isNewerVersion('1.0.0', '1.0.0')).toBe(false)
    expect(isNewerVersion('0.9.0', '1.0.0')).toBe(false)
    expect(isNewerVersion('1.0.1-beta', '1.0.1')).toBe(false)
  })

  it('任一侧缺失或空串 ⇒ false（已装条目可能不带 version）', () => {
    expect(isNewerVersion(undefined, '1.0.0')).toBe(false)
    expect(isNewerVersion('1.0.1', undefined)).toBe(false)
    expect(isNewerVersion('', '1.0.0')).toBe(false)
    expect(isNewerVersion('1.0.1', '  ')).toBe(false)
  })

  it('解析失败 ⇒ false（宁可不出按钮，也不给错误的更新动作）', () => {
    expect(isNewerVersion('next', '1.0.0')).toBe(false)
    expect(isNewerVersion('1.0.1', 'latest')).toBe(false)
  })
})
