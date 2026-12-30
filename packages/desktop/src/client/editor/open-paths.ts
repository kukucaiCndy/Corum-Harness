/**
 * 打开文件夹 / 打开外部文件 / 窗口拖入文件的渲染层纯辅助函数（不依赖 cordis ctx）。
 *
 * - 目录选择走既有 `window.corumDesktop.pickDirectory`（preload.ts:493）。
 * - 外部文件只读预览走 host `corumFs/openExternalPreview` HTTP RPC（与 git-status.ts、
 *   ts-extra-libs.ts 同一 `/api/<ns>/<method>` fetch 信封），拿到 `corum-preview://` 令牌
 *   后交给编辑器 `openFile` 打开；不改动 host 根目录。
 */

interface PickBridgeResult {
  path: string | null
  cancelled?: boolean
  error?: string
}

interface DesktopPickBridge {
  pickDirectory?: (options?: { title?: string; defaultPath?: string }) => Promise<PickBridgeResult>
  pickFile?: (options?: { title?: string; defaultPath?: string }) => Promise<PickBridgeResult>
  /** 若宿主桥提供 Electron webUtils.getPathForFile，拖入 File 可直接拿磁盘路径。 */
  getPathForFile?: (file: File) => string
}

function getDesktopBridge(): DesktopPickBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as unknown as { corumDesktop?: DesktopPickBridge }).corumDesktop
}

/** 读取 `pickDirectory` 桥（未注入桥的环境返回 undefined，按钮禁用降级）。 */
export function getPickDirectoryBridge(): DesktopPickBridge['pickDirectory'] {
  const fn = getDesktopBridge()?.pickDirectory
  return typeof fn === 'function' ? fn : undefined
}

/** 读取 `pickFile` 桥。 */
export function getPickFileBridge(): DesktopPickBridge['pickFile'] {
  const fn = getDesktopBridge()?.pickFile
  return typeof fn === 'function' ? fn : undefined
}

/**
 * 弹目录选择框并选定目录；返回实际选中的绝对路径（取消 / 失败 / 无桥返回 null）。
 * 根切换由调用方执行（`selectManual` / `workspace.select(path, true)`）。
 */
export async function pickFolderPath(): Promise<string | null> {
  const pickDirectory = getPickDirectoryBridge()
  if (pickDirectory === undefined) return null
  const result = await pickDirectory({ title: '打开文件夹' })
  return result.path !== null && result.path !== '' ? result.path : null
}

/** 弹文件选择框；返回选中的绝对路径（取消 / 失败 / 无桥返回 null）。 */
export async function pickFilePath(): Promise<string | null> {
  const pickFile = getPickFileBridge()
  if (pickFile === undefined) return null
  const result = await pickFile({ title: '打开文件' })
  return result.path !== null && result.path !== '' ? result.path : null
}

/**
 * 为工作区外绝对文件路径登记只读预览（host `corumFs/openExternalPreview`），
 * 返回 `corum-preview://…` 令牌路径；失败抛出带 host 原因的 Error。
 */
export async function registerExternalPreview(absolutePath: string): Promise<string> {
  const endpoint = 'corumFs/openExternalPreview'
  const rpcId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
  const res = await fetch(`/api/${endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args: { path: absolutePath } } }),
  })
  if (!res.ok) throw new Error(`外部文件预览请求失败（HTTP ${res.status}）`)
  const body = (await res.json()) as {
    result?: { ok?: boolean; error?: { message?: string } | string; value?: { path?: string } }
  }
  const valuePath = body.result?.value?.path
  if (body.result?.ok === true && typeof valuePath === 'string' && valuePath !== '') return valuePath
  const err = body.result?.error
  const message = typeof err === 'string' ? err : err?.message
  throw new Error(message ?? '无法打开外部文件预览')
}

/**
 * 从拖入的 `File` 解析磁盘绝对路径（按可用桥能力依次尝试，拿不到返回 null）：
 * 1. `window.corumDesktop.getPathForFile`（若 preload 暴露）；
 * 2. Electron 旧版 `File.path` 或测试环境直接挂的 `path`；
 * 3. `dataTransfer` 的 `text/uri-list`（按文件名匹配 file:// URI）。
 *
 * 注：Electron 43 沙箱 preload 默认不暴露 `webUtils.getPathForFile`，若三者都拿不到，
 * 返回 null 由调用方如实提示，绝不把文件名猜成磁盘路径。
 */
export function resolveDroppedFilePath(file: File, uriList?: string): string | null {
  const bridgePath = getDesktopBridge()?.getPathForFile
  if (typeof bridgePath === 'function') {
    try {
      const p = bridgePath(file)
      if (p !== '') return p
    } catch { /* 忽略桥异常，尝试下一种途径 */ }
  }
  const legacyPath = (file as File & { path?: string }).path
  if (typeof legacyPath === 'string' && legacyPath !== '') return legacyPath
  if (uriList !== undefined && uriList !== '') {
    for (const rawLine of uriList.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (line === '' || line.startsWith('#') || !line.startsWith('file://')) continue
      try {
        const url = new URL(line)
        const pathname = decodeURIComponent(url.pathname)
        const normalized = /^\/[a-zA-Z]:/.test(pathname) ? pathname.slice(1) : pathname
        if (normalized.split('/').pop() === file.name) return normalized
      } catch { /* 非合法 file URI 跳过 */ }
    }
  }
  return null
}
