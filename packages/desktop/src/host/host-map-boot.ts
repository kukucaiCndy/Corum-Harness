/**
 * `CORUM_HOST_MAP` 的**求值时机**钉子：本模块被 `host/bridge.ts` 的**第一个**
 * import 引入，因此在 ESM 的静态求值顺序里，它是 host 子进程最早执行的业务代码
 * （早于 `node:readline` 之外的任何模块，尤其是 `boot.ts` → `@deepseek-ai/dsh-app-boot`
 * → undici 这一串）。
 *
 * 为什么必须这么早（而不是在 `main()` 里调用）：有些库在**模块求值期**就
 * 捕获 `dns.lookup`（`const { lookup } = require('dns')` 或自建 Agent），之后再改
 * 模块导出就晚了 —— 表现为「改了但请求还是打到真域名」。上一轮用
 * `NODE_OPTIONS=--require` 预载补丁能生效，正是因为它更早；这里用同等的「最早」
 * 位置复刻那条路径，而不需要预载。
 *
 * @module corum-desktop/host/host-map-boot
 */

import { installHostMapFromEnv, type HostMapInstall } from './host-map.ts'

/**
 * 本次启动的解析覆盖安装结果（进程级一次，启动后只读）。
 * 启动早期就把 stderr 那行告警写掉；`ctx.logger.warn` 由 bridge 在本模块之外补一次。
 */
export const HOST_MAP: HostMapInstall = installHostMapFromEnv()
