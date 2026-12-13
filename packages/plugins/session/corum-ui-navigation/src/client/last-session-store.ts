/**
 * 「上次选中的会话」持久化 —— **渲染层侧**（纯模块，不 import cordis，便于单测）。
 *
 * ## 为什么不能直接用 localStorage（2026-12-11 实测）
 *
 * 渲染层从 host 的 webserver 加载，而 webserver 绑**临时端口**（`cordis.patch.yml`
 * 的 `port: 0`）。同源判定含端口 ⇒ **每次 host 重启都是全新 origin**，
 * `localStorage` 天然为空。实测：端口 49294 写入的键，端口 49560 读回来是 `null`。
 *
 * 所以存取走主进程 IPC（落 home），本模块只负责**把 IPC 面窄化成能力接口**
 * （红线 3：不耦合实现包）。
 *
 * @module corum-ui-navigation/client/last-session-store
 */

/** 主进程 IPC 的窄化面（`window.corumDesktop` 的子集）。 */
export interface LastSessionBridge {
  getLastSession?: () => Promise<{ sessionId: string; at: number } | null>
  /** 空串 = 清掉记录（对应 clearSelection）。 */
  setLastSession?: (sessionId: string) => Promise<void>
}

/** 取桥；缺席（非桌面壳 / 老 preload）返回 `undefined`。 */
export function lastSessionBridge(): LastSessionBridge | undefined {
  return (window as unknown as { corumDesktop?: LastSessionBridge }).corumDesktop
}

/**
 * 记下当前选中的会话。
 *
 * **失败必须静默**：记不住选择不该挡住用户切会话（切会话是主路径，持久化是
 * 附加价值）。但**成功与否都要让调用方知道**（返回 boolean），便于诊断。
 *
 * @param sessionId - 会话 id；空串 = 清掉记录。
 * @returns 是否写入成功（桥缺席 / 抛错都返回 false）。
 */
export async function persistLastSession(sessionId: string): Promise<boolean> {
  const bridge = lastSessionBridge()
  if (typeof bridge?.setLastSession !== 'function') return false
  try {
    await bridge.setLastSession(sessionId)
    return true
  } catch {
    return false
  }
}

/**
 * 读「上次选中的会话」。
 *
 * @returns 记录；桥缺席 / 抛错 / 无记录一律 `null`（**绝不猜**）。
 */
export async function loadLastSession(): Promise<{ sessionId: string; at: number } | null> {
  const bridge = lastSessionBridge()
  if (typeof bridge?.getLastSession !== 'function') return null
  try {
    const record = await bridge.getLastSession()
    if (record === null || record === undefined) return null
    if (typeof record.sessionId !== 'string' || record.sessionId === '') return null
    return record
  } catch {
    return null
  }
}

/**
 * 判定「记下的会话现在能不能恢复」。
 *
 * 判据两条，**都满足才恢复**：
 * 1. 会话列表**已就绪**（`phase === 'ready'`）—— 列表还在 `pending` 时 `ids`
 *    是空的，此时判「不存在」会把有效会话误杀；
 * 2. id **确实在** `ids` 里 —— 记下的会话可能已被删除 / 属于另一个 home。
 *
 * 任何一条不满足都返回 false ⇒ 调用方退回默认行为（不恢复），**不会**去
 * `retain` 一个不存在的会话。
 *
 * @param recorded - 记下的会话 id（空串 / undefined 表示没有记录）。
 * @param list - 会话列表快照的 `phase` 与 `ids`。
 * @returns 是否应当恢复。
 */
export function shouldRestoreSelection(
  recorded: string | undefined,
  list: { readonly phase: string; readonly ids: readonly string[] },
): boolean {
  if (recorded === undefined || recorded === '') return false
  if (list.phase !== 'ready') return false
  return list.ids.includes(recorded)
}
