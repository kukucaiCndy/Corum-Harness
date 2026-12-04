/**
 * **VF‑2④：`pluginManager.search()` 的 `installed` 覆盖回归（桌面 host 半）。**
 *
 * ## 这一条挡的是什么
 *
 * 契约 `searchResultSchema.installed` 在**服务端恒为 `false`**（云端不知道本机装了什么），
 * 「本机装没装」的唯一真相来自 `loader().entries()` —— `search()` 在把 wire 行投成
 * `PluginSearchResult[]` 时用 `installed.has(row.name)` 覆盖它（desktop-wiring G‑9 / DT‑8）。
 *
 * 这段覆盖逻辑在换源重构里被搬过一次（原 `:492-502` 三行 → 现在的 `search()` 体内），
 * 而它**没有任何功能测试**覆盖：一旦某次重构把它删掉或挪到 `for` 循环之后，检索结果会
 * 全部显示「未安装」，功能测试仍然全绿（UI 只是把已装的包装成灰色而已）。所以这里把
 * **结构**钉成机器判据。
 *
 * ## 为什么是源码结构断言，而不是起一个真 Loader
 *
 * `search()` 的依赖面是「`this.loader()`（cordis Loader 活树）+ 一次 `fetch`」，
 * 真起这两样等于在单测里装一个 host；而这里真正会写错的只是**三件事**：
 *   ① `installed` 集合从 `loader().entries()` 建（而不是别的来源）；
 *   ② 建集合发生在遍历 wire 行**之前**（否则 `installed.has()` 恒 false）；
 *   ③ 逐行落值用的是 `installed.has(row.name)`（而不是服务端给的 `row.installed`）。
 * 三条都是「源码里必须存在且顺序正确」的判据 —— 与 `plugin-manager-sec9.test.mjs` 同一纪律。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const SOURCE = new URL('../src/host/plugin-manager.ts', import.meta.url)

/**
 * 取出 `search()` 的方法体。
 *
 * 起点 = `@Remote('search')` 装饰器（方法体定义在它之后），终点 = 下一个方法
 * （`private hasUi(`）的文档注释之前。用「下一个方法」而不是行号：行号会随改动漂移，
 * 而「search() 之后紧跟 hasUi()」是这一段的结构事实。
 */
function searchBody() {
  const src = readFileSync(SOURCE, 'utf8')
  const start = src.indexOf("@Remote('search')")
  assert.ok(start >= 0, 'plugin-manager.ts 里找不到 @Remote(\'search\') —— 方法被改名/删掉了？')
  const end = src.indexOf('private hasUi(', start)
  assert.ok(end > start, 'search() 之后找不到 hasUi() —— 方法体边界变了，请更新本测试的取样面')
  return src.slice(start, end)
}

test('VF-2④①：search() 体从 loader().entries() 建 installed 集合（本机真相的唯一来源）', () => {
  const body = searchBody()
  assert.match(
    body,
    /for \(const entry of this\.loader\(\)\.entries\(\)\) installed\.add\(entry\.options\.name\)/,
    'installed 集合必须由 loader().entries() 的 entry.options.name 填充',
  )
  assert.match(body, /const installed = new Set<string>\(\)/, 'installed 必须声明成一个 Set<string>')
})

test('VF-2④②：建集合在遍历 wire 行之前（否则 installed.has() 恒 false）', () => {
  const body = searchBody()
  const buildAt = body.indexOf('this.loader().entries()')
  const loopAt = body.indexOf('for (const row of body.results')
  assert.ok(buildAt >= 0, '找不到 loader().entries() 的注入点')
  assert.ok(loopAt >= 0, '找不到遍历 body.results 的循环')
  assert.ok(
    buildAt < loopAt,
    `installed 集合必须在遍历 wire 行之前建好（现在 entries=${buildAt}，循环=${loopAt}）`,
  )
})

test('VF-2④③：逐行落值是 installed.has(row.name)，不是服务端给的 row.installed', () => {
  const body = searchBody()
  assert.match(body, /installed: installed\.has\(row\.name\)/, '落值必须是 installed.has(row.name)')
  // 服务端字段一律不信：host 只读格式字段（name/version 等），绝不把 row.installed 透出去。
  assert.ok(
    !/installed: row\.installed/.test(body),
    '不许把服务端的 row.installed 直接透出（服务端恒 false，会吃掉本机已装状态）',
  )
})

test('VF-2④④：`installed` 仍是 RPC 出参的必填 boolean（契约口径，不是 optional）', () => {
  const src = readFileSync(SOURCE, 'utf8')
  const iface = src.slice(src.indexOf('export interface PluginSearchResult {'))
  const field = /readonly installed: boolean/.exec(iface)
  assert.ok(field, 'PluginSearchResult.installed 必须是必填 boolean（契约 searchResultSchema 同口径）')
})
