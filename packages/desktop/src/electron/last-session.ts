/**
 * 「上次选中的会话」持久化 —— **主进程侧**（纯模块，不 import electron）。
 *
 * ## 为什么必须落在 home，而不是渲染层
 *
 * 渲染层从 host 的 webserver 加载，而 webserver 绑的是**临时端口**
 * （`cordis.patch.yml` 的 `port: 0`）。同源判定含端口 ⇒ **每次 host 重启都是全新
 * origin，`localStorage` 天然为空**（2026-12-11 实测：端口 49294 写入的键，端口
 * 49560 读回来是 `null`）。所以「会话选择落盘」只能落 home。
 *
 * ## 为什么要有这个文件（#258）
 *
 * host 因网络抖动退出 → 外壳自动重启 → 端口/token 全变 → **必须整页重载**
 * （`main.ts` 的 `onReady → win.loadURL`）。而会话选择是纯内存的
 * （`corum-ui-navigation` 的 `createSnapshotStore({})`），重载后用户被带回默认会话，
 * 任务上下文丢失。把选择记在 home 里，重载后即可回到原处。
 *
 * ## 判据边界（诚实说明）
 *
 * 记下的 sessionId **可能已经不存在**（被删除 / 换了 home / 另一个实例）。
 * 本模块**只负责存取**，不判断有效性 —— 有效性由调用方用会话列表判定
 * （`ISessions.list` 的 `ids` 与 `phase`），因为「能不能恢复」是会话控制器的
 * 事实，不是这里能猜的。
 *
 * @module corum-desktop/electron/last-session
 */

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 落盘文件名（与 `desktop-settings.json` 同目录，避免多份散落）。 */
export const LAST_SESSION_FILENAME = 'last-session.json'

/** 记录内容。`at` 仅用于诊断（用户报障时能看出是哪次选择）。 */
export interface LastSessionRecord {
  readonly sessionId: string
  readonly at: number
}

/** 记录文件的绝对路径。 */
export function lastSessionPath(home: string): string {
  return join(home, LAST_SESSION_FILENAME)
}

/**
 * 读「上次选中的会话」。
 *
 * 任何异常形态（文件不存在 / 不是 JSON / 字段缺失或类型错）一律返回 `null` ——
 * **绝不猜**：猜错会让渲染层去 `retain` 一个不存在的会话。
 *
 * @param home - 桌面 home 目录。
 * @returns 记录，或 `null`。
 */
export function readLastSession(home: string): LastSessionRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(lastSessionPath(home), 'utf8')) as {
      sessionId?: unknown
      at?: unknown
    }
    if (typeof parsed.sessionId !== 'string' || parsed.sessionId === '') return null
    if (typeof parsed.at !== 'number' || !Number.isFinite(parsed.at)) return null
    return { sessionId: parsed.sessionId, at: parsed.at }
  } catch {
    return null
  }
}

/**
 * 写「当前选中的会话」。
 *
 * 先写临时文件再 `rename`（原子替换）：中途失败不会留下半个 JSON，
 * 也不会破坏已有的那份记录。
 *
 * @param home - 桌面 home 目录。
 * @param sessionId - 会话 id；**空串表示「清掉选择」**（对应 `clearSelection`）。
 * @param now - 时间戳（显式传入，便于单测）。
 * @returns 是否写入成功（失败不抛：记不住选择不该挡住用户切会话）。
 */
export function writeLastSession(home: string, sessionId: string, now: number = Date.now()): boolean {
  const path = lastSessionPath(home)
  try {
    mkdirSync(home, { recursive: true })
    if (sessionId === '') {
      // 清选择：删掉文件而不是写空记录 —— 残留一个 `{"sessionId":""}` 会让
      // 读取方多走一次「字段非法」分支，且「有没有记录」这个语义会变模糊。
      try {
        unlinkSync(path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      return true
    }
    const record: LastSessionRecord = { sessionId, at: now }
    writeFileSync(`${path}.tmp`, JSON.stringify(record, null, 2), { mode: 0o600 })
    renameSync(`${path}.tmp`, path)
    return true
  } catch {
    return false
  }
}
