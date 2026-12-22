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
 * 账户与用量（设计稿 `p1FBy`）。
 *
 * 公开构建不含云端账户包 ⇒ 整页给事实卡（不渲染 PRO / 额度 / 用量数字）。
 * header 右侧是 month-picker（28 高）。
 * @param props.shell - 壳回填面。
 * @returns 页面。
 */
export function AccountPage({ shell }: SettingsPageProps): ReactElement {
  useEffect(() => {
    shell?.setHeaderRight(() => (
      <HeaderControl>
        <span>2026 年 11 月</span>
      </HeaderControl>
    ))
  }, [shell])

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
        <Card pad="pad14">
          <EmptyNote>云端用量与会话明细需要账户服务；本机词元统计尚未提供聚合接口。</EmptyNote>
        </Card>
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
