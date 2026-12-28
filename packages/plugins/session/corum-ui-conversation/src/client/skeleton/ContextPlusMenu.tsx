/**
 * ContextPlusMenu —— `AI 会话.pen` `jg00357` → `Oymmw`「添加内容到输入框 ·『+』菜单」
 * 四组两级玻璃菜单（主面板 `kPgFH` / 技能二级 `zhLZ2` / 命令二级 `fN6Wm`）。
 *
 * 由 `InputBar`（会话内 + 有 sessionId 的 blank 新会话）与 `EmptyStateHero`（无 sessionId
 * 无会话草稿卡）共用外观；`EmptyStateHero` 通过不传需会话回调 + `onNotify` 提示「发送首条消息后可使用」。
 *
 * 规则落实：
 * - ① 一条水平直线：二级左缘 = 一级右缘 + 6px、顶边 = 悬停父行顶；
 * - ② 子面板开着父项不熄：父项保持 12% 靛蓝底，chevron 转 accent #A9ACFF；
 *   指针移入二级（跨越 6px 间隙期间延迟 150ms 检查 `:hover`）二级不收起；
 * - ③ 越界翻向：一级右缘距窗口右边不足 346px 时二级翻到左侧（父左缘 - 6 - 宽）；
 * - ⑤ 两级封顶：不开第三级；Esc / ← 先只收二级并把焦点还给一级，再 Esc 收一级；
 * - 「引用编辑器选区」在 celer 无编辑器选区能力 ⇒ 不渲染（`引用工作区文件` 保留本组分隔线）。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  AtSign, ChevronRight, FileUp, ImageUp, LayoutGrid, ListChecks,
  Plus, Sparkles, SquareSlash, Target, Terminal,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import clsx from 'clsx'
import css from './ContextPlusMenu.module.css'

export interface ContextSkillItem {
  readonly name: string
  readonly description?: string
}

export interface ContextPlusMenuProps {
  readonly onClose: () => void
  /** 「+」锚定元素（贴 `+` 按钮 wrapper 时底边距其上方 8px）。 */
  readonly anchorEl: HTMLElement | null
  /** 主面板底边锚定元素（优先于 anchorEl；传紧贴「+」按钮的 `.ctxMenu` wrapper 即满足底边距「+」上方 8px）。 */
  readonly triggerAnchorEl?: HTMLElement | null
  readonly onUploadFiles?: () => void
  readonly onUploadImages?: () => void
  readonly onReferenceFile?: () => void
  readonly onPickSkill?: (name: string) => void
  readonly onOpenAllSkills?: () => void
  readonly onInsertCommand?: (text: string) => void
  readonly onOpenMoreCommands?: () => void
  readonly skills?: readonly ContextSkillItem[]
  readonly skillsLoading?: boolean
  /** 需会话能力不可用（如无 sessionId 的空态卡）时的提示文案；缺省「发送首条消息后可使用」。 */
  readonly unavailableHint?: string
  readonly onNotify?: (text: string) => void
  /** 命令总数（用于「命令」行副标；缺省不显示假计数，只写「可被插件扩展」）。 */
  readonly commandCount?: number
  /** 「+」触发按钮：决定主面板左缘对齐（差 ≤1px），同时点击它不触发外部点击关闭。 */
  readonly anchorTriggerEl?: HTMLElement | null
  readonly focusEditor?: () => void
}

const PANEL_W = 330
const MAX_SUB_ITEMS = 3

interface RowSpec {
  readonly id: string
  readonly icon: LucideIcon
  readonly title: string
  readonly desc: string
  readonly suffix?: string
  readonly chevron?: boolean
  readonly sub?: 'skills' | 'commands'
  readonly disabled?: boolean
  readonly run: () => void
}

interface SubRow {
  readonly id: string
  readonly icon: LucideIcon
  readonly title: string
  readonly desc: string
  readonly chevron?: boolean
  readonly disabled?: boolean
  readonly run: () => void
}

export function ContextPlusMenu({
  onClose, anchorEl, triggerAnchorEl, anchorTriggerEl,
  onUploadFiles, onUploadImages, onReferenceFile,
  onPickSkill, onOpenAllSkills, onInsertCommand, onOpenMoreCommands,
  skills = [], skillsLoading = false, unavailableHint = '发送首条消息后可使用', onNotify,
  commandCount, focusEditor,
}: ContextPlusMenuProps) {
  const [sub, setSub] = useState<'skills' | 'commands' | null>(null)
  const [kb, setKb] = useState<{ zone: 'main' | 'sub'; index: number } | null>(null)
  const [pos, setPos] = useState<{ main: { left: number; bottom: number; maxHeight: number }; sub: { left: number; top: number; maxHeight: number } | null } | null>(null)
  const mainRef = useRef<HTMLDivElement | null>(null)
  const subRef = useRef<HTMLDivElement | null>(null)
  const closeTimerRef = useRef<number | null>(null)
  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map())

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  useEffect(() => () => clearCloseTimer(), [clearCloseTimer])

  const closeAll = useCallback((returnFocus = true) => {
    clearCloseTimer()
    onClose()
    if (returnFocus) focusEditor?.()
  }, [clearCloseTimer, focusEditor, onClose])

  const guarded = useCallback((cb: (() => void) | undefined): () => void => {
    if (cb === undefined) {
      return () => { closeAll(); onNotify?.(unavailableHint) }
    }
    return () => { closeAll(); cb() }
  }, [closeAll, onNotify, unavailableHint])

  const openSkillCenter = useCallback((): void => {
    if (onOpenAllSkills === undefined) {
      closeAll()
      onNotify?.(unavailableHint)
      return
    }
    closeAll()
    onOpenAllSkills()
  }, [closeAll, onNotify, onOpenAllSkills, unavailableHint])

  const mainRows: RowSpec[] = [
    {
      id: 'upload-files', icon: FileUp, title: '上传文件', desc: '图片 / 文档 / 代码 · 可多选', suffix: '⌘O',
      run: guarded(onUploadFiles),
    },
    {
      id: 'upload-images', icon: ImageUp, title: '上传图片', desc: 'PNG / JPG / WebP · 可多选',
      run: guarded(onUploadImages),
    },
  ]
  const refRow: RowSpec = {
    id: 'ref-file', icon: AtSign, title: '引用工作区文件', desc: '把路径带进上下文', suffix: '@',
    run: guarded(onReferenceFile),
  }
  const skillRow: RowSpec = {
    id: 'skill', icon: Sparkles, title: '选择 skill', desc: '把一份技能带进这一轮', chevron: true, sub: 'skills',
    run: () => {
      clearCloseTimer()
      setSub(cur => cur === 'skills' ? null : 'skills')
    },
  }
  const cmdRow: RowSpec | null = commandCount === 0 ? null : {
    id: 'command', icon: SquareSlash, title: '命令',
    desc: commandCount !== undefined ? `${String(commandCount)} 个可用 · 可被插件扩展` : '可被插件扩展',
    chevron: true, sub: 'commands',
    run: () => {
      clearCloseTimer()
      setSub(cur => cur === 'commands' ? null : 'commands')
    },
  }

  const groups: RowSpec[][] = [
    mainRows,
    [refRow],
    [skillRow],
    ...(cmdRow === null ? [] : [[cmdRow] as RowSpec[]]),
  ]
  const flatRows: RowSpec[] = groups.flat()

  // 技能二级：前 3 条真实技能 + 全部技能…（无会话占位只作浏览引导）。
  const skillSubRows: SubRow[] = skills.length === 0 && onPickSkill === undefined
    ? [{ id: 'skills-empty-session', icon: Sparkles, title: '发送首条消息后可浏览技能', desc: '需先建立会话', run: () => { closeAll(); onNotify?.(unavailableHint) } }]
    : skills.length === 0 && skillsLoading
      ? [{ id: 'skills-loading', icon: Sparkles, title: '正在加载技能…', desc: '', disabled: true, run: () => {} }]
      : [
          ...skills.slice(0, MAX_SUB_ITEMS).map((s) => ({
            id: `skill-${s.name}`,
            icon: Terminal,
            title: s.name,
            desc: s.description ?? s.name,
            run: guarded(onPickSkill === undefined ? undefined : () => onPickSkill(s.name)),
          })),
          {
            id: 'all-skills', icon: LayoutGrid, title: '全部技能…',
            desc: skills.length > MAX_SUB_ITEMS ? `还有 ${String(skills.length - MAX_SUB_ITEMS)} 个 · 打开技能列表` : '打开技能列表',
            run: openSkillCenter,
          },
        ]

  // 命令二级：三条内置固定在前（`/skill` 开官方技能面板，其余插入草稿不直接执行）。
  const cmdSubRows: SubRow[] = onInsertCommand === undefined && onOpenAllSkills === undefined && onOpenMoreCommands === undefined
    ? [{ id: 'cmd-empty-session', icon: SquareSlash, title: '发送首条消息后可浏览命令', desc: '需先建立会话', run: () => { closeAll(); onNotify?.(unavailableHint) } }]
    : [
        {
          id: 'cmd-plan', icon: ListChecks, title: '/plan', desc: '把当前任务拆成可跟踪的步骤',
          run: guarded(onInsertCommand === undefined ? undefined : () => onInsertCommand('/plan ')),
        },
        {
          id: 'cmd-goal', icon: Target, title: '/goal', desc: '设定目标并在每轮后比对',
          run: guarded(onInsertCommand === undefined ? undefined : () => onInsertCommand('/goal ')),
        },
        {
          id: 'cmd-skill', icon: Sparkles, title: '/skill', desc: '选择一份技能 = 上面的「选择 skill」',
          run: guarded(onOpenAllSkills),
        },
        {
          id: 'cmd-more', icon: Plus, title: '更多命令…', desc: '由插件注册（点击打开全部命令）', chevron: true,
          run: guarded(onOpenMoreCommands),
        },
      ]

  // 定位：主面板底边贴 anchorEl（输入卡 .card）外框顶上方 8px、左缘对齐 anchorEl 左缘（+ 按钮左缘）。
  // 二级 position: fixed 按父面板与父行实时 rect 计算：left = 右 + 6（越界则左），top = 行顶。
  useLayoutEffect(() => {
    const compute = (): void => {
      const main = mainRef.current
      if (main === null || typeof main.getBoundingClientRect !== 'function') return
      const vw = window.innerWidth
      const vh = window.innerHeight
      const rowKey = sub === 'skills' ? 'skill' : sub === 'commands' ? 'command' : ''
      const rowEl = sub === null ? null : rowRefs.current.get(rowKey)
      const rowTop = rowEl !== null && rowEl !== undefined && typeof rowEl.getBoundingClientRect === 'function'
        ? rowEl.getBoundingClientRect().top
        : null
      const mr = main.getBoundingClientRect()
      const maxLeft = Math.max(8, vw - PANEL_W - 10)
      let left: number
      let bottom: number
      let maxHeight: number
      const bottomAnchor = (triggerAnchorEl !== null && triggerAnchorEl !== undefined && typeof triggerAnchorEl.getBoundingClientRect === 'function')
        ? triggerAnchorEl
        : anchorEl
      if (bottomAnchor !== null && typeof bottomAnchor.getBoundingClientRect === 'function') {
        const ar = bottomAnchor.getBoundingClientRect()
        const desiredLeft = anchorTriggerEl !== null && anchorTriggerEl !== undefined && typeof anchorTriggerEl.getBoundingClientRect === 'function'
          ? anchorTriggerEl.getBoundingClientRect().left
          : ar.left
        left = Math.min(Math.max(8, desiredLeft), maxLeft)
        bottom = vh - ar.top + 8
        maxHeight = Math.max(120, vh - 16 - bottom)
      } else {
        left = Math.min(Math.max(8, mr.left), maxLeft)
        bottom = vh - mr.bottom
        maxHeight = Math.max(120, vh - 16 - bottom)
      }
      let subPos: { left: number; top: number; maxHeight: number } | null = null
      if (sub !== null && rowTop !== null) {
        const spaceRight = vw - mr.right
        const subWidth = Math.min(PANEL_W, vw - 16)
        const subLeft = spaceRight >= 346
          ? mr.right + 6
          : Math.max(8, mr.left - 6 - subWidth)
        subPos = { left: subLeft, top: rowTop, maxHeight: Math.max(120, vh - rowTop - 12) }
      }
      setPos(prev => {
        const next = { main: { left, bottom, maxHeight }, sub: subPos }
        if (prev !== null
          && prev.main.left === next.main.left && prev.main.bottom === next.main.bottom && prev.main.maxHeight === next.main.maxHeight
          && prev.sub?.left === next.sub?.left && prev.sub?.top === next.sub?.top && prev.sub?.maxHeight === next.sub?.maxHeight) return prev
        return next
      })
    }
    compute()
    const raf = window.requestAnimationFrame(compute)
    window.addEventListener('resize', compute)
    window.addEventListener('scroll', compute, true)
    return () => {
      window.cancelAnimationFrame(raf)
      window.removeEventListener('resize', compute)
      window.removeEventListener('scroll', compute, true)
    }
  }, [anchorEl, triggerAnchorEl, anchorTriggerEl, sub])

  // 键盘导航（↑↓ / → / ← / Enter / Tab / Esc）挂在 document 上，ctxOpen 期间生效。
  useEffect(() => {
    const currentSubRows = (): SubRow[] => sub === 'skills' ? skillSubRows : sub === 'commands' ? cmdSubRows : []
    const onKeyDown = (e: globalThis.KeyboardEvent): void => {
      if (e.key === 'Escape' || e.key === 'ArrowLeft') {
        if (sub !== null) {
          e.preventDefault()
          e.stopPropagation()
          const parentId = sub === 'skills' ? 'skill' : 'command'
          setSub(null)
          setKb(null)
          window.requestAnimationFrame(() => { rowRefs.current.get(parentId)?.focus({ preventScroll: true }) })
          return
        }
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          closeAll(true)
        }
        return
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        e.stopPropagation()
        if (kb === null || kb.zone === 'main') {
          const cur = kb?.zone === 'main' ? kb.index : -1
          const dir = e.key === 'ArrowDown' ? 1 : -1
          const next = cur === -1 && dir === -1 ? flatRows.length - 1 : (cur + dir + flatRows.length) % flatRows.length
          setKb({ zone: 'main', index: next })
          return
        }
        const list = currentSubRows()
        if (list.length === 0) return
        const dir = e.key === 'ArrowDown' ? 1 : -1
        const next = (kb.index + dir + list.length) % list.length
        setKb({ zone: 'sub', index: next })
        return
      }
      if (e.key === 'ArrowRight') {
        const row = kb !== null && kb.zone === 'main' ? flatRows[kb.index] : undefined
        if (row?.sub !== undefined) {
          e.preventDefault()
          e.stopPropagation()
          clearCloseTimer()
          setSub(row.sub)
          setKb({ zone: 'sub', index: 0 })
        }
        return
      }
      if (e.key === 'Tab') {
        e.preventDefault()
        const forward = !e.shiftKey
        if (kb === null) {
          setKb({ zone: 'main', index: forward ? 0 : flatRows.length - 1 })
          return
        }
        if (kb.zone === 'sub') {
          const list = currentSubRows()
          const next = kb.index + (forward ? 1 : -1)
          if (next >= 0 && next < list.length) setKb({ zone: 'sub', index: next })
          else {
            const pi = flatRows.findIndex(r => r.sub === sub)
            setSub(null)
            setKb({ zone: 'main', index: pi >= 0 ? pi : 0 })
          }
          return
        }
        const next = kb.index + (forward ? 1 : -1)
        if (next >= 0 && next < flatRows.length) setKb({ zone: 'main', index: next })
        else setKb({ zone: 'main', index: (kb.index + (forward ? 1 : -1) + flatRows.length) % flatRows.length })
        return
      }
      if (e.key === 'Enter' && kb !== null) {
        e.preventDefault()
        e.stopPropagation()
        if (kb.zone === 'main') flatRows[kb.index]?.run()
        else currentSubRows()[kb.index]?.run()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => { document.removeEventListener('keydown', onKeyDown, true) }
  })

  // 外部点击 / mousedown 关闭（忽略菜单自身、二级 portal、以及「+」触发按钮——触发按钮自身 toggle）。
  useEffect(() => {
    const onDown = (e: globalThis.MouseEvent): void => {
      const target = e.target as Node | null
      if (target === null) return
      if (mainRef.current?.contains(target) || subRef.current?.contains(target)) return
      if (anchorTriggerEl !== null && anchorTriggerEl !== undefined && anchorTriggerEl.contains(target)) return
      closeAll(true)
    }
    document.addEventListener('mousedown', onDown)
    return () => { document.removeEventListener('mousedown', onDown) }
  }, [anchorTriggerEl, closeAll])

  // 打开后聚焦主面板容器，保证键盘导航可用。
  useEffect(() => {
    mainRef.current?.focus({ preventScroll: true })
  }, [])

  const scheduleCloseSub = (): void => {
    clearCloseTimer()
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      if (mainRef.current?.matches(':hover') || subRef.current?.matches(':hover')) return
      setSub(null)
      if (kb?.zone === 'sub') setKb(null)
    }, 150)
  }

  const openSubFromHover = (kind: 'skills' | 'commands'): void => {
    clearCloseTimer()
    setSub(kind)
  }

  const renderRow = (row: RowSpec, index: number) => {
    const Icon = row.icon
    const active = row.sub !== undefined && sub === row.sub
    const isKb = kb !== null && kb.zone === 'main' && kb.index === index
    return (
      <button
        key={row.id}
        ref={(el) => {
          if (el === null) rowRefs.current.delete(row.id)
          else rowRefs.current.set(row.id, el)
        }}
        type="button"
        role="menuitem"
        data-plus-row={row.id}
        data-active={active ? 'true' : 'false'}
        data-kb={isKb ? 'true' : 'false'}
        data-disabled={row.disabled === true ? 'true' : undefined}
        className={css.item}
        onMouseMove={() => { if (kb !== null) setKb(null) }}
        onMouseEnter={() => {
          if (row.sub !== undefined) openSubFromHover(row.sub)
          else scheduleCloseSub()
        }}
        onMouseLeave={(e) => {
          if (row.sub !== undefined) {
            const related = e.relatedTarget as Node | null
            if (related !== null && subRef.current?.contains(related)) return
            scheduleCloseSub()
          }
        }}
        onClick={(e) => {
          e.stopPropagation()
          row.run()
        }}
      >
        <Icon size={15} className={css.icon} strokeWidth={1.8} aria-hidden />
        <span className={css.label}>{row.title}</span>
        <span className={css.desc}>{row.desc}</span>
        <span className={css.sp} />
        {row.chevron
          ? <ChevronRight size={13} className={css.chev} aria-hidden />
          : row.suffix !== undefined ? <span className={css.suffix}>{row.suffix}</span> : null}
      </button>
    )
  }

  const activeSubRows = sub === 'skills' ? skillSubRows : sub === 'commands' ? cmdSubRows : []
  const subFooter = sub === 'skills'
    ? '技能按需注入，不改写系统提示词；再选一次即替换，× 直接移除'
    : '命令名支持直接输入前缀过滤'

  return createPortal(
    <>
      <div
        ref={mainRef}
        tabIndex={-1}
        className={css.panel}
        data-context-plus-main=""
        style={{
          left: pos?.main.left ?? Math.max(8, (anchorTriggerEl?.getBoundingClientRect().left ?? 80)),
          bottom: pos?.main.bottom ?? 120,
          maxHeight: pos?.main.maxHeight ?? 400,
          visibility: pos === null ? 'hidden' : 'visible',
        }}
        onMouseEnter={clearCloseTimer}
      >
        {groups.map((group, gi) => (
          <div key={group[0]?.id ?? gi} style={{ display: 'contents' }}>
            {gi > 0 && (
              <div className={css.divider} role="separator" data-plus-divider="">
                <span className={css.dividerLine} />
              </div>
            )}
            {group.map(row => renderRow(row, flatRows.indexOf(row)))}
          </div>
        ))}
        <div className={css.footDiv} />
        <div className={css.foot}>拖拽文件、粘贴图片、直接敲 @ / # 也能添加</div>
      </div>
      {sub !== null && (
        <div
          ref={subRef}
          className={clsx(css.panel)}
          data-context-plus-sub={sub}
          role="menu"
          aria-label={sub === 'skills' ? '选择 skill' : '命令'}
          style={{
            left: pos?.sub?.left ?? 0,
            top: pos?.sub?.top ?? 0,
            maxHeight: pos?.sub?.maxHeight ?? 360,
            visibility: pos?.sub == null ? 'hidden' : 'visible',
          }}
          onMouseEnter={clearCloseTimer}
          onMouseLeave={(e) => {
            const related = e.relatedTarget as Node | null
            if (related !== null && mainRef.current?.contains(related)) {
              if (kb?.zone === 'sub') setKb(null)
              return
            }
            scheduleCloseSub()
          }}
          onMouseMove={() => { if (kb !== null) setKb(null) }}
        >
          {activeSubRows.map((item, i) => {
            const Icon = item.icon
            const isKb = kb !== null && kb.zone === 'sub' && kb.index === i
            return (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                data-sub-row={item.id}
                data-kb={isKb ? 'true' : 'false'}
                disabled={item.disabled === true}
                className={clsx(css.item, item.disabled === true && css.hintRow)}
                onClick={(e) => {
                  e.stopPropagation()
                  item.run()
                }}
              >
                <Icon size={15} className={css.icon} strokeWidth={1.8} aria-hidden />
                <span className={css.label}>{item.title}</span>
                {item.desc !== '' && <span className={css.desc}>{item.desc}</span>}
                <span className={css.sp} />
                {item.chevron && <ChevronRight size={13} className={css.chev} aria-hidden />}
              </button>
            )
          })}
          <div className={css.footDiv} />
          <div className={css.foot}>{subFooter}</div>
        </div>
      )}
    </>,
    document.body,
  )
}
