/**
 * EmptyStateHero —— 会话区空态（`主界面.pen` 候选38「无工作区直接对话」· 2026-12-09）。
 *
 * **统一的居中输入框**：标题 + 一句说明 + 工作区归属 chip + 输入卡（Agent / 模型 /
 * 权限都在工具栏里）+ 三枚建议 chip。**没有「新建任务」卡 → 表单那条导航**——用户
 * 在这里直接描述任务并发送：发送时建会话（默认无工作区、由 host 分配独立目录；也可
 * 在 chip 里选一个已有工作区或打开本地文件夹）→ 打开 → 把这条消息作为第一轮发出去。
 *
 * 为什么自带输入面而不是复用官方 InputBar：官方输入条是 **session 作用域**的（输入机
 * + shell 自有 Lexical），无会话时没有 draft 载体，只能是 inert 的一棵 DOM（见
 * InputBar 的 `live` 判定）。
 *
 * 数据流：选项列表经 emptyActions（apply.ts 注入）；提交走
 * `emptyActions.createTask` → `emptyActions.sendFirstMessage`。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUp, Bot, Check, ChevronDown, Folder, FolderOpen, FolderPlus, GitBranch, Hash, Image as ImageIcon, Mic, Plus, SquareSlash, Wand2,
} from 'lucide-react'
import { basenameOf } from '@corum/corum-ui-base/client'
import type {
  AgentOption, ConversationInjected, ModelProviderGroup, NewTaskOptions, PermissionOption, WorkspaceOption,
} from '../contract/slots.ts'
import { AgentTwoLevelSelect, agentDisplayName } from './AgentTwoLevelSelect.tsx'
import { permissionGlyph } from './permission-glyphs.tsx'
import { ModelSelectWithEffort, type ModelRouteSelection } from './ModelSelectWithEffort.tsx'
import { NewChatPage } from './NewChatPage.tsx'
import { SuggestionChips } from './SuggestionChips.tsx'
import css from './EmptyStateHero.module.css'

/** 路径末段（用于 chip 上显示已选目录名）；同时认 `/` 与 `\\`（见 ui-base platform-paths）。 */
const basename = basenameOf

/**
 * 会话区空态。props：emptyActions（apply 注入的 RPC 通路）+ newTaskForm（侧栏
 * 「新建对话」/ ⌘N 信号 → 聚焦输入框）。
 */
export function EmptyStateHero({ emptyActions, newTaskForm }: {
  emptyActions: ConversationInjected['emptyActions']
  newTaskForm: ConversationInjected['newTaskForm']
}) {
  const [text, setText] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  const [agents, setAgents] = useState<readonly AgentOption[]>([])
  const [permissions, setPermissions] = useState<readonly PermissionOption[]>([])
  const [workspaces, setWorkspaces] = useState<readonly WorkspaceOption[]>([])
  const [modelGroups, setModelGroups] = useState<readonly ModelProviderGroup[]>([])
  const [globalModel, setGlobalModel] = useState<ModelRouteSelection | null>(null)
  const [profileId, setProfileId] = useState('')
  const [permission, setPermission] = useState('')
  /** 工作区归属：'' = 无工作区（默认，host 分配独立目录）。 */
  const [cwd, setCwd] = useState('')
  /** 用户显式选择（provider/model/reasoningEffort）；null = 尚未选择。 */
  const [modelSel, setModelSel] = useState<ModelRouteSelection | null>(null)
  /** 显式选择优先于手选 Agent 与全局默认预览。 */
  const modelTouched = useRef(false)
  const [wsOpen, setWsOpen] = useState(false)
  const [permOpen, setPermOpen] = useState(false)
  const wsSelectRef = useRef<HTMLDivElement>(null)
  const permSelectRef = useRef<HTMLDivElement>(null)
  /** ＋ 弹窗（设计稿 popup-context）：空态没有会话，三项都置灰。 */
  const [ctxOpen, setCtxOpen] = useState(false)
  const ctxMenuRef = useRef<HTMLDivElement>(null)

  // 选项列表在挂载后异步拉取；缺省值在**列表到达的边沿**初始化一次（受控输入坑：
  // 依赖列表引用会让 store 更新在用户选择中途重置选择）。
  useEffect(() => {
    let alive = true
    // 缺省 profileId 保留 Host 的默认 Agent 身份；只有真实手选才写 profileId。
    emptyActions.listAgents()
      .then((list) => {
        if (!alive) return
        setAgents(list.filter(a => a.source !== 'official'))
      })
      .catch(() => { /* Agent 列表拉取失败：留空，提交时 host 用内置 task profile */ })
    emptyActions.listModelCatalog()
      .then((catalog) => { if (alive) { setModelGroups(catalog.groups); setGlobalModel(catalog.default ?? null) } })
      .catch(() => { /* 模型目录拉取失败：留空，由 Host 解析默认路由 */ })
    emptyActions.listWorkspaces()
      .then((list) => { if (alive) setWorkspaces(list) })
      .catch(() => { /* 工作区列表拉取失败：留空，仍可「打开本地文件夹」 */ })
    emptyActions.listPermissions()
      .then((select) => {
        if (!alive) return
        setPermissions(select.presets)
        // 默认档位 = 官方 defaultPreset（组合默认 workspace-write），不是表里的第一项。
        const fallback = select.presets.find((p) => p.id === select.defaultPreset)?.id
          ?? select.presets[0]?.id ?? ''
        setPermission((cur) => cur === '' ? fallback : cur)
      })
      .catch(() => { /* 权限档位拉取失败：留空，提交时沿用全局默认 */ })
    return () => { alive = false }
  }, [emptyActions])

  // 面板每次展开都重拉一次工作区列表：冷启动时列表可能尚未到位（挂载时那一次拉到的是
  // 空表），只在挂载拉一次会让下拉一直空着。
  useEffect(() => {
    if (!wsOpen) return
    let alive = true
    emptyActions.listWorkspaces()
      .then((list) => { if (alive) setWorkspaces(list) })
      .catch(() => { /* 拉取失败：保留上一次的结果 */ })
    return () => { alive = false }
  }, [wsOpen, emptyActions])

  // 点击下拉外部收起面板。
  useEffect(() => {
    if (!wsOpen && !permOpen && !ctxOpen) return
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node
      if (wsOpen && wsSelectRef.current !== null && !wsSelectRef.current.contains(target)) setWsOpen(false)
      if (permOpen && permSelectRef.current !== null && !permSelectRef.current.contains(target)) setPermOpen(false)
      if (ctxOpen && ctxMenuRef.current !== null && !ctxMenuRef.current.contains(target)) setCtxOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => { document.removeEventListener('mousedown', onDown) }
  }, [wsOpen, permOpen, ctxOpen])

  // 侧栏「新建对话」/ ⌘N：信号到达时聚焦输入框（已挂载直推；未挂载时挂载认领 pending）。
  useEffect(() => {
    const focus = (): void => { textareaRef.current?.focus() }
    if (newTaskForm.consumePending()) focus()
    return newTaskForm.onOpen(focus)
  }, [newTaskForm])

  /** 「打开本地文件夹」：调 host 原生目录选择器选一个目录作本次会话的工作区
   *  （注册由 host 建会话时完成；取消则保持当前选择不变）。 */
  const pickWorkspace = (): void => {
    void emptyActions.pickDirectory().then((path) => {
      if (path === null) return // 用户取消
      setCwd(path)
      setWsOpen(false)
      emptyActions.listWorkspaces().then((list) => { setWorkspaces(list) }).catch(() => {})
    })
  }

  /** 当前选中 Agent 的默认模型（选定 Agent 后模型选择默认跟随它，含默认档）。 */
  const agentDefault = useMemo(
    () => agents.find((a) => a.id === profileId)?.defaultModel,
    [agents, profileId],
  )
  /** 模型选择实际选中值：用户没手动改时跟随 Agent 默认（含其 reasoningEffort）；
   *  改过后保持用户选择（含用户选的推理档）。 */
  const effectiveModelSel: ModelRouteSelection | null = modelTouched.current
    ? modelSel
    : (agentDefault === undefined
      ? globalModel
      : {
        provider: agentDefault.provider,
        model: agentDefault.model,
        ...(agentDefault.reasoningEffort === undefined ? {} : { reasoningEffort: agentDefault.reasoningEffort }),
      })

  const submit = useCallback(async (): Promise<void> => {
    const trimmed = text.trim()
    if (trimmed === '' || submitting) return
    setSubmitting(true)
    setError(null)
    // 自动预览不等于用户选模型；仅显式操作才传 model（保留既有全局副作用）。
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
      // 失败不静默：建会话失败留在这里重试；建成功但发送失败时会话已打开，
      // 错误信息随会话视图呈现（输入框里可重发）。
      console.error('[empty-hero] direct chat failed', e)
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSubmitting(false)
    }
  }, [text, submitting, cwd, profileId, permission, modelSel, emptyActions])

  const selectedWs = workspaces.find((w) => w.path === cwd)
  const currentPerm = permissions.find((p) => p.id === permission)
  const selectedAgent = agents.find((a) => a.id === profileId)
  const agentLabel = selectedAgent !== undefined ? agentDisplayName(selectedAgent) : '默认 Agent'

  return (
    <NewChatPage
      dataAttrs={{ 'data-empty-hero': '' }}
      agent={agentLabel}
      workspaceSlot={
        <div className={css.wsSelect} ref={wsSelectRef}>
            <button
              type="button"
              className={css.ctxChip}
              aria-haspopup="menu"
              aria-expanded={wsOpen}
              aria-label="选择会话归属的工作区"
              onClick={() => { setWsOpen(o => !o) }}
            >
              {cwd === '' ? <FolderPlus size={12} /> : <Folder size={12} />}
              <span>{cwd === '' ? '无工作区' : (selectedWs?.title ?? basename(cwd))}</span>
              <ChevronDown size={12} />
            </button>
            {wsOpen && (
              <div className={css.wsPanel} role="menu">
                <button
                  type="button"
                  className={css.wsOpt}
                  data-active={cwd === '' || undefined}
                  onClick={() => { setCwd(''); setWsOpen(false) }}
                >
                  <FolderPlus size={14} />
                  <span className={css.wsOptTx}>
                    <span className={css.wsOptName}>无工作区</span>
                  </span>
                  {cwd === '' && <Check size={14} className={css.wsOptCheck} />}
                </button>
                {workspaces.map((w) => (
                  <button
                    key={w.id}
                    type="button"
                    className={css.wsOpt}
                    data-active={w.path === cwd || undefined}
                    onClick={() => { setCwd(w.path); setWsOpen(false) }}
                  >
                    <Folder size={14} />
                    <span className={css.wsOptTx}>
                      <span className={css.wsOptName}>{w.title}</span>
                      <span className={css.wsOptPath}>{w.path}</span>
                    </span>
                    {w.path === cwd && <Check size={14} className={css.wsOptCheck} />}
                  </button>
                ))}
                <button type="button" className={css.wsOpt} onClick={pickWorkspace}>
                  <FolderOpen size={14} />
                  <span className={css.wsOptTx}>
                    <span className={css.wsOptName}>打开本地文件夹</span>
                    <span className={css.wsOptPath}>选一个目录作为本次会话的工作区</span>
                  </span>
                </button>
              </div>
            )}
        </div>
      }
      composer={
        <div className={css.inputGroup}>
        <div className={css.card}>
          <textarea
            ref={textareaRef}
            className={css.textarea}
            placeholder="描述一个开发任务，用 @ 添加上下文，/ 使用命令"
            rows={3}
            value={text}
            onChange={(e) => { setText(e.target.value) }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.shiftKey) return
              // IME 组合中的 Enter 是确认候选，不是发送。
              if (e.nativeEvent.isComposing) return
              e.preventDefault()
              void submit()
            }}
          />
          {/* 设计稿 sparkle（输入行右上角）：空态没有润色能力，置灰。 */}
          <button
            type="button"
            className={css.sparkleIcon}
            aria-label="优化提示词"
            title="发送首条消息后可用"
            disabled
          >
            <Wand2 size={19} />
          </button>
          <div className={css.toolbar}>
            {/* 设计稿 tbtn-plus：单一 ➕ → popup-context 三项。空态还没建会话，三项
                都不可用（发送首条消息后可用）；按钮与弹窗外观按设计稿。 */}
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
                <div className={css.ctxPopup} role="menu" aria-label="添加上下文 / 命令 / 图片">
                  <button type="button" role="menuitem" className={css.ctxItem} disabled title="发送首条消息后可用">
                    <Hash size={14} className={css.ctxItemIcon} />
                    <span>添加上下文</span>
                  </button>
                  <button type="button" role="menuitem" className={css.ctxItem} disabled title="发送首条消息后可用">
                    <SquareSlash size={14} className={css.ctxItemIcon} />
                    <span>使用 / 调用命令和技能</span>
                  </button>
                  <button type="button" role="menuitem" className={css.ctxItem} disabled title="发送首条消息后可用">
                    <ImageIcon size={14} className={css.ctxItemIcon} />
                    <span>上传图片</span>
                  </button>
                </div>
              )}
            </div>
            {/* 权限（对齐会话内 PermissionSelect 的胶囊：r24 · 28 高 · 无描边） */}
            <div className={css.permSelect} ref={permSelectRef}>
              <button
                type="button"
                className={css.permTrigger}
                aria-haspopup="menu"
                aria-expanded={permOpen}
                aria-label="选择访问权限"
                onClick={() => { setPermOpen(o => !o) }}
              >
                <span className={css.permTriggerIcon}>{permissionGlyph(permission)}</span>
                <span className={css.permTriggerLabel}>{currentPerm?.name ?? '权限'}</span>
                <ChevronDown size={12} className={css.permTriggerChevron} />
              </button>
              {permOpen && (
                <div className={css.toolPanel} role="menu">
                  {permissions.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className={css.permOpt}
                      data-active={p.id === permission || undefined}
                      onClick={() => { setPermission(p.id); setPermOpen(false) }}
                    >
                      <span className={css.permIcon}>{permissionGlyph(p.id)}</span>
                      <span className={css.permTx}>
                        <span className={css.permName}>{p.name}</span>
                        {p.description !== undefined && <span className={css.permDesc}>{p.description}</span>}
                      </span>
                      {p.id === permission && <Check size={14} className={css.wsOptCheck} />}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {/* Agent（对齐会话内 agentLockChip：Bot 图标 + accent 色文字） */}
            <span className={css.agentLockChip} data-select>
              <Bot size={12} />
              <AgentTwoLevelSelect
                agents={agents}
                value={profileId}
                onChange={setProfileId}
                defaultOption="默认 Agent（跟随设置）"
                ariaLabel="选择执行 Agent"
                css={{
                  root: css.agentSelRoot,
                  trigger: css.agentSelTrigger,
                  triggerName: css.agentSelTriggerName,
                  chevron: css.agentSelChevron,
                  panel: css.agentSelPanel,
                  searchRow: css.agentSelSearchRow,
                  searchIcon: css.agentSelSearchIcon,
                  searchInput: css.agentSelSearchInput,
                  searchClear: css.agentSelSearchClear,
                  groupHead: css.agentSelGroupHead,
                  groupLabel: css.agentSelGroupLabel,
                  groupCount: css.agentSelGroupCount,
                  list: css.agentSelList,
                  item: css.agentSelItem,
                  itemCheck: css.agentSelItemCheck,
                  itemHint: css.agentSelItemHint,
                  empty: css.agentSelEmpty,
                }}
              />
            </span>
            {/* git（会话内是 Git 面板入口）：无工作区就无 git 一说（2026-12-14 用户定调）
                ⇒ 只有选了工作区才出现；空态还没建会话，出现时置灰。 */}
            {cwd !== '' && (
              <button type="button" className={css.toolIconBtn} aria-label="版本控制" title="发送首条消息后可用" disabled>
                <GitBranch size={14} />
              </button>
            )}
            <span className={css.toolSpacer} />
            {modelGroups.length === 0
              ? <span className={css.permEmpty}>加载中…</span>
              : (
                <ModelSelectWithEffort
                  groups={modelGroups}
                  value={effectiveModelSel}
                  onChange={(sel) => { modelTouched.current = true; setModelSel(sel) }}
                  ariaLabel="选择模型与推理等级"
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
            {/* 语音（会话内同样是占位，未接 STT） */}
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
      suggestions={
        <SuggestionChips onPick={(prompt) => { setText(prompt); textareaRef.current?.focus() }} />
      }
    />
  )
}
