/**
 * Windows「退出时安装」的**判定**与**结果观测**（纯函数，不 import electron）。
 *
 * ## 为什么需要它
 *
 * Windows 锁住运行中的 `.exe`，安装器无法原地覆盖，所以应用内更新只能「先退出再装」。
 * 旧实现把这个「退出」放在两处用户毫无预期的地方：
 *
 * 1. 点「重启安装」→ 应用立刻消失（而且**不会重启**——见 `update-install.ts` 的
 *    `installWin32` 注释，那是个真缺陷）；
 * 2. 下次启动**建窗之前**就 `app.quit()` → 双击图标后什么都没出来就退了。
 *
 * 两者在用户眼里都是「闪退」。本模块支撑的新语义是 **Chrome 式退出时安装**：
 * 下载完成 → 提醒 → 用户**正常退出**时静默安装 → 下次启动即为新版。
 *
 * ## 为什么必须留「尝试标记」
 *
 * 安装器是 detached + `stdio: 'ignore'`，**主进程拿不到它的退出码**。下次启动时
 * 「更新还处于待装态」有两种成因：
 *
 * - 用户还没退出过（正常，**不该**报错）；
 * - 退出时确实拉起了安装器，但**装失败了**（必须让用户看见）。
 *
 * 只看 `update-state.json` 分不开这两种。所以退出时写下 `update-attempt.json`，
 * 下次启动拿「标记里的版本 vs 当前版本」判定结果——**装成功版本必然前进**，
 * 这是唯一不依赖安装器回传的可信信号。
 *
 * @module corum-desktop/electron/exit-update
 */

import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isNewerVersion, judgePendingUpdate, type PendingUpdateVerdict } from './startup-update.ts'

/** 退出时写下的「已尝试安装」标记文件名（在 updates 目录内）。 */
export const ATTEMPT_FILENAME = 'update-attempt.json'

/** 标记内容。`at` 仅用于诊断（用户报障时能看出是哪次退出触发的）。 */
export interface AttemptMarker {
  readonly version: string
  readonly at: number
}

/** 标记文件的绝对路径。 */
export function attemptMarkerPath(updatesDir: string): string {
  return join(updatesDir, ATTEMPT_FILENAME)
}

/**
 * 写下「本次退出已拉起安装器」的标记。
 *
 * 写失败不抛：标记只影响「失败能否被看见」，不该因为它写不进去而挡住正常退出。
 *
 * @param updatesDir - 更新目录。
 * @param version - 正在安装的版本号。
 * @param now - 时间戳（显式传入，便于单测）。
 * @returns 是否写入成功。
 */
export function writeAttemptMarker(updatesDir: string, version: string, now: number = Date.now()): boolean {
  try {
    const marker: AttemptMarker = { version, at: now }
    writeFileSync(attemptMarkerPath(updatesDir), JSON.stringify(marker), 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * 读取尝试标记；不存在 / 损坏 / 字段非法一律返回 `null`（= 没有可判定的尝试）。
 *
 * @param updatesDir - 更新目录。
 * @returns 标记内容，或 `null`。
 */
export function readAttemptMarker(updatesDir: string): AttemptMarker | null {
  const path = attemptMarkerPath(updatesDir)
  if (!existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown; at?: unknown }
    if (typeof parsed.version !== 'string' || parsed.version === '') return null
    if (typeof parsed.at !== 'number' || !Number.isFinite(parsed.at)) return null
    return { version: parsed.version, at: parsed.at }
  } catch {
    return null
  }
}

/**
 * 删除尝试标记（判定完成后调用，保证「失败」只提示一次）。
 *
 * @param updatesDir - 更新目录。
 * @returns 是否删除成功（文件本来就不存在也算成功）。
 */
export function clearAttemptMarker(updatesDir: string): boolean {
  const path = attemptMarkerPath(updatesDir)
  if (!existsSync(path)) return true
  try {
    unlinkSync(path)
    return true
  } catch {
    return false
  }
}

/** 上次退出安装的判定结果。 */
export type AttemptOutcome =
  /** 没有标记，或标记里的版本号非法 —— 无可判定。 */
  | { readonly kind: 'none' }
  /** 当前版本已不低于标记版本 —— 安装成功。 */
  | { readonly kind: 'applied'; readonly version: string }
  /** 当前版本仍低于标记版本 —— 安装器跑过但**没装上**，必须让用户看见。 */
  | { readonly kind: 'failed'; readonly version: string }

/**
 * 判定上次「退出时安装」的结果。
 *
 * 判据只有一条：**装成功 ⇒ 当前版本必然前进**。拿不到安装器退出码时，这是唯一
 * 不依赖回传的可信信号；版本号解析失败一律按 `none`（不猜、不谎报失败）。
 *
 * @param marker - 上次退出写下的标记；没有传 `null`。
 * @param currentVersion - 本次启动的实际版本。
 * @returns 判定结果。
 */
export function judgeAttemptOutcome(marker: AttemptMarker | null, currentVersion: string): AttemptOutcome {
  if (marker === null) return { kind: 'none' }
  // 版本号非法时 isNewerVersion 恒 false ⇒ 会误判成 applied。所以先确认两边都能解析。
  if (!isParsableVersion(marker.version) || !isParsableVersion(currentVersion)) return { kind: 'none' }
  if (isNewerVersion(currentVersion, marker.version)) return { kind: 'failed', version: marker.version }
  return { kind: 'applied', version: marker.version }
}

/** 版本号是否可被 `isNewerVersion` 解析（与它同一条正则，避免两处判据漂移）。 */
function isParsableVersion(version: string): boolean {
  return /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.test(version.trim())
}

/**
 * 退出时是否应当拉起安装器。
 *
 * 复用 `judgePendingUpdate` 的保守判定（状态文件 + 文件存在 + 大小一致 + 版本确实更新），
 * 不另立一套——「能不能装」的判据必须只有一份。
 *
 * @param updatesDir - 更新目录。
 * @param currentVersion - 当前运行版本。
 * @returns 判定结果；只有 `ready` 才拉起安装器。
 */
export function planExitInstall(updatesDir: string, currentVersion: string): PendingUpdateVerdict {
  return judgePendingUpdate(updatesDir, currentVersion)
}
