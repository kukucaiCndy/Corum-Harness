/**
 * SaveAsPanel — 未命名 tab 的应用内「保存到」面板（替代原生 dialog.showSaveDialog）。
 *
 * 硬约束：用户在结构上选不到工作区之外的目录。
 * - 目录树数据源只有 `listDir(path)`（corumFs/list，路径口径与资源管理器一致：'/' = 项目根），
 *   且只渲染 `FsEntry.type === 'dir'` 的条目；不提供任何绝对路径输入框。
 * - 没有「向上到根外」的导航入口（目录只能从根向下展开/点选；位置栏只允许回工作区根或已展开目录）。
 * - 文件名允许带子路径（如 `src/foo.ts`），提交时拒绝 `..` / `.` / 绝对路径 / 盘符 / 协议头，
 *   违规只在面板内联报错，不上抛也不写盘。
 */

import { useCallback, useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, ChevronRight, Folder } from 'lucide-react'
import type { FsEntry } from './ExplorerPane.tsx'
import css from './SaveAsPanel.module.css'

export type SaveAsListDir = (path: string) => Promise<{ ok: boolean; error?: { message?: string }; value?: { entries: FsEntry[] } }>

export interface SaveAsPanelProps {
  /** 默认文件名（未命名 tab 的 title，如「未命名-1」）。 */
  readonly defaultName: string
  /** 列目录（与资源管理器同一个 listDir；'/' 代表工作区根）。 */
  readonly listDir: SaveAsListDir
  /** 保存/取消回调：确认时给 `{ relPath }`（'/src/hello.ts' 形态），取消给 `null`。 */
  readonly onResult: (result: { relPath: string } | null) => void
  /** 调用方写盘进行中：禁用所有输入与按钮，期间按 Esc 不取消。 */
  readonly busy?: boolean
  /** 上层有模态弹窗（如覆盖确认框）时置 true：Esc 只拦截快捷键不关本面板，避免「关掉底层、留下上层」。 */
  readonly suppressEscape?: boolean
}

export type BuildRelPathResult = { ok: true; relPath: string } | { ok: false; message: string }

/**
 * 防御性路径判据（面板内部与 EditorColumn 二次校验共用同一函数）：
 * 必须以单个 `/` 开头、非空且不以 `/` 结尾、不含 `\` / `:` / NUL，每个路径段都不是 `''` / `.` / `..`。
 */
export function isWorkspaceRelPathSafe(relPath: string): boolean {
  if (typeof relPath !== 'string' || !relPath.startsWith('/') || relPath.startsWith('//')) return false
  if (relPath.includes('\\') || relPath.includes(':') || relPath.includes('\0')) return false
  const body = relPath.slice(1)
  if (body === '' || body.endsWith('/')) return false
  return body.split('/').every(seg => seg !== '' && seg !== '.' && seg !== '..')
}

/**
 * 由「当前选中目录（工作区相对，'/' 或 '/src' 形态）+ 文件名输入」拼出工作区相对目标路径并校验。
 * 任何绝对路径、盘符、`..` / `.` 段、空段、冒号或协议头都在此被拒，返回内联错误文案。
 */
export function buildSaveAsRelPath(selectedDir: string, inputName: string): BuildRelPathResult {
  if (inputName.trim() === '') return { ok: false, message: '请输入文件名' }
  const norm = inputName.replace(/\\/g, '/')
  if (norm.startsWith('/') || /^[a-zA-Z]:/.test(norm)) {
    return { ok: false, message: '文件名不能是绝对路径（不能以前导 / 开头，也不能带盘符）' }
  }
  if (norm.includes('://')) return { ok: false, message: '文件名不能包含协议头（如 ://）' }
  const segments = norm.split('/')
  for (const seg of segments) {
    if (seg === '') return { ok: false, message: '路径段不能为空（不要以 / 结尾，也不要连续使用 //）' }
    if (seg === '.' || seg === '..') return { ok: false, message: '文件名不能包含 . 或 .. 路径段（不能跳出所选目录）' }
    if (seg.includes(':') || /[\u0000-\u001f]/.test(seg)) return { ok: false, message: '文件名不能包含盘符、冒号或控制字符' }
    if (seg.endsWith('.') || seg.endsWith(' ')) return { ok: false, message: '文件名每段不能以空格或点结尾' }
  }
  const dirPrefix = selectedDir === '/' || selectedDir === '' ? '' : selectedDir.replace(/\/+$/, '')
  const relPath = `${dirPrefix}/${segments.join('/')}`
  if (!isWorkspaceRelPathSafe(relPath)) return { ok: false, message: '保存路径必须在当前工作区内' }
  return { ok: true, relPath }
}

/** 拼子目录相对路径（口径同 ExplorerPane.joinPath）。 */
function joinDirPath(parent: string, name: string): string {
  return parent === '/' ? `/${name}` : `${parent}/${name}`
}

/** 判断目录项名字本身是否安全（防构造含分隔符或 `..` 的假目录名）。 */
function isSafeDirName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && !/[\\/:]/.test(name)
}

export function SaveAsPanel({ defaultName, listDir, onResult, busy = false, suppressEscape = false }: SaveAsPanelProps): ReactElement | null {
  const [selectedDir, setSelectedDir] = useState('/')
  const [name, setName] = useState(defaultName)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({ '/': true })
  const [childrenMap, setChildrenMap] = useState<Record<string, string[]>>({})
  const [loading, setLoading] = useState<Record<string, boolean>>({})
  const [listError, setListError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  // listDir 存 ref：父组件重渲染产生新 listDir 闭包时，不触发根目录重复加载或重选文件名文本。
  const listDirRef = useRef(listDir)
  listDirRef.current = listDir

  const loadChildren = useCallback(async (dirPath: string): Promise<void> => {
    setLoading(prev => ({ ...prev, [dirPath]: true }))
    try {
      const res = await listDirRef.current(dirPath)
      if (res.ok && res.value !== undefined) {
        // 只列目录：FsEntry 字段为 type（'dir' | 'file'），文件一律不渲染，避免误选已存在文件覆盖。
        const dirNames = res.value.entries
          .filter(e => e.type === 'dir' && isSafeDirName(e.name))
          .map(e => e.name)
          .sort((a, b) => a.localeCompare(b))
        setChildrenMap(prev => ({ ...prev, [dirPath]: dirNames }))
        if (dirPath === '/') setListError(null)
      } else {
        setChildrenMap(prev => ({ ...prev, [dirPath]: [] }))
        if (dirPath === '/') setListError(res.error?.message ?? '无法读取工作区目录')
      }
    } catch (err) {
      console.error('[editor] SaveAsPanel listDir 异常', dirPath, err)
      setChildrenMap(prev => ({ ...prev, [dirPath]: [] }))
      if (dirPath === '/') setListError('无法读取工作区目录，请重试')
    } finally {
      setLoading(prev => {
        const next = { ...prev }
        delete next[dirPath]
        return next
      })
    }
  }, [listDir])

  useEffect(() => {
    void loadChildren('/')
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [loadChildren])

  // Esc 取消（capture 阶段拦截，避免冒泡触发其它全局快捷键；保存中或上层有模态弹窗时不关本面板）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      if (!busy && !suppressEscape) onResult(null)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [busy, suppressEscape, onResult])

  const selectDirectory = useCallback((dirPath: string): void => {
    if (busy) return
    setSelectedDir(dirPath)
    setExpanded(prev => ({ ...prev, [dirPath]: true }))
    setError(null)
    void loadChildren(dirPath)
  }, [busy, loadChildren])

  const toggleExpanded = useCallback((dirPath: string, isExpanded: boolean): void => {
    if (busy) return
    if (isExpanded) {
      setExpanded(prev => ({ ...prev, [dirPath]: false }))
      return
    }
    setExpanded(prev => ({ ...prev, [dirPath]: true }))
    void loadChildren(dirPath)
  }, [busy, loadChildren])

  const handleSubmit = useCallback((): void => {
    if (busy) return
    const checked = buildSaveAsRelPath(selectedDir, name)
    if (!checked.ok) {
      setError(checked.message)
      return
    }
    setError(null)
    onResult({ relPath: checked.relPath })
  }, [busy, name, onResult, selectedDir])

  const renderChildren = (parentPath: string, depth: number): ReactNode => {
    const names = childrenMap[parentPath]
    if (names === undefined) return null
    return names.map((dirName) => {
      const fullPath = joinDirPath(parentPath, dirName)
      const isExpanded = expanded[fullPath] === true
      const isSelected = selectedDir === fullPath
      return (
        <div key={fullPath} role="treeitem" aria-expanded={isExpanded} aria-selected={isSelected} data-save-as-treeitem={fullPath}>
          <div className={css.dirRow} style={{ paddingLeft: `${8 + depth * 16}px` }}>
            <button
              type="button"
              className={css.dirToggle}
              aria-label={isExpanded ? '收起子目录' : '展开子目录'}
              disabled={busy}
              onClick={() => { toggleExpanded(fullPath, isExpanded) }}
            >
              {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </button>
            <button
              type="button"
              className={`${css.dirSelect}${isSelected ? ` ${css.dirSelectActive}` : ''}`}
              data-save-as-dir={fullPath}
              data-selected={isSelected ? 'true' : undefined}
              disabled={busy}
              onClick={() => { selectDirectory(fullPath) }}
            >
              <Folder size={12} />
              <span>{dirName}</span>
            </button>
          </div>
          {isExpanded ? renderChildren(fullPath, depth + 1) : null}
        </div>
      )
    })
  }

  const currentRelDisplay = selectedDir === '/' ? '/' : `${selectedDir.replace(/^\/+/, '')}/`

  if (typeof document === 'undefined') return null
  return createPortal(
    <div className={css.overlay} data-save-as-overlay="" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onResult(null) }}>
      <div className={css.panel} role="dialog" aria-modal="true" aria-label="保存到" data-save-as-panel="">
        <div className={css.header}>
          <div className={css.title}>保存到工作区</div>
          <div className={css.subtitle}>只能保存在当前工作区内（默认位置：工作区根目录）</div>
        </div>

        <div className={css.locationRow}>
          <span className={css.locationLabel}>当前目录：</span>
          <span className={css.locationPath} data-save-as-current-dir="">{currentRelDisplay}</span>
          <button type="button" className={css.rootButton} disabled={busy || selectedDir === '/'} onClick={() => { selectDirectory('/') }}>
            工作区根目录
          </button>
        </div>

        <div className={css.treeBox} role="tree" aria-label="工作区目录" data-save-as-tree="">
          <div className={css.dirRow}>
            <span className={css.dirToggleSpacer} />
            <button
              type="button"
              className={`${css.dirSelect}${selectedDir === '/' ? ` ${css.dirSelectActive}` : ''}`}
              data-save-as-dir="/"
              data-selected={selectedDir === '/' ? 'true' : undefined}
              disabled={busy}
              onClick={() => { selectDirectory('/') }}
            >
              <Folder size={12} />
              <span>工作区根目录</span>
            </button>
          </div>
          {renderChildren('/', 1)}
          {loading['/'] === true && <div className={css.hint}>正在读取目录…</div>}
          {loading['/'] !== true && listError === null && (childrenMap['/']?.length ?? 0) === 0 && (
            <div className={css.hint}>工作区根目录下暂无子目录</div>
          )}
          {listError !== null && <div className={css.hint}>{listError}</div>}
        </div>

        <div className={css.fieldRow}>
          <label className={css.fieldLabel} htmlFor="save-as-filename-input">文件名</label>
          <input
            ref={inputRef}
            id="save-as-filename-input"
            type="text"
            className={css.input}
            data-save-as-filename=""
            value={name}
            disabled={busy}
            placeholder="未命名-1"
            onChange={(e) => { setName(e.target.value); setError(null) }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                handleSubmit()
              }
            }}
          />
        </div>
        {error !== null && (
          <div className={css.error} role="alert" data-save-as-error="">{error}</div>
        )}

        <div className={css.footer}>
          <button type="button" className={css.cancelBtn} data-save-as-cancel="" disabled={busy} onClick={() => { onResult(null) }}>
            取消
          </button>
          <button type="button" className={css.submitBtn} data-save-as-submit="" disabled={busy} onClick={handleSubmit}>
            {busy ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
