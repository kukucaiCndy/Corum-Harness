/**
 * @corum/corum-web-search build: host library + browser client bundle.
 *
 * 形态与 corum-ollama / corum-memory 一致：
 *   - host 半（lib/index.js）：聚合 provider + cordis 服务 corumWebSearch，官方
 *     包（dsh-web / dsh-web-search-deepseek / dsh-settings / dsh-credentials /
 *     dsh-launch-environment）保持 external——它们在桌面闭包里由 dsh-base 提供。
 *   - client 半（lib/client.js）：注册「设置 → 扩展 → 联网搜索」section。
 *
 * ⚠️ 构建是**三步**（红线 6）：`tsc -b && tsdown && corum-inline-css`。
 * 本包自己没有任何 `*.module.css`，client 半也**不再**值 import
 * `@corum/corum-ui-base/client`（「联网搜索」面板只显示支持的服务后，那条凭据引用
 * 规则在本包已无消费方）⇒ tsdown 抽不出 `lib/style.css`，inline-css 这一步现在是
 * **空操作**（退出 0、不动产物）。第三步仍保留在 build 脚本里：哪天 client 半重新
 * 值 import 一个带 CSS 的入口，它就是样式唯一的生效通道。
 */
import { definePluginBundle } from '@corum/plugin-build'

export default definePluginBundle({
  id: '@corum/corum-web-search',
  host: {
    external: ['@deepseek-ai/cordis', '@deepseek-ai/schemastery', '@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-credentials', '@deepseek-ai/dsh-launch-environment', '@deepseek-ai/dsh-settings', '@deepseek-ai/dsh-typert-protocol', '@deepseek-ai/dsh-web', '@deepseek-ai/dsh-web-search-deepseek'],
  },
  client: {
    entry: 'src/client/index.tsx',
    extraExternals: ['@deepseek-ai/dsh-client-ui-primitives', '@deepseek-ai/dsh-client-store', '@deepseek-ai/dsh-client-connection'],
  },
})
