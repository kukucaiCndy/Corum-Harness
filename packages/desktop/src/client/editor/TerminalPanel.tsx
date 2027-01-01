/**
 * TerminalPanel — S7 底部终端面板（稿面 `jeAqi` / `PPTfv` / `evjyh` / `Tgtv1` / `tH4cM`）。
 *
 * 归属编辑器列（原则 `HWZyf` / `s7g0JW` / `C0VCP`）：文档流内嵌在 `.editorMain` 内（编辑区之下、
 * 状态栏之上），横贯 A/B 两个分栏，不压资源管理器、不盖全局唯一 1 个状态栏。
 *
 * 终端能力：
 * - 真 xterm.js（`@xterm/xterm` + `@xterm/addon-fit`）+ host `corumTerminal`（node-pty）：
 *   create(cwd) → onOutput($on 'corum/terminal/output') 写 `term.write(data)`（seq 跳号经
 *   snapshot(id, lastSeq) 补帧）→ onData 调 write → ResizeObserver 触发 fit + resize → unmount kill。
 *   接法照参考实现 `corum-ide-panel-bottom-ui/src/client/BottomPanel.tsx`。
 * - shell 平台选路由 host 负责（macOS/Linux 登录 shell，Windows pwsh 探测链）。
 * - 串口 `/dev/ttyUSB0` 与 SSH `10.0.0.8` tab 按稿面渲染但 `disabled`（未装 serialport / ssh2），title 如实说明。
 * - 结束码：订阅 `corum/terminal/exit`（host proc.onExit emit）在 tab 内显示绿/红结束码；
 *   若运行中的旧 host 尚未 emit 该事件，订阅不到则只不显示结束码，不编造退出状态。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal as TerminalIcon, Usb, SquareTerminal, Plus, ChevronDown, Columns2, Square, ChevronUp, X } from 'lucide-react'
import '@xterm/xterm/css/xterm.css'
import type { TerminalCapability } from './corum-terminal-client.ts'
import css from './TerminalPanel.module.css'

/** 终端高度默认与拖拽边界（QBACV「120–520」/ C0VCP「默认 240」）。 */
export const TERMINAL_DEFAULT_HEIGHT = 240
export const TERMINAL_MIN_HEIGHT = 120
export const TERMINAL_MAX_HEIGHT = 520

export function clampTerminalHeight(h: number): number {
  if (!Number.isFinite(h)) return TERMINAL_DEFAULT_HEIGHT
  return Math.min(TERMINAL_MAX_HEIGHT, Math.max(TERMINAL_MIN_HEIGHT, Math.round(h)))
}

interface TerminalSessionItem {
  localId: string
  label: string
  sessionId: string | null
  exited: boolean
  exitCode: number | null
}

export interface TerminalPanelProps {
  terminal: TerminalCapability
  cwd?: string | undefined
  height: number
  maximized: boolean
  /** 每次递增触发一次「焦点进 shell」（I3mG0Q）。 */
  focusSeq: number
  onHeightChange: (height: number) => void
  onToggleMaximize: () => void
  onClose: () => void
}

/** 把设计 token 解析成 xterm 能吃的具体色值（xterm 只接受 #hex / rgba()，见 BottomPanel 踩坑说明）。 */
function buildXtermTheme(): { background: string; foreground: string; cursor: string; cursorAccent: string; selectionBackground: string } {
  const resolveToken = (token: string, fallback: string): string => {
    const v = getComputedStyle(document.body).getPropertyValue(token).trim()
    return v !== '' ? v : fallback
  }
  return {
    background: '#00000000',
    foreground: resolveToken('--dsw-alias-label-primary', '#0E0E1C'),
    cursor: resolveToken('--dsw-alias-label-primary', '#0E0E1C'),
    cursorAccent: '#00000000',
    selectionBackground: resolveToken('--corum-glass-3', 'rgba(128,128,128,0.35)'),
  }
}

interface SessionViewProps {
  terminal: TerminalCapability
  cwd?: string | undefined
  active: boolean
  focusSeq: number
  onMetaChange: (localId: string, patch: Partial<Pick<TerminalSessionItem, 'sessionId' | 'exited' | 'exitCode'>>) => void
  item: TerminalSessionItem
}

/** 单个 shell 会话的真 xterm 实例（非激活会话保留挂载只隐藏，切回 tab 不丢终端缓冲）。 */
function TerminalSessionView({ terminal, cwd, active, focusSeq, item, onMetaChange }: SessionViewProps): React.ReactElement {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const onMetaRef = useRef(onMetaChange)
  onMetaRef.current = onMetaChange

  useEffect(() => {
    const container = hostRef.current
    if (container === null) return

    const term = new Terminal({
      fontFamily: "'JetBrains Mono', 'SFMono-Regular', Menlo, monospace",
      fontSize: 11,
      lineHeight: 1.4,
      cursorBlink: true,
      cursorStyle: 'bar',
      scrollback: 2000,
      allowProposedApi: true,
      theme: buildXtermTheme(),
    })
    termRef.current = term
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(container)

    const themeObserver = new MutationObserver(() => {
      term.options.theme = buildXtermTheme()
    })
    themeObserver.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'style'] })

    let sessionId: string | null = null
    let lastSeq: number | null = null
    let disposeOutput: (() => void) | null = null
    let disposeExit: (() => void) | null = null
    let disposed = false
    let killRequested = false

    const applyFit = (): void => {
      if (disposed || container.clientWidth === 0 || container.clientHeight === 0) return
      try {
        fit.fit()
      } catch {
        return // 隐藏或尚未布局时跳过本轮 fit
      }
      if (sessionId !== null) {
        void terminal.resize(sessionId, term.cols, term.rows).catch(() => {})
      }
    }

    const dataSub = term.onData((data) => {
      if (sessionId !== null) void terminal.write(sessionId, data).catch(() => {})
    })

    const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => { applyFit() }) : null
    resizeObserver?.observe(container)
    applyFit()

    void terminal.create(cwd).then((res) => {
      if (disposed || killRequested) {
        if (res.ok && res.value !== undefined) void terminal.kill(res.value.id).catch(() => {})
        return
      }
      if (!res.ok || res.value === undefined) {
        term.write(`\x1b[31m[终端启动失败: ${res.error?.message ?? 'unknown error'}]\x1b[0m\r\n`)
        return
      }
      sessionId = res.value.id
      onMetaRef.current(item.localId, { sessionId })

      disposeOutput = terminal.onOutput(({ id, data, seq }) => {
        if (disposed || id !== sessionId) return
        if (lastSeq !== null && seq > lastSeq + 1) {
          void terminal.snapshot(sessionId, lastSeq).then((snap) => {
            if (disposed || !snap.ok || snap.value === undefined) return
            term.write(snap.value.data)
            lastSeq = snap.value.seq
          }).catch(() => { /* 补帧失败不阻塞实时输出 */ })
          return
        }
        term.write(data)
        lastSeq = seq
      })

      // 退出事件（host corum/terminal/exit）：记录结束码供 tab 显示绿/红，并向终端写提示。
      try {
        disposeExit = terminal.onExit(({ id, exitCode }) => {
          if (disposed || id !== sessionId) return
          onMetaRef.current(item.localId, { exited: true, exitCode })
          term.write(`\r\n\x1b[2m[进程已退出，结束码 ${exitCode}]\x1b[0m\r\n`)
        })
      } catch {
        // 旧 host / 未注册退出事件：不显示结束码，不影响正常终端输入输出。
      }

      applyFit()
      if (active) term.focus()
    }).catch((error) => {
      if (!disposed) term.write(`\x1b[31m[终端启动失败: ${String(error)}]\x1b[0m\r\n`)
    })

    return () => {
      disposed = true
      termRef.current = null
      disposeOutput?.()
      disposeExit?.()
      themeObserver.disconnect()
      resizeObserver?.disconnect()
      dataSub.dispose()
      if (sessionId !== null) void terminal.kill(sessionId).catch(() => {})
      else killRequested = true
      term.dispose()
    }
    // 每个会话只建一次 pty；激活/focusSeq 变化走下方 focus effect。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 切换会话或外部请求焦点时把键盘焦点送进 xterm（I3mG0Q「焦点进 shell」）。
  useEffect(() => {
    if (active) termRef.current?.focus()
  }, [active, focusSeq])

  return (
    <div className={css.termHost} hidden={!active} data-terminal-session={item.localId} data-session-id={item.sessionId ?? undefined} ref={hostRef} />
  )
}

export function TerminalPanel({ terminal, cwd, height, maximized, focusSeq, onHeightChange, onToggleMaximize, onClose }: TerminalPanelProps): React.ReactElement {
  const nextIdRef = useRef(2)
  const [sessions, setSessions] = useState<TerminalSessionItem[]>(() => [{ localId: 'term-1', label: 'zsh', sessionId: null, exited: false, exitCode: null }])
  const [activeLocalId, setActiveLocalId] = useState('term-1')

  const handleMetaChange = useCallback((localId: string, patch: Partial<Pick<TerminalSessionItem, 'sessionId' | 'exited' | 'exitCode'>>) => {
    setSessions(prev => prev.map(s => (s.localId === localId ? { ...s, ...patch } : s)))
  }, [])

  const addShellSession = useCallback(() => {
    const n = nextIdRef.current++
    const localId = `term-${n}`
    setSessions(prev => [...prev, { localId, label: n === 1 ? 'zsh' : `zsh ${n}`, sessionId: null, exited: false, exitCode: null }])
    setActiveLocalId(localId)
  }, [])

  /** 关掉会话 tab：从列表移除即卸载对应 xterm 视图（其 cleanup 调 host kill）。 */
  const removeSession = useCallback((localId: string) => {
    const next = sessions.filter(s => s.localId !== localId)
    setSessions(next)
    if (!next.some(s => s.localId === activeLocalId) && next.length > 0) {
      setActiveLocalId(next[next.length - 1].localId)
    }
  }, [sessions, activeLocalId])

  // 最后一个 tab 被关掉时收起面板（不自动重开新 shell 浪费会话）。
  useEffect(() => {
    if (sessions.length === 0) onClose()
  }, [sessions.length, onClose])

  /** sash 拖拽改高（120–520 夹紧；到 120 停住不自动收起；setPointerCapture try/catch + window 兜底）。 */
  const onSashPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    const sash = e.currentTarget
    const startY = e.clientY
    const startHeight = height
    const pointerId = e.pointerId
    try { if (pointerId !== undefined) sash.setPointerCapture(pointerId) } catch { /* 合成事件/指针已释放时走 window 监听 */ }
    const prevCursor = document.body.style.cursor
    const prevUserSelect = document.body.style.userSelect
    document.body.style.cursor = 'row-resize'
    document.body.style.userSelect = 'none'

    const onMove = (ev: PointerEvent): void => {
      ev.preventDefault()
      // sash 在面板上方：向上拖（clientY 减小）面板增高。
      onHeightChange(clampTerminalHeight(startHeight + (startY - ev.clientY)))
    }
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onUp, true)
      try { if (pointerId !== undefined) sash.releasePointerCapture(pointerId) } catch { /* 已释放时忽略 */ }
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevUserSelect
    }
    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('pointerup', onUp, true)
    window.addEventListener('pointercancel', onUp, true)
  }, [height, onHeightChange])

  return (
    <>
      <div
        className={css.termSash}
        role="separator"
        aria-orientation="horizontal"
        aria-label="调节终端面板高度"
        data-terminal-sash=""
        onPointerDown={onSashPointerDown}
      />
      <div
        className={css.termPanel}
        style={{ height: `${maximized ? TERMINAL_MAX_HEIGHT : clampTerminalHeight(height)}px` }}
        data-terminal-panel=""
        data-terminal-height={maximized ? 'max' : clampTerminalHeight(height)}
      >
        <div className={css.termTabs} data-terminal-tabs="">
          {sessions.map(s => {
            const isOn = s.localId === activeLocalId
            return (
              <div
                key={s.localId}
                role="tab"
                aria-selected={isOn}
                tabIndex={isOn ? 0 : -1}
                className={`${css.termTab}${isOn ? ` ${css.termTabOn}` : ''}`}
                data-terminal-tab={s.label}
                onClick={() => { setActiveLocalId(s.localId) }}
              >
                <span className={css.termTabIcon}><TerminalIcon size={12} strokeWidth={1.8} /></span>
                <span className={css.termTabLabel}>{s.label}</span>
                {s.exited && s.exitCode !== null && (
                  <span
                    className={`${css.termExitCode} ${s.exitCode === 0 ? css.termExitOk : css.termExitErr}`}
                    data-exit-code={s.exitCode}
                    data-exit-tone={s.exitCode === 0 ? 'ok' : 'err'}
                  >
                    {s.exitCode}
                  </span>
                )}
                <span
                  role="button"
                  tabIndex={-1}
                  aria-label="关闭此终端会话"
                  title="终止并关闭此会话"
                  className={css.termTabClose}
                  data-terminal-tab-close={s.localId}
                  onClick={(ev) => { ev.stopPropagation(); removeSession(s.localId) }}
                >
                  <X size={9} strokeWidth={2} />
                </span>
              </div>
            )
          })}
          {/* 串口 / SSH：稿面渲染 tab，本轮未装 serialport / ssh2 ⇒ 如实 disabled + title 说明 */}
          <button type="button" className={css.termTab} disabled title="串口会话需要 serialport 依赖，本轮未接入" data-terminal-tab-disabled="serial">
            <span className={css.termTabIcon}><Usb size={12} strokeWidth={1.8} /></span>
            <span className={css.termTabLabel}>/dev/ttyUSB0</span>
          </button>
          <button type="button" className={css.termTab} disabled title="SSH 会话需要 ssh2 依赖，本轮未接入" data-terminal-tab-disabled="ssh">
            <span className={css.termTabIcon}><SquareTerminal size={12} strokeWidth={1.8} /></span>
            <span className={css.termTabLabel}>10.0.0.8</span>
          </button>
          {/* `VS1OB` tab-add：44×22，plus + chevron-down；点击新建本地 shell 会话 */}
          <button type="button" className={css.termTabAdd} title="新建 shell 会话" data-terminal-tab-add="" onClick={addShellSession}>
            <Plus size={12} strokeWidth={1.8} />
            <ChevronDown size={12} strokeWidth={1.8} />
          </button>
          <div className={css.termSpacer} />
          <div className={css.termPanelActions}>
            <button type="button" className={css.termPanelBtn} title="分屏（新建 shell 会话）" aria-label="终端分屏" data-terminal-action="split" onClick={addShellSession}>
              <Columns2 size={13} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              className={css.termPanelBtn}
              title="终止当前 shell 会话"
              aria-label="终止终端"
              data-terminal-action="kill"
              onClick={() => { if (activeLocalId !== '') removeSession(activeLocalId) }}
            >
              <Square size={13} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              className={css.termPanelBtn}
              title={maximized ? '还原终端高度' : '最大化终端（切换高度）'}
              aria-label={maximized ? '还原终端' : '最大化终端'}
              aria-pressed={maximized}
              data-terminal-action="maximize"
              onClick={onToggleMaximize}
            >
              <ChevronUp size={13} strokeWidth={1.8} />
            </button>
            <button type="button" className={css.termPanelBtn} title="收起终端面板（⌃`）" aria-label="收起终端" data-terminal-action="collapse" onClick={onClose}>
              <X size={13} strokeWidth={1.8} />
            </button>
          </div>
        </div>
        {/* `Tgtv1` 终端内容区：fill_container × fill_container · vertical · pad [8,12] —— 真 xterm.js */}
        <div className={css.termBody} data-terminal-body="">
          {sessions.map(s => (
            <TerminalSessionView
              key={s.localId}
              item={s}
              terminal={terminal}
              cwd={cwd}
              active={s.localId === activeLocalId}
              focusSeq={focusSeq}
              onMetaChange={handleMetaChange}
            />
          ))}
        </div>
      </div>
    </>
  )
}
