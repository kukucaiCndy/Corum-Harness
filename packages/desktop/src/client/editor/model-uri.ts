/**
 * Monaco 模型 file URI 构造（纯函数，三平台共用，不读磁盘、不发 RPC）。
 *
 * 依据：
 * - `EditorColumn` 传给 `MonacoEditor` 的 `modelScope` 就是 `projectKey(projectRoot)`
 *   （`project-workspace.ts` 把 `\` 归一成 `/` 并去掉末尾 `/`，Windows 盘符/UNC 转小写），
 *   它本身就是**同步已知的项目绝对根路径**；`file.path` 是 `corumFs` 的相对路径
 *   （形如 `/src/index.ts`，前导 `/` 是根相对标记而非 POSIX 绝对路径）。
 * - 因此拼接 `modelScope` + `file.path` 即可同步得到磁盘绝对路径，**不需要异步等
 *   `corumFs/absolutePath` RPC**，首帧渲染不阻塞；同时拼出的路径与 host `corumFs`
 *   根目录一致，TS worker 跨模型按 `./service` 等相对 import 解析才能命中。
 * - 非磁盘路径（`untitled://`、`diff://`、`reviewdiff://`、`corum-preview://` 等带 scheme 的
 *   合成/外部预览标识）没有对应工作区文件，返回 null ⇒ 维持 Monaco 默认 `inmemory://`。
 */

/** 去掉首尾斜杠的正文拼接（`base` 已保证不含末尾 `/`，或本身就是 POSIX `/`）。 */
export function joinProjectFilePath(root: string, relativePath: string): string {
  const cleanRoot = root.replace(/[\\/]+$/, '')
  const cleanRel = relativePath.replace(/^[\\/]+/, '')
  if (cleanRoot === '') return `/${cleanRel}`
  return `${cleanRoot}/${cleanRel}`
}

/** 判断字符串是否是文件系统绝对根/绝对路径（POSIX `/`、Windows `C:\` 或 `C:/`、UNC `\\` / `//`）。 */
export function isAbsoluteFsPath(value: string): boolean {
  return value.startsWith('/') || value.startsWith('\\') || /^[a-zA-Z]:[\\/]/.test(value)
}

/**
 * 计算已打开文件对应的磁盘绝对路径（无工作区根或非磁盘 scheme 时返回 null）。
 */
export function resolveModelFsPath(modelScope: string, filePath: string): string | null {
  if (filePath === '' || filePath.includes('://')) return null
  // Windows 盘符绝对路径直接可用（不拼 modelScope）。
  if (/^[a-zA-Z]:[\\/]/.test(filePath)) return filePath.replace(/\\/g, '/')
  if (isAbsoluteFsPath(modelScope) && modelScope !== '/') {
    return joinProjectFilePath(modelScope, filePath)
  }
  if (modelScope === '/') {
    return `/${filePath.replace(/^[\\/]+/, '')}`
  }
  // 测试或未接项目根场景：`file.path` 本身是 corumFs 的 `/...` 绝对形态时直接用作稳定 URI 路径。
  if (filePath.startsWith('/')) return filePath
  return null
}

/**
 * 构造 `createModel` 第三参用的 `Uri.file(...)`（调用方负责传入 `monaco-editor` 的 `Uri`）。
 * 单独成函数便于注入桩测试三平台路径。
 */
export function createModelUri(
  uriFactory: { file(path: string): unknown },
  modelScope: string,
  filePath: string,
): unknown | null {
  const abs = resolveModelFsPath(modelScope, filePath)
  if (abs === null) return null
  try {
    return uriFactory.file(abs)
  } catch {
    return null
  }
}
