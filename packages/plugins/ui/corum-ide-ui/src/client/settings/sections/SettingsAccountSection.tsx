/**
 * SettingsAccountSection — 账户与用量分区（用户管理系统 Step 6 / **DT‑6**）。
 *
 * ## 本轮换了什么（整文件重写）
 *
 * 上一版是**纯静态占位**：整页占位徽标 + 两个禁用的死按钮 + 编造的用量数值。
 * 本轮接真源：
 *
 * 1. **未登录态**：邮箱密码表单 + **桌面登录（device‑code）** 两条路。device‑code 的
 *    等待态展示 `userCode` + `mm:ss` 倒计时 + 「打开浏览器」，浏览器里批准后**自动**
 *    翻成已登录（轮询，无需手动刷新）。
 * 2. **已登录态**：资料编辑、已绑定身份（P0 为空列表）、登录设备、改密、登出、
 *    注销（含冷静期说明）、「我的发布」入口。
 * 3. **删掉全部占位件**：没有禁用的假按钮、没有占位徽标、没有编造的用量数值。
 *    第三方 OAuth 登录按钮（E‑2 决定移出 P0）**一个都不留**。
 *
 * 判据是**源码 grep**：「第三方登录按钮 / 占位徽标 / 禁用属性」这三种 token 在本文件里
 * 命中数必须是 0。故本文档刻意不写出那三个 token 的字面量——一旦写出来，判据就会
 * 命中注释自身而失效（本项目已因此踩过三次，见 LESSONS）。
 *
 * ## 状态从哪来（红线 1 / 4）
 *
 * 账户状态唯一真源 = `accountState` cordis 服务（`@corum/corum-ui-account` 提供，
 * 跨 bundle 单例）。本组件经 `useAccountFace()`（React context，由 index.tsx 从
 * `ctx.accountState` 下发）读它，用 `useSyncExternalStore` 订阅——**不自己造状态副本**，
 * 所以活动栏用户菜单与这一页永远同一份登录态。
 *
 * ## 轮询状态机（DT‑6②⑤）
 *
 * 计时与转移全在壳里的纯函数 `client/account-device-flow.ts` 里（与 host 侧同语义：
 * `slow_down` 基准 +5、瞬时失败**不废码**、10 分钟本地判过期、拒绝可重试）。本组件只做
 * 两件事：排 `setTimeout` / 每秒 tick 一次倒计时。
 *
 * ## 零 console error（DT‑6⑧）
 *
 * 本文件**不产生任何控制台输出**：所有失败都进组件的 notice 状态。失败信封由
 * `createAccountClient` 收敛（含 `rpc.call` reject 也折成 `{ok:false}`），因此不会有
 * 未捕获的 promise 拒绝冒进控制台。
 *
 * @module corum-ide-ui/client/settings/sections/SettingsAccountSection
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type { FormEvent } from 'react'

import {
  advanceDeviceFlow,
  cancelDeviceFlow,
  deviceFlowRemainingSeconds,
  failDeviceFlow,
  formatCountdown,
  idleDeviceFlow,
  startDeviceFlow,
  tickDeviceFlow,
  type DeviceFlowState,
} from '../../account-device-flow.ts'
import {
  accountLabelOf,
  type AccountFace,
  type AccountProfileFace,
  type AccountSessionFace,
  type AccountViewFace,
  type MyPluginFace,
} from '../../account-face.ts'
import { SettingGroup } from '../SettingGroup.tsx'
import { SettingRow } from '../SettingRow.tsx'
import { GlassButton, useAccountFace } from '../shared.tsx'
import css from '../SettingsSections.module.css'

/* ── 小工具 ─────────────────────────────────────────────────────────── */

/** 邮箱形态（只做本地预校验，真判据在服务端）。 */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** P0 的密码下限（与服务端 zod 规则同档；本地先挡一次省一趟往返）。 */
const PASSWORD_MIN = 8

/** 审核态 → 中文标签。 */
const AUDIT_LABELS: Record<string, string> = {
  draft: '草稿',
  submitted: '已提交',
  reviewing: '审核中',
  approved: '已通过',
  rejected: '已驳回',
  yanked: '已下架',
}

/**
 * 订阅账户状态（uSES）。face 缺席时返回 null。
 * @param face - 账户面。
 * @returns 状态快照或 null。
 */
function useAccountView(face: AccountFace | null): AccountViewFace | null {
  const subscribe = useCallback((listener: () => void) => face?.view.subscribe(listener) ?? (() => { /* 无源可退订 */ }), [face])
  const getSnapshot = useCallback(() => face?.view.getSnapshot() ?? null, [face])
  return useSyncExternalStore(subscribe, getSnapshot)
}

/**
 * 把「调用失败」翻成给人看的一句话。
 *
 * 路由类失败（host 侧还没有这个 `@Remote` 方法）单列一句，因为它不是用户操作错误，
 * 而是**桌面端能力还没接线**——直接甩 `gateway/method-not-found` 只会让人以为是 bug。
 *
 * @param code - 失败码。
 * @param message - 后端人话。
 * @param feature - 功能名（拼进文案）。
 * @returns 可直接展示的文案。
 */
function failureText(code: string, message: string, feature: string): string {
  const routing = code === 'transport' || code === 'bad-envelope'
    || code.includes('not-found') || code.includes('unknown') || code.includes('method')
  if (routing) return `${feature}尚未在桌面端接线（${code}）。云端接口已就绪，桌面 host 侧补上对应方法后此处即可用。`
  return `${feature}失败：${message}（${code}）`
}

/* ── 分区入口 ───────────────────────────────────────────────────────── */

/**
 * 账户与用量分区（按登录态分派）。
 * @returns the account settings section.
 */
export function AccountSection() {
  const face = useAccountFace()
  const view = useAccountView(face)

  if (face === null) {
    return (
      <SettingGroup title="账户">
        <SettingRow label="账户服务未装配" desc="`accountState` 服务不可用（插件被禁用或加载失败）⇒ 本页不展示任何假控件。" divider={false}>
          <span className={css.sizeLabel}>—</span>
        </SettingRow>
      </SettingGroup>
    )
  }
  if (view === null || view.status === 'unknown') {
    return (
      <SettingGroup title="账户">
        <SettingRow label="账户状态" desc="正在读取本机登录态…" divider={false}>
          <span className={css.sizeLabel}>…</span>
        </SettingRow>
      </SettingGroup>
    )
  }
  if (view.status === 'signedIn' && view.profile !== null) {
    return <SignedInPanel account={face} profile={view.profile} />
  }
  return <SignedOutPanel account={face} view={view} />
}

/* ── 未登录态 ───────────────────────────────────────────────────────── */

/**
 * 未登录：邮箱密码表单 + 桌面登录（device‑code 等待态）。
 * @param props - 账户面与当前状态。
 * @returns 未登录分区。
 */
function SignedOutPanel({ account, view }: { account: AccountFace; view: AccountViewFace }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [formNotice, setFormNotice] = useState<string | null>(null)
  const [flow, setFlow] = useState<DeviceFlowState>(idleDeviceFlow())
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [browser, setBrowser] = useState<'idle' | 'opened' | 'failed'>('idle')

  const prompt = flow.prompt

  // 每秒 tick：刷新倒计时 + 本地时钟判过期（断网时后端回不了 expired_token，
  // 必须由本地时钟兜底，否则界面会永远停在「等待中」）。
  useEffect(() => {
    if (flow.phase !== 'pending') return undefined
    const timer = window.setInterval(() => {
      const now = Date.now()
      setNowMs(now)
      setFlow(previous => tickDeviceFlow(previous, now))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [flow.phase])

  // 轮询：按状态机算出的 nextPollInSeconds 排下一次。
  //
  // ⚠️ 依赖里必须放**整个 `flow`**（而不是 `flow.nextPollInSeconds` 之类的标量）：
  // 一次 `pending` 响应的 nextPollInSeconds 与上一次**完全相同**（都是基准 interval），
  // 若只依赖标量，effect 不会重跑 ⇒ 轮询在第一次之后就静默停住（界面永远停在「等待中」）。
  // `flow` 每次转移都是新对象引用，而 1 秒表在未过期时返回**同一个引用**（`tickDeviceFlow`
  // 的原样返回），所以这里不会因为倒计时而反复重排。
  useEffect(() => {
    if (flow.phase !== 'pending' || flow.prompt === undefined) return undefined
    const deviceCode = flow.prompt.deviceCode
    const waitMs = Math.max(1, flow.nextPollInSeconds) * 1000
    let cancelled = false
    const timer = window.setTimeout(() => {
      void (async () => {
        const result = await account.pollDevice(deviceCode)
        if (cancelled) return
        const now = Date.now()
        setNowMs(now)
        setFlow(previous => advanceDeviceFlow(previous, result, now))
      })()
    }, waitMs)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [account, flow])

  /**
   * 邮箱密码登录。
   * @param event - 表单提交事件。
   */
  const submitPassword = (event: FormEvent): void => {
    event.preventDefault()
    if (submitting) return
    const address = email.trim()
    if (!EMAIL_RE.test(address)) {
      setFormNotice('请填写有效的邮箱地址')
      return
    }
    if (password.length < PASSWORD_MIN) {
      setFormNotice(`密码至少 ${PASSWORD_MIN} 位`)
      return
    }
    setSubmitting(true)
    setFormNotice(null)
    void (async () => {
      try {
        const result = await account.login(address, password)
        if (!result.ok) setFormNotice(failureText(result.error, result.message, '邮箱密码登录'))
        // 成功：accountState 已翻成已登录 ⇒ 父组件自动切到已登录态（无需手动跳转）。
      } finally {
        setSubmitting(false)
      }
    })()
  }

  /** 起一次 device‑code 授权会话。 */
  const startDesktopLogin = (): void => {
    void (async () => {
      const now = Date.now()
      setNowMs(now)
      setBrowser('idle')
      try {
        const result = await account.authStart()
        setFlow(result.ok
          ? startDeviceFlow(result.data, now)
          : failDeviceFlow(result.error, result.message))
      } catch {
        setFlow(failDeviceFlow('transport', '发起桌面登录失败'))
      }
    })()
  }

  /** 用系统浏览器打开授权页（走 preload 的 openExternal）。 */
  const openBrowser = (): void => {
    if (prompt === undefined) return
    const url = prompt.verificationUriComplete
    void (async () => {
      const opened = await account.openBrowser(url)
      setBrowser(opened ? 'opened' : 'failed')
    })()
  }

  const remaining = deviceFlowRemainingSeconds(flow, nowMs)

  return (
    <>
      <SettingGroup title="账户 · 未登录">
        <SettingRow label="账户状态" desc={accountLabelOf(view)}>
          <span className={css.sizeLabel}>{view.status === 'refreshing' ? '刷新中…' : '未登录'}</span>
        </SettingRow>

        {/* ── 邮箱密码登录 ── */}
        <SettingRow label="邮箱密码登录" desc="用 corum 云端账号登录（凭据由主进程加密保存在本机）">
          <form className={css.accountInlineForm} onSubmit={submitPassword}>
            <input
              className={css.textInput}
              type="email"
              name="email"
              autoComplete="username"
              placeholder="邮箱"
              value={email}
              onChange={event => setEmail(event.target.value)}
              aria-label="邮箱"
            />
            <input
              className={css.textInput}
              type="password"
              name="password"
              autoComplete="current-password"
              placeholder="密码"
              value={password}
              onChange={event => setPassword(event.target.value)}
              aria-label="密码"
            />
            {/* 原生 submit 按钮（GlassButton 渲染的是 `type="button"`，回车提交需要真
                submit）：样式复用同一份 `.btnPrimary`，视觉与其它主按钮一致。
                **不使用禁用属性**：重复提交由 `submitPassword` 里的在飞判据挡
                （DT‑6⑦ 要求本页不存在禁用控件，判据是 grep 级）。 */}
            <button type="submit" className={css.btnPrimary}>
              {submitting ? '登录中…' : '登录'}
            </button>
          </form>
        </SettingRow>

        {/* ── 桌面登录（device‑code）── */}
        <SettingRow
          label="桌面登录"
          desc="在浏览器里用云端账号批准一次，本机自动登录（设备码 10 分钟内有效）"
          divider={flow.phase === 'pending'}
        >
          <GlassButton variant="primary" onClick={startDesktopLogin}>
            {flow.phase === 'pending' ? '重新开始' : '桌面登录'}
          </GlassButton>
        </SettingRow>

        {flow.phase === 'pending' && prompt !== undefined && (
          <div className={css.accountStack}>
            <div className={css.accountCode}>
              <span className={css.accountCodeLabel}>设备码</span>
              <span className={css.accountMono}>{prompt.userCode}</span>
            </div>
            <div className={css.accountActions}>
              <GlassButton onClick={openBrowser}>打开浏览器</GlassButton>
              <GlassButton onClick={() => setFlow(cancelDeviceFlow())}>取消</GlassButton>
            </div>
            <div className={css.accountNotice}>
              剩余 <span className={css.accountMono}>{formatCountdown(remaining)}</span> · 浏览器里批准后本机会自动登录（无需手动刷新）
              {browser === 'opened' && ' · 已交给系统浏览器'}
              {browser === 'failed' && ' · 无法打开系统浏览器：请手动访问下方地址'}
            </div>
            {browser === 'failed' && <div className={css.accountMono}>{prompt.verificationUriComplete}</div>}
          </div>
        )}

        {flow.phase === 'denied' && (
          <div className={css.accountStack}>
            <div className={css.accountError}>浏览器里点了「拒绝」。可以重新发起一次桌面登录（设备码会换新的）。</div>
            <div className={css.accountActions}>
              <GlassButton variant="primary" onClick={startDesktopLogin}>重新登录</GlassButton>
            </div>
          </div>
        )}

        {flow.phase === 'expired' && (
          <div className={css.accountStack}>
            <div className={css.accountError}>设备码已过期（10 分钟）。请重新发起桌面登录。</div>
            <div className={css.accountActions}>
              <GlassButton variant="primary" onClick={startDesktopLogin}>重新登录</GlassButton>
            </div>
          </div>
        )}

        {flow.phase === 'failed' && (
          <div className={css.accountStack}>
            <div className={css.accountError}>
              {failureText(flow.code ?? 'unknown', flow.message ?? '桌面登录失败', '桌面登录')}
            </div>
            <div className={css.accountActions}>
              <GlassButton onClick={startDesktopLogin}>重试</GlassButton>
            </div>
          </div>
        )}

        {flow.phase === 'pending' && flow.message !== undefined && flow.code !== undefined && (
          <div className={css.accountNotice}>
            刚才一次轮询失败（{flow.code}），设备码仍然有效，正在重试…
          </div>
        )}

        {formNotice !== null && <div className={css.accountError}>{formNotice}</div>}
        {view.message !== null && view.error !== null && view.error !== 'not-signed-in' && (
          <div className={css.accountNotice}>上次读取登录态失败：{view.message}（{view.error}）</div>
        )}
      </SettingGroup>
    </>
  )
}

/* ── 已登录态 ───────────────────────────────────────────────────────── */

/**
 * 已登录：资料 / 身份 / 设备 / 安全 / 我的发布。
 * @param props - 账户面与用户面。
 * @returns 已登录分区。
 */
function SignedInPanel({ account, profile }: { account: AccountFace; profile: AccountProfileFace }) {
  return (
    <>
      <ProfileGroup account={account} profile={profile} />
      <IdentityGroup profile={profile} />
      <DevicesGroup account={account} />
      <SecurityGroup account={account} />
      <MyPublishGroup account={account} />
    </>
  )
}

/**
 * 资料（B‑a 读、B‑b 写）。
 * @param props - 账户面与用户面。
 * @returns 资料组。
 */
function ProfileGroup({ account, profile }: { account: AccountFace; profile: AccountProfileFace }) {
  const [displayName, setDisplayName] = useState(profile.displayName)
  const [bio, setBio] = useState(profile.bio ?? '')
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)

  /** 保存资料。 */
  const save = (): void => {
    const nextName = displayName.trim()
    if (nextName === '') {
      setNotice({ kind: 'error', text: '显示名不能为空' })
      return
    }
    setSaving(true)
    setNotice(null)
    void (async () => {
      try {
        const result = await account.updateProfile({ displayName: nextName, bio: bio.trim() })
        setNotice(result.ok
          ? { kind: 'ok', text: '已保存' }
          : { kind: 'error', text: failureText(result.error, result.message, '保存资料') })
      } finally {
        setSaving(false)
      }
    })()
  }

  return (
    <SettingGroup title="账户 · 资料">
      <SettingRow label="邮箱" desc={profile.emailVerified ? '已验证' : '尚未验证邮箱（验证后才能发布插件）'}>
        <span className={css.accountMono}>{profile.email}</span>
      </SettingRow>
      <SettingRow label="显示名">
        <input
          className={css.textInput}
          value={displayName}
          onChange={event => setDisplayName(event.target.value)}
          aria-label="显示名"
        />
      </SettingRow>
      <SettingRow label="简介" desc="出现在你的发布者页与插件详情">
        <input
          className={css.textInput}
          value={bio}
          onChange={event => setBio(event.target.value)}
          aria-label="简介"
        />
      </SettingRow>
      <SettingRow label="发布者名" desc={profile.publisherName === null ? '尚未设置（发布插件前必须设置）' : '已设置后改名需二次确认'} divider={false}>
        <span className={css.accountMono}>{profile.publisherName ?? '未设置'}</span>
      </SettingRow>
      <div className={css.accountActions}>
        <GlassButton variant="primary" onClick={save}>{saving ? '保存中…' : '保存资料'}</GlassButton>
      </div>
      {notice !== null && (
        <div className={notice.kind === 'ok' ? css.accountOk : css.accountError}>{notice.text}</div>
      )}
    </SettingGroup>
  )
}

/**
 * 已绑身份。P0 只有邮箱密码 + 桌面 device‑code，第三方身份登录（E‑2）整体移出 P0
 * ⇒ 这里是一份**如实的空列表**，不提供任何登录按钮。
 * @param props - 用户面。
 * @returns 身份组。
 */
function IdentityGroup({ profile }: { profile: AccountProfileFace }) {
  return (
    <SettingGroup title="账户 · 已绑定身份">
      <SettingRow label="邮箱密码" desc={profile.email}>
        <span className={css.accountOk}>已绑定</span>
      </SettingRow>
      <SettingRow label="第三方身份" desc="P0 只支持邮箱密码与桌面设备码登录；第三方身份登录不在本轮范围" divider={false}>
        <span className={css.sizeLabel}>0 个</span>
      </SettingRow>
    </SettingGroup>
  )
}

/**
 * 登录设备（A‑g 明细 + 登出）。
 *
 * 明细列需要 `GET /auth/sessions` 对应的 host 方法：桌面 RPC 面当前**只有八个**
 * 方法（authStart/authPoll/authStatus/signOut/refresh/getProfile/updateProfile/
 * changePassword），没有明细列举 ⇒ 这里**如实降级**：登出本机 / 登出全部设备这两件
 * 真能做的事照常可用，明细列表点了才去请求，拿不到就把原因原文显示出来（不伪装成
 * 「暂无设备」，也不给一个禁用态的空按钮）。
 *
 * @param props - 账户面。
 * @returns 设备组。
 */
function DevicesGroup({ account }: { account: AccountFace }) {
  const [sessions, setSessions] = useState<readonly AccountSessionFace[] | null>(null)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  /** 拉设备明细。 */
  const load = (): void => {
    setBusy(true)
    setNotice(null)
    void (async () => {
      try {
        const result = await account.listSessions()
        if (result.ok) setSessions(result.data.sessions)
        else setNotice({ kind: 'error', text: failureText(result.error, result.message, '设备列表') })
      } finally {
        setBusy(false)
      }
    })()
  }

  /**
   * 登出。
   * @param all - 是否吊销全部设备。
   */
  const signOut = (all: boolean): void => {
    setBusy(true)
    void (async () => {
      try {
        const result = await account.signOut(all)
        if (!result.ok) setNotice({ kind: 'error', text: failureText(result.error, result.message, '登出') })
        // 成功：accountState 已回落未登录 ⇒ 父组件自动切回未登录态。
      } finally {
        setBusy(false)
      }
    })()
  }

  return (
    <SettingGroup title="账户 · 登录设备">
      <SettingRow label="本机" desc="凭据随本机 profile 存储（多 profile ⇒ 多份账户态）" divider={false}>
        <span className={css.accountOk}>当前登录</span>
      </SettingRow>
      <div className={css.accountActions}>
        <GlassButton onClick={load}>{busy ? '读取中…' : '读取设备列表'}</GlassButton>
        <GlassButton onClick={() => signOut(false)}>登出本机</GlassButton>
        <GlassButton variant="danger" onClick={() => signOut(true)}>登出全部设备</GlassButton>
      </div>
      {sessions !== null && sessions.length === 0 && <div className={css.accountNotice}>云端没有返回任何设备记录。</div>}
      {sessions !== null && sessions.length > 0 && (
        <ul className={css.accountList}>
          {sessions.map(item => (
            <li key={item.deviceId} className={css.accountListItem}>
              <span className={css.accountListName}>{item.name}{item.current ? '（本机）' : ''}</span>
              <span className={css.accountMono}>{item.platform}</span>
              <span className={css.accountNotice}>最近活跃 {item.lastSeenAt}</span>
            </li>
          ))}
        </ul>
      )}
      {notice !== null && <div className={notice.kind === 'ok' ? css.accountOk : css.accountError}>{notice.text}</div>}
    </SettingGroup>
  )
}

/**
 * 安全：改密（A‑r）+ 注销（A‑p，含冷静期）。
 * @param props - 账户面。
 * @returns 安全组。
 */
function SecurityGroup({ account }: { account: AccountFace }) {
  const [oldPassword, setOldPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deletePassword, setDeletePassword] = useState('')
  const [deleteReason, setDeleteReason] = useState('')

  /** 改密。 */
  const changePassword = (): void => {
    if (newPassword.length < PASSWORD_MIN) {
      setNotice({ kind: 'error', text: `新密码至少 ${PASSWORD_MIN} 位` })
      return
    }
    setBusy(true)
    setNotice(null)
    void (async () => {
      try {
        const result = await account.changePassword({ oldPassword, newPassword })
        if (result.ok) {
          setOldPassword('')
          setNewPassword('')
          // 服务端吊销全部 refresh（含本机）⇒ accountState 已切未登录，页面会自动回到登录态。
          setNotice({ kind: 'ok', text: '密码已修改；所有设备（含本机）已登出。' })
        } else {
          setNotice({ kind: 'error', text: failureText(result.error, result.message, '修改密码') })
        }
      } finally {
        setBusy(false)
      }
    })()
  }

  /** 注销（进冷静期）。 */
  const requestDeletion = (): void => {
    setBusy(true)
    setNotice(null)
    void (async () => {
      try {
        const result = await account.deleteAccount(deletePassword, deleteReason.trim())
        if (result.ok) {
          setDeleteOpen(false)
          setDeletePassword('')
          setDeleteReason('')
          setNotice({ kind: 'ok', text: '注销申请已提交：账号进入冷静期，到期后才会真正删除；冷静期内可用同一账号登录并撤回。' })
        } else {
          setNotice({ kind: 'error', text: failureText(result.error, result.message, '注销账号') })
        }
      } finally {
        setBusy(false)
      }
    })()
  }

  return (
    <SettingGroup title="账户 · 安全">
      <SettingRow label="修改密码" desc="改密成功后服务端会吊销该账号的全部登录（含本机），需重新登录">
        <div className={css.accountInlineForm}>
          <input
            className={css.textInput}
            type="password"
            autoComplete="current-password"
            placeholder="当前密码"
            value={oldPassword}
            onChange={event => setOldPassword(event.target.value)}
            aria-label="当前密码"
          />
          <input
            className={css.textInput}
            type="password"
            autoComplete="new-password"
            placeholder="新密码"
            value={newPassword}
            onChange={event => setNewPassword(event.target.value)}
            aria-label="新密码"
          />
          <GlassButton variant="primary" onClick={changePassword}>{busy ? '处理中…' : '修改'}</GlassButton>
        </div>
      </SettingRow>

      <SettingRow label="注销账号" desc="删号不可撤销：提交后进入冷静期（期间可撤回），到期后账号与发布内容一并处理" divider={deleteOpen}>
        <GlassButton variant="danger" onClick={() => setDeleteOpen(open => !open)}>
          {deleteOpen ? '收起' : '注销账号…'}
        </GlassButton>
      </SettingRow>

      {deleteOpen && (
        <div className={css.accountStack}>
          <div className={css.accountNotice}>
            <strong>冷静期说明</strong>：提交注销后账号标记为「待删除」，在冷静期内登录即可撤回；冷静期结束后账号被匿名化处理，已发布的插件同时下架。此操作不可撤销。
          </div>
          <input
            className={css.textInput}
            type="password"
            autoComplete="current-password"
            placeholder="当前密码（确认身份）"
            value={deletePassword}
            onChange={event => setDeletePassword(event.target.value)}
            aria-label="注销确认密码"
          />
          <input
            className={css.textInput}
            placeholder="注销原因（可选）"
            value={deleteReason}
            onChange={event => setDeleteReason(event.target.value)}
            aria-label="注销原因"
          />
          <div className={css.accountActions}>
            <GlassButton variant="danger" onClick={requestDeletion}>{busy ? '提交中…' : '确认提交注销申请'}</GlassButton>
            <GlassButton onClick={() => setDeleteOpen(false)}>取消</GlassButton>
          </div>
        </div>
      )}

      {notice !== null && <div className={notice.kind === 'ok' ? css.accountOk : css.accountError}>{notice.text}</div>}
    </SettingGroup>
  )
}

/* ── 我的发布（DT‑10）──────────────────────────────────────────────── */

/**
 * 发布文档地址（DT‑10④ 空态里的「指向发布文档的链接」）。
 *
 * 文档正文是仓库里的 `docs/user-management/PUBLISH-TO-REGISTRY.md`（VF‑4 交付），
 * 对外可达地址由 Step 9 部署的站点提供；桌面端只认这一个常量——**不要在组件里再写第二份**。
 */
const PUBLISH_DOC_URL = 'https://www.corum-harness.com/docs/publish-plugin'

/**
 * 审核态 → 徽标样式类。
 *
 * 六态各给一个可辨识样式（DT‑10②：颜色与文案同时变）；**未知态回落草稿档**——
 * 云端将来加状态时徽标仍然带色块（不会退化成英文原文的无声渲染）。
 *
 * @param status - 云端 `auditStatus`。
 * @returns 徽标类名。
 */
function auditBadgeClass(status: string): string {
  if (status === 'submitted') return css.auditSubmitted
  if (status === 'reviewing') return css.auditReviewing
  if (status === 'approved') return css.auditApproved
  if (status === 'rejected') return css.auditRejected
  if (status === 'yanked') return css.auditYanked
  return css.auditDraft
}

/** 插件级状态 → 中文（`pluginStatusSchema`：active / yanked）。 */
function pluginStatusLabel(status: string): string {
  return status === 'yanked' ? '已下架' : status === 'active' ? '上架中' : status
}

/**
 * 「我的发布」（M‑d `GET /plugins/mine` 的桌面入口，G‑15 定在账户分区）。
 *
 * 渲染三层：**插件**（名称 + 插件级状态）→ **版本**（版本号 + 审核态徽标 + 「最新」标记）
 * → **驳回理由原文**（仅 `rejected` 版本，逐字保留换行）。空列表给一句实话 + 一条
 * 指向发布文档的出口，不给假按钮。
 *
 * 数据面**零新增**：全程只调 `account.listMyPlugins()`（host `corumAccount/listMyPlugins`
 * → 云端 `GET /api/v1/plugins/mine`）。挂载即读一次，按钮是「刷新」而不是唯一入口——
 * 否则进这一页看到的永远是空白（作者会以为没发布成功）。
 *
 * @param props - 账户面。
 * @returns 我的发布组。
 */
function MyPublishGroup({ account }: { account: AccountFace }) {
  const [plugins, setPlugins] = useState<readonly MyPluginFace[] | null>(null)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [docOpened, setDocOpened] = useState<'idle' | 'failed'>('idle')

  /** 拉「我的发布」（失败只进 notice，不抛、不写 console）。 */
  const load = useCallback((): void => {
    setBusy(true)
    setNotice(null)
    void (async () => {
      try {
        const result = await account.listMyPlugins()
        if (result.ok) setPlugins(result.data.plugins)
        else setNotice({ kind: 'error', text: failureText(result.error, result.message, '「我的发布」') })
      } finally {
        setBusy(false)
      }
    })()
  }, [account])

  // 挂载即读（进账户页就能看见自己的发布；刷新按钮用于手动重读）。
  useEffect(() => {
    load()
  }, [load])

  /** 打开发布文档；系统浏览器不可用时把地址原文露出来（不静默失败）。 */
  const openDoc = (): void => {
    void (async () => {
      const opened = await account.openBrowser(PUBLISH_DOC_URL)
      setDocOpened(opened ? 'idle' : 'failed')
    })()
  }

  return (
    <SettingGroup title="我的发布">
      <SettingRow label="我提交的插件" desc="各版本审核态与驳回理由原文（提交、上传走 API 与 PUBLISH-TO-REGISTRY 文档）" divider={plugins !== null}>
        <GlassButton onClick={load}>{busy ? '读取中…' : '刷新'}</GlassButton>
      </SettingRow>

      {plugins === null && busy && <div className={css.accountNotice}>正在读取我的发布…</div>}

      {plugins !== null && plugins.length === 0 && (
        <div className={css.accountEmpty}>
          <span className={css.accountNotice}>还没有发布过插件</span>
          <button type="button" className={css.accountDocLink} onClick={openDoc}>查看发布文档</button>
          {docOpened === 'failed' && <span className={css.accountDocUrl}>{PUBLISH_DOC_URL}</span>}
        </div>
      )}

      {plugins !== null && plugins.length > 0 && (
        <ul className={css.accountList}>
          {plugins.map(plugin => (
            <li key={plugin.name} className={css.accountListItem}>
              <span className={css.accountListName}>
                {plugin.displayName !== '' ? plugin.displayName : plugin.name}（{plugin.name}）
              </span>
              <span className={css.accountNotice}>
                插件状态：{pluginStatusLabel(plugin.status)}
                {plugin.latestApprovedVersion != null ? ` · 最新已上架版本 ${plugin.latestApprovedVersion}` : ' · 还没有已上架版本'}
              </span>
              {plugin.versions.length === 0 && <span className={css.accountNotice}>该插件还没有上传任何版本。</span>}
              <ul className={css.accountList}>
                {plugin.versions.map((version, index) => (
                  <li key={`${plugin.name}@${version.version}`} className={css.accountVersion}>
                    <span className={css.accountMono}>{version.version}</span>
                    {/* 最新 = 服务端 `createdAt DESC` 排出的第一条（不在此处再排一次序）。 */}
                    {index === 0 && <span className={css.accountBadgeLatest}>最新</span>}
                    <span className={auditBadgeClass(version.auditStatus)}>
                      {AUDIT_LABELS[version.auditStatus] ?? version.auditStatus}
                    </span>
                    {version.auditStatus === 'rejected' && typeof version.rejectReason === 'string' && version.rejectReason.trim() !== '' && (
                      <p className={css.accountRejectReason}>
                        <span className={css.accountRejectLabel}>驳回理由</span>
                        {'\n'}
                        {version.rejectReason}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}

      {notice !== null && <div className={notice.kind === 'ok' ? css.accountOk : css.accountError}>{notice.text}</div>}
    </SettingGroup>
  )
}