/**
 * 设置中心 · **A 组 通用**（4 页）：外观与通知 / 编辑器 / 终端 / 快捷键。
 *
 * **逐值取自 MCP `execute` 读到的叶子节点**（`DepaB` / `q2Ast` / `f4k4fN` / `v1hN9l`）：
 * - 行 40 高 · gap 10 · 文案 gap 2 · 标题 11/600 · 说明 9/1.2
 * - 控件：select 130×24 / switch 36×20 / slider 150（轨道 4 · knob 12 · 刻度 8）
 * - 编辑器「排版细节 / 显示细节」行 **32 高且无说明**（只有标题 + switch）
 * - 终端「执行」分类里**默认 shell 行下方有一块「两类回执说明」**（padding 10 · gap 4 ·
 *   `$orch-panel`：甲类 shell 护栏 → 重启生效 / 乙类字体字号 → 即时生效）
 * - 开关初值按稿：`brand-primary` = 开，`label-dimmed` = 关
 *
 * 数据面接线（红线 3/4）：locale / ui-theme ns · 本地偏好 `corum.appearance.*` ·
 * notifications 服务 · fontPrefs / editorDisplayPrefs · `bash-sandbox` ns · shortcuts 服务。
 *
 * @module @corum/corum-celer-ui/client/settings-pages-a
 */
import { useCallback, useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import {
  Card, CompactRow, ErrorLine, FootNote, InfoBox, LinkButton, Row, Sec, Select, Slider, Switch,
} from './settings-controls.tsx'
import {
  prefsSource, useAsyncAction, useServiceSnapshot, useSetField, useSettingsSnapshot, useNamespace,
} from './settings-hooks.ts'
import { UI_FONT_SCALE_STEPS, uiFontScaleStepOf } from './settings-face.ts'
import {
  UI_DENSITY_OPTIONS, UI_FONT_FAMILY_OPTIONS, readAppearancePrefs,
  setUiDensity, setUiFontFamily, setUiFontPx, subscribeAppearancePrefs,
} from './appearance-prefs.ts'
import type { SettingsPageProps } from './SettingsCenter.tsx'

/** UI 主题 ns。 */
const UI_THEME_NS = 'ui-theme'
/** 语言 ns。 */
const LOCALE_NS = 'locale'
/**
 * 会话流信息密度 ns。**不是** `'chat'`：rc3 起 ns = entry id，corum-ui-chat 的
 * 设置命名空间是 `corum-chat`（`corum-ui-chat/src/chat-settings.ts:13`
 * `CHAT_SETTINGS_NAMESPACE`），字段名 `density`（`DENSITY_FIELD`）。
 */
const CHAT_NS = 'corum-chat'
/** 命令护栏 ns（官方 bash-sandbox 行；⚠️ 不是 'shell'）。 */
const SHELL_NS = 'bash-sandbox'

/** 语言选项（设计稿：简体中文）。 */
const LOCALE_OPTIONS = [
  { id: 'zh', label: '简体中文' },
  { id: 'en', label: 'English' },
] as const

/** 主题选项（设计稿：深色）。 */
const THEME_OPTIONS = [
  { id: 'dark', label: '深色' },
  { id: 'light', label: '浅色' },
  { id: 'system', label: '跟随系统' },
] as const

/* ── 外观与通知（DepaB）──────────────────────────────────────────── */

/**
 * 外观与通知（设计稿 `DepaB`，9 行）。
 * @param props.face - 数据面。
 * @returns 页面。
 */
export function AppearancePage({ face }: SettingsPageProps): ReactElement {
  const theme = useNamespace(face, UI_THEME_NS)
  const locale = useNamespace(face, LOCALE_NS)
  useSettingsSnapshot(face)
  const setTheme = useSetField(face, UI_THEME_NS, theme.revision, 'preference')
  const setLocale = useSetField(face, LOCALE_NS, locale.revision, 'preference')
  // Q2：密度 seg 移出顶栏后，密度由本页「会话流信息密度」控制（写 corum-chat.density）。
  const chatNs = useNamespace(face, CHAT_NS)
  const setDensity = useSetField(face, CHAT_NS, chatNs.revision, 'density')

  const [prefs, setPrefs] = useState(readAppearancePrefs)
  const [error, setError] = useState<string | null>(null)

  // 订阅外观本地偏好（根变量由 appearance-prefs 模块投影；这里只回显控件）。
  useEffect(() => subscribeAppearancePrefs(setPrefs), [])
  const uiPx = prefs.fontPx
  const uiDensity = prefs.density
  const uiFamily = prefs.fontFamily

  const notif = face.notifications
  const notifPrefs = useServiceSnapshot(prefsSource(notif)) ?? { enabled: true, sound: false, dnd: false }

  const write = useCallback(async (fn: () => Promise<{ ok: boolean; error?: string }>) => {
    setError(null)
    const res = await fn()
    if (!res.ok) setError(res.error ?? '写入失败')
  }, [])

  return (
    <>
      {error !== null && <ErrorLine>{error}</ErrorLine>}
      <Sec title="常规">
        <Card>
          <Row label="语言" desc="界面与会话的显示语言。">
            <Select
              ariaLabel="语言"
              value={String(locale.value.preference ?? locale.user.preference ?? 'zh')}
              options={LOCALE_OPTIONS}
              disabled={!locale.ready}
              onChange={(id) => { void write(() => setLocale(id)) }}
            />
          </Row>
          <Row label="外观主题" desc="深浅两套沿用同一套墨与米白。">
            <Select
              ariaLabel="外观主题"
              value={String(theme.value.preference ?? 'system')}
              options={THEME_OPTIONS}
              disabled={!theme.ready}
              onChange={(id) => { void write(() => setTheme(id)) }}
            />
          </Row>
          <Row label="强调色" desc="只用于未读、已修改与当前态。">
            <Select ariaLabel="强调色" value="accent" options={[{ id: 'accent', label: '靖蓝' }]} disabled onChange={() => {}} />
          </Row>
          <Row label="界面字体" desc="影响所有面板文字。">
            <Select
              ariaLabel="界面字体"
              value={uiFamily}
              options={UI_FONT_FAMILY_OPTIONS.map(o => ({ id: o.id, label: o.label }))}
              onChange={(id) => { setUiFontFamily(id) }}
            />
          </Row>
          <Row label="界面字号" desc="拖动即时生效，不需重启。">
            <Slider
              ariaLabel="界面字号"
              value={uiFontScaleStepOf(uiPx)}
              steps={UI_FONT_SCALE_STEPS}
              onChange={(id) => {
                const step = UI_FONT_SCALE_STEPS.find(s => s.id === id)
                if (step === undefined) return
                setUiFontPx(step.px)
              }}
            />
          </Row>
          <Row label="界面密度" desc="控制行高与留白。">
            <Select
              ariaLabel="界面密度"
              value={uiDensity}
              options={UI_DENSITY_OPTIONS.map(o => ({ id: o.id, label: o.label }))}
              onChange={(id) => { setUiDensity(id) }}
            />
          </Row>
          <Row label="忙碌时回车" desc="忙碌时回车键的行为。">
            <Select
              ariaLabel="忙碌时回车"
              value="send"
              options={[{ id: 'send', label: '发送' }, { id: 'queue', label: '排队' }]}
              disabled
              onChange={() => {}}
            />
          </Row>
          <Row label="会话流信息密度" desc="控制对话区工具调用与思考过程的展示粒度：紧凑、标准或完整。">
            <Select
              ariaLabel="会话流信息密度"
              value={typeof chatNs.value.density === 'string' ? chatNs.value.density : 'standard'}
              options={[{ id: 'compact', label: '紧凑' }, { id: 'standard', label: '标准' }, { id: 'full', label: '完整' }]}
              disabled={!chatNs.ready}
              onChange={(id) => { void write(() => setDensity(id)) }}
            />
          </Row>
        </Card>
      </Sec>
      <Sec title="通知">
        <Card>
          <Row label="任务完成时通知" desc="Agent 异步任务结束后提醒。">
            <Switch
              ariaLabel="任务完成时通知"
              on={notifPrefs.enabled}
              disabled={notif === undefined}
              onToggle={(next) => { notif?.setPrefs({ enabled: next }) }}
            />
          </Row>
          <Row label="勿扰" desc="开启后暂不打扰。">
            <Switch
              ariaLabel="勿扰"
              on={notifPrefs.dnd}
              disabled={notif === undefined}
              onToggle={(next) => { notif?.setPrefs({ dnd: next }) }}
            />
          </Row>
          <Row label="系统通知权限" desc="需要系统授权才能弹出通知。">
            <LinkButton
              chevron
              onClick={() => { setError('系统通知权限需在系统设置中授权（本组合未提供请求入口）') }}
            >
              去开启
            </LinkButton>
          </Row>
          <Row label="勿扰开始时间" desc="勿扰生效的起始时刻。">
            <Select ariaLabel="勿扰开始时间" value="22:00" options={[{ id: '22:00', label: '22:00' }]} disabled onChange={() => {}} />
          </Row>
          <Row label="勿扰结束时间" desc="勿扰生效的结束时刻。">
            <Select ariaLabel="勿扰结束时间" value="08:00" options={[{ id: '08:00', label: '08:00' }]} disabled onChange={() => {}} />
          </Row>
        </Card>
      </Sec>
      <FootNote>全部分类直接展示，不使用折叠。</FootNote>
    </>
  )
}

/* ── 编辑器（q2Ast）──────────────────────────────────────────────── */

/** diff 侧并排偏好的 localStorage key（与 EditorColumn 同键）。 */
const DIFF_SIDE_BY_SIDE_KEY = 'corum.diff.sideBySide'

/** 读 diff 布局偏好：`'1'` = 并排，其余 = 内联；null 视为并排。 */
function readDiffSideBySide(): boolean {
  if (typeof localStorage === 'undefined') return true
  try {
    const raw = localStorage.getItem(DIFF_SIDE_BY_SIDE_KEY)
    return raw === null ? true : raw === '1'
  } catch { return true }
}

/**
 * 编辑器（设计稿 `q2Ast`，5 分类 27 行）。
 *
 * 行高分两档（设计稿逐行值）：编辑体验 / 差异审阅 / 文件 的行是 **40 高带说明**；
 * 排版细节 / 显示细节 的行是 **32 高且无说明**（只有标题 + 控件）。
 * 开关初值按稿：`brand-primary` = 开（行号/差异布局/自动保存/当前行高亮/括号对着色/
 * 缩进导轨/折叠控件/平滑滚动/各 bool）；`label-dimmed` = 关（保存时格式化/空白字符/
 * 字距/连字/小地图/括号导轨/滚动越界/平滑光标）。
 * @param props.face - 数据面。
 * @returns 页面。
 */
export function EditorPage({ face }: SettingsPageProps): ReactElement {
  const display = face.editorDisplayPrefs
  const font = face.fontPrefs
  const d = useServiceSnapshot(prefsSource(display))
  const f = useServiceSnapshot(prefsSource(font))
  const editorFont = f?.editor
  const disabled = d === undefined
  const [sideBySide, setSideBySide] = useState(readDiffSideBySide)
  /** 写 diff 布局（localStorage，格式严格 `'1'`/`'0'`）。 */
  const writeDiffLayout = useCallback((next: boolean) => {
    setSideBySide(next)
    try { localStorage.setItem(DIFF_SIDE_BY_SIDE_KEY, next ? '1' : '0') } catch { /* 会话内记忆 */ }
  }, [])

  return (
    <>
      <Sec title="编辑体验">
        <Card>
          <Row label="等宽字体" desc="代码区使用的字族。">
            <Select
              ariaLabel="等宽字体"
              value={editorFont?.fontFamily ?? ''}
              options={[{ id: editorFont?.fontFamily ?? '', label: 'JetBrains Mono' }]}
              disabled={font === undefined}
              onChange={(id) => { font?.setPrefs({ editor: { fontFamily: id } }) }}
            />
          </Row>
          <Row label="等宽字号" desc="代码区文字大小。">
            <Select
              ariaLabel="等宽字号"
              value={String(editorFont?.fontSize ?? 13)}
              options={[10, 11, 12, 13, 14, 15, 16, 18].map(n => ({ id: String(n), label: String(n) }))}
              disabled={font === undefined}
              onChange={(id) => { font?.setPrefs({ editor: { fontSize: Number(id) } }) }}
            />
          </Row>
          <Row label="Tab 宽度" desc="缩进按空格数计算。">
            <Select ariaLabel="Tab 宽度" value="4" options={[2, 4, 8].map(n => ({ id: String(n), label: String(n) }))} disabled onChange={() => {}} />
          </Row>
          <Row label="用空格代替 Tab" desc="写入空格而非制表符。">
            <Switch ariaLabel="用空格代替 Tab" on={true} disabled onToggle={() => {}} />
          </Row>
          <Row label="自动检测缩进" desc="按文件内容推断缩进。">
            <Switch ariaLabel="自动检测缩进" on={true} disabled onToggle={() => {}} />
          </Row>
          <Row label="自动换行" desc="长行折行显示。">
            <Switch ariaLabel="自动换行" on={false} disabled onToggle={() => {}} />
          </Row>
          <Row label="行号" desc="在左侧显示行号。">
            <Switch
              ariaLabel="行号"
              on={(d?.lineNumbers ?? 'on') !== 'off'}
              disabled={disabled}
              onToggle={(next) => { display?.setPrefs({ lineNumbers: next ? 'on' : 'off' }) }}
            />
          </Row>
        </Card>
      </Sec>
      <Sec title="差异审阅">
        <Card>
          <Row label="差异布局" desc="Agent 改动后的并排或内联对比。">
            <Select
              ariaLabel="差异布局"
              value={sideBySide ? 'side-by-side' : 'inline'}
              options={[{ id: 'side-by-side', label: '并排' }, { id: 'inline', label: '内联' }]}
              onChange={(id) => { writeDiffLayout(id === 'side-by-side') }}
            />
          </Row>
          <Row label="忽略空白差异" desc="只看实质改动。">
            <Switch ariaLabel="忽略空白差异" on={true} disabled onToggle={() => {}} />
          </Row>
          <Row label="折叠未改动段" desc="长文件里聚焦变更处。">
            <Switch ariaLabel="折叠未改动段" on={true} disabled onToggle={() => {}} />
          </Row>
        </Card>
      </Sec>
      <Sec title="文件">
        <Card>
          <Row label="自动保存" desc="防止未保存的改动丢失。">
            <Switch ariaLabel="自动保存" on={true} disabled onToggle={() => {}} />
          </Row>
          <Row label="保存时格式化" desc="保存时调用格式化提供者。">
            <Switch ariaLabel="保存时格式化" on={false} disabled onToggle={() => {}} />
          </Row>
          <Row label="文件编码" desc="跨平台兼容，避免乱码。">
            <Select ariaLabel="文件编码" value="utf-8" options={[{ id: 'utf-8', label: 'UTF-8' }]} disabled onChange={() => {}} />
          </Row>
        </Card>
      </Sec>
      <Sec title="排版细节">
        <Card>
          <CompactRow label="行高">
            <Select ariaLabel="行高" value="1.5" options={[{ id: '1.5', label: '1.5' }]} disabled onChange={() => {}} />
          </CompactRow>
          <CompactRow label="换行宽度">
            <Select ariaLabel="换行宽度" value="80" options={[{ id: '80', label: '80' }]} disabled onChange={() => {}} />
          </CompactRow>
          <CompactRow label="空白字符">
            <Switch
              ariaLabel="空白字符"
              on={(d?.renderWhitespace ?? 'none') !== 'none'}
              disabled={disabled}
              onToggle={(next) => { display?.setPrefs({ renderWhitespace: next ? 'all' : 'none' }) }}
            />
          </CompactRow>
        </Card>
      </Sec>
      <Sec title="显示细节">
        <Card>
          <CompactRow label="字距">
            <Switch ariaLabel="字距" on={false} disabled onToggle={() => {}} />
          </CompactRow>
          <CompactRow label="连字">
            <Switch ariaLabel="连字" on={false} disabled onToggle={() => {}} />
          </CompactRow>
          <CompactRow label="小地图">
            <Switch
              ariaLabel="小地图"
              on={d?.minimap ?? false}
              disabled={disabled}
              onToggle={(next) => { display?.setPrefs({ minimap: next }) }}
            />
          </CompactRow>
          <CompactRow label="当前行高亮">
            <Switch
              ariaLabel="当前行高亮"
              on={(d?.renderLineHighlight ?? 'none') !== 'none'}
              disabled={disabled}
              onToggle={(next) => { display?.setPrefs({ renderLineHighlight: next ? 'line' : 'none' }) }}
            />
          </CompactRow>
          <CompactRow label="括号对着色">
            <Switch
              ariaLabel="括号对着色"
              on={d?.bracketPairColorization ?? false}
              disabled={disabled}
              onToggle={(next) => { display?.setPrefs({ bracketPairColorization: next }) }}
            />
          </CompactRow>
          <CompactRow label="缩进导轨">
            <Switch
              ariaLabel="缩进导轨"
              on={d?.guides ?? false}
              disabled={disabled}
              onToggle={(next) => { display?.setPrefs({ guides: next }) }}
            />
          </CompactRow>
          <CompactRow label="括号导轨">
            <Switch ariaLabel="括号导轨" on={false} disabled onToggle={() => {}} />
          </CompactRow>
          <CompactRow label="折叠控件显示">
            <Switch
              ariaLabel="折叠控件显示"
              on={(d?.showFoldingControls ?? 'always') === 'always'}
              disabled={disabled}
              onToggle={(next) => { display?.setPrefs({ showFoldingControls: next ? 'always' : 'mouseover' }) }}
            />
          </CompactRow>
          <CompactRow label="滚动越界">
            <Switch
              ariaLabel="滚动越界"
              on={d?.scrollBeyondLastLine ?? false}
              disabled={disabled}
              onToggle={(next) => { display?.setPrefs({ scrollBeyondLastLine: next }) }}
            />
          </CompactRow>
          <CompactRow label="平滑滚动">
            <Switch
              ariaLabel="平滑滚动"
              on={d?.smoothMotion ?? false}
              disabled={disabled}
              onToggle={(next) => { display?.setPrefs({ smoothMotion: next }) }}
            />
          </CompactRow>
          <CompactRow label="平滑光标">
            <Switch ariaLabel="平滑光标" on={false} disabled onToggle={() => {}} />
          </CompactRow>
        </Card>
      </Sec>
      <FootNote>全部分类直接展示，不使用折叠。</FootNote>
    </>
  )
}

/* ── 终端（f4k4fN）──────────────────────────────────────────────── */

/** shell 护栏的超时候选（ms → 展示）。 */
const SHELL_TIMEOUT_OPTIONS = [
  { id: '30000', label: '30 秒' },
  { id: '60000', label: '1 分钟' },
  { id: '120000', label: '2 分钟' },
  { id: '300000', label: '5 分钟' },
  { id: '600000', label: '10 分钟' },
] as const

/** 最大输出候选（字节 → 展示）。 */
const SHELL_OUTPUT_OPTIONS = [
  { id: '32000', label: '32 KB' },
  { id: '64000', label: '64 KB' },
  { id: '128000', label: '128 KB' },
  { id: '256000', label: '256 KB' },
  { id: '1048576', label: '1 MB' },
  { id: '10485760', label: '10 MB' },
] as const

/**
 * 终端（设计稿 `f4k4fN`，3 分类 5 行 + 执行分类里的「两类回执说明」块）。
 * @param props.face - 数据面。
 * @returns 页面。
 */
export function TerminalPage({ face }: SettingsPageProps): ReactElement {
  const shell = useNamespace(face, SHELL_NS)
  const setShe = useSetField(face, SHELL_NS, shell.revision, 'timeoutMs')
  const setMaxOut = useSetField(face, SHELL_NS, shell.revision, 'maxOutputBytes')
  const font = face.fontPrefs
  const f = useServiceSnapshot(prefsSource(font))
  const terminal = f?.terminal
  const [error, setError] = useState<string | null>(null)

  const timeoutMs = Number(shell.value.timeoutMs ?? 120000)
  const maxOutputBytes = Number(shell.value.maxOutputBytes ?? 64000)
  const write = useCallback(async (fn: () => Promise<{ ok: boolean; error?: string }>) => {
    setError(null)
    const res = await fn()
    if (!res.ok) setError(res.error ?? '写入失败')
  }, [])

  return (
    <>
      {error !== null && <ErrorLine>{error}</ErrorLine>}
      <Sec title="执行">
        <Card>
          <Row label="默认 shell" desc="Agent 命令使用的解释器。">
            <Select ariaLabel="默认 shell" value="zsh" options={[{ id: 'zsh', label: 'zsh' }]} disabled onChange={() => {}} />
          </Row>
          {/* 设计稿「两类回执说明」块：padding 10 · gap 4 · $orch-panel */}
          <InfoBox>
            <span>甲类 shell 护栏 → 重启生效</span>
            <span>乙类字体字号 → 即时生效（不出回执）</span>
          </InfoBox>
        </Card>
      </Sec>
      <Sec title="护栏">
        <Card>
          <Row label="前台命令超时" desc="超时后自动结束。">
            <Select
              ariaLabel="前台命令超时"
              value={String(timeoutMs)}
              options={[{ id: String(timeoutMs), label: `${String(Math.round(timeoutMs / 1000))} 秒` }].concat(SHELL_TIMEOUT_OPTIONS.filter(o => Number(o.id) !== timeoutMs))}
              disabled={!shell.ready}
              onChange={(id) => { void write(() => setShe(Number(id))) }}
            />
          </Row>
          <Row label="最大输出" desc="超出后截断，避免撑爆内存。">
            <Select
              ariaLabel="最大输出"
              value={String(maxOutputBytes)}
              options={[{ id: String(maxOutputBytes), label: `${String(Math.round(maxOutputBytes / 1024))} KB` }].concat(SHELL_OUTPUT_OPTIONS.filter(o => Number(o.id) !== maxOutputBytes))}
              disabled={!shell.ready}
              onChange={(id) => { void write(() => setMaxOut(Number(id))) }}
            />
          </Row>
        </Card>
      </Sec>
      <Sec title="外观">
        <Card>
          <Row label="终端字体" desc="仅内置终端生效，不与编辑器共用。">
            <Select
              ariaLabel="终端字体"
              value={terminal?.fontFamily ?? ''}
              options={[{ id: terminal?.fontFamily ?? '', label: 'JetBrains Mono' }]}
              disabled={font === undefined}
              onChange={(id) => { font?.setPrefs({ terminal: { fontFamily: id } }) }}
            />
          </Row>
          <Row label="终端字号" desc="终端常设比编辑器小一号。">
            <Select
              ariaLabel="终端字号"
              value={String(terminal?.fontSize ?? 12)}
              options={[10, 11, 12, 13, 14, 16, 18].map(n => ({ id: String(n), label: String(n) }))}
              disabled={font === undefined}
              onChange={(id) => { font?.setPrefs({ terminal: { fontSize: Number(id) } }) }}
            />
          </Row>
        </Card>
      </Sec>
      <FootNote>终端是 Agent 执行链路，护栏独立成页；字体字号保持终端专属。</FootNote>
    </>
  )
}

/* ── 快捷键（v1hN9l）────────────────────────────────────────────── */

/**
 * 快捷键（设计稿 `v1hN9l`，2 分类 6 行）。
 *
 * 只读展示 `ctx.shortcuts.catalog`（设计稿 5 条命令）；「重置全部」走
 * `edit(reset-all)`（revision 是 UUID 字符串、判 `status === 'saved'`）。
 * 录制态（设计稿「新建会话（录制中）」+ 冲突提示）未接线 ⇒ 只读。
 * @param props.face - 数据面。
 * @returns 页面。
 */
export function ShortcutsPage({ face }: SettingsPageProps): ReactElement {
  const shortcuts = face.shortcuts
  const rows = useServiceSnapshot(shortcuts?.catalog) ?? []
  const config = useServiceSnapshot(shortcuts?.config)
  const { running, error, message, run } = useAsyncAction()
  const canReset = shortcuts?.edit !== undefined && config?.status === 'ready'

  return (
    <>
      {error !== null && <ErrorLine>{error}</ErrorLine>}
      {message !== null && <FootNote>{message}</FootNote>}
      <Sec title="键位">
        <Card>
          {rows.length === 0
            ? <Row label="快捷键目录不可用" desc="快捷键服务未就绪。"><span /></Row>
            : rows.map(row => (
              <Row key={row.id} label={row.label} desc={row.id}>
                <Select
                  ariaLabel={`快捷键 ${row.label}`}
                  value={row.id}
                  options={[{ id: row.id, label: row.keys.join(' ') || '未绑定' }]}
                  disabled
                  onChange={() => {}}
                />
              </Row>
            ))}
        </Card>
      </Sec>
      <Sec title="重置">
        <Card>
          <Row label="重置全部快捷键" desc="回到默认键位，可随时重录。">
            <LinkButton
              style="btn"
              disabled={!canReset || running}
              onClick={() => {
                if (shortcuts?.edit === undefined || config === undefined) return
                const rev = config.revision
                void run(async () => {
                  const res = await shortcuts.edit({ type: 'reset-all' }, rev)
                  if (res.status !== 'saved') throw new Error(`重置失败（${res.status}）`)
                  return '已重置全部快捷键'
                })
              }}
            >
              重置
            </LinkButton>
          </Row>
        </Card>
      </Sec>
      <FootNote>点键位进入录制态，冲突提示、Esc 取消、可清空回默认。见交互矩阵第 9 卡。</FootNote>
    </>
  )
}
