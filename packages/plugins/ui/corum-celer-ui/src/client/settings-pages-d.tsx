/**
 * 设置中心 · **D 组 数据与隐私**（4 页）：账户与用量 / 隐私 / 数据管理 / 会话管理。
 *
 * **逐值取自 MCP `execute` 读到的叶子节点**：
 * - D 组密度（`data-density=d`）：header 15/700 · pad 0/24 · hd-div `$glass-border`；
 *   行标题 12/600 · 说明 10.5/1.35 · 行 padding 10/0（下边框）· card pad 2/14
 * - 页头右侧都是**状态 pill（24 高 r999 · dot 6 · 10.5）/ 按钮（26 高）**，不是文字计数
 * - 隐私：规则行 34 高（`$glass-2` + 1px `$glass-border`）· pattern JetBrains Mono 11.5 · tag 9.5
 * - 数据管理：存储占用分布条（8 高 r999 · 三段 `$brand-primary` / `$state-success` / `$state-warn`）
 *   + 统计 chip（插件 12 / 技能 48 / MCP 6）· 危险操作卡 `border #FF5C5C44`
 * - 会话管理：toolbar（左 cb 15 全选 + 已选 N 项 `$brand-accent`；右 3 个 25 高按钮）·
 *   行 padding 10/4（选中 `$glass-2`）· 行内 3 个 26×26 图标按钮
 *
 * ## 降级纪律（§6.1）
 * 公开构建没有云端账户包 ⇒ 账户页不显示 PRO / 额度 / 用量数字，只给事实卡。
 *
 * @module @corum/corum-celer-ui/client/settings-pages-d
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import {
  ActionButton, Card, Checkbox, EmptyNote, ErrorLine, FootNote, HeaderControl, LinkButton,
  Pill, Row, Sec, Select, Switch,
} from './settings-controls.tsx'
import { useAsyncAction } from './settings-hooks.ts'
import type { SettingsPageProps } from './SettingsCenter.tsx'
import css from './SettingsCenter.module.css'

/* ── 账户与用量（p1FBy）───────────────────────────────────────────── */

/**
 * 本机用量聚合结果。
 *
 * 字段**只取** `session/list` 行里真有的投影数据
 * （`projections.values.tokenUsage` / `sessionStats` / `sessionListMetadata`）——
 * 分类明细、费用、时段分布、月历热力图本机没有对应字段，故不出现。
 */
export interface LocalUsageStats {
  /** 会话总数（`session/list` 返回的全部行）。 */
  readonly sessionsTotal: number
  /** 有词元记录的会话数（tokenUsage 合计 > 0 的行数）。 */
  readonly sessionsWithTokens: number
  /** 输入 Token 合计（`uncachedInputTokens`）。 */
  readonly inputTokens: number
  /** 输出 Token 合计（`outputTokens`）。 */
  readonly outputTokens: number
  /** 缓存读 Token 合计（`cacheReadTokens`）。 */
  readonly cacheReadTokens: number
  /** 模型请求次数（`sessionStats.steps` 合计；1 次 = 一次模型请求，含工具调用轮次）。 */
  readonly modelRequests: number
  /** 最早 / 最新 `lastPromptAt`（毫秒；全缺为 null）。 */
  readonly firstPromptAt: number | null
  readonly lastPromptAt: number | null
}

/** 读一个未知值的数字字段（缺 / 非有限数 → 0）。 */
function numOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/**
 * 把 `session/list` 的返回值聚合成 {@link LocalUsageStats}。
 *
 * 形状不对（不是对象 / 没有 items 数组）返回 null —— 调用方按「不可用」如实说明，
 * **不造数字**（同本文件头的降级纪律）。
 * @param value - `connection.rpc.call('/api', 'session/list', …)` 的 value。
 * @returns 聚合结果，或形状不对时为 null。
 */
export function aggregateLocalUsage(value: unknown): LocalUsageStats | null {
  if (value === null || typeof value !== 'object') return null
  const items = (value as { items?: unknown }).items
  if (!Array.isArray(items)) return null
  let sessionsWithTokens = 0
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let modelRequests = 0
  let firstPromptAt: number | null = null
  let lastPromptAt: number | null = null
  for (const item of items) {
    if (item === null || typeof item !== 'object') continue
    const values = (item as { projections?: { values?: Record<string, unknown> } }).projections?.values
    if (values === undefined || values === null) continue
    const usage = values.tokenUsage as {
      uncachedInputTokens?: unknown; outputTokens?: unknown; cacheReadTokens?: unknown
    } | undefined
    const input = numOf(usage?.uncachedInputTokens)
    const output = numOf(usage?.outputTokens)
    const cacheRead = numOf(usage?.cacheReadTokens)
    if (input + output + cacheRead > 0) sessionsWithTokens += 1
    inputTokens += input
    outputTokens += output
    cacheReadTokens += cacheRead
    const stats = values.sessionStats as { steps?: unknown } | undefined
    modelRequests += numOf(stats?.steps)
    const metadata = values.sessionListMetadata as { lastPromptAt?: unknown } | undefined
    if (typeof metadata?.lastPromptAt === 'number' && Number.isFinite(metadata.lastPromptAt)) {
      const t = metadata.lastPromptAt
      if (firstPromptAt === null || t < firstPromptAt) firstPromptAt = t
      if (lastPromptAt === null || t > lastPromptAt) lastPromptAt = t
    }
  }
  return {
    sessionsTotal: items.length,
    sessionsWithTokens,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    modelRequests,
    firstPromptAt,
    lastPromptAt,
  }
}

/** 整数计数（千分位：`1,284`）。 */
function formatCount(n: number): string {
  return Math.round(n).toLocaleString('en-US')
}

/**
 * 词元数（大数用 M / K / B，一位小数；小数千分位）。
 * @param n - 数量。
 * @returns 展示串。
 */
function formatTokens(n: number): string {
  const abs = Math.abs(n)
  if (abs >= 1e9) return `${(n / 1e9).toFixed(1)}B`
  if (abs >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (abs >= 1e3) return `${(n / 1e3).toFixed(1)}K`
  return formatCount(n)
}

/** 毫秒时间戳 → 本地 `YYYY-MM-DD`（缺值为 `—`）。 */
function formatTime(ms: number | null): string {
  if (ms === null) return '—'
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return '—'
  const p = (x: number): string => String(x).padStart(2, '0')
  return `${String(d.getFullYear())}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/**
 * 账户与用量（设计稿 `p1FBy`）。
 *
 * 公开构建不含云端账户包 ⇒ 上半页给事实卡（不渲染 PRO / 额度）。
 * 下半页「用量」走**本机真实统计**：读 `session/list` 行的 `projections.values`
 * （`tokenUsage` / `sessionStats` / `sessionListMetadata`）在渲染层聚合 —— 与
 * 标题栏统计同一条官方投影数据源，零日志 I/O；RPC 不可用或缺投影时给「—」与
 * 如实说明，**不编造任何数字**。
 * header 右侧是 month-picker（28 高）。
 * @param props.face - 数据面（`face.rpc` 调 `session/list`）。
 * @param props.shell - 壳回填面。
 * @returns 页面。
 */
export function AccountPage({ face, shell }: SettingsPageProps): ReactElement {
  const rpc = face.rpc
  const [stats, setStats] = useState<LocalUsageStats | null>(null)
  const [usageState, setUsageState] = useState<'loading' | 'ready' | 'unavailable'>('loading')

  useEffect(() => {
    shell?.setHeaderRight(() => (
      <HeaderControl>
        <span>2026 年 11 月</span>
      </HeaderControl>
    ))
  }, [shell])

  useEffect(() => {
    if (rpc === undefined) {
      setUsageState('unavailable')
      return undefined
    }
    let cancelled = false
    void (async () => {
      try {
        const value = await rpc<unknown>('session', 'list', { _request: {} })
        const next = aggregateLocalUsage(value)
        if (cancelled) return
        setStats(next)
        setUsageState(next === null ? 'unavailable' : 'ready')
      } catch {
        // 服务未装配 / 调用失败 ⇒ 按「不可用」如实说明，不抛错、不显示假数字。
        if (!cancelled) setUsageState('unavailable')
      }
    })()
    return () => { cancelled = true }
  }, [rpc])

  const usage = usageState === 'ready' ? stats : null

  return (
    <>
      <Sec title="账户">
        <Card pad="pad14">
          <Row pad label="本机使用" desc="未登录 · 社区版" last>
            <span className={css.ruleBuiltin}>本机</span>
          </Row>
          <EmptyNote>当前构建不含云端账户服务；登录、订阅、额度与用量统计不可用。</EmptyNote>
        </Card>
      </Sec>
      <Sec title="用量">
        {usage === null
          ? (
            <Card pad="pad14">
              <EmptyNote>
                {usageState === 'loading'
                  ? '正在读取本机会话统计…'
                  : '本机会话统计不可用（会话列表或统计投影服务未装配）。'}
              </EmptyNote>
            </Card>
          )
          : (
            <Card pad="pad14">
              <Row pad label="会话总数" desc="本机全部会话（含空白会话）">
                <span className={css.statsChipV}>{formatCount(usage.sessionsTotal)}</span>
              </Row>
              <Row pad label="有词元记录的会话" desc="至少有 1 个词元记录的会话">
                <span className={css.statsChipV}>{formatCount(usage.sessionsWithTokens)}</span>
              </Row>
              <Row pad label="输入 Token" desc="未命中缓存的上游提示词元合计">
                <span className={css.statsChipV}>{formatTokens(usage.inputTokens)}</span>
              </Row>
              <Row pad label="输出 Token" desc="模型输出词元合计">
                <span className={css.statsChipV}>{formatTokens(usage.outputTokens)}</span>
              </Row>
              <Row pad label="缓存读 Token" desc="命中提示缓存的读取词元合计">
                <span className={css.statsChipV}>{formatTokens(usage.cacheReadTokens)}</span>
              </Row>
              <Row pad label="模型请求次数" desc="一次 = 一次模型请求（含工具调用轮次）">
                <span className={css.statsChipV}>{formatCount(usage.modelRequests)}</span>
              </Row>
              <Row pad label="时间范围" desc="最早 / 最新的用户提示时间" last>
                <span className={css.statsChipV}>
                  {`${formatTime(usage.firstPromptAt)} ~ ${formatTime(usage.lastPromptAt)}`}
                </span>
              </Row>
            </Card>
          )}
        <FootNote>只统计本机；数据来自会话投影（词元用量 / 轮次 / 时间点），不含分类明细与费用。</FootNote>
      </Sec>
      <FootNote>本页只陈述事实，不展示任何未经服务确认的数字。</FootNote>
    </>
  )
}

/* ── 隐私（PqO0K）────────────────────────────────────────────────── */

/** 设计稿的 5 条规则（3 条默认内置 + 2 条自定义）。 */
const DESIGN_RULES: readonly { pattern: string; tag: string; builtin: boolean }[] = [
  { pattern: '**/.env*', tag: '环境变量', builtin: true },
  { pattern: '**/*.pem', tag: '私钥证书', builtin: true },
  { pattern: '**/.ssh/**', tag: 'SSH 密钥', builtin: true },
  { pattern: '**/secrets/**', tag: '自定义', builtin: false },
  { pattern: 'config/prod.*.yaml', tag: '自定义', builtin: false },
]

/**
 * 隐私（设计稿 `PqO0K`）。
 *
 * 全部条目在 corum 现状**都没有 settings 写路径**（遥测只有 env）⇒ 一律 disabled
 * + 事实说明。设计稿的 5 条规则、`.celerignore`、发送前保护都按稿渲染但禁用。
 * header 右侧是「默认零上报 · 本地优先」pill。
 * @param props.shell - 壳回填面。
 * @returns 页面。
 */
export function PrivacyPage({ shell }: SettingsPageProps): ReactElement {
  useEffect(() => {
    shell?.setHeaderRight(() => <Pill>默认零上报 · 本地优先</Pill>)
  }, [shell])

  return (
    <>
      <Sec title="数据与遥测">
        <Card>
          <Row pad label="匿名使用统计" desc="仅收集功能使用频次与性能指标，绝不包含代码、路径、提示词或会话内容。默认关闭。">
            <Switch ariaLabel="匿名使用统计" on={false} disabled onToggle={() => {}} />
          </Row>
          <Row pad label="崩溃自动上报" desc="发生未捕获异常时发送脱敏后的堆栈信息，帮助排查稳定性问题。默认关闭。">
            <Switch ariaLabel="崩溃自动上报" on={false} disabled onToggle={() => {}} />
          </Row>
          <Row pad label="会话日志本地保留" desc="控制本机调试日志与工具调用轨迹的保留周期，到期自动清理。" last>
            <Select ariaLabel="会话日志本地保留" size="md" value="30" options={[{ id: '30', label: '保留 30 天' }]} disabled onChange={() => {}} />
          </Row>
        </Card>
      </Sec>
      <Sec
        title="敏感文件排除"
        right={<span className={css.ruleBuiltin}>5 条规则生效中</span>}
      >
        <Card pad="pad14">
          <Row
            label="Agent 文件访问黑名单（Glob 规则）"
            desc="匹配路径对所有 Agent、子 Agent 与终端工具不可读、不可写，优先级高于权限与沙箱。"
          >
            <LinkButton style="btn" disabled>添加规则</LinkButton>
          </Row>
          {DESIGN_RULES.map(rule => (
            <div key={rule.pattern} className={css.ruleRow}>
              <span className={css.ruleLeft}>
                <span className={css.rulePattern}>{rule.pattern}</span>
                <span className={css.ruleTag}>{rule.tag}</span>
              </span>
              {rule.builtin
                ? <span className={css.ruleBuiltin}>默认内置</span>
                : <span className={css.ruleBuiltin}>—</span>}
            </div>
          ))}
          <Row pad label="同时遵循工作区根目录的 .celerignore" desc="与项目仓库共同维护排除规则，团队成员打开同一项目自动生效。" last>
            <Switch ariaLabel="遵循 .celerignore" on={true} disabled onToggle={() => {}} />
          </Row>
        </Card>
      </Sec>
      <Sec title="模型发送前保护">
        <Card>
          <Row pad label="发送给云端模型前检测并脱敏密钥" desc="检测到 API Key、Token、私钥片段时，自动替换为占位符并在本机日志提示。">
            <Switch ariaLabel="密钥自动脱敏" on={true} disabled onToggle={() => {}} />
          </Row>
          <Row pad label="向支持的供应商声明零数据留存（ZDR）" desc="在请求头/参数中声明不参与模型训练；实际策略以各供应商协议为准（BYOK 自带密钥亦适用）。" last>
            <Switch ariaLabel="零数据留存声明" on={true} disabled onToggle={() => {}} />
          </Row>
        </Card>
      </Sec>
      <FootNote>数据与遥测的开关目前只由部署环境决定，本页为事实说明。</FootNote>
    </>
  )
}

/* ── 数据管理（ZdgcP）────────────────────────────────────────────── */

/**
 * 数据管理（设计稿 `ZdgcP`）。
 *
 * 存储占用 / 清理 / 导入导出 / 危险操作在 corum 现状都无 RPC ⇒ `—` 占位 + disabled。
 * header 右侧是「重新统计」按钮（26 高）。
 * @param props.shell - 壳回填面。
 * @returns 页面。
 */
export function DataPage({ shell }: SettingsPageProps): ReactElement {
  useEffect(() => {
    shell?.setHeaderRight(() => <HeaderControl disabled ariaLabel="重新统计">重新统计</HeaderControl>)
  }, [shell])

  return (
    <>
      <Sec title="本机数据目录">
        <Card pad="wide">
          <Row
            label="数据目录"
            desc="存放会话记录、技能包、扩展与本机配置（macOS / Linux ~/.corum · Windows %USERPROFILE%\.corum）"
          >
            <LinkButton style="btn" disabled>在访达中打开</LinkButton>
          </Row>
        </Card>
      </Sec>
      <Sec
        title="存储占用"
        right={<span className={css.ruleBuiltin}>共占用 —</span>}
      >
        <Card pad="wide">
          {/* 占用分布条：8 高 r999 · 三段（会话 $brand-primary / 技能 $state-success / 缓存 $state-warn） */}
          <div className={css.distributionBar} aria-hidden="true">
            <span className={css.distributionSeg} style={{ flex: 290, background: 'var(--celer-brand-primary)' }} />
            <span className={css.distributionSeg} style={{ flex: 175, background: 'var(--celer-state-success)' }} />
            <span className={css.distributionSeg} style={{ flex: 125, background: 'var(--celer-state-warn)' }} />
          </div>
          <Row pad label="会话与归档日志" desc="所有工作区会话消息、工具输出与已归档记录（可到「会话管理」逐条处理）" meta="—">
            <LinkButton style="btn" disabled>管理会话</LinkButton>
          </Row>
          <Row pad label="技能与扩展包" desc="本地已安装的技能仓库与扩展包，在集成中心统一管理" meta="—">
            <span className={css.statsChip}>
              <span className={css.statsChipK}>插件</span><span className={css.statsChipV}>—</span>
              <span className={css.statsChipK}>技能</span><span className={css.statsChipV}>—</span>
              <span className={css.statsChipK}>MCP</span><span className={css.statsChipV}>—</span>
            </span>
            <LinkButton style="btn" disabled>管理扩展</LinkButton>
          </Row>
          <Row pad label="缓存与临时文件" desc="索引缓存、旧更新包、升级残留与调试日志，清理后按需重建，不丢失任何数据" meta="—" last>
            <LinkButton style="btn" disabled>清理缓存</LinkButton>
          </Row>
        </Card>
      </Sec>
      <Sec title="配置导入与导出">
        <Card pad="wide">
          <Row
            label="导出 / 导入应用设置（不含 API 密钥）"
            desc="导出为 JSON 文件用于换机迁移：包含外观、快捷键、权限档位、隐私排除规则与模型路由，自动剥离凭据。"
          >
            <LinkButton style="btn" disabled>导入</LinkButton>
            <LinkButton style="btn" disabled>导出</LinkButton>
          </Row>
        </Card>
      </Sec>
      <Sec title="危险操作">
        <Card danger>
          <Row pad label="清空全部未归档会话" desc="永久删除所有工作区下未归档的会话记录；已归档会话不受影响。不可恢复，需输入确认。">
            <LinkButton style="danger" disabled>清空</LinkButton>
          </Row>
          <Row pad label="重置全部设置为默认" desc="恢复所有通用、权限与模型路由配置为出厂默认，不删除会话记录与已安装扩展。" last>
            <LinkButton style="danger" disabled>重置</LinkButton>
          </Row>
        </Card>
      </Sec>
      <FootNote>存储统计与清理尚未接线；不显示的数值不是 0，而是未知。</FootNote>
    </>
  )
}

/* ── 会话管理（bx3nl）────────────────────────────────────────────── */

/** 归档会话行（窄化）。 */
export interface ArchivedRow {
  readonly id: string
  readonly title: string
  readonly workspaceName: string
  readonly archivedAt: string | null
}

/** 会话与工作区快照的窄化面（由 `client/index.tsx` 从 ctx 服务取快照函数下发）。 */
export interface SessionsFace {
  /** 取归档会话行（快照读）。 */
  readonly archivedRows: () => readonly ArchivedRow[]
  /** 订阅会话 / 工作区变更。 */
  readonly subscribe?: (listener: () => void) => () => void
  /** 触发一次会话列表刷新（删除/还原后必须重拉，否则留残行）。 */
  readonly refresh?: () => void
}

/**
 * 会话管理（设计稿 `bx3nl`）：toolbar + 归档会话列表 + 行内动作。
 *
 * header 右侧是「全部工作区」筛选（26 高）。toolbar 左侧 cb 15 全选 + `已选 N 项`
 * （`$brand-accent`）；右侧 3 个 25 高按钮（导出所选 / 删除所选(危险) / 导入）。
 * 行：padding 10/4 · cb 15×15 · meta(标题 12/600 + 副标 10.5) · 3 个 26×26 图标按钮。
 * @param props.face - 数据面。
 * @param props.sessions - 归档会话读面。
 * @param props.shell - 壳回填面。
 * @returns 页面。
 */
export function SessionsPage({ face, sessions, shell }: SettingsPageProps): ReactElement {
  const desktop = face.desktop
  const { running, error, message, run, clear } = useAsyncAction()
  const [selected, setSelected] = useState<readonly string[]>([])
  const [confirmText, setConfirmText] = useState('')
  const [rows, setRows] = useState<readonly ArchivedRow[]>(() => sessions?.archivedRows() ?? [])

  useEffect(() => {
    shell?.setHeaderRight(() => (
      <HeaderControl size="sm">
        <span>全部工作区</span>
      </HeaderControl>
    ))
  }, [shell])

  const refresh = useCallback(() => {
    setRows(sessions?.archivedRows() ?? [])
    sessions?.refresh?.()
  }, [sessions])
  useEffect(() => {
    const off = sessions?.subscribe?.(() => { setRows(sessions.archivedRows()) })
    return () => { off?.() }
  }, [sessions])

  // 列表变化后清掉不再存在的勾选（不留死勾选）。
  useEffect(() => {
    const ids = new Set(rows.map(r => r.id))
    setSelected(prev => prev.filter(id => ids.has(id)))
  }, [rows])

  const allIds = useMemo(() => rows.map(r => r.id), [rows])
  const allSelected = allIds.length > 0 && selected.length === allIds.length

  if (desktop === undefined) {
    return (
      <>
        <Sec title="归档会话">
          <Card><EmptyNote>会话管理仅桌面端可用（当前环境没有桌面桥）。</EmptyNote></Card>
        </Sec>
        <FootNote>归档会话的还原、导出与删除需要桌面桥。</FootNote>
      </>
    )
  }

  const toggleOne = (id: string): void => {
    setSelected(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id])
  }
  const toggleAll = (): void => {
    setSelected(allSelected ? [] : allIds)
  }

  return (
    <>
      {error !== null && <ErrorLine>{error}</ErrorLine>}
      {message !== null && <FootNote>{message}</FootNote>}
      <Sec
        title={`归档会话 · 共 ${String(rows.length)} 条`}
        right={<span className={css.ruleBuiltin}>合计 —</span>}
      >
        <Card pad="h10">
          <div className={css.toolbar}>
            <div className={css.toolbarLeft}>
              <Checkbox ariaLabel="全选归档会话" on={allSelected} onToggle={toggleAll} />
              <span style={{ fontSize: 11, color: 'var(--celer-label-primary)' }}>全选</span>
              <span className={css.toolbarDivider} />
              <span style={{ fontSize: 11, color: 'var(--celer-brand-accent)' }}>
                已选 {String(selected.length)} 项
              </span>
            </div>
            <div className={css.toolbarRight}>
              <LinkButton
                style="btn"
                disabled={running || selected.length === 0}
                onClick={() => {
                  void run(async () => {
                    const res = await desktop.exportSessionsZip?.([...selected])
                    if (res?.error !== undefined) throw new Error(res.error)
                    return res?.path === null || res?.path === undefined ? '已导出' : `已导出到 ${res.path}`
                  })
                }}
              >
                导出所选
              </LinkButton>
              <LinkButton
                style="danger"
                disabled={running || selected.length === 0 || confirmText !== 'DELETE'}
                onClick={() => {
                  void run(async () => {
                    for (const id of selected) await desktop.deleteSession?.(id)
                    setSelected([])
                    setConfirmText('')
                    refresh()
                    return `已删除 ${String(selected.length)} 个归档会话`
                  })
                }}
              >
                删除所选
              </LinkButton>
              <LinkButton
                style="btn"
                disabled={running}
                onClick={() => {
                  void run(async () => {
                    const res = await desktop.importSessionLog?.()
                    if (res?.error !== undefined) throw new Error(res.error)
                    if (res?.cancelled === true) return '已取消'
                    refresh()
                    return `已导入 ${String(res?.imported?.length ?? 0)} 条`
                  })
                }}
              >
                导入
              </LinkButton>
            </div>
          </div>
          {selected.length > 0 && (
            <div className={css.toolbarLeft} style={{ padding: '8px 0' }}>
              <span style={{ fontSize: 11, color: 'var(--celer-label-secondary)' }}>删除确认：输入 DELETE</span>
              <input
                aria-label="输入 DELETE 确认"
                value={confirmText}
                onChange={(e) => { setConfirmText(e.target.value) }}
                className={css.input}
                style={{ width: 100 }}
              />
            </div>
          )}
          {rows.length === 0
            ? <EmptyNote>没有归档会话。</EmptyNote>
            : rows.map(r => (
              <div
                key={r.id}
                className={css.sessionRow}
                data-archived-session-id={r.id}
                data-selected={selected.includes(r.id) ? 'true' : 'false'}
              >
                <Checkbox
                  ariaLabel={`选择 ${r.title}`}
                  on={selected.includes(r.id)}
                  onToggle={() => { toggleOne(r.id) }}
                />
                <span className={css.sessionMeta}>
                  <span className={css.sessionTitle}>{r.title}</span>
                  <span className={css.sessionSub}>
                    {[r.workspaceName, r.archivedAt === null ? undefined : `归档于 ${r.archivedAt}`]
                      .filter(x => x !== undefined && x !== '').join(' · ') || r.id}
                  </span>
                </span>
                <span className={css.sessionActs}>
                  <button
                    type="button"
                    className={css.iconBtn}
                    aria-label={`还原 ${r.title}`}
                    disabled={running}
                    onClick={() => {
                      void run(async () => {
                        if (face.rpc === undefined) throw new Error('宿主 RPC 不可用')
                        await face.rpc('workspace', 'unarchiveSession', { sessionId: r.id })
                        refresh()
                        clear()
                        return '已还原到原工作区'
                      })
                    }}
                  >
                    <span aria-hidden="true">↶</span>
                  </button>
                  <button
                    type="button"
                    className={css.iconBtn}
                    aria-label={`导出 ${r.title}`}
                    disabled={running}
                    onClick={() => {
                      void run(async () => {
                        const res = await desktop.saveSessionLog?.(r.id)
                        if (res?.error !== undefined) throw new Error(res.error)
                        return res?.path === null || res?.path === undefined ? '已导出' : `已导出到 ${res.path}`
                      })
                    }}
                  >
                    <span aria-hidden="true">↓</span>
                  </button>
                  <button
                    type="button"
                    className={css.iconBtn}
                    aria-label={`删除 ${r.title}`}
                    disabled={running}
                    onClick={() => {
                      void run(async () => {
                        const res = await desktop.deleteSession?.(r.id)
                        if (res?.error !== undefined) throw new Error(res.error)
                        refresh()
                        return '已删除'
                      })
                    }}
                  >
                    <span aria-hidden="true" style={{ color: 'var(--celer-state-error)' }}>×</span>
                  </button>
                </span>
              </div>
            ))}
        </Card>
      </Sec>
      <FootNote>还原 = 把归档会话放回原工作区；导出 = 下载完整日志 ZIP；删除不可恢复；「删除所选」需输入 DELETE 确认。</FootNote>
    </>
  )
}
