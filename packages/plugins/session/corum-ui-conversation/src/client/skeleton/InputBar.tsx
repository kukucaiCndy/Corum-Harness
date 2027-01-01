/** The default composer body: the 'conversation.composer.bar' slot entry.
 * Machine state arrives through the standard provide channel
 * (useInput + inputActions); the keyboard/DOM command face and stop arrive
 * through this entry's own inject, whose hooks compartment binds
 * useNotices/useLexicon; layout-phase inputs (variant and placeholder) ride
 * the owner props. Session facts
 * (running/removed/promptError) are self-selected via useSession.
 *
 * The text surface is the shell-owned Lexical editor bound here through
 * ComposerContentEditable; chips render as decorator portals, and the
 * keymap registers submit/menu/paste gestures on the editor command layer.
 * The no-session state renders the SAME div inert as the Workspace-picker
 * trigger instead of a parallel tree.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, CSSProperties, KeyboardEvent, MouseEvent, ReactNode } from 'react'
import clsx from 'clsx'
import { Sparkles } from 'lucide-react'
import {
  IconCloseOutlineMedium, IconPlusOutlineMedium, IconWarningOutlineMedium, Toast, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
// Type-only: the `plan` projection key merge (the TodoDock posture — the
// composer reads a host-computed value; the domain owns the key).
import type {} from '@deepseek-ai/dsh-plan-mode/client'
// Type-only: the `goal` projection key merge (hint disambiguation).
import type {} from '@deepseek-ai/dsh-goal/client'
// Type-only: the `sessionStats` projection key merge（角封「7 轮 / 5 步」读数）。
import type {} from '@deepseek-ai/dsh-session-stats/client'
// The `imageLimits` projection key merge (intake pre-check) arrives with the
// wire types: apiproxy's sessions contract declares it, and client-runtime's
// api-remotes import already places it in every client program.
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ComposerBarProps } from '../contract/slots.ts'
import { contextOccupancy } from '../context-occupancy.ts'
import { DEFAULT_SEAL_PERCENT, Seal } from './Seal.tsx'
import { HeroPermissionSelect } from './EmptySelectPopups.tsx'
import { ContextPlusMenu } from './ContextPlusMenu.tsx'
import type { ContextSkillItem } from './ContextPlusMenu.tsx'
import {
  SealCard, countSealCompressions, deriveSealSubagents,
  type SealCardSegment, type SealCardSubagent, type SealChildSessionState, type SealCompactionNodeLike,
} from './SealCard.tsx'
import { ComposerContentEditable } from '../input/editor/ComposerContentEditable.tsx'
import { DecoratorPortals } from '../input/editor/DecoratorPortals.tsx'
import { registerComposerKeymap } from '../input/editor/keymap.ts'
import { attachmentErrorText, imageSizeText } from '../image-labels.ts'
import { PermissionSelect } from './PermissionSelect.tsx'
import type { PermissionSelectValue } from './PermissionSelect.tsx'
import { watchSealOutsideDismiss } from './seal-dismiss.ts'
import css from './InputBar.module.css'

export type InputBarProps = ComposerBarProps & {
  /** 跨包标准钩子（`corum-ui-chat` 经 SessionStandardProps 注入）；窄接口避免跨包运行时耦合。 */
  useChat?: <T>(selector: (snapshot: ChatCompactionSnapshot) => T) => T
}

/** `useChat` 快照窄结构：只需节点遍历（兼容 `ChatNodeStore.values()` 与 Map）。 */
interface ChatCompactionSnapshot {
  readonly nodes: { values(): Iterable<SealCompactionNodeLike> }
}

const ABSENT_CHAT_SNAPSHOT: ChatCompactionSnapshot = { nodes: { values: () => [] } }
const selectAbsentChat = <T,>(selector: (snapshot: ChatCompactionSnapshot) => T): T => selector(ABSENT_CHAT_SNAPSHOT)
const selectSealCompressions = (snapshot: ChatCompactionSnapshot): number => countSealCompressions(snapshot.nodes.values())

/** Minimum exact context-window ratio required before a manual `/compact` is allowed. */
export const MANUAL_COMPACT_MIN_RATIO = 0.35

/**
 * Resolve why a manual compaction must be blocked right now, or null when allowed.
 * @param occupancy - current token-meter occupancy (usedTokens / contextWindow).
 * @param inProgress - whether a previous manual compaction is still in flight.
 * @returns user-facing Chinese block reason, or null to proceed with `/compact`.
 */
export function manualCompactBlockReason(
  occupancy: { usedTokens: number; contextWindow: number } | null,
  inProgress?: boolean,
): string | null {
  if (inProgress) return '正在压缩中，请稍候'
  if (occupancy === null || occupancy.contextWindow <= 0) {
    return '上下文占用数据尚未就绪，请稍后再试'
  }
  const ratio = occupancy.usedTokens / occupancy.contextWindow
  if (ratio < MANUAL_COMPACT_MIN_RATIO) {
    return `当前上下文占用约 ${String(Math.round(ratio * 100))}%，达到 35% 后才能再次压缩`
  }
  return null
}

/**
 * fork（corum）2026-11-21：`hooks.connectionState` 缺席时占位的选择器钩子。
 *
 * 与 `apply.ts` 的 `ABSENT_LEXICON` / `ABSENT_MENU_LAUNCHER` 同一纪律：缺席座位
 * 用**恒定**空实现，让钩子调用无条件执行、顺序稳定（React 规则）。
 * @returns 恒为 undefined（本机没有连接服务 ⇒ 按「连接正常」处理）。
 */
const ABSENT_CONNECTION_STATE = {
  getSnapshot: (): undefined => undefined,
  subscribe: () => () => {},
}

export const InputBar = memo(function InputBar({
  useSession, useInput, inputActions, keyboard, addFiles, removeAttachment, resolveDraftAttachments,
  retryFileUpload,
  resolveSubmitMode, toggleCommandMenu, stop, subagentChildrenCount, command, t,
  renderSlot, useFileUploads, useNotices, useLexicon, useMenuLauncher,
  useConnectionState, useSessions,
  useChat,
  listSkills, openSkillMenu,
  dismissNotice, useProjection, sessionId, variant, disabled: inert = false, blocked,
  heroSeal = false,
  workspacePickerOpen = false, onRequestWorkspace,
  placeholder, accessory, toolbarLeading, polishDraft, polishDraftText, permissionPresets,
}: InputBarProps) {
  const input = useInput(s => s)
  const notice = useNotices(s => s)
  /**
   * fork（corum）2026-11-21：后台连通性。
   *
   * `undefined`（没有 connection 服务 / 还没出首个结果）与 `connected` 一律按
   * 「正常」处理 —— 只有明确 `disconnected` / `connecting` 才降级，避免把
   * 极简壳与测试台拖进降级分支。
   *
   * 钩子**必须无条件调用**：`hooks.connectionState` 是可选项，缺席时拿到的 prop
   * 是 `undefined`，但钩子调用顺序不能随渲染变化（React 规则、本项目也有纪律：
   * 缺席座位用恒定空实现占位，不把它写进条件分支）。所以先取一个恒定的空实现，
   * 再统一调用一次。
   */
  const readConnectionState = useConnectionState ?? ABSENT_CONNECTION_STATE
  const connectionState = readConnectionState(s => s) ?? 'connected'
  const hostOffline = connectionState !== 'connected'
  // info 提示是常驻灰字：必须自己过期（8s），否则会一直挂在那里（用户实测报障）。
  useEffect(() => {
    if (notice?.level !== 'info' || dismissNotice === undefined) return undefined
    const timer = setTimeout(() => { dismissNotice() }, 8000)
    return () => { clearTimeout(timer) }
  }, [notice, dismissNotice])
  void useLexicon // hook seat stays bound by the inject compartment; text-ref decoration rides the shell's editor transforms
  // 指令菜单是否打开（canSteerQueue 仍要用；＋ 弹窗本身自管展开态）。
  const commandMenuOpen = useMenuLauncher(source => source === 'command')
  const [ctxOpen, setCtxOpen] = useState(false)
  const ctxMenuRef = useRef<HTMLDivElement | null>(null)
  const plusButtonRef = useRef<HTMLButtonElement | null>(null)
  const [ctxSkills, setCtxSkills] = useState<readonly ContextSkillItem[]>([])
  const [ctxSkillsLoading, setCtxSkillsLoading] = useState(false)

  // 「+」菜单打开时拉取当前会话真实技能列表（官方 skills/list，经 apply.ts 注入）。
  useEffect(() => {
    if (!ctxOpen || listSkills === undefined) return undefined
    let alive = true
    setCtxSkillsLoading(true)
    listSkills()
      .then((list) => { if (alive) { setCtxSkills(list); setCtxSkillsLoading(false) } })
      .catch(() => { if (alive) setCtxSkillsLoading(false) })
    return () => { alive = false }
  }, [ctxOpen, listSkills])
  const promptError = useSession(s => s.promptError) ?? null
  const running = useSession(s => s.running) ?? false
  const subagent = useSession(s => s.subagent) ?? null
  const removed = useSession(s => s.removed) ?? false
  // Plan mode swaps the composer placeholder (the projection is the folded
  // host value; owner-prop placeholders — hero, session-unavailable — win).
  const planActive = useProjection('plan', plan => plan !== undefined && (plan.pending ? !plan.active : plan.active))
  // Absent (undefined: no frame yet) and cleared (null) both mean no goal.
  const hasGoal = useProjection('goal', goal => goal != null)
  // Session-maybe: the machine faces are absent together while no session is
  // current; the bar renders the same DOM inert instead of a parallel tree.
  const live = input !== undefined && keyboard !== undefined && inputActions !== undefined
  const draft = input?.draft ?? ''
  const editor = keyboard?.editor ?? null
  const attachments = useMemo(
    () => input === undefined || resolveDraftAttachments === undefined ? [] : resolveDraftAttachments(input.attachmentIds),
    [resolveDraftAttachments, input?.attachmentIds],
  )
  const empty = draft.trim() === '' && attachments.length === 0
  const uploads = useFileUploads(snapshot => snapshot)
  // Send waits for every picked file: uploading and failed drafts both hold
  // the gate (a failed upload is retried or removed, never silently dropped).
  const uploadsPending = attachments.some(
    attachment => attachment.kind === 'file' && uploads[attachment.id]?.status !== 'ready',
  )
  // Transient error banner (machine notices, image-intake rejections, and
  // prompt failures): the seq keys the Toast so an identical repeated message
  // restarts the hold-then-fade cycle instead of reusing the faded one.
  const [toast, setToast] = useState<{ seq: number; text: string } | null>(null)
  const toastSeq = useRef(0)
  const showToast = useCallback((text: string) => {
    toastSeq.current += 1
    setToast({ seq: toastSeq.current, text })
  }, [])
  const dismissToast = useCallback(() => { setToast(null) }, [])
  // The deployment's image-intake limits (absent while no attachment service
  // is composed — the pre-check below then defers entirely to the host).
  const imageLimits = useProjection('imageLimits')
  // Prompt failures are ordinary failures (no create/attach transaction exists
  // anymore): the toast announces promptError, the draft stays in the machine,
  // and the user resubmits. A remount over a session whose machine still holds
  // an unresolved promptError deliberately re-announces it once — the failure
  // is still pending, and a transient banner is its only surface. Attachment
  // rejections show product copy keyed by the wire reason — whichever domain
  // refused them; other codes are developer-facing and keep the raw message
  // plus code.
  useEffect(() => {
    if (promptError === null) return
    const { error } = promptError
    showToast(error.code === 'session/attachment-invalid' || error.code === 'subagent/attachment-invalid'
      ? attachmentErrorText(t, error.details.reason, imageLimits)
      : `${error.message} (${error.code})`)
  }, [promptError, showToast, t, imageLimits])
  useEffect(() => {
    if (notice?.level === 'error') showToast(notice.text)
  }, [notice, showToast])
  const cardRef = useRef<HTMLDivElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)

  // The Access seat's data: the host-computed permissions projection
  // (undefined = capability absent → the chip renders nothing).
  const permissions = useProjection('permissions')
  // ── 角封（设计源 AI 会话.pen → VVoDi I0w5TJ + i4SE5d 未展开态）───────────────
  // ① 上下文占用率（1/4 徽轨里的强调弧）：contextPressure → contextOccupancy；
  // ② 轮步读数「7 轮 / 5 步」：sessionStats（turns / steps）。
  // 两者缺失时回落（角度 18.6%，读数不渲染）——不编造数字。
  const contextPressure = useProjection('contextPressure')
  const sealPercent = contextOccupancy(contextPressure)?.percent ?? undefined
  const sessionStats = useProjection('sessionStats')
  // 已落盘压缩次数：从 chat 快照（useChat）实时统计手动成功落盘的 /compact + 自动压缩 checkpoint。
  // selector 返回 primitive number（引用稳定）；useChat 缺席（非 chat target / 测试台）时用恒定空源，
  // 保持钩子无条件调用（与上方 readConnectionState 同一纪律）。
  const readChat = useChat ?? selectAbsentChat
  const sealCompressions = readChat(selectSealCompressions)
  const sealRounds = sessionStats === undefined
    ? undefined
    : { turns: sessionStats.turns, steps: sessionStats.steps }
  /**
   * 卡 1 展开态（设计源 `AI 会话.pen` → `uqkB6` 空态稿「布局不变」）：点角封开合。
   * 环的四段来自 `contextBreakdown`（对话/工具/系统 + 残差「其他」#6E6960）；
   * 数据缺席时段位与骨架恒渲染，只把字段值换成灰色「—」。
   */
  const [sealOpen, setSealOpen] = useState(false)
  const manualCompactInFlight = useRef(false)
  /** 卡 1 → 卡 2（同容器加宽到 720；设计稿 `pg00400` 态 2）。 */
  const [sealExpanded, setSealExpanded] = useState(false)
  // 点卡片与角封币以外的区域或按 Esc ⇒ 一次性收起卡 1 / 卡 2；
  // 展开条在 [data-seal-card-root] 内部，点它只走 onToggleExpanded（卡 2 → 卡 1）。
  useEffect(() => {
    if (!sealOpen) return
    return watchSealOutsideDismiss(document, () => {
      setSealExpanded(false)
      setSealOpen(false)
    })
  }, [sealOpen])
  const contextBreakdown = useProjection('contextBreakdown')
  const tokenUsage = useProjection('tokenUsage')
  const subagentCatalog = useProjection('subagentCatalog')
  const sealSegments = useMemo<readonly SealCardSegment[] | undefined>(() => {
    const used = contextOccupancy(contextPressure)?.usedTokens
    if (used === undefined || used <= 0 || contextBreakdown === undefined) return undefined
    const parts = [
      { key: 'dialog', label: '对话', tokens: contextBreakdown.messageTokens ?? 0, color: '#A9ACFF' },
      { key: 'tools', label: '工具', tokens: contextBreakdown.toolsTokens ?? 0, color: '#5FD3A6' },
      { key: 'system', label: '系统', tokens: contextBreakdown.systemTokens ?? 0, color: '#F0B25C' },
    ]
    const known = parts.reduce((sum, part) => sum + part.tokens, 0)
    const rest = Math.max(0, used - known)
    return [
      ...parts.map(part => ({ ...part, percent: (part.tokens / used) * 100 })),
      { key: 'free', label: '其他', tokens: rest, color: '#6E6960', percent: (rest / used) * 100 },
    ]
  }, [contextBreakdown, contextPressure])
  /** 缓存命中率 = cacheRead / (cacheRead + cacheWrite + uncachedInput)（缺数据显示「—」）。 */
  const sealCacheHit = useMemo<number | undefined>(() => {
    if (tokenUsage === undefined) return undefined
    const read = tokenUsage.cacheReadTokens ?? 0
    const write = tokenUsage.cacheWriteTokens ?? 0
    const fresh = tokenUsage.uncachedInputTokens ?? 0
    const total = read + write + fresh
    if (total <= 0) return undefined
    return (read / total) * 100
  }, [tokenUsage])
  /**
   * 卡 2 右列 · 会话读数：来自 `tokenUsage` + `sessionStats`（缺项显示「—」）。
   * 「工具调用 N 次」无 durable 工具次数投影（`steps` 是步数不是工具调用次数）⇒ 显示「—」。
   */
  const sealReadouts = useMemo(() => {
    if (tokenUsage === undefined && sessionStats === undefined) return undefined
    const tokensIn = tokenUsage === undefined
      ? undefined
      : (tokenUsage.uncachedInputTokens ?? 0) + (tokenUsage.cacheReadTokens ?? 0) + (tokenUsage.cacheWriteTokens ?? 0)
    return {
      tokensIn,
      tokensOut: tokenUsage?.outputTokens,
      thinkMs: sessionStats?.llmMs,
      durationMs: sessionStats === undefined ? undefined : (sessionStats.llmMs ?? 0) + (sessionStats.toolMs ?? 0),
      turns: sessionStats?.turns,
      steps: sessionStats?.steps,
    }
  }, [sessionStats, tokenUsage])
  /** 卡 2 右列 · 生成速度（平均 = decodeTokens/decodeMs；首词元 = ttftMs/ttftSteps）。 */
  const sealSpeed = useMemo(() => {
    if (sessionStats === undefined) return undefined
    const decodeMs = sessionStats.decodeMs ?? 0
    const decodeTokens = sessionStats.decodeTokens ?? 0
    if (decodeMs <= 0 || decodeTokens <= 0) return undefined
    const ttftSteps = sessionStats.ttftSteps ?? 0
    return {
      avgTps: decodeTokens / (decodeMs / 1000),
      firstTokenMs: ttftSteps > 0 ? (sessionStats.ttftMs ?? 0) / ttftSteps : undefined,
    }
  }, [sessionStats])
  /**
   * 子 Agent 行（`subagentCatalog` + `sessions.list` 子会话运行态）：
   * 从 `sessions.list.byId` 只挑最小字段子集并做值相等比较，避免列表其它会话变动触发无谓重渲。
   */
  const catalogRef = useRef(subagentCatalog)
  catalogRef.current = subagentCatalog
  const sealChildStates = useSessions(
    s => (catalogRef.current ?? []).map((entry): SealChildSessionState | undefined => {
      const row = s.byId[entry.id as SessionId]
      return row === undefined
        ? undefined
        : { title: row.title, displayTitle: row.displayTitle, running: row.running, updatedAt: row.updatedAt }
    }),
    (left, right) => {
      if (left.length !== right.length) return false
      return left.every((item, index) => {
        const other = right[index]
        if (item === undefined || other === undefined) return item === other
        return item.running === other.running
          && item.updatedAt === other.updatedAt
          && item.title === other.title
          && item.displayTitle === other.displayTitle
      })
    },
  )
  const sealSubagents = useMemo<readonly SealCardSubagent[] | undefined>(
    () => deriveSealSubagents(subagentCatalog, sealChildStates),
    [subagentCatalog, sealChildStates],
  )
  /**
   * 访问模式胶囊的可切换档位（rc3：`permissions` 投影只带 currentValue，
   * 档位表在进程级 `corumAgent/listPermissionPresets`）。拉取失败 ⇒ 保持
   * `undefined` ⇒ 胶囊只显示当前档（不崩、不留死菜单）。
   */
  const [permissionOptions, setPermissionOptions] = useState<PermissionSelectValue['options'] | undefined>(undefined)
  useEffect(() => {
    if (permissionPresets === undefined) return
    let alive = true
    permissionPresets()
      .then((catalog) => {
        if (!alive) return
        setPermissionOptions(catalog.presets.map(preset => ({
          value: preset.id,
          name: preset.name,
          ...(preset.description === undefined ? {} : { description: preset.description }),
        })))
      })
      .catch(() => { /* 目录拉取失败：胶囊回落为只显示当前档 */ })
    return () => { alive = false }
  }, [permissionPresets])

  // A continuable child without its live parent cannot accept human input,
  // but its independent Stop below stays available while it runs.
  const continuable = subagent?.address.mode === 'continuable'
  const parentOffline = continuable && subagent.parentAvailable !== true
  // Running input stays free; locked = session removed, the
  // inert no-workspace state, the machine faces absent (no session), or a
  // parent-offline continuable child. An owner block also disables input;
  // adjudicating and submitting render read-only so the draft stays visible.
  const disabled = removed || inert || !live || blocked !== undefined || parentOffline
  const locked = disabled
  // The model seat is the ONE control a block leaves live: every block this
  // contract has is cleared by choosing a model, so locking it too would leave
  // the composer asking for the only thing it prevents. The other reasons to
  // be disabled do lock it — there is no session to choose a model for.
  const modelSeatLocked = removed || inert || !live
  const machineBusy = input?.phase === 'adjudicating' || input?.phase === 'submitting'
  // The no-workspace surface remains the resident DOM node but acts as the
  // existing picker trigger. Message controls stay locked until a Session
  // exists; the trigger itself is read-only rather than disabled so pointer
  // and keyboard users can reach the recovery action.
  const workspaceTrigger = inert && !removed && onRequestWorkspace !== undefined
  /**
   * fork（corum）2026-11-21：后台离线时的输入区姿态。
   *
   * 症状（用户报障两次）：host 在运行中死掉后，输入框仍按 durable snapshot 的
   * `running` 渲染成「停止生成」，点它只会再撞一次
   * `client api: session/cancel failed: Failed to fetch (gateway/internal)`，
   * 而草稿区又发不出去 —— 用户被困在既发不出也停不下的界面里。
   *
   * 取舍（不改写官方会话语义，只换本组件的呈现）：
   *   · 草稿区仍然可编辑 —— 眼睛和手不被冻住，重连后草稿还在；
   *   · 发送 / 停止都不再打那条死连接（rpc 必然失败），改由离线提示接管；
   *   · 不再渲染「停止生成」，因为它此刻按定义无法生效。
   * 外壳正在自动重启 host，重载完成后 `connectionState` 回到 connected，
   * 本姿态自然消失。
   */
  const editorDisabled = removed || (locked && !workspaceTrigger)
  const editable = live && !hostOffline && !locked && !machineBusy
  const canSteerQueue = !hostOffline && !locked && !machineBusy && !commandMenuOpen && empty && running && subagent === null
    && input.queue.length > 0

  useEffect(() => {
    if (input === undefined || inputActions === undefined) return
    if (attachments.length !== input.attachmentIds.length) {
      inputActions.pruneAttachments(attachments.map(attachment => attachment.id))
    }
  }, [attachments, input?.attachmentIds, inputActions])

  // Scroll the draft scrollport the minimum that brings the selection focus
  // into view — the browser's own behavior for typing, performed for the
  // paths where it does not act (programmatic focus with preventScroll, and
  // session switches that land the caret off screen). The live DOM selection
  // is the ruler; no mirror layer exists to consult.
  const revealSelection = (): void => {
    const scrollEl = scrollRef.current
    if (scrollEl === null || scrollEl.scrollHeight <= scrollEl.clientHeight) return
    const selection = window.getSelection()
    if (selection === null || selection.rangeCount === 0) return
    const range = selection.getRangeAt(0)
    let rect = range.getBoundingClientRect()
    if (rect.height === 0 && rect.width === 0) {
      // A collapsed caret at an empty line reports a zero rect in some
      // engines; the anchor's element box is the line the caret sits on.
      const anchor = selection.anchorNode
      const el = anchor instanceof HTMLElement ? anchor : anchor?.parentElement
      if (el === undefined || el === null) return
      rect = el.getBoundingClientRect()
    }
    const box = scrollEl.getBoundingClientRect()
    if (rect.bottom > box.bottom) scrollEl.scrollTop += rect.bottom - box.bottom
    else if (rect.top < box.top) scrollEl.scrollTop -= box.top - rect.top
  }

  // Unlock (mount / session switch) returns focus to the box, and owns the
  // reveal that comes with it. Lexical's focus() suppresses the browser's
  // scroll walk (preventScroll inside), so the reveal in our own scrollport
  // is ours to perform — switching to a longer draft otherwise leaves the
  // caret (restored at the draft's end) off screen.
  useEffect(() => {
    if (locked || editor === null) return
    // Lexical's focus() restores the editor selection but never calls the DOM
    // focus itself; preventScroll keeps the conversation scrollport still.
    editor.getRootElement()?.focus({ preventScroll: true })
    editor.focus(() => { revealSelection() })
  }, [locked, sessionId, editor])

  // A persisted draft arrives AFTER the unlock effect: ConversationSession
  // adopts it in its own mount effect, and a parent's mount effect runs after
  // its children's. Reveal when the draft becomes non-empty so a restored long
  // draft does not stay at its head with the caret at its end. This effect does
  // not focus: send-clear, failed-send restore, and first-character transitions
  // must not steal focus from another control the user moved to.
  useEffect(() => {
    if (locked || draft === '') return
    revealSelection()
  }, [draft !== ''])

  // Wheel chaining on the draft scrollport, one lifetime (it is never
  // unmounted — the inert state renders the same element disabled). While the
  // capped box can still move in this direction, keep the native scroll; only
  // at its own edge forward the delta to the active conversation scrollport, so
  // a short draft never traps the gesture and a long draft stays scrollable.
  // Hero mounts have no host and keep native wheel scrolling.
  useEffect(() => {
    const el = scrollRef.current
    if (el === null) return
    const onWheel = (e: WheelEvent): void => {
      const host = el.closest('[data-conversation-scroll]')
      if (!(host instanceof HTMLElement) || e.deltaY === 0) return
      const atTop = el.scrollTop <= 0
      const atEnd = el.scrollTop + el.clientHeight >= el.scrollHeight - 1
      if ((e.deltaY < 0 && !atTop) || (e.deltaY > 0 && !atEnd)) return
      e.preventDefault()
      host.scrollTop += e.deltaY
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => { el.removeEventListener('wheel', onWheel) }
  }, [])

  // Intake pre-check: an addition that would break a projected image limit is
  // refused as a whole batch, announced immediately, and never enters the
  // rail. Only the image subset is limit-checked: generic files carry no
  // client-side size or count limit and upload as soon as they are picked.
  // The host enforces the same image limits at submit for callers that bypass
  // this composer.
  const intakeFiles = useCallback((files: readonly File[]): void => {
    if (subagent !== null || addFiles === undefined || files.length === 0) return
    const rejected = ((): string | null => {
      if (imageLimits !== undefined) {
        const mediaTypes = imageLimits.mediaTypes as readonly string[]
        const images = files.filter(file => mediaTypes.includes(file.type))
        const imageAttachments = attachments.filter(attachment => attachment.kind === 'image')
        if (imageAttachments.length + images.length > imageLimits.maxImagesPerMessage) {
          return t('image.tooMany', { count: imageLimits.maxImagesPerMessage })
        }
        if (images.some(file => file.size > imageLimits.maxImageBytes)) {
          return t('image.fileTooLarge', { size: imageSizeText(imageLimits.maxImageBytes) })
        }
        const total = imageAttachments.reduce((sum, attachment) => sum + attachment.file.size, 0)
          + images.reduce((sum, file) => sum + file.size, 0)
        if (total > imageLimits.maxMessageImageBytes) {
          return t('image.totalTooLarge', { size: imageSizeText(imageLimits.maxMessageImageBytes) })
        }
      }
      return addFiles(files)
    })()
    if (rejected !== null) showToast(rejected)
  }, [subagent, addFiles, attachments, imageLimits, showToast, t])

  const canAcceptDrop = subagent === null && !locked && !machineBusy && addFiles !== undefined

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const imageInputRef = useRef<HTMLInputElement | null>(null)
  const onPickFiles = (e: ChangeEvent<HTMLInputElement>): void => {
    const picked = e.target.files === null ? [] : [...e.target.files]
    // Reset so picking the same file again re-fires the change event.
    e.target.value = ''
    if (picked.length > 0) intakeFiles(picked)
  }

  // The keymap handlers read live bar state through this ref so the editor
  // registration survives re-renders without re-arming per keystroke.
  const gate = useRef({
    locked, machineBusy, canSteerQueue, running, subagent, resolveSubmitMode,
    intakeFiles, uploadsPending, showToast, t,
  })
  gate.current = {
    locked, machineBusy, canSteerQueue, running, subagent, resolveSubmitMode,
    intakeFiles, uploadsPending, showToast, t,
  }

  useEffect(() => {
    if (editor === null || keyboard === undefined) return
    return registerComposerKeymap(editor, {
      arbitrate: (key, composing) => keyboard.arbitrate(key, composing),
      space: () => {
        if (gate.current.machineBusy || gate.current.locked) return false
        return keyboard.space()
      },
      dismissPopup: () => { keyboard.dismissPopup() },
      canSubmit: () => !gate.current.locked && !gate.current.machineBusy,
      submit: (accelerated) => {
        const g = gate.current
        // Empty-draft accelerated Enter acts on the queue instead of the
        // (empty) draft: the machine rejects empty drafts, so the gesture
        // steers every still-pending queued message into the running turn.
        if (accelerated && g.canSteerQueue) {
          keyboard.steerQueue()
          return
        }
        if (g.uploadsPending) {
          g.showToast(g.t('file.stillUploading'))
          return
        }
        keyboard.submit(g.resolveSubmitMode(
          g.running,
          accelerated ? 'accelerated' : 'enter',
          g.subagent === null,
        ))
      },
      intakeFiles: (files) => { gate.current.intakeFiles(files) },
      pasteText: (text) => {
        if (gate.current.machineBusy || gate.current.locked) return
        keyboard.paste(text)
      },
    })
  }, [editor, keyboard])

  // Button presses steal focus from the editor; suppress at mousedown so
  // typing continues seamlessly. Lexical's focus() carries preventScroll and
  // restores the previous selection, so no reveal is needed: the caret has
  // not moved, and the next keystroke gets the browser's native one.
  const keepFocus = (e: MouseEvent<HTMLButtonElement>): void => {
    e.preventDefault()
    editor?.getRootElement()?.focus({ preventScroll: true })
  }

  const onToggleCommandMenu = (): void => {
    if (keyboard !== undefined) toggleCommandMenu?.(keyboard.caretSpan())
  }

  // ⌘O（mac）/ Ctrl+O 唤起「上传文件」原生选择器（通用文件 input，不带 accept 限制）。
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if ((!e.metaKey && !e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'o') return
      if (subagent !== null || locked || machineBusy || addFiles === undefined) return
      e.preventDefault()
      fileInputRef.current?.click()
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [subagent, locked, machineBusy, addFiles])

  const focusEditor = useCallback((): void => {
    editor?.getRootElement()?.focus({ preventScroll: true })
  }, [editor])

  const canUpload = subagent === null && !locked && !machineBusy && addFiles !== undefined

  // The no-session Workspace trigger: the resident editable div acts as the
  // picker trigger for keyboard users (no editor is bound in this state).
  const onWorkspaceKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (!workspaceTrigger) return
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      onRequestWorkspace()
    }
  }

  // An ordinary running session keeps Stop while the composer is empty or
  // owner-blocked; an actionable draft gets the existing Queue action. A
  // continuable child keeps Send primary and exposes Stop independently.
  //
  // fork（corum）2026-11-21：host 离线时**不再**渲染成 Stop —— 那个按钮此刻
  // 按定义无法生效（它打的正是已经断掉的 loopback 连接），继续显示只会让用户
  // 反复点、反复看同一条 `Failed to fetch`。改回普通的「发送」键由离线提示接管
  // （见下面 stopAsk / notice 的渲染与 onPrimary 的短路）。
  const primaryStops = !hostOffline && running && subagent === null && (empty || blocked !== undefined)
  const interruptible = running && continuable
  const primaryLabel = primaryStops ? t('input.stop') : t('input.send')
  /**
   * fork（corum）2026-11-17（**N3**）：停止时的**两段语义询问**。
   *
   * ## 为什么要在输入框问（而不是让 stop 静默只停父 turn）
   *
   * 2026-11-16 现场实测：主会话跑 4 任务并行编排时，用户点「停止生成」后主 turn
   * 停了，但**子 Agent 全部继续运行**（独立 Agent 实例，不在同一棵 turn 树上）。
   * 用户看到的就是「点了没反应」。而编排卡那时**也没有任何停止控件**。
   *
   * ## 语义（用户 2026-11-17 拍板）
   *
   * 先问用户要哪种，选完才动：
   *   · 「收尾后停止」→ `stop('graceful')`：只停子会话，父 turn 继续 ⇒ 编排自然
   *     settle 后主 Agent 还能做收尾汇总；
   *   · 「直接终止」→ `stop()`：停父 turn + 停所有在跑子会话，不产出收尾报告。
   *
   * 没有在跑的子会话时**不问**，直接 `stop()`（普通对话完全不受影响）。
   */
  const [stopAsk, setStopAsk] = useState(false)
  const onPrimary = (): void => {
    // fork（corum）2026-11-21：离线期间**不发任何 RPC**。发送与停止都会撞同一条
    // 已断的连接并折成网关错误，除了给用户刷一条红字没有任何作用。
    if (hostOffline) return
    if (primaryStops) {
      // 只在真有可能存在子会话时才问；`runningChildIdsOf` 是同步读（无 I/O）。
      const hasChildren = (subagentChildrenCount?.() ?? 0) > 0
      if (hasChildren) { setStopAsk(true); return }
      stop?.()
      return
    }
    if (inputActions === undefined) return // absent machine: the button is disabled
    /* v8 ignore next -- defensive: the primary button is disabled for empty, disabled, and pending-upload states. */
    if (!empty && !disabled && !machineBusy && !uploadsPending) inputActions.submit()
  }

  // The Access seat: the projection-fed permission chip (renders nothing
  // while the permissions key is absent — permission-less host or Draft —
  // or while the command face is absent with the session).
  // rc3（2026-10-29）：值 = 官方 `permissions` 投影的 currentValue + 进程级档位目录。
  // 档位目录未到位时传空表（胶囊仍显示当前档），绝不把 undefined 交给组件
  // （旧实现在 `value.options.find` 处抛错，整条 composer.bar 被错误边界吞掉）。
  const accessValue: PermissionSelectValue | undefined = permissions === undefined
    ? undefined
    : { currentValue: permissions.currentValue, options: permissionOptions ?? [] }
  const accessSelect: ReactNode = command === undefined || accessValue === undefined
    ? null
    : <PermissionSelect key={sessionId} value={accessValue} locked={locked} command={command} t={t} />

  // blank 会话空态权限胶囊与工具排：对齐 S2 `G7DHGm` 浮层外观（中文标准名 + 描述 + 高风险标），
  // 选择仍走原会话内 `/permission <presetId>` 命令（含完全访问由 host 审批/风险语义处理）。
  const heroPermOptions = (permissionOptions ?? []).map(o => ({ id: o.value, name: o.name, ...(o.description === undefined ? {} : { description: o.description }) }))
  const heroAccessSelect: ReactNode = accessValue === undefined
    ? null
    : (
      <HeroPermissionSelect
        options={heroPermOptions}
        value={accessValue.currentValue}
        disabled={locked}
        t={t}
        onNotify={showToast}
        onChange={(id) => {
          if (command === undefined || id === accessValue.currentValue) return
          void command(`/permission ${id}`).catch(() => false)
        }}
      />
    )

  // fork（corum）：提示词润色（设计稿 sparkle，输入区右上角）——**唯一入口**。
  // 润色实现由 apply.ts 经 contract 的 `polishDraft` 下发（corumAgent.polishConversation
  // + 最近 6 条 user/AI 最终输出），结果写回草稿。
  // ⚠️ 回归史（2026-09-09 用户报障「有两个润色按钮」）：本按钮曾是 `console.log`
  // 占位，而 ConversationRoot 又在工具栏里另挂了一个 Wand2 按钮（真实现）——同屏两个。
  // 现按设计稿只保留本按钮，并把真实现接进来；工具栏那份已删。
  const [polishing, setPolishing] = useState(false)
  const polishFn = sessionId !== undefined && polishDraft !== undefined
    ? (t: string) => polishDraft(String(sessionId), t)
    : polishDraftText
  const canPolish = polishFn !== undefined && inputActions !== undefined && !locked && !polishing && draft.trim() !== ''
  const runPolish = useCallback(async (): Promise<void> => {
    if (polishFn === undefined || inputActions === undefined) return
    const text = draft.trim()
    if (text === '' || polishing) return
    setPolishing(true)
    try {
      const polished = await polishFn(text)
      if (polished.trim() !== '') {
        inputActions.setDraft(polished)
        // 让新文本先在模糊态中替换，下一帧再解除模糊渐显。
        await new Promise<void>(resolve => setTimeout(resolve, 50))
      }
    } catch (error) {
      console.warn('[conversation] polish failed', error)
      const message = error instanceof Error ? error.message : String(error)
      showToast(`提示词优化失败：${message.slice(0, 60)}`)
    } finally {
      setPolishing(false)
    }
  }, [polishFn, inputActions, draft, polishing, showToast])

  // Claim ghost hint: rendered by CSS as generated content after the last
  // paragraph while the claim's args are blank (a hint implies a single-line
  // token draft). The translated per-command hint wins over the claim's own.
  const claimActive = (input?.phase === 'claimed' || input?.phase === 'submitting')
    && input.claim !== undefined && draft.startsWith(input.claim.token)
  const rawHint = claimActive && input.claim.hint !== undefined
    && draft.slice(input.claim.token.length).trim() === ''
    ? input.claim.hint
    : null
  const hint = ((): string | null => {
    if (rawHint === null) return null
    // Claim tokens have the `/name ` format (trailing space); trim to the bare name.
    const commandName = input?.claim?.token.slice(1).trim() ?? ''
    const hintKey = `hint.${commandName === 'goal' && hasGoal ? 'goal.active' : commandName}`
    // Dynamic lookup by claimed command name: unknown commands miss the
    // dictionary and keep the machine's own hint, so the call is wide.
    const translated = (t as Translate)(hintKey)
    return translated !== hintKey ? translated : rawHint
  })()

  const placeholderText = placeholder ?? (parentOffline
    ? t('placeholder.parentOffline')
    : disabled
      ? t('placeholder.unavailable')
      // The steer hint deliberately outranks the plan placeholder:
      // while it shows, the whole-queue gesture is genuinely available
      // (the gate never consults plan mode), so the actionable hint wins.
      : canSteerQueue
        ? t('placeholder.steerQueue')
        : planActive ? t('placeholder.plan') : t('placeholder.default'))
  // D7 520 档占位去尾句（「描述一个开发任务，用 @ 添加上下文」）；CSS 按档位切换。
  const placeholderShort = placeholderText === t('placeholder.default') ? t('placeholder.defaultShort') : placeholderText

  return (
    <div
      className={clsx(css.root, (variant === 'hero' || heroSeal === true) && css.hero, heroSeal === true && css.heroSealRoot)}
      /* 角封凸出输入卡顶边 22px 且绝对定位不撑文档流 ⇒ 由 .root 的 padding-top 为它预留
         占位（见 InputBar.module.css `.root[data-seal-visible='true']`），避免上方 dock
         卡（如沉淀卡）与轮步字重叠。条件与下面 Seal 的渲染门完全一致。 */
      data-seal-visible={sessionId !== undefined && variant !== 'hero' && heroSeal !== true ? 'true' : undefined}
    >
      {toast !== null && (
        <Toast
          key={toast.seq}
          text={toast.text}
          icon={<IconWarningOutlineMedium />}
          anchor={cardRef.current}
          onDone={dismissToast}
        />
      )}
      {/* fork（corum）2026-11-17（N3）：停止的两段语义询问。就地出现在输入框上方，
          不动全局弹窗体系——用户此刻的注意力就在停止按钮上。 */}
      {stopAsk && (
        <div className={css.stopAsk} role="dialog" aria-label={t('stopAsk.title')}>
          <span className={css.stopAskTitle}>{t('stopAsk.title')}</span>
          <span className={css.stopAskBody}>{t('stopAsk.body')}</span>
          <div className={css.stopAskActions}>
            <button
              type="button"
              className={css.stopAskPrimary}
              onClick={() => { setStopAsk(false); stop?.('graceful') }}
            >
              <span>{t('stopAsk.graceful')}</span>
              <span className={css.stopAskHint}>{t('stopAsk.gracefulHint')}</span>
            </button>
            <button
              type="button"
              className={css.stopAskDanger}
              onClick={() => { setStopAsk(false); stop?.() }}
            >
              <span>{t('stopAsk.hard')}</span>
              <span className={css.stopAskHint}>{t('stopAsk.hardHint')}</span>
            </button>
            <button
              type="button"
              className={css.stopAskCancel}
              onClick={() => { setStopAsk(false) }}
            >
              {t('stopAsk.cancel')}
            </button>
          </div>
        </div>
      )}
      {/* fork（corum）2026-11-21：后台连接状态。只在 host 真的不在（或正在重连）
          时出现——外壳会自动重启 host 并重新加载页面，所以这里不需要「重试」按钮，
          只需要如实告诉用户"现在发生了什么、为什么按钮点不动"。常态（connected）
          不渲染任何东西，不占位。 */}
      {hostOffline && (
        <div className={css.notice} role="status" data-host-offline={connectionState}>
          <span>{connectionState === 'disconnected' ? t('connection.disconnected') : t('connection.reconnecting')}</span>
        </div>
      )}
      {/* info 级提示原先是一条**常驻、无关闭**的灰字（用户 2026-11-12 实测：「出现一行
          无法消除的小字」）。改为：可手动关掉 + 8 秒自动消失；错误级仍走上面的 Toast/横幅
          （那本来就会自己收）。 */}
      {notice?.level === 'info' && (
        <div className={css.notice} role="status">
          <span>{notice.text}</span>
          <button
            type="button"
            className={css.noticeClose}
            aria-label={t('notice.dismiss')}
            onClick={() => { dismissNotice?.() }}
          >
            <IconCloseOutlineMedium size={12} />
          </button>
        </div>
      )}
      {/* Trigger clicks land on the card, not the editor: the toolbar row's
          disabled controls swallow clicks otherwise (the CSS state disarms
          their pointer events), so the WHOLE capsule is the pick target.
          pointerdown stops here so the Menu's outside-close cannot race the
          click's reopen (close-then-open flickers the chip's open echo). */}
      <div
        ref={cardRef}
        className={clsx(css.card, workspaceTrigger && css.cardWorkspaceTrigger, (variant === 'hero' || heroSeal === true) && css.heroCard)}
        data-composer-card
        onClick={workspaceTrigger ? onRequestWorkspace : undefined}
        onPointerDown={workspaceTrigger ? (e) => { e.stopPropagation() } : undefined}
      >
        {sessionId !== undefined && (
          <div className={css.overlayAnchor}>{renderSlot('conversation.input.overlay', {})}</div>
        )}
        {/* 角封：会话 dock 态渲染完整角封（含轮步字 + 卡 1）；空态（hero 变体或
            heroSeal=true 的 blank 会话）只画币 34 + 1/4 徽轨，无轮步字、不可点，
            徽轨回落设计示例弧 18.6%，也不给 .root 加 26px padding-top（币凸出落在
            外层舞台的 30px gap 内，距上方快捷卡底仍有 8px 净空）。 */}
        {heroSeal === true || variant === 'hero' ? (
          <Seal percent={DEFAULT_SEAL_PERCENT} bare />
        ) : sessionId !== undefined ? (
          <>
            <Seal
              percent={sealPercent}
              rounds={sealOpen ? undefined : sealRounds}
              rotated={sealOpen}
              onToggle={() => {
                // 关掉时把「加宽」也一并收回（下次打开回到卡 1）。
                setSealOpen((open) => { if (open) setSealExpanded(false); return !open })
              }}
            />
            {sealOpen && (
              <>
                <SealCard
                  occupancyPercent={sealPercent}
                  segments={sealSegments}
                  cacheHitPercent={sealCacheHit}
                  compressionsDone={sealCompressions}
                  subagents={sealSubagents}
                  expanded={sealExpanded}
                  readouts={sealReadouts}
                  speed={sealSpeed}
                  onCompact={command === undefined
                    ? undefined
                    : () => {
                        const reason = manualCompactBlockReason(contextOccupancy(contextPressure), manualCompactInFlight.current)
                        if (reason !== null) {
                          showToast(reason)
                          return Promise.resolve(false)
                        }
                        manualCompactInFlight.current = true
                        return command('/compact').then(
                          (ok) => { if (!ok) showToast('压缩请求未成功，请稍后再试'); return ok },
                          () => { showToast('压缩请求未成功，请稍后再试'); return false },
                        ).finally(() => { manualCompactInFlight.current = false })
                      }}
                  onCompactUnavailable={() => { showToast('当前会话不可手动压缩') }}
                  onToggleExpanded={() => { setSealExpanded(open => !open) }}
                />
                {/* 共享边折痕（设计稿 `uyQMK`）：展开态才画，从输入框左缘 +26 到右缘。 */}
                <span className={css.crease} data-seal-crease="true" aria-hidden="true" />
              </>
            )}
          </>
        ) : null}
        {accessory !== undefined && <div className={css.accessory}>{accessory}</div>}
        {renderSlot('conversation.input.attachments', {
          attachments,
          canAcceptDrop,
          onAddFiles: intakeFiles,
          onRemoveAttachment: (id) => { removeAttachment?.(id) },
          uploads,
          onRetryFile: (id) => { retryFileUpload?.(id) },
          dropLimits: imageLimits === undefined ? undefined : {
            count: imageLimits.maxImagesPerMessage,
            size: imageSizeText(imageLimits.maxImageBytes),
          },
        })}
        {/* 设计稿 qVHA8 input-line：输入框（placeholder + sparkle 图标） */}
        <div ref={scrollRef} className={css.scroll} data-input-scroll>
          <div className={css.grow} data-polishing={polishing ? 'true' : undefined}>
            <ComposerContentEditable
              editor={workspaceTrigger ? null : editor}
              editable={editable}
              className={clsx(css.input, editorDisabled && css.inputDisabled)}
              data-phase={input?.phase ?? 'inert'}
              aria-disabled={editorDisabled || undefined}
              data-placeholder={placeholderText}
              // The placeholder was the textarea's accessible name; a div's
              // data attribute is not, so the label restores it.
              aria-label={workspaceTrigger ? t('hero.chooseWorkspace') : placeholderText}
              aria-haspopup={workspaceTrigger ? 'menu' : undefined}
              aria-expanded={workspaceTrigger ? workspacePickerOpen : undefined}
              tabIndex={workspaceTrigger ? 0 : undefined}
              onKeyDown={workspaceTrigger ? onWorkspaceKeyDown : undefined}
              style={hint === null ? undefined : { '--dsh-composer-hint': JSON.stringify(hint) } as CSSProperties}
            />
            {empty && !claimActive && (
              <div aria-hidden className={css.placeholder} data-composer-placeholder>
                <span className={css.placeholderFull}>{placeholderText}</span>
                <span className={css.placeholderShort}>{placeholderShort}</span>
              </div>
            )}
            <DecoratorPortals editor={workspaceTrigger ? null : editor} />
          </div>
        </div>
        {/* 设计稿 sparkle 图标（提示词优化按钮，输入卡右上角）：19×19，距卡右/上外缘各 12px
            （.card border 1px，故 CSS right/top 各 11px）。直接挂在 .card 内，不受滚动区裁剪。 */}
        {!workspaceTrigger && (
          <button
            type="button"
            className={css.sparkleIcon}
            data-polishing={polishing ? 'true' : undefined}
            aria-label="优化提示词"
            aria-busy={polishing ? 'true' : undefined}
            title={polishing ? '润色中…' : 'AI 润色（结合对话上下文优化本次提问）'}
            disabled={!canPolish}
            onClick={() => { void runPolish() }}
          >
            <Sparkles size={19} strokeWidth={1.8} />
          </button>
        )}
        {/* 设计稿 htxWi toolbar：+ / 🛡 / @Agent / spacer / 模型 / 🎤 / 发送，gap 6 */}
        <div className={css.row}>
          <div className={css.tools}>
            {/* `Oymmw`「+」菜单：330 宽四组两级玻璃面板（`ContextPlusMenu` 共享组件） */}
            <div className={css.ctxMenu} ref={ctxMenuRef}>
              <Tooltip label={t('input.context')} side="top" delayMs={500}>
                <button
                  ref={plusButtonRef}
                  type="button"
                  className={css.tbtn}
                  aria-label={t('input.context')}
                  aria-haspopup="menu"
                  aria-expanded={ctxOpen}
                  disabled={locked}
                  onMouseDown={keepFocus}
                  onClick={() => { setCtxOpen(o => !o) }}
                >
                  <IconPlusOutlineMedium size={19} />
                </button>
              </Tooltip>
              {ctxOpen && (
                <ContextPlusMenu
                  anchorEl={ctxMenuRef.current}
                  triggerAnchorEl={ctxMenuRef.current}
                  anchorTriggerEl={ctxMenuRef.current?.querySelector('button') ?? plusButtonRef.current}
                  onClose={() => { setCtxOpen(false) }}
                  focusEditor={focusEditor}
                  {...(canUpload ? {
                    onUploadFiles: () => { fileInputRef.current?.click() },
                    onUploadImages: () => { imageInputRef.current?.click() },
                  } : {
                    onUploadFiles: () => { showToast('当前会话不可上传文件') },
                    onUploadImages: () => { showToast('当前会话不可上传图片') },
                  })}
                  {...(keyboard !== undefined ? {
                    onReferenceFile: () => { keyboard.paste('@') },
                    onPickSkill: (name: string) => { keyboard.paste(`/${name} `) },
                    onInsertCommand: (text: string) => { keyboard.paste(text) },
                  } : {})}
                  {...(openSkillMenu !== undefined ? { onOpenAllSkills: openSkillMenu } : {})}
                  {...(toggleCommandMenu !== undefined && keyboard !== undefined
                    ? { onOpenMoreCommands: () => { toggleCommandMenu(keyboard.caretSpan()) } }
                    : {})}
                  skills={ctxSkills}
                  skillsLoading={ctxSkillsLoading}
                  onNotify={showToast}
                />
              )}
            </div>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              disabled={subagent !== null}
              hidden
              onChange={onPickFiles}
            />
            <input
              ref={imageInputRef}
              type="file"
              accept="image/*"
              multiple
              disabled={subagent !== null}
              hidden
              onChange={onPickFiles}
            />
            {/* 访问模式选择器（随时可更改，PermissionSelect 常显）：渲染真正的可切换
                菜单（accessSelect），不是静态图标。locked 仅在会话被移除/离线/被
                block 时禁用，正常情况下可随时切换档位。 */}
            {heroSeal === true ? heroAccessSelect : accessSelect}
            {toolbarLeading}
            {/* 空态无 Git 分支按钮（用户裁决）：git 按钮注册在 conversation.input.left
                （corum-ui-commit-card GitPanelButton）。heroSeal（blank 会话空态）不渲染该槽；
                会话激活态（非 hero 且非 heroSeal）保持不变。 */}
            {!heroSeal && input !== undefined && sessionId !== undefined
              ? renderSlot('conversation.input.left', {})
              : null}
          </div>
          {/* 设计稿 spacer：fill_container */}
          <div className={css.spacer} />
          <div className={css.trailing}>
            {!heroSeal && input !== undefined && sessionId !== undefined
              ? renderSlot('conversation.input.right', {})
              : null}
            {/* 设计稿 tbtn-model：模型选择按钮（26 高 r8） */}
            {sessionId === undefined ? null : renderSlot('conversation.input.model', { locked: modelSeatLocked })}
            {/* fork（corum）：设计稿 tbtn-voice——26×26 r8 + mic 图标 18×18
                $label-secondary（design.pen 的 toolbar 顺序：tbtn-model →
                tbtn-voice → tbtn-send，无 context 环）。
                ⚠️ 回归史（2026-09-09 用户报障）：commit 523e7aca「0.1.3 契约适配」
                把本按钮整块换成官方的 <ContextMeter/>（上下文已用 % 环），设计稿的
                🎤 位置被原生 context 信息占据；现按设计稿还原。
                上下文占用信息不受影响——它另有归属：状态栏详情
                （corum-ide-ui AppFrame statusDetail「上下文 Context · 上限/已用/未用」，
                同一 contextPressure/contextBreakdown 投影）。
                语音输入按 SPEC-conversation-header.md §3 属「本轮可先占位」，
                尚未接真实 STT。 */}
            <Tooltip label="语音输入" side="top" delayMs={500}>
              <button
                type="button"
                className={css.tbtn}
                aria-label="语音输入"
                disabled={locked}
                onMouseDown={keepFocus}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                  <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                  <line x1="12" x2="12" y1="19" y2="22" />
                </svg>
              </button>
            </Tooltip>
            {interruptible && (
              <Tooltip label={t('input.stop')} side="top" delayMs={500}>
                <button
                  type="button"
                  className={css.tbtn}
                  aria-label={t('input.stop')}
                  disabled={stop === undefined}
                  onMouseDown={keepFocus}
                  /* 这里走的是「独立的停止按钮」（continuable 子会话路径），
                     语义等同 primaryStops 的硬停止；两段语义询问只在主按钮那条路上给
                     （那一处才是用户在编排进行中最常按的入口）。 */
                  onClick={() => { stop?.() }}
                >
                  <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
                    <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
                  </svg>
                </button>
              </Tooltip>
            )}
            {/* 设计稿 tbtn-send：28×26 r8 品牌实底 arrow-up 图标 19×19 */}
            <Tooltip label={primaryLabel} side="top" delayMs={500}>
              <button
                type="button"
                className={clsx(css.tbtn, css.tbtnSend)}
                aria-label={primaryLabel}
                disabled={primaryStops ? stop === undefined : empty || disabled || machineBusy || uploadsPending}
                onMouseDown={keepFocus}
                onClick={onPrimary}
              >
                {primaryStops ? (
                  <svg viewBox="0 0 16 16" width="19" height="19" aria-hidden>
                    <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
                  </svg>
                ) : (
                  <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    <path d="M12 19V5" />
                    <path d="m5 12 7-7 7 7" />
                  </svg>
                )}
              </button>
            </Tooltip>
          </div>
        </div>
      </div>
      {variant === 'composer' && !heroSeal && input !== undefined && sessionId !== undefined
        ? renderSlot('conversation.composer.dock', {})
        : null}
    </div>
  )
})
