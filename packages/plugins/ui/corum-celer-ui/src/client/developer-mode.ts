/**
 * 「开发者模式」偏好（celer 壳）。
 *
 * ## 与旧壳的唯一差别：存储值的口径统一
 *
 * 旧 `corum-ide-ui/client/settings/developer-mode.ts` 读写 **`'1'` / `'0'`**；
 * 而 celer 设置中心的诊断页（`settings-pages-b.tsx`）读写 **`'true'` / `'false'`**
 * —— 同一 localStorage key（`corum.settings.developerMode`）**两种口径**。
 * 结果：用户在 celer 设置里打开开发者模式 → 别处（轨迹按钮门禁）读 `'1'` 为 false
 * ⇒ 门禁看起来「开了却不生效」。
 *
 * 本模块统一**读兼容两套值**（`'1'` / `'true'` 都算开），**写 `'1'`/`'0'`**
 * （与旧壳同口径，双壳互认）。
 *
 * ## 订阅
 *
 * 同 bundle 内 `useSyncExternalStore` 订阅（与旧壳同款）：监听 `storage` 事件与
 * 设置页 toggle 派发的 `corum:developer-mode-change` 自定义事件。
 *
 * @module @corum/corum-celer-ui/client/developer-mode
 */
import { useSyncExternalStore } from 'react'

/** localStorage key（与旧壳同键；`corum.settings.developerMode`）。 */
export const DEVELOPER_MODE_KEY = 'corum.settings.developerMode'

/** 设置页 toggle 派发的自定义事件名（与旧壳同一个）。 */
export const DEVELOPER_MODE_EVENT = 'corum:developer-mode-change'

/**
 * 读开发者模式开关（**兼容两套存储口径**：`'1'` 与 `'true'` 都算开）。
 * @returns 是否开启。
 */
export function getDeveloperMode(): boolean {
  try {
    const v = globalThis.localStorage?.getItem(DEVELOPER_MODE_KEY)
    return v === '1' || v === 'true'
  } catch {
    return false
  }
}

/**
 * 写开发者模式并广播变更（写 `'1'`/`'0'`，与旧壳同口径）。
 * @param on - 是否开启。
 */
export function setDeveloperMode(on: boolean): void {
  try {
    globalThis.localStorage?.setItem(DEVELOPER_MODE_KEY, on ? '1' : '0')
  } catch {
    // 持久化失败仍广播，让当前会话生效。
  }
  globalThis.dispatchEvent?.(new Event(DEVELOPER_MODE_EVENT))
}

/** 订阅变更（storage 跨标签页 + 自定义事件同页）。 */
function subscribe(cb: () => void): () => void {
  const handler = (): void => { cb() }
  globalThis.addEventListener?.(DEVELOPER_MODE_EVENT, handler)
  globalThis.addEventListener?.('storage', handler)
  return () => {
    globalThis.removeEventListener?.(DEVELOPER_MODE_EVENT, handler)
    globalThis.removeEventListener?.('storage', handler)
  }
}

/**
 * 响应式读取开发者模式开关（uSES 契约：getSnapshot 返回原始布尔，天然稳定）。
 * @returns 是否开启。
 */
export function useDeveloperMode(): boolean {
  return useSyncExternalStore(subscribe, getDeveloperMode, () => false)
}
