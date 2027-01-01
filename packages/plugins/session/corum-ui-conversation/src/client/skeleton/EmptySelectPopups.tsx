/**
 * 空态 S2 选择态浮层（`AI 会话.pen` → `pg00474` → `SqXhJ`）：
 * - `f4BGfX` Agent 浮层（330 宽，标题「选择 Agent」，选项行高 47，iconbox 26 + 名 13/600 +
 *   岗位 11 + Check 14，选中行 `$brand-bg`）；
 * - `G7DHGm` 权限浮层（372 宽，标题「访问权限」，档位按真实 preset 表排，中文标准名 +
 *   设计描述，「完全访问」带「高风险」tag）。
 *
 * 浮层通过 portal 挂到 `document.body` 用 `position: fixed` 定位：
 * - 底边恒贴在输入卡（`[data-composer-card]`）顶边上方 **12px**（`bottom = innerHeight - cardTop + 12`）；
 * - 左缘与各自触发胶囊外框左缘严格重合（`left = triggerRect.left`）；
 * - 选项变多只向上长（`bottom` 锚定），不推挤输入框、不遮输入框。
 *
 * 两套空态入口（无会话草稿卡 `EmptyStateHero` 与 blank 会话真 `InputBar`）共用本模块，
 * 保证工具排胶囊样式与 S2 浮层外观完全一致。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  Bot, Check, CheckCheck, ChevronDown, Compass, EyeOff, Folder, FolderOpen, Lock, Search, Shield, Terminal, Zap,
} from 'lucide-react'
import { RiskConfirmation } from '@deepseek-ai/dsh-client-ui-primitives'
import type { AgentOption, ComposerBarProps, WorkspaceOption } from '../contract/slots.ts'
import { permissionGlyph } from './permission-glyphs.tsx'
import css from './EmptySelectPopups.module.css'

/** 「自动审批」：设计稿固定第 3 行，宿主 preset 列表未接入该项时补画占位 id。 */
export const AUTO_APPROVE_ID = 'auto-approve'
export const FULL_ACCESS_ID = 'danger-full-access'
export const PERMISSION_UNAVAILABLE_TEXT = '当前功能还未接入'

/** `access.confirm.*` 中文原文（与 `locales.ts` 的 zh 字典逐字一致），未传 `t` 时的回落。 */
const ZH_CONFIRM_FALLBACK: Record<string, string> = {
  'access.confirm.title': '确认启用完全权限？',
  'access.confirm.description': '启用完全权限后，智能体将减少确认步骤，并且可以直接执行更多操作，包括敏感操作、文件修改或外部命令。仅建议在你信任当前任务时使用。',
  'access.confirm.acknowledge': '我已了解风险，并愿意继续',
  'access.confirm.cancel': '取消',
  'access.confirm.enable': '启用完全权限',
  'close': '关闭',
}

/** 权限档位的 S2 展示元数据（提交值仍是真实 preset id）。 */
export interface PermissionMeta {
  readonly label: string
  readonly desc: string
  readonly icon: 'eye-off' | 'shield' | 'check-check' | 'zap' | 'preset'
  readonly warn?: boolean
  /** 设计四档顺序权重（未识别的自定义档位排在后面）。 */
  readonly order: number
}

const PERMISSION_META: Record<string, PermissionMeta> = {
  'read-only': { label: '只读', desc: '只能读取文件，不做任何修改', icon: 'eye-off', order: 0 },
  'workspace-write': { label: '工作区读写', desc: '可在工作目录内读写文件', icon: 'shield', order: 1 },
  'auto-approve': { label: '自动审批', desc: '工作区内工具调用免逐次确认，越界仍会询问', icon: 'check-check', order: 2 },
  'auto-approval': { label: '自动审批', desc: '工作区内工具调用免逐次确认，越界仍会询问', icon: 'check-check', order: 2 },
  'danger-full-access': { label: '完全访问', desc: '不受限制，可访问工作区外文件', icon: 'zap', warn: true, order: 3 },
}

export function permissionMetaOf(id: string, fallbackName?: string, fallbackDesc?: string): PermissionMeta {
  const hit = PERMISSION_META[id]
  if (hit !== undefined) return hit
  return { label: fallbackName !== undefined && fallbackName !== '' ? fallbackName : id, desc: fallbackDesc ?? '', icon: 'preset', order: 50 }
}

/** 把真实 preset 列表按设计四档顺序排好，并固定补画尚未接入的「自动审批」行。 */
export function orderPermissionOptions<T extends { readonly id: string; readonly name: string; readonly description?: string }>(
  options: readonly T[],
): readonly (T & { readonly meta: PermissionMeta })[] {
  const hasAutoApprove = options.some(o => o.id === AUTO_APPROVE_ID || o.id === 'auto-approval')
  const withAutoApprove = hasAutoApprove
    ? options
    : [...options, { id: AUTO_APPROVE_ID, name: '自动审批' } as unknown as T]
  return withAutoApprove
    .map((o) => ({ ...o, meta: permissionMetaOf(o.id, o.name, o.description) }))
    .sort((a, b) => a.meta.order - b.meta.order)
}

function renderPermRowIcon(meta: PermissionMeta): ReactNode {
  if (meta.icon === 'eye-off') return <EyeOff size={14} />
  if (meta.icon === 'shield') return <Shield size={14} />
  if (meta.icon === 'check-check') return <CheckCheck size={14} />
  if (meta.icon === 'zap') return <Zap size={14} />
  return permissionGlyph(meta.icon === 'preset' ? 'workspace-write' : '') ?? <Shield size={14} />
}

/** 浮层锚定信息：底边贴输入卡顶上方 12px、左缘对齐触发器左缘。 */
function usePopupAnchor(open: boolean, triggerRef: React.RefObject<HTMLElement | null>) {
  const [pos, setPos] = useState<{ left: number; bottom: number } | null>(null)

  useEffect(() => {
    if (!open) { setPos(null); return }
    setPos({ left: 0, bottom: 0 })
    const measure = (): void => {
      const trigger = triggerRef.current
      if (trigger === null || typeof trigger.getBoundingClientRect !== 'function') return
      const tr = trigger.getBoundingClientRect()
      const card = typeof trigger.closest === 'function' ? trigger.closest('[data-composer-card]') : null
      const cardTop = card !== null && typeof card.getBoundingClientRect === 'function'
        ? card.getBoundingClientRect().top
        : tr.top
      setPos({ left: tr.left, bottom: (window.innerHeight ?? 0) - cardTop + 12 })
    }
    measure()
    window.addEventListener?.('resize', measure)
    window.addEventListener?.('scroll', measure, true)
    return () => {
      window.removeEventListener?.('resize', measure)
      window.removeEventListener?.('scroll', measure, true)
    }
  }, [open, triggerRef])

  return pos
}

/** Agent 岗位图标映射：研究 → compass/search，工作/编码/开发 → terminal，默认 bot。 */
function agentIconOf(a: Pick<AgentOption, 'name' | 'title' | 'dimension'>): ReactNode {
  const text = `${a.name} ${a.title ?? ''} ${a.dimension ?? ''}`
  if (/研究|调研|分析/.test(text)) return <Compass size={14} />
  if (/工作|编码|开发|工程/.test(text)) return <Terminal size={14} />
  return <Bot size={14} />
}

/** S2 Agent 胶囊 + 330 浮层。 */
export function HeroAgentSelect({ agents, value, onChange, defaultOption = '默认 Agent（跟随设置）', disabled = false }: {
  agents: readonly AgentOption[]
  /** 当前 profileId 或 preset id；'' = 默认/跟随设置。 */
  value: string
  onChange: (id: string) => void
  /** 缺省项文案；传 null 不渲染顶部缺省行（blank 会话已绑定具体 preset 时用）。 */
  defaultOption?: string | null
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popupRef = useRef<HTMLDivElement>(null)
  const pos = usePopupAnchor(open, triggerRef)
  // 当前选中项置顶（浮层打开即能看到选中勾，不必滚长列表找），其余保持原相对顺序。
  const selectable = [...agents.filter(a => a.id === value), ...agents.filter(a => a.id !== value)]
  const selected = agents.find(a => a.id === value)
  const triggerText = selected !== undefined
    ? selected.name
    : (value !== '' && defaultOption === null ? value : (defaultOption ?? '默认 Agent'))

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node
      if (popupRef.current?.contains(target) === true || rootRef.current?.contains(target) === true) return
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  return (
    <div className={css.wrap} ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={css.agentTrigger}
        data-open={open ? 'true' : undefined}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="选择执行 Agent"
        title={triggerText}
        disabled={disabled}
        onClick={() => { setOpen(o => !o) }}
      >
        <Bot size={14} className={css.agentTriggerIcon} />
        <span className={css.triggerName}>{triggerText}</span>
        <ChevronDown size={14} className={css.chevron} />
      </button>
      {open && pos !== null && typeof document !== 'undefined' && createPortal(
        <div
          ref={popupRef}
          className={css.popup}
          style={{ left: pos.left, bottom: pos.bottom }}
          role="menu"
          aria-label="选择 Agent"
          data-empty-agent-popup=""
        >
          <div className={css.popupHead}>选择 Agent</div>
          <div className={css.list}>
            {defaultOption !== null && (
              <button
                type="button"
                className={css.opt}
                role="menuitemradio"
                aria-checked={value === '' || undefined}
                data-active={value === '' || undefined}
                onClick={() => { onChange(''); setOpen(false) }}
              >
                <span className={css.iconbox} data-selected={value === '' || undefined}><Bot size={14} /></span>
                <span className={css.optCol}>
                  <span className={css.optName}>{defaultOption}</span>
                  <span className={css.optDesc}>跟随全局默认预设</span>
                </span>
                {(value === '' || undefined) && <Check size={14} className={css.optCheck} />}
              </button>
            )}
            {selectable.map((a) => {
              const active = a.id === value
              return (
                <button
                  key={a.id}
                  type="button"
                  className={css.opt}
                  role="menuitemradio"
                  aria-checked={active || undefined}
                  data-active={active || undefined}
                  onClick={() => { onChange(a.id); setOpen(false) }}
                >
                  <span className={css.iconbox} data-selected={active || undefined}>{agentIconOf(a)}</span>
                  <span className={css.optCol}>
                    <span className={css.optName}>{a.name}</span>
                    <span className={css.optDesc}>{a.title ?? a.dimension ?? '通用'}</span>
                  </span>
                  {active && <Check size={14} className={css.optCheck} />}
                </button>
              )
            })}
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}

/**
 * 空态工作区胶囊 + `menu · 工作区` 330 浮层（`AI 会话.pen` → `pg00474` `devtQ` S1b / S1c / S1d）。
 *
 * - S1c 可选（`jTmpJ`）：folder 14 `$label-secondary` + 13/500 + chevron-down 14 `$label-tertiary`，
 *   默认「无工作区」，点开浮层选「无工作区」或已加进侧栏的工作区；
 * - S1b 锁定（`MFlf5`）：folder-open 14 `$brand-text` + 工作区名 13/500 `$label-primary` + lock 11
 *   `$label-tertiary`，无 chevron、点击不弹浮层（不可改）；
 * - 首条消息发出后本组件随空态工具排自然退场，不存在激活会话的锁定态。
 */
export function HeroWorkspaceSelect({ workspaces, selectedPath, lockedWorkspace = null, onChange }: {
  workspaces: readonly WorkspaceOption[]
  /** 可选态当前选中的 cwd（'' = 无工作区）。 */
  selectedPath: string
  /** 非 null 时渲染 S1b 锁定态胶囊。 */
  lockedWorkspace?: { readonly id: string; readonly title: string; readonly path: string } | null
  onChange: (cwd: string) => void
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popupRef = useRef<HTMLDivElement>(null)
  const pos = usePopupAnchor(open && lockedWorkspace === null, triggerRef)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node
      if (popupRef.current?.contains(target) === true || rootRef.current?.contains(target) === true) return
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  if (lockedWorkspace !== null) {
    return (
      <div className={css.wrap}>
        <button
          type="button"
          className={`${css.wsTrigger} ${css.wsTriggerLocked}`}
          disabled
          aria-label="选择工作区"
          data-locked="true"
          title={lockedWorkspace.title}
        >
          <FolderOpen size={14} className={css.wsLockedIcon} />
          <span className={`${css.triggerName} ${css.wsLockedLabel}`}>{lockedWorkspace.title}</span>
          <Lock size={11} className={css.wsLock} />
        </button>
      </div>
    )
  }

  const selected = workspaces.find(w => w.path === selectedPath)
  const triggerLabel = selected?.title ?? '无工作区'
  // 防御层：selectedPath 不命中任何已注册工作区时视同 ''（无工作区），保证高亮/勾选与触发文案一致。
  const effectiveSelectedPath = selected !== undefined ? selectedPath : ''

  return (
    <div className={css.wrap} ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={css.wsTrigger}
        data-open={open ? 'true' : undefined}
        data-locked="false"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="选择工作区"
        title={triggerLabel}
        onClick={() => { setOpen(o => !o) }}
      >
        <Folder size={14} className={css.wsIcon} />
        <span className={css.triggerName}>{triggerLabel}</span>
        <ChevronDown size={14} className={css.wsChevron} />
      </button>
      {open && pos !== null && typeof document !== 'undefined' && createPortal(
        <div
          ref={popupRef}
          className={css.wsPopup}
          style={{ left: pos.left, bottom: pos.bottom, '--ws-popup-bottom': `${pos.bottom}px` } as React.CSSProperties}
          role="menu"
          aria-label="工作区"
          data-empty-workspace-popup=""
        >
          <button
            type="button"
            className={`${css.wsOpt} ${effectiveSelectedPath === '' ? css.wsOptActive : ''}`}
            role="menuitemradio"
            aria-checked={effectiveSelectedPath === '' || undefined}
            data-workspace-cwd=""
            onClick={() => { onChange(''); setOpen(false) }}
          >
            <Folder size={15} className={effectiveSelectedPath === '' ? css.wsOptIconActive : css.wsOptIcon} />
            <span className={css.wsOptLabel}>{'无工作区'}</span>
            {effectiveSelectedPath === '' && <Check size={13} className={css.wsOptCheck} />}
          </button>
          <div className={css.wsDivider}><div className={css.wsDividerLine} /></div>
          {workspaces.map((w) => {
            const active = w.path === effectiveSelectedPath
            return (
              <button
                key={w.id}
                type="button"
                className={`${css.wsOpt} ${active ? css.wsOptActive : ''}`}
                role="menuitemradio"
                aria-checked={active || undefined}
                data-workspace-cwd={w.path}
                onClick={() => { onChange(w.path); setOpen(false) }}
              >
                {active ? <FolderOpen size={15} className={css.wsOptIconActive} /> : <Folder size={15} className={css.wsOptIcon} />}
                <span className={css.wsOptLabel}>{w.title}</span>
                {active && <Check size={13} className={css.wsOptCheck} />}
              </button>
            )
          })}
          <div className={css.wsFootDiv} />
          <div className={css.wsFoot}>
            <span className={css.wsFootText}>{'只列已加进侧栏的工作区 · 选「无工作区」= 散会话'}</span>
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}

/** S2 权限胶囊 + 372 浮层。 */
export function HeroPermissionSelect({ options, value, onChange, disabled = false, onNotify, t }: {
  options: readonly { readonly id: string; readonly name: string; readonly description?: string }[]
  value: string
  onChange: (id: string) => void
  disabled?: boolean
  /** 「自动审批」未接入提示回调；未传时组件内置轻量 toast。 */
  onNotify?: (text: string) => void
  /** 会话 locale `t`（RiskConfirmation 文案）；缺省用 zh 原文。 */
  t?: ComposerBarProps['t']
}) {
  const [open, setOpen] = useState(false)
  const [confirmation, setConfirmation] = useState<string | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)
  const [localToast, setLocalToast] = useState<{ seq: number; text: string } | null>(null)
  const toastSeq = useRef(0)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popupRef = useRef<HTMLDivElement>(null)
  const pos = usePopupAnchor(open, triggerRef)
  const ordered = orderPermissionOptions(options)
  const currentId = value
  const currentOpt = ordered.find(o => o.id === currentId)
  const currentMeta = permissionMetaOf(currentId, currentOpt?.name, currentOpt?.description)
  const triggerLabel = currentMeta.label

  useEffect(() => {
    if (localToast === null) return
    const timer = setTimeout(() => { setLocalToast(null) }, 3000)
    return () => { clearTimeout(timer) }
  }, [localToast])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node
      if (popupRef.current?.contains(target) === true || rootRef.current?.contains(target) === true) return
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const choose = (id: string): void => {
    setOpen(false)
    if (id === AUTO_APPROVE_ID || id === 'auto-approval') {
      if (onNotify !== undefined) {
        onNotify(PERMISSION_UNAVAILABLE_TEXT)
      } else {
        toastSeq.current += 1
        setLocalToast({ seq: toastSeq.current, text: PERMISSION_UNAVAILABLE_TEXT })
      }
      return
    }
    if (id === FULL_ACCESS_ID) {
      setAcknowledged(false)
      setConfirmation(id)
      return
    }
    if (id === currentId) return
    onChange(id)
  }

  const closeConfirmation = (): void => {
    setAcknowledged(false)
    setConfirmation(null)
  }

  const confirmFullAccess = (): void => {
    if (disabled || !acknowledged || confirmation === null) return
    const id = confirmation
    closeConfirmation()
    onChange(id)
  }

  const tr = (key: string): string => {
    if (t === undefined) return ZH_CONFIRM_FALLBACK[key] ?? key
    return t(key as Parameters<NonNullable<ComposerBarProps['t']>>[0])
  }

  return (
    <div className={css.wrap} ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={css.permTrigger}
        data-open={open ? 'true' : undefined}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="选择访问权限"
        title={triggerLabel}
        disabled={disabled}
        onClick={() => { setOpen(o => !o) }}
      >
        <span className={css.permTriggerIcon}>{permissionGlyph(currentId)}</span>
        <span className={css.triggerName}>{triggerLabel}</span>
        <ChevronDown size={14} className={css.chevron} />
      </button>
      {open && pos !== null && typeof document !== 'undefined' && createPortal(
        <div
          ref={popupRef}
          className={`${css.popup} ${css.permPopup}`}
          style={{ left: pos.left, bottom: pos.bottom }}
          role="menu"
          aria-label="访问权限"
          data-empty-perm-popup=""
        >
          <div className={css.popupHead}>访问权限</div>
          <div className={css.list}>
            {ordered.map((o) => {
              const active = o.id === currentId
              return (
                <button
                  key={o.id}
                  type="button"
                  className={css.opt}
                  role="menuitemradio"
                  aria-checked={active || undefined}
                  data-active={active || undefined}
                  data-permission-id={o.id}
                  onClick={() => { choose(o.id) }}
                >
                  <span className={css.iconbox} data-selected={active || undefined}>{renderPermRowIcon(o.meta)}</span>
                  <span className={css.optCol}>
                    <span className={css.optName}>{o.meta.label}</span>
                    <span className={css.optDesc}>{o.meta.desc}</span>
                  </span>
                  <span className={css.optRight}>
                    {o.meta.warn === true && <span className={css.warnTag}>高风险</span>}
                    {active && <Check size={14} className={css.optCheck} />}
                  </span>
                </button>
              )
            })}
          </div>
        </div>,
        document.body,
      )}
      {localToast !== null && typeof document !== 'undefined' && createPortal(
        <div
          key={localToast.seq}
          className={css.localToast}
          role="status"
          data-permission-unavailable-toast=""
        >
          {localToast.text}
        </div>,
        document.body,
      )}
      <RiskConfirmation
        open={confirmation !== null}
        title={tr('access.confirm.title')}
        description={tr('access.confirm.description')}
        acknowledgeLabel={tr('access.confirm.acknowledge')}
        cancelLabel={tr('access.confirm.cancel')}
        closeLabel={tr('close')}
        confirmLabel={tr('access.confirm.enable')}
        acknowledged={acknowledged}
        disabled={disabled}
        onAcknowledgedChange={setAcknowledged}
        onCancel={closeConfirmation}
        onConfirm={confirmFullAccess}
      />
    </div>
  )
}
