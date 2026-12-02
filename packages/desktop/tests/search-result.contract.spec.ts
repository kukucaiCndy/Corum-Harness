import { describe, expectTypeOf, it } from 'vitest'

import type {
  MarketSearchResponse as ContractMarketSearchResponse,
  SearchResult as ContractSearchResult,
} from '@corum/corum-cloud-contract'

import type { MarketSearchResponse, PluginSearchResult } from '../src/host/plugin-manager.ts'

/**
 * **VF‑2②：桌面 host 侧的两份市场形状与契约 `searchResultSchema` / `searchResponseSchema` 的判据。**
 *
 * 三组断言，各有明确的分工：
 *
 *  ① {@link PluginSearchResult} ⇄ 契约 `SearchResult` —— **双向两条 `toExtend`**。
 *     它是 `pluginManager.search` 的 RPC 出参，也是三处 UI interface 的同源兄弟（X‑3）：
 *     哪一边多一个字段、少一个字段、改一个字段类型，这两条就有一条红。
 *  ② 契约 `MarketSearchResponse` → {@link MarketSearchResponse} —— **单向**（`toExtend`）。
 *     后者描述的是 **wire 上不可信的 JSON**（每个字段 `?:` + `search()` 里逐个 `typeof` 守卫），
 *     服务端产物必须能被这套守卫吃下；反过来不成立也**不该**成立（少了必填性），
 *     所以这里不写反向 —— 硬写一条假绿只会掩盖这条 interface 的真实职责。
 *  ③ 两者的**行字段键集**相等（`toEqualTypeOf`，键集比较天生双向）：
 *     `SearchResult` 的 12 个键里只有 `installed` 不在本机解析面上（服务端恒 false，
 *     host 按 `loader().entries()` 覆盖，见 VF‑2④ 的 `plugin-manager-contract.test.mjs`），
 *     于是期望值写成 `Exclude<keyof 契约行, 'installed'>`。**多一个键或少一个键都红**
 *     （VF‑2③ 的演练就靠这条 + ① 一起变红）。
 *
 * 断言是**编译期**的：`pnpm --filter corum-desktop run typecheck`（`tsc -p tsconfig.spec.json`）
 * 红才算红；运行期 `expectTypeOf` 是不做事的空壳（本文件不被 `node --test tests/*.test.mjs` 收）。
 */
describe('VF‑2② · 桌面市场形状 ⇄ 契约', () => {
  it('① PluginSearchResult 与契约 SearchResult 双向可赋值', () => {
    expectTypeOf<ContractSearchResult>().toExtend<PluginSearchResult>()
    expectTypeOf<PluginSearchResult>().toExtend<ContractSearchResult>()
  })

  it('② 契约 M‑e 响应可喂给本机 wire 解析面（不可信 JSON 的宽松形状）', () => {
    expectTypeOf<ContractMarketSearchResponse>().toExtend<MarketSearchResponse>()
  })

  it('③ 行字段键集一致（只豁免 installed —— 本机覆盖字段）', () => {
    type LocalRow = NonNullable<MarketSearchResponse['results']>[number]
    type ContractRow = ContractMarketSearchResponse['results'][number]
    expectTypeOf<keyof LocalRow>().toEqualTypeOf<Exclude<keyof ContractRow, 'installed'>>()
  })
})
