import { describe, expectTypeOf, it } from 'vitest'

import type { SearchResult as ContractSearchResult } from '@corum/corum-cloud-contract'

import type { SearchResult } from '../src/client/PluginsPage.tsx'

/**
 * **VF‑2②：本页的 `SearchResult` 与契约 `searchResultSchema` 的双向可赋值判据（X‑3 收口）。**
 *
 * 为什么是**双向两条**：单向只证「一边能喂给另一边」，于是「契约加了字段、UI 没跟上」和
 * 「UI 多了一个契约没有的字段」这两种静默失真各漏一半。两条 `toExtend` 都成立 ⇔ 两个类型
 * 结构互assignable ⇔ 字段名与字段类型逐一同源。
 *
 * 断言是**编译期**的：`pnpm typecheck`（`tsc -p tsconfig.spec.json`）红才算红，`vitest run`
 * 只是让这条判据也出现在测试报告里（运行期 `expectTypeOf` 是不做事的空壳）。
 *
 * 反例（VF‑2③ 的演练）：往 `searchResultSchema` 加一个**必填**字段 ⇒ 契约类型多一个必填键 ⇒
 * `SearchResult → ContractSearchResult` 这条立即红；回滚即绿。
 *
 * 注：本文件只 `import type` ⇒ 运行期不加载 `PluginsPage.tsx`（React/CSS 不进测试面）。
 */
describe('VF‑2② · SearchResult ⇄ 契约 searchResultSchema', () => {
  it('双向可赋值：契约 → 本页，本页 → 契约（两条都成立才算同源）', () => {
    expectTypeOf<ContractSearchResult>().toExtend<SearchResult>()
    expectTypeOf<SearchResult>().toExtend<ContractSearchResult>()
  })
})
