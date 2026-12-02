/**
 * @corum/corum-ui-account build：**纯客户端半**（本包没有 host 逻辑，`src/index.ts`
 * 只是一个空 apply 的宿主半占位）。
 *
 * 闭包形态与 corum-ui-model-ask / corum-ui-navigation 逐字同款：产物是
 * `window.__ModuleLoader__.load({id, factory})` 的 closure-factory，externals 只从
 * loader 的 module table 解析。
 *
 * `extraExternals` 刻意留空：本包**零运行时第三方依赖**（快照源是自己写的 20 行
 * observable，不 import `@deepseek-ai/dsh-client-store`）。理由：module table 的种子集
 * 是官方硬编码的，能少一个 external 就少一条「装不上且报错指向别处」的可能；这条
 * 服务只需要 getSnapshot/subscribe 两个方法，不值得为它引一个外部包。
 */
import { definePluginBundle } from '@corum/plugin-build'

export default definePluginBundle({
  id: '@corum/corum-ui-account',
  client: {
    entry: 'src/client/index.ts',
    pinConditionNames: true,
  },
})