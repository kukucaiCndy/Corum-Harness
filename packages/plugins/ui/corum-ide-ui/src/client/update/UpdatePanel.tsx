/**
 * UpdatePanel —— 更新结果面板（四态，品牌头图 + 状态卡片）。
 *
 * 从活动栏用户菜单「检查更新」或活动栏更新提醒按钮触发后弹出。展示更新流程的
 * 当前状态：
 *   ① 有更新·待下载（自动开始下载）
 *   ② 下载中（进度条）
 *   ③ 下载完成·重启安装
 *   ④ 已是最新
 *   + 检查失败 / 下载失败 降级态。
 *
 * 设计稿 = design.pen「应用更新 · 终稿」① 段四态。三条硬约束：
 *   1. **hero 480×107（4.486:1）≈ 打包资产 4320×960（4.5:1）** ⇒ cover 零裁切。
 *      旧版 380×130（2.9:1）会左右各裁 17.7%，把鲸鱼与「Corum Harness」字样切掉。
 *   2. **状态 chip 放正文标题行**，不压头图 —— 旧版压在头图右下、与字样重叠。
 *   3. **版本脚注同时给应用版与 dsh 基座版**（用户 2026-10-16 要求；基座版经
 *      `window.corumDesktop.getDshBaselineVersion` 读**实际安装**的官方锚点包）。
 *
 * 更新日志（用户 2026-10-23 要求）：正文随后安装包分发（CHANGELOG.md），面板里
 * 显示当前版本摘要并给「历史版本」入口 —— 点击把整份日志在**编辑器**里打开
 * （只读预览，不落盘）。「更新后自动打开」由 AppFrame 在检测到版本变化时触发。
 *
 * 轮询策略：面板打开时每 800ms 拉一次 getState（downloading 态）或 3s（非下载态）。
 * 关闭时停止。安装动作走 IPC（window.corumDesktop.installUpdate）。
 *
 * @module corum-ide-ui/client/update/UpdatePanel
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Download, ExternalLink, RotateCw, RefreshCw, CircleCheck, Info, X, History, FileText, FolderOpen } from 'lucide-react'
import {
  readDshBaselineVersion, readChangelog, openChangelogInEditor, parseChangelog,
  manualInstallHint,
  type ChangelogDoc, type ChangelogSection, type CorumEditorCapable,
  type UpdateApi, type UpdateState,
} from './update-api.ts'
import css from './UpdatePanel.module.css'

interface UpdatePanelProps {
  readonly api: UpdateApi
  readonly onClose: () => void
  /** 品牌头图 URL（corumapp://app/assets/...）。须为 4.5:1 横幅资产。 */
  readonly heroImageSrc: string
  /**
   * 编辑器打开能力（`ctx.corumEditor` 的窄化面）。缺席时「历史版本」按钮仍
   * 可点，但只提示不可用——不阻断面板其它功能。
   */
  readonly editor?: CorumEditorCapable | null
}

const POLL_FAST_MS = 800
const POLL_SLOW_MS = 3000

/** `window.corumDesktop` 的窄化面（只用到安装动作与平台判定）。 */
interface InstallBridge {
  installUpdate?: (downloadedPath: string) => Promise<{ ok: boolean; error?: string }>
  /** 在系统文件管理器中揭示已下载的包（「打开所在目录」按钮）。 */
  showItemInFolder?: (path: string) => Promise<{ ok: boolean; error?: string }>
  /**
   * 实际运行平台（`process.platform`，同步）。
   *
   * Windows 走「退出时安装」，面板要据此**不展示**「重启安装」——Windows 锁运行中的
   * `.exe`，安装器只能先退出再装，用户看到的是应用凭空消失。
   */
  getPlatform?: () => 'darwin' | 'linux' | 'win32'
  /** 上次「退出时安装」的结果；`failed` 必须让用户看见（见 preload 的说明）。 */
  getExitInstallOutcome?: () => Promise<
    { kind: 'none' } | { kind: 'applied'; version: string } | { kind: 'failed'; version: string }
  >
}

/** 取 `window.corumDesktop`（缺席 = 非桌面壳 / 老 preload）。 */
function installBridge(): InstallBridge | undefined {
  return (window as unknown as { corumDesktop?: InstallBridge }).corumDesktop
}

export function UpdatePanel({ api, onClose, heroImageSrc, editor = null }: UpdatePanelProps) {
  const [state, setState] = useState<UpdateState | null>(null)
  const [busy, setBusy] = useState(false)
  /** dsh 基座版本；null = 未取到（老 preload / 非桌面壳）⇒ 脚注里省略该段。 */
  const [dshVersion, setDshVersion] = useState<string | null>(null)
  /** 更新日志文档；null = 未取到（老产物没有该文件）⇒ 省略日志区，不编造。 */
  const [changelog, setChangelog] = useState<ChangelogDoc | null>(null)
  /** 「在编辑器打开」的失败原因；非空时下方显示一行提示。 */
  const [openError, setOpenError] = useState<string | null>(null)
  /** 「重启安装」被拒/失败的原因（issue #151：失败必须看得见，不能只剩应用消失）。 */
  const [installError, setInstallError] = useState<string | null>(null)
  /**
   * 上次「退出时安装」失败的目标版本（非空 ⇒ 面板顶部给一条醒目提示）。
   *
   * 安装器是 detached + `stdio: 'ignore'`，主进程拿不到它的退出码 —— 下次启动靠
   * 「标记里的版本 vs 当前版本」判定。失败必须看得见，否则就是「点了更新、什么都没
   * 发生」。挂载时读一次即可（主进程启动时已判定完）。
   */
  const [exitInstallFailure, setExitInstallFailure] = useState<string | null>(null)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const poll = useCallback(async () => {
    const s = await api.getState()
    setState(s)
  }, [api])

  useEffect(() => {
    void poll()
    const interval = state?.phase === 'downloading' ? POLL_FAST_MS : POLL_SLOW_MS
    timerRef.current = setInterval(() => { void poll() }, interval)
    return () => {
      if (timerRef.current !== null) clearInterval(timerRef.current)
    }
  }, [poll, state?.phase])

  // 基座版本 + 更新日志挂载时各拉一次并缓存（进程内不变，轮询无需重复取）。
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const [v, doc] = await Promise.all([readDshBaselineVersion(), readChangelog()])
      if (cancelled) return
      setDshVersion(v)
      setChangelog(doc)
    })()
    return () => { cancelled = true }
  }, [])

  // 上次「退出时安装」的结果（Windows）：主进程启动时已判定，这里读一次。
  // `failed` ⇒ 面板顶部给一条醒目提示（失败必须看得见）。
  useEffect(() => {
    let cancelled = false
    const bridge = installBridge()
    if (typeof bridge?.getExitInstallOutcome !== 'function') return
    void bridge.getExitInstallOutcome().then((outcome) => {
      if (cancelled) return
      if (outcome.kind === 'failed') setExitInstallFailure(outcome.version)
    }).catch(() => { /* 老 preload / 读取失败：静默降级，不编造 */ })
    return () => { cancelled = true }
  }, [])

  /** Esc 关闭（与 SettingsShell 基线一致）。 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [onClose])

  const handleRecheck = useCallback(async () => {
    setBusy(true)
    try { await api.check(); await poll() } finally { setBusy(false) }
  }, [api, poll])

  const handleDownload = useCallback(async () => {
    setBusy(true)
    try { await api.download(); await poll() } finally { setBusy(false) }
  }, [api, poll])

  /**
   * 点「重启安装」。
   *
   * issue #151 的教训：`installUpdate` 返回 `{ ok, error }`，旧实现**直接丢弃**它 ——
   * 于是 deb 形态（root 属主的 `/opt/Corum`）上真实发生的是「应用消失、版本没变、零提示」。
   * 现在失败必须**看得见**：面板留在原地 + 顶部错误条 + 系统通知，并说明该怎么做
   * （用系统包管理器升级）。
   */
  const handleInstall = useCallback(async () => {
    const file = state?.downloadedFile
    if (file === null || file === undefined) return
    const bridge = installBridge()
    if (bridge?.installUpdate === undefined) return
    setInstallError(null)
    const result = await bridge.installUpdate(file.path)
    if (result.ok) return
    const reason = result.error ?? '安装未能开始（未返回原因）'
    setInstallError(reason)
    notifyError('自动更新未执行', reason)
  }, [state])

  /**
   * 点「打开所在目录」：在系统文件管理器中揭示已下载的包。
   *
   * 用于**不能应用内安装**的形态（Linux 的 `.deb`，以及任何未知资产）—— 用户需要
   * 自己拿这个文件去装，而它常落在 `~/.corum/updates/` 这种平时不会去翻的目录。
   * 旧实现只说「请用系统包管理器安装」，**没有告诉用户文件在哪**，等于让人干瞪眼。
   */
  const handleRevealDownload = useCallback(async () => {
    const file = state?.downloadedFile
    if (file === null || file === undefined) return
    const bridge = installBridge()
    if (bridge?.showItemInFolder === undefined) {
      notifyError('无法打开所在目录', '当前壳不支持该操作（老版本 preload）')
      return
    }
    const result = await bridge.showItemInFolder(file.path)
    if (!result.ok) notifyError('无法打开所在目录', result.error)
  }, [state])

  /** 在编辑器打开整份更新日志（只读预览）。 */
  const handleOpenLog = useCallback(async () => {
    if (changelog === null) return
    setOpenError(null)
    const result = await openChangelogInEditor(editor, changelog.path)
    if (!result.ok) setOpenError(result.error ?? '无法在编辑器中打开')
    else onClose()
  }, [changelog, editor, onClose])

  const phase = state?.phase ?? null
  const isReady = phase === 'downloaded-ready'
  /**
   * 下载到的资产是否**能应用内安装**（issue #151 + 2026-11-24 平台修正）。
   *
   * 三平台的自动安装各自只认**自己的**资产形态（见 `update-install.ts`）：
   * | 平台 | 可自动安装的资产 |
   * | --- | --- |
   * | darwin | `.zip`（解压后替换 `.app`） |
   * | win32 | `.exe`（NSIS `/S` 静默安装） |
   * | linux | `.AppImage`（原地替换 + chmod） |
   *
   * ⚠️ 旧实现写死「只有 `.AppImage` 能装」（2026-11-24 用户报障时的现场）：
   * macOS 下载到的是 `.zip` ⇒ 恒判 false ⇒ 面板显示「这一形态（系统包 / deb）
   * 不能应用内安装」并禁用按钮 —— **文案是 Linux 专属的，按钮本该可用**。
   * 宿主侧的 `installDarwin()` 一直是完整的（解压 → 替换 → 重启），
   * 是这一行判定把 macOS 与 Windows 的自动安装整个挡死了。
   *
   * 判定用**资产自己的 `platform`**（更新检查器已标注），而不是宿主平台：
   * 决定「能不能装」的是这份资产的形态，两者在正常流程里必然一致，
   * 但用资产字段更贴近判据本身（也让单测不必伪造宿主平台）。
   *
   * `.deb` 仍是**不能**应用内安装的（root 属主目录无法原地替换）—— 那是真限制，
   * 这一条原判定是对的，保留。
   *
   * ## Windows 例外（2026-12-11）
   *
   * Windows **能**应用内安装，但走的是「退出时安装」而不是「重启安装」按钮：
   * Windows 锁运行中的 `.exe`，安装器只能先退出再装 —— 点「重启安装」后应用会
   * 凭空消失（用户以为闪退）。所以 Windows 上 `installInPlace` 仍为 true（决定
   * 「要不要手动装」），但**不展示**「重启安装」按钮，改为告诉用户「退出应用时自动安装」。
   */
  const downloadedPath = state?.downloadedFile?.path ?? null
  const assetPlatform = state?.downloadAsset?.platform ?? null
  const installAssetExt = INSTALLABLE_ASSET_EXT[assetPlatform ?? ''] ?? null
  const installInPlace = downloadedPath === null
    || (installAssetExt !== null && downloadedPath.endsWith(installAssetExt))
  /**
   * 是否走「退出时安装」（Windows）。
   *
   * 判据取**实际运行平台**（`getPlatform()`，即 `process.platform`），不是资产标注的平台：
   * 「用户会不会看到应用凭空消失」是宿主平台的性质，与下载到哪份资产无关。
   * 拿不到平台（老 preload / 非桌面壳）⇒ false，沿用旧行为，不猜。
   */
  const exitInstallPlatform = installBridge()?.getPlatform?.() === 'win32'
  const failed = phase === 'check-failed' || phase === 'download-failed'
  /** 当前版本的日志节（用于面板内摘要）；匹配不到时取最新一节。 */
  const sections: ChangelogSection[] = changelog !== null ? parseChangelog(changelog.content) : []
  const currentSection = sections.find(sec => stripV(sec.version) === stripV(state?.currentVersion ?? '')) ?? sections[0] ?? null

  return createPortal(
    <div className={css.overlay}>
      <div className={css.mask} onClick={onClose} aria-hidden="true" />
      <div
        className={`${css.panel} ${isReady ? css.panelReady : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label="应用更新"
        data-update-panel="true"
      >
        <div className={css.hero} style={{ backgroundImage: `url(${heroImageSrc})` }} data-update-hero="true">
          <button type="button" className={css.closeBtn} onClick={onClose} aria-label="关闭" data-update-close="true">
            <X size={12} />
          </button>
        </div>
        <div className={css.body}>
          {state === null && <p className={css.title}>正在检查更新…</p>}

          {state !== null && phase === 'update-available' && (
            <>
              <HeadRow title="发现新版本" verLine={`当前 v${state.currentVersion} → 最新 v${state.latestVersion ?? ''}`}>
                <span className={`${css.chip} ${css.chipNew}`}>可更新</span>
              </HeadRow>
              {state.downloadAsset !== null && (
                <div className={css.metaRow}>
                  <span className={css.metaTag}>{platformLabel(state.downloadAsset.platform)} · {state.downloadAsset.arch}</span>
                  <span className={css.metaTag}>{formatSize(state.downloadAsset.size)}</span>
                </div>
              )}
              <NotesHead
                label="更新日志"
                onOpenLog={handleOpenLog}
                showLink={changelog !== null}
              />
              {currentSection !== null
                ? <p className={css.notes}>{initialBullets(currentSection.body)}</p>
                : state.releaseNotes !== null && <p className={css.notes}>{state.releaseNotes}</p>}
              <Actions>
                <button type="button" className={`${css.btn} ${css.btnSecondary}`} onClick={onClose}>稍后</button>
                <button type="button" className={`${css.btn} ${css.btnPrimary}`} onClick={handleDownload} disabled={busy}>
                  <Download size={12} /> 立即下载
                </button>
              </Actions>
            </>
          )}

          {state !== null && phase === 'downloading' && (
            <>
              <HeadRow
                title="正在后台下载更新"
                verLine={state.downloadProgress !== null
                  ? `v${state.latestVersion ?? ''} · 已完成 ${Math.round(state.downloadProgress.percent)}%`
                  : `v${state.latestVersion ?? ''}`}
              />
              <div className={css.track}>
                <div className={css.fill} style={{ width: `${state.downloadProgress?.percent ?? 0}%` }} />
              </div>
              <div className={css.dlBox}>
                <div className={css.dlDetail}>
                  <span className={css.dlName}>{state.downloadAsset?.filename ?? ''}</span>
                  <span>
                    {formatBytes(state.downloadProgress?.receivedBytes ?? 0)} / {formatBytes(state.downloadProgress?.totalBytes ?? 0)}
                  </span>
                </div>
              </div>
              <p className={css.hint}>后台下载，不影响使用。完成后活动栏会亮起提醒。</p>
              <Actions>
                <button type="button" className={`${css.btn} ${css.btnSecondary}`} onClick={onClose}>隐藏</button>
              </Actions>
            </>
          )}

          {state !== null && isReady && (
            <>
              <HeadRow
                title="更新已就绪"
                verLine={`v${state.latestVersion ?? ''} 已下载完成${state.downloadAsset !== null ? ` · ${platformLabel(state.downloadAsset.platform)} · ${state.downloadAsset.arch}` : ''}`}
              >
                <span className={`${css.chip} ${css.chipDone}`}>已下载</span>
              </HeadRow>
              {changelog !== null && (
                <LogEntry
                  icon={<FileText size={13} />}
                  label="在编辑器查看本次更新日志"
                  onClick={handleOpenLog}
                />
              )}
              <div className={css.noteBox}>
                <Info size={14} className={css.noteIcon} />
                <span className={css.noteText}>
                  {!installInPlace
                    ? manualInstallHint(assetPlatform, downloadedPath)
                    : exitInstallPlatform
                      ? '关闭应用时自动完成安装（不会打断当前工作），下次启动即为新版。'
                      : '重启应用后自动完成安装，当前会话进度不会丢失。'}
                </span>
              </div>
              <Actions>
                {!installInPlace
                  ? (
                    <>
                      <button type="button" className={`${css.btn} ${css.btnSecondary}`} onClick={onClose}>关闭</button>
                      <button
                        type="button"
                        className={`${css.btn} ${css.btnPrimary}`}
                        onClick={handleRevealDownload}
                        title={downloadedPath ?? undefined}
                      >
                        <FolderOpen size={12} /> 打开所在目录
                      </button>
                    </>
                    )
                  : exitInstallPlatform
                    ? (
                      // Windows：没有「重启安装」按钮 —— 装了就在退出时自动装，
                      // 不给用户「点了会凭空消失」的入口。
                      <button type="button" className={`${css.btn} ${css.btnPrimary}`} onClick={onClose}>
                        知道了
                      </button>
                      )
                    : (
                      <>
                        <button type="button" className={`${css.btn} ${css.btnSecondary}`} onClick={onClose}>稍后重启</button>
                        <button
                          type="button"
                          className={`${css.btn} ${css.btnPrimary}`}
                          onClick={handleInstall}
                        >
                          <RotateCw size={12} /> 重启安装
                        </button>
                      </>
                      )}
              </Actions>
            </>
          )}

          {state !== null && phase === 'up-to-date' && (
            <>
              <HeadRow title="已是最新版本" verLine={`你正在使用最新版本 v${state.currentVersion}`} />
              <div className={css.noteBox}>
                <CircleCheck size={15} className={`${css.noteIcon} ${css.noteIconOk}`} />
                <span className={css.noteText}>没有可用更新</span>
              </div>
              {changelog !== null && (
                <LogEntry
                  icon={<History size={13} />}
                  label="查看历史更新日志"
                  onClick={handleOpenLog}
                />
              )}
              <div className={`${css.actions} ${css.actionsSplit}`}>
                <span className={css.timeText}>
                  {state.checkedAt !== null ? `上次检查：${formatTime(state.checkedAt)}` : ''}
                </span>
                <button type="button" className={`${css.btn} ${css.btnSecondary}`} onClick={handleRecheck} disabled={busy}>
                  <RefreshCw size={12} className={busy ? css.spinner : ''} /> 重新检查
                </button>
              </div>
            </>
          )}

          {state !== null && failed && (
            <>
              <HeadRow title={phase === 'check-failed' ? '检查失败' : '下载失败'} verLine="" />
              {state.error !== null && <p className={css.notes}>{state.error}</p>}
              {phase === 'check-failed' && (
                <p className={css.hint}>可能是网络连接问题或 GitHub API 限流，请稍后重试。</p>
              )}
              <Actions>
                {phase === 'download-failed' ? (
                  <button type="button" className={`${css.btn} ${css.btnPrimary}`} onClick={handleDownload} disabled={busy}>
                    <Download size={12} /> 重试下载
                  </button>
                ) : (
                  <button type="button" className={`${css.btn} ${css.btnPrimary}`} onClick={handleRecheck} disabled={busy}>
                    <RefreshCw size={12} className={busy ? css.spinner : ''} /> 重试
                  </button>
                )}
                {state.releaseUrl !== null && (
                  <a href={state.releaseUrl} target="_blank" rel="noreferrer" className={`${css.btn} ${css.btnSecondary}`}>
                    <ExternalLink size={12} /> 前往
                  </a>
                )}
              </Actions>
            </>
          )}

          {/* 上次「退出时安装」失败（Windows）：必须看得见 —— 否则就是「点了更新、
              什么都没发生」。安装器是 detached + stdio:'ignore'，主进程拿不到退出码，
              靠「标记里的版本 vs 当前版本」判定（装成功 ⇒ 版本必然前进）。 */}
          {exitInstallFailure !== null && (
            <p className={css.hint} data-update-exit-install-failed="true">
              上次退出时自动安装 v{exitInstallFailure} 没有成功（当前仍是 v{state?.currentVersion ?? ''}）。
              请点「重新检查」重新下载后再试；仍失败可点「打开所在目录」手动运行安装包。
            </p>
          )}

          {openError !== null && <p className={css.hint} data-update-error="true">{openError}</p>}
          {/* issue #151：安装被拒/失败的原因，必须留在面板上（不只发一条会消失的 toast）。 */}
          {installError !== null && (
            <p className={css.hint} data-update-install-error="true">{installError}</p>
          )}

          {/* 版本脚注：应用版 + dsh 基座版。应用版来自 updateChecker 的 currentVersion
              （读安装产物的 package.json）；基座版来自 preload 桥，取不到就省略该段。 */}
          {state !== null && (
            <div className={css.verFoot} data-update-verfoot="true">
              <span>Corum v{state.currentVersion}</span>
              {dshVersion !== null && (
                <>
                  <span className={css.verFootSep}>·</span>
                  <span>dsh 基座 {dshVersion}</span>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  )
}

/** 标题行：左「标题 + 版本行」，右可选 chip。 */
function HeadRow({ title, verLine, children }: {
  readonly title: string
  readonly verLine: string
  readonly children?: React.ReactNode
}) {
  return (
    <div className={css.headRow}>
      <div className={css.titleCol}>
        <p className={css.title}>{title}</p>
        {verLine !== '' && <p className={css.verLine}>{verLine}</p>}
      </div>
      {children}
    </div>
  )
}

/** 「更新日志」标题行 + 右侧「历史版本 ›」入口。 */
function NotesHead({ label, onOpenLog, showLink }: {
  readonly label: string
  readonly onOpenLog: () => void
  readonly showLink: boolean
}) {
  return (
    <div className={css.notesHead}>
      <p className={css.notesLabel}>{label}</p>
      {showLink && (
        <button type="button" className={css.notesLink} onClick={onOpenLog} data-update-history="true">
          历史版本
          <History size={10} />
        </button>
      )}
    </div>
  )
}

/** 整行可点的日志入口（状态③/④）。 */
function LogEntry({ icon, label, onClick }: {
  readonly icon: React.ReactNode
  readonly label: string
  readonly onClick: () => void
}) {
  return (
    <button type="button" className={css.logEntry} onClick={onClick} data-update-log="true">
      <span className={css.logEntryLeft}>
        {icon}
        <span>{label}</span>
      </span>
      <History size={12} className={css.logEntryArrow} />
    </button>
  )
}

/** 动作行容器（统一右侧对齐）。 */
function Actions({ children }: { readonly children: React.ReactNode }) {
  return <div className={css.actions}>{children}</div>
}

/** 版本号归一（比对时忽略 `v` 前缀与空白）。 */
function stripV(version: string): string {
  return version.trim().replace(/^v/i, '')
}

/**
 * 面板内只展示该版本日志的前若干条项目（完整内容在编辑器里看）。
 * 取 `- ` 开头的行，剥掉前缀，最多 3 条；没有项目行时回退到正文前 160 字。
 */
function initialBullets(body: string): string {
  const bullets = body.split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.startsWith('- ') || line.startsWith('* '))
    .map(line => `• ${line.slice(2).replace(/\*\*/g, '')}`)
  if (bullets.length === 0) {
    const plain = body.replace(/^#+\s.*$/gm, '').replace(/\*\*/g, '').trim()
    return plain.length > 160 ? `${plain.slice(0, 160)}…` : plain
  }
  return bullets.slice(0, 3).join('\n')
}

/**
 * 发一条错误通知（走框架通知桥 `window.__corumNotify`）。
 *
 * 非桌面壳 / 老 preload 时静默降级：调用方已经把原因同时渲染进面板
 * （`installError`），通知只是「用户可能没盯着面板」时的兜底。
 *
 * @param title - 通知标题。
 * @param message - 具体原因（可空）。
 */
function notifyError(title: string, message?: string | undefined): void {
  const notify = (window as unknown as {
    __corumNotify?: (n: { tone: 'error'; title: string; message?: string }) => void
  }).__corumNotify
  notify?.({ tone: 'error', title, ...message === undefined ? {} : { message } })
}

/**
 * 各平台**可应用内自动安装**的资产扩展名（唯一事实源，与 `update-install.ts`
 * 的 `installDarwin` / `installWin32` / `installLinux` 逐一对应）。
 *
 * 不在表里的资产（Linux 的 `.deb`、以及任何未知形态）一律判「不能应用内安装」，
 * 走「用系统包管理器 / 手动安装」的引导 —— 那是真实限制，不是保守。
 */
const INSTALLABLE_ASSET_EXT: Readonly<Record<string, string>> = {
  darwin: '.zip',
  win32: '.exe',
  linux: '.AppImage',
}

function platformLabel(platform: string): string {
  if (platform === 'darwin') return 'macOS'
  if (platform === 'win32') return 'Windows'
  if (platform === 'linux') return 'Linux'
  return platform
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B'
  const mb = bytes / (1024 * 1024)
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`
  if (mb >= 1) return `${mb.toFixed(1)} MB`
  return `${(bytes / 1024).toFixed(0)} KB`
}

function formatSize(bytes: number): string {
  return formatBytes(bytes)
}

function formatTime(timestamp: number): string {
  const d = new Date(timestamp)
  const now = new Date()
  const sameDay = d.toDateString() === now.toDateString()
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return sameDay ? `今天 ${hh}:${mm}` : `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`
}
