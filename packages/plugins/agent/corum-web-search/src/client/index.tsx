/**
 * @corum/corum-web-search client half —— 在「设置 → 扩展」注册「联网搜索」section。
 *
 * ## 为什么在这里（而不是原来的位置）
 *
 * 官方 `web-search-deepseek` provider 的配置卡原先注册进 `settings.plugin.item`，
 * 而那个子槽的**唯一渲染者**（官方/fork 的 ExtensionsSection）已于 2026-10-03 随
 * 「插件管理」设置分区整块移除（`corum-ide-ui/src/client/settings/SettingsSections.tsx`
 * 142/152-159）⇒ web 搜索卡在 UI 上**完全不可达**。所以这一步不是「搬位置」，是
 * 「第一次让它可用」：本 section 自带导航入口，落在「扩展」组（`navGroup` 查不到
 * 就缺省 `'extensions'`，`SettingsSections.tsx:162-186`）。
 *
 * order 193：扩展组现有序次 = 插件管理 145（已移除）→ AI 润色 165 → Ollama 195 →
 * 本地文生图 197；193 落在「AI 润色」与「Ollama」之间。
 *
 * ## 本半只做「选服务」
 *
 * 用户口径：面板只显示支持的服务，供应商自己的凭据 / 端点 / 配额配置一律不在这里
 * 编辑。因此本半**不订阅** settings 面（`ctx.configForms`）与凭据域
 * （`ctx.remote.credentials` + `credentials/reference-updated`）——面板里已经没有
 * 任何控件消费它们，订阅留着就是「订阅一个不渲染的 controller」的死写。本半的
 * 全部数据来源只有 host RPC `corumWebSearch/*`（读列表、切换激活项）。
 *
 * 官方 `web-search-deepseek` namespace 的**读取**仍在 host 半（`deepseek-sub-provider.ts`），
 * 本半不碰它。
 *
 * @module @corum/corum-web-search/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only：拉入 slots 服务与 settings.section 槽契约的 Context 合并。
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { WebSearchSection } from './WebSearchSection.tsx'
import type { WebSearchCall } from './WebSearchSection.tsx'

/** host RPC 调用（形态同 corum-ollama/corum-memory：`/api/<service>/<method>`）。 */
function makeCall(connection: ConnectionHandle): WebSearchCall {
  return async function call<T, A extends object = Record<string, unknown>>(
    method: string,
    args?: A,
  ): Promise<T> {
    const result = await connection.rpc.call('/api', `corumWebSearch/${method}`, { args: args ?? {} })
    if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
    return result.value as T
  }
}

/** Required services (cordis fiber inject). */
export const inject = ['slots', 'connection']

/**
 * 注册「联网搜索」settings section。
 * @param ctx - 浏览器插件上下文。
 */
export function apply(ctx: ClientContext): void {
  let slots: ClientContext['slots'] | undefined
  try {
    slots = ctx.slots
  } catch {
    return
  }
  const connection = ctx.get('connection') as ConnectionHandle
  const call = makeCall(connection)

  slots.inject('settings.section', () => slots.register({
    name: 'settings.section',
    id: 'web-search',
    order: 193,
    label: '联网搜索',
  }, () => <WebSearchSection call={call} />))
}
