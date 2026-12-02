/**
 * `@corum/corum-ui-account` — 宿主半**占位**。
 *
 * 账户的 host 逻辑（RPC 面 + token 落盘）在 `@corum/corum-account`（另一个包）。
 * 本包之所以仍有一个宿主半：corum 的插件行（`cordis.patch.yml` 的 `name: '@corum/…'`）
 * 会先按主入口 apply 一次宿主半、再按 `dsh.client` 装载浏览器半 —— 与
 * `@corum/corum-ui-model-ask` 的结构逐字相同（它的宿主半也是一个空 apply）。
 *
 * @module @corum/corum-ui-account
 */

/** Node 半：本包没有宿主逻辑（账户 host 面在 `@corum/corum-account`）。 */
export function apply(): void {
  /* 空的：见模块注释。 */
}