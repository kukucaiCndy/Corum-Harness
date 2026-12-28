/**
 * EmptyStateHero —— 无会话空态（`AI 会话.pen` → `pg00474` `vqdIs` S1 默认）。
 *
 * 与 blank 会话（`summaryBlank === true`）共用同一个舞台壳 `<NewChatPage>`（光斑 + 大铭牌
 * + 主副标语 + 3 张快捷指令卡 + 居中 720×112 输入卡）：
 * - 无会话时输入卡是这里的草稿 composer（无 Lexical session 绑定；点发送 →
 *   `emptyActions.createTask` → `emptyActions.sendFirstMessage`）；
 * - 工具排按用户裁决：`+` → 权限胶囊 → Agent 胶囊 → spacer → 模型（带 effort 副标）
 *   → 麦克风 18 → 发送主钮（**保留麦克风、无 Git 分支钮**）；
 * - 角封：只画币 34 + 1/4 徽轨（18.6% 示例弧），**无轮步字**、不可展开卡 1；
 * - 权限与 Agent 胶囊弹出 S2 浮层（`G7DHGm` 372 宽 / `f4BGfX` 330 宽，向上开、底边距输入框顶 12px、左缘对齐触发器）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowUp, Mic, Plus, Sparkles,
} from 'lucide-react'
import type {
  AgentOption, ConversationInjected, ModelProviderGroup, NewTaskOptions, PermissionOption, WorkspaceOption,
} from '../contract/slots.ts'
import { ModelSelectWithEffort, type ModelRouteSelection } from './ModelSelectWithEffort.tsx'
import { NewChatPage } from './NewChatPage.tsx'
import { DEFAULT_SEAL_PERCENT, Seal } from './Seal.tsx'
import { HeroAgentSelect, HeroPermissionSelect, HeroWorkspaceSelect } from './EmptySelectPopups.tsx'
import { ContextPlusMenu } from './ContextPlusMenu.tsx'
import popupsCss from './EmptySelectPopups.module.css'
import css from './EmptyStateHero.module.css'

export function EmptyStateHero({ emptyActions, newTaskForm, polishPrompt }: {
  emptyActions: ConversationInjected['emptyActions']
  newTaskForm: ConversationInjected['newTaskForm']
  polishPrompt?: ((text: string) => Promise<string>) | undefined
}) {
  const [text, setText] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [polishing, setPolishing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const [permToast, setPermToast] = useState<{ seq: number; text: string } | null>(null)
  const permToastSeq = useRef(0)
  const notifyPermissionUnavailable = useCallback((notice: string) => {
    permToastSeq.current += 1
    setPermToast({ seq: permToastSeq.current, text: notice })
  }, [])

  const [agents, setAgents] = useState<readonly AgentOption[]>([])
  const [permissions, setPermissions] = useState<readonly PermissionOption[]>([])
  const [modelGroups, setModelGroups] = useState<readonly ModelProviderGroup[]>([])
  const [globalModel, setGlobalModel] = useState<ModelRouteSelection | null>(null)
  const [profileId, setProfileId] = useState('')
  const [permission, setPermission] = useState('')
  // 工作区归属（S1b / S1c / S1d）：侧栏焦点在工作区 ⇒ S1b 锁定该工作区；否则 S1c 可选（默认「无工作区」）。
  const [workspaces, setWorkspaces] = useState<readonly WorkspaceOption[]>([])
  const [pickedCwd, setPickedCwd] = useState('')
  const focusSource = useMemo(() => emptyActions.getWorkspaceFocus?.() ?? null, [emptyActions])
  const subscribeFocus = useCallback(
    (listener: () => void) => focusSource?.subscribe(listener) ?? (() => {}),
    [focusSource],
  )
  const focusedWsId = useSyncExternalStore(subscribeFocus, () => focusSource?.getSnapshot())
  const focusedWorkspace = focusedWsId === undefined
    ? undefined
    : workspaces.find(w => w.id === focusedWsId)
  const cwd = focusedWorkspace?.path ?? pickedCwd
  /** 用户显式选择（provider/model/reasoningEffort）；null = 尚未选择。 */
  const [modelSel, setModelSel] = useState<ModelRouteSelection | null>(null)
  const modelTouched = useRef(false)
  /** ＋ 弹窗（`Oymmw` 四组两级共享外观）：空态没有会话，需会话项点击 toast「发送首条消息后可使用」。 */
  const [ctxOpen, setCtxOpen] = useState(false)
  const ctxMenuRef = useRef<HTMLDivElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let alive = true
    emptyActions.listAgents()
      .then((list) => {
        if (!alive) return
        setAgents(list.filter(a => a.source !== 'official'))
      })
      .catch(() => { /* Agent 列表拉取失败：提交时 host 用默认 */ })
    emptyActions.listModelCatalog()
      .then((catalog) => { if (alive) { setModelGroups(catalog.groups); setGlobalModel(catalog.default ?? null) } })
      .catch(() => { /* 模型目录拉取失败：留空 */ })
    emptyActions.listPermissions()
      .then((select) => {
        if (!alive) return
        setPermissions(select.presets)
        const fallback = select.presets.find((p) => p.id === select.defaultPreset)?.id
          ?? select.presets[0]?.id ?? ''
        setPermission((cur) => cur === '' ? fallback : cur)
      })
      .catch(() => { /* 权限档位拉取失败：提交时沿用全局默认 */ })
    emptyActions.listWorkspaces()
      .then((list) => { if (alive) setWorkspaces(list) })
      .catch(() => { /* 工作区列表拉取失败：胶囊浮层仅保留「无工作区」 */ })
    return () => { alive = false }
  }, [emptyActions])

  useEffect(() => {
    if (permToast === null) return
    const timer = setTimeout(() => { setPermToast(null) }, 3000)
    return () => { clearTimeout(timer) }
  }, [permToast])

  // 快捷指令卡：把提示词填进草稿并聚焦、光标落到末尾，**不直接发送**。
  useEffect(() => {
    const onFill = (e: Event): void => {
      const prompt = (e as CustomEvent<string>).detail
      if (typeof prompt !== 'string') return
      setText(prompt)
      setTimeout(() => {
        const ta = textareaRef.current
        if (ta === null) return
        ta.focus()
        if (typeof ta.setSelectionRange === 'function') ta.setSelectionRange(prompt.length, prompt.length)
      }, 0)
    }
    window.addEventListener('corum:empty-fill-suggestion', onFill)
    return () => { window.removeEventListener('corum:empty-fill-suggestion', onFill) }
  }, [])

  // 侧栏「新建对话」/ ⌘N：信号到达时聚焦输入框。
  useEffect(() => {
    const focus = (): void => { textareaRef.current?.focus() }
    if (newTaskForm.consumePending()) focus()
    return newTaskForm.onOpen(focus)
  }, [newTaskForm])

  /** 当前选中 Agent 的默认模型（选定 Agent 后模型选择默认跟随它，含默认档）。 */
  const agentDefault = useMemo(
    () => agents.find((a) => a.id === profileId)?.defaultModel,
    [agents, profileId],
  )
  const effectiveModelSel: ModelRouteSelection | null = modelTouched.current
    ? modelSel
    : (agentDefault === undefined
      ? globalModel
      : {
        provider: agentDefault.provider,
        model: agentDefault.model,
        ...(agentDefault.reasoningEffort === undefined ? {} : { reasoningEffort: agentDefault.reasoningEffort }),
      })

  const runPolish = useCallback(async (): Promise<void> => {
    const trimmed = text.trim()
    if (trimmed === '' || polishing || polishPrompt === undefined) return
    setPolishing(true)
    try {
      const polished = await polishPrompt(trimmed)
      if (polished.trim() !== '') {
        setText(polished)
        await new Promise<void>(resolve => setTimeout(resolve, 50))
      }
    } catch (err) {
      console.warn('[empty-hero] polish failed', err)
      const message = err instanceof Error ? err.message : String(err)
      notifyPermissionUnavailable(`提示词优化失败：${message.slice(0, 60)}`)
    } finally {
      setPolishing(false)
    }
  }, [text, polishing, polishPrompt, notifyPermissionUnavailable])

  const submit = useCallback(async (): Promise<void> => {
    const trimmed = text.trim()
    if (trimmed === '' || submitting) return
    setSubmitting(true)
    setError(null)
    const model: NewTaskOptions['model'] = !modelTouched.current || modelSel === null
      ? undefined
      : {
        provider: modelSel.provider,
        model: modelSel.model,
        ...(modelSel.reasoningEffort === undefined ? {} : { reasoningEffort: modelSel.reasoningEffort }),
      }
    const options: NewTaskOptions = {
      ...(cwd === '' ? {} : { cwd }),
      ...(profileId === '' ? {} : { profileId }),
      ...(permission === '' ? {} : { permission }),
      ...(model === undefined ? {} : { model }),
    }
    try {
      const { sessionId } = await emptyActions.createTask(options)
      await emptyActions.sendFirstMessage(sessionId, trimmed)
      setText('')
    } catch (e) {
      console.error('[empty-hero] direct chat failed', e)
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSubmitting(false)
    }
  }, [text, submitting, cwd, profileId, permission, modelSel, emptyActions])

  return (
    <NewChatPage
      dataAttrs={{ 'data-empty-hero': '' }}
      composer={
        <div className={css.inputGroup} data-empty-composer="">
          <div ref={cardRef} className={css.card} data-composer-card="">
            <Seal percent={DEFAULT_SEAL_PERCENT} bare />
            <div className={css.inputLine} data-polishing={polishing ? 'true' : undefined}>
              <textarea
                ref={textareaRef}
                className={css.textarea}
                data-polishing={polishing ? 'true' : undefined}
                placeholder="描述一个开发任务，用 @ 添加上下文，/ 使用命令"
                rows={2}
                value={text}
                onChange={(e) => { setText(e.target.value) }}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' || e.shiftKey) return
                  if (e.nativeEvent.isComposing) return
                  e.preventDefault()
                  void submit()
                }}
              />
            </div>
            <button
              type="button"
              className={css.sparkleIcon}
              data-polishing={polishing ? 'true' : undefined}
              aria-label="优化提示词"
              aria-busy={polishing ? 'true' : undefined}
              title={polishing ? '润色中…' : 'AI 润色（优化本次提问）'}
              disabled={polishing || text.trim() === '' || polishPrompt === undefined}
              onClick={() => { void runPolish() }}
            >
              <Sparkles size={19} strokeWidth={1.8} />
            </button>
            <div className={css.toolbar}>
              <div className={css.ctxMenu} ref={ctxMenuRef}>
                <button
                  type="button"
                  className={css.toolIconBtn}
                  aria-label="添加上下文 / 命令 / 图片"
                  aria-haspopup="menu"
                  aria-expanded={ctxOpen}
                  onClick={() => { setCtxOpen(o => !o) }}
                >
                  <Plus size={19} />
                </button>
                {ctxOpen && (
                  <ContextPlusMenu
                    anchorEl={ctxMenuRef.current}
                    triggerAnchorEl={ctxMenuRef.current}
                    anchorTriggerEl={ctxMenuRef.current?.querySelector('button') ?? null}
                    onClose={() => { setCtxOpen(false) }}
                    focusEditor={() => { textareaRef.current?.focus() }}
                    onNotify={notifyPermissionUnavailable}
                    unavailableHint="发送首条消息后可使用"
                  />
                )}
              </div>
              <HeroPermissionSelect options={permissions} value={permission} onChange={setPermission} onNotify={notifyPermissionUnavailable} />
              {permToast !== null && createPortal(
                <div
                  key={permToast.seq}
                  className={popupsCss.localToast}
                  role="status"
                  data-permission-unavailable-toast=""
                >
                  {permToast.text}
                </div>,
                document.body,
              )}
              <HeroAgentSelect agents={agents.filter(a => a.source !== 'official')} value={profileId} onChange={setProfileId} defaultOption="默认 Agent（跟随设置）" />
              <HeroWorkspaceSelect
                workspaces={workspaces}
                selectedPath={cwd}
                lockedWorkspace={focusedWorkspace ?? null}
                onChange={setPickedCwd}
              />
              <span className={css.toolSpacer} />
              {modelGroups.length === 0
                ? <span className={css.permEmpty}>加载中…</span>
                : (
                  <ModelSelectWithEffort
                    groups={modelGroups}
                    value={effectiveModelSel}
                    onChange={(sel) => { modelTouched.current = true; setModelSel(sel) }}
                    ariaLabel="选择模型与推理等级"
                    {...(!modelTouched.current && profileId === '' ? { effortLabelOverride: '默认' } : {})}
                    css={{
                      root: css.toolRoot,
                      trigger: css.toolChipModel,
                      triggerName: css.toolChipName,
                      triggerEffort: css.toolChipEffort,
                      chevron: css.toolChipChevron,
                      panel: css.toolPanel,
                      cell: css.modelSelCell,
                      cellLabel: css.modelSelCellLabel,
                      cellValue: css.modelSelCellValue,
                      cellChevron: css.modelSelCellChevron,
                      backRow: css.modelSelBackRow,
                      groupTitle: css.modelSelGroupTitle,
                      list: css.modelSelList,
                      item: css.modelSelItem,
                      itemName: css.modelSelItemName,
                      itemCheck: css.modelSelItemCheck,
                    }}
                  />
                )}
              <button type="button" className={css.toolIconBtn} aria-label="语音输入">
                <Mic size={18} />
              </button>
              <button
                type="button"
                className={css.send}
                aria-label="发送"
                disabled={text.trim() === '' || submitting}
                onClick={() => { void submit() }}
              >
                <ArrowUp size={19} strokeWidth={2.2} />
              </button>
            </div>
          </div>
          {error !== null && <p className={css.error} role="alert">{error}</p>}
        </div>
      }
    />
  )
}
