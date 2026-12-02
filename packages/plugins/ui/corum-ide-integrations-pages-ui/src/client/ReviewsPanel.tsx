/**
 * ReviewsPanel — 市场详情栏的**评分与评论**组件（Step 7 · DT‑9）。
 *
 * 事实源：`reference/api.md` §5.6 R‑a ~ R‑d 与 `steps/step-07-desktop-market.md` 的 DT‑9 六条判据。
 *
 * ## 数据通路（这条不是实现选择，是硬约束）
 *
 * 后端 `corum-cloud` 的 `app.ts` **没有注册任何 CORS 头**，而 R‑b/R‑c/R‑d 还要 Bearer
 * （token 只在 host 的 `enc:v1` ref 里）⇒ 渲染层一条云端请求都发不出去。四个动作全部经
 * host 转发：`corumAccount/{listReviews,submitReview,editReview,deleteReview}`。
 *
 * ## 六条判据 ↔ 本文件的落点
 *
 * | 判据 | 落点 |
 * |---|---|
 * | ① 平均分/评论数/分布/列表 | `summary` + `distribution` + `reviewList` |
 * | ② 登录后打分写评论、能改能删自己的 | 表单 + `submitReview` / `editReview` / `deleteReview`（`mineReviewId` 判定） |
 * | ③ 未登录点评分 ⇒ 引导登录（不静默失败） | `onStarClick` / `onSubmit` 的 `auth !== 'signedIn'` 分支 + 常驻引导块 |
 * | ④ 作者看不到自己插件的评分入口 | `data.viewerIsAuthor` ⇒ 只渲染说明，不渲染星级与表单 |
 * | ⑤ 未验邮箱点提交 ⇒ 「请先验证邮箱」 | `describeFailure('email_unverified')`（**按码**分支，不解析文案） |
 * | ⑥ 零 console 错误 | 所有 RPC 都包在 try/catch 里，失败只进 inline notice |
 *
 * ## 为什么类型在这里再写一份
 *
 * 本包不 value-import `@corum/corum-ui-account`（跨 bundle 的账户面由消费方注入），
 * 所以按**消费方用到的字段**窄声明一遍 wire 形状（X‑3 的既有做法：`SearchResult` 同理）。
 * 多出来的字段在结构类型下被忽略，少一个字段在本包内立刻红。
 *
 * @module corum-ide-integrations-pages-ui/client/ReviewsPanel
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { LoaderCircle, Star, Trash2, TriangleAlert } from 'lucide-react'
import type { CorumRpcCall } from '@corum/corum-rpc-client/client'
import css from './ReviewsPanel.module.css'

/* ── wire 形状投影（host `corumAccount/*Review` 的信封与数据）──────────────── */

/** host 统一信封（`envelope.ts`）：成功带 `data`，失败带**可分支的码**。 */
type Envelope<T> =
  | { readonly ok: true; readonly data: T }
  | {
    readonly ok: false
    readonly error: string
    readonly message: string
    readonly status?: number
  }

/** 一条评论（R‑a 的 `reviews[]`；`author` 是展示名，不是用户 id）。 */
interface ReviewEntry {
  readonly id: string
  readonly author: string
  readonly rating: number
  readonly body: string
  readonly createdAt: string
}

/** R‑a 出参 + host 算的两个判定位。 */
interface ReviewsPayload {
  readonly average: number | null
  readonly count: number
  readonly distribution: Readonly<Record<'1' | '2' | '3' | '4' | '5', number>>
  readonly reviews: readonly ReviewEntry[]
  readonly mineReviewId: string | null
  readonly viewerIsAuthor: boolean
}

/** `authStatus` 的最小面（只判「登录了没」）。 */
interface AuthStatusPayload {
  readonly authorized: boolean
}

/** 登录态三档：`unknown` = 还没问过（**不假定未登录**，否则首帧会闪一下引导登录）。 */
type AuthPhase = 'unknown' | 'signedIn' | 'signedOut'

/** 内联提示（`hint` = 中性引导，`error` = 失败，`ok` = 成功）。 */
interface Notice {
  readonly kind: 'hint' | 'error' | 'ok'
  readonly text: string
}

/** 星级档位（渲染与选择共用）。 */
const STARS = [1, 2, 3, 4, 5] as const

/** 正文长度上限（契约 `reviewBodySchema`：1–5000）。 */
const BODY_MAX_LENGTH = 5000

/**
 * 失败码 → 人话（**按码分支，不解析 message 文案**）。
 *
 * `email_unverified` / `self_review` / `review_not_owned` 是云端 `domains/review/service.ts`
 * 里 `REVIEW_ERROR_CODES` 的三个码，由 host 原样透传（它是 DT‑9④⑤ 的判据载体）。
 *
 * @param error - 信封上的失败码。
 * @param fallback - 兜底人话（host 给的 message，可直接展示）。
 * @returns 给用户看的一句话。
 */
function describeFailure(error: string, fallback: string): string {
  switch (error) {
    case 'email_unverified':
      return '请先验证邮箱后再发表评论（去「设置 → 账户」重发验证邮件）'
    case 'self_review':
      return '不能评价自己发布的插件'
    case 'review_not_owned':
      return '只能修改或删除自己的评论'
    case 'not-signed-in':
    case 'unauthorized':
    case 'invalid-grant':
      return '登录状态已失效，请重新登录后再试'
    case 'network':
      return `无法连接云端：${fallback}`
    case 'timeout':
      return '请求超时，请稍后重试'
    case 'parse-error':
      return `云端返回的形状不认识：${fallback}`
    default:
      return fallback
  }
}

/** 日期展示（ISO 字符串 ⇒ `YYYY-MM-DD`；解析失败就原样截断）。 */
function dayOf(iso: string): string {
  return iso.length >= 10 ? iso.slice(0, 10) : iso
}

/** 星级行（只读展示用）。 */
function StarRow({ rating }: { rating: number }): ReactNode {
  return (
    <span className={css.staticStars} aria-label={`${rating} 星`}>
      {STARS.map(star => (
        <Star
          key={star}
          size={11}
          className={star <= rating ? css.staticStarOn : css.staticStarOff}
          aria-hidden
        />
      ))}
    </span>
  )
}

/**
 * 评分与评论面板。
 *
 * @param props.rpc - `makeCorumRpcCall(connection)`（经 `IntegrationsRpcContext` 下发）。
 * @param props.pluginName - 当前详情栏选中的市场包名。
 * @param props.onOpenAccount - 「去登录」的能力（设置中心账户页）；返回 `false` 表示壳没有这个
 *   导航能力（本组件随即显示文字引导，绝不让按钮点下去没反应）。
 */
export function ReviewsPanel({ rpc, pluginName, onOpenAccount }: {
  rpc: CorumRpcCall
  pluginName: string
  onOpenAccount?: () => boolean
}) {
  const [payload, setPayload] = useState<ReviewsPayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [auth, setAuth] = useState<AuthPhase>('unknown')
  const [rating, setRating] = useState(0)
  const [hovered, setHovered] = useState(0)
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)
  /** 已经预填过的评论 id（避免重新拉取时把用户正在编辑的草稿冲掉）。 */
  const prefilledRef = useRef<string | null>(null)

  /** 重拉列表（评论增删改后都走它）。 */
  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const result = await rpc<Envelope<ReviewsPayload>>('corumAccount', 'listReviews', { pluginName })
      if (!result.ok) {
        setLoadError(describeFailure(result.error, result.message))
        setPayload(null)
        return
      }
      setPayload(result.data)
    } catch (error) {
      // `makeCorumRpcCall` 在传输层失败时**抛**（不是信封）——这里必须接住，
      // 否则就是一个未捕获的 promise 拒绝 + 控制台红字（判据⑥）。
      setLoadError(error instanceof Error ? error.message : String(error))
      setPayload(null)
    } finally {
      setLoading(false)
    }
  }, [rpc, pluginName])

  // 切插件 ⇒ 清空草稿并重拉（`pluginName` 是本组件的唯一身份）。
  useEffect(() => {
    setRating(0)
    setBody('')
    setNotice(null)
    prefilledRef.current = null
    void load()
  }, [load])

  /**
   * 重问一次登录态（`corumAccount/authStatus`）。
   *
   * 为什么要能重问：账户页的登录/登出与本面板**互不相干**（用户可能在「设置 → 账户」
   * 登录后再回到市场）。若只在挂载时问一次，回来时仍显示「登录后可评分」——那是
   * 一个无声的谎。这里把探测提成函数，供三处复用：挂载、窗口重新获得焦点、以及
   * 未登录时的第一次写操作（点击星级/提交前先确认一次，确认不了才引导登录）。
   */
  const refreshAuth = useCallback(async (): Promise<AuthPhase> => {
    try {
      const result = await rpc<Envelope<AuthStatusPayload>>('corumAccount', 'authStatus', {})
      const next: AuthPhase = result.ok && result.data.authorized ? 'signedIn' : 'signedOut'
      setAuth(next)
      return next
    } catch {
      // 传输被拒也只当未登录：引导用户去登录比抛出异常更接近真相（他没有可用身份）。
      setAuth('signedOut')
      return 'signedOut'
    }
  }, [rpc])

  // 挂载即探测一次（只影响「能不能写」，读评论不需要登录）。
  useEffect(() => {
    void refreshAuth()
  }, [refreshAuth])

  // 窗口重新获得焦点且当前判为未登录 ⇒ 再问一次（用户可能刚在设置里登录）。
  useEffect(() => {
    if (auth === 'signedIn') return
    const onFocus = (): void => { void refreshAuth() }
    window.addEventListener('focus', onFocus)
    return () => { window.removeEventListener('focus', onFocus) }
  }, [auth, refreshAuth])

  // 已经评过 ⇒ 预填我那条（这样「改」是先看到原文再改，而不是重打一遍）。
  useEffect(() => {
    if (payload === null) return
    const mineId = payload.mineReviewId
    if (mineId === null) {
      prefilledRef.current = null
      return
    }
    if (prefilledRef.current === mineId) return
    const mine = payload.reviews.find(review => review.id === mineId)
    if (mine === undefined) return
    prefilledRef.current = mineId
    setRating(mine.rating)
    setBody(mine.body)
  }, [payload])

  /** 未登录时的统一引导（判据③：不静默失败）。 */
  const guideToSignIn = useCallback((reason: string) => {
    setNotice({ kind: 'hint', text: reason })
  }, [])

  const onStarClick = useCallback((value: number) => {
    void (async () => {
      // 未登录时先**确认一次**再引导（用户可能刚在设置里登录，见 refreshAuth 的说明）。
      const phase = auth === 'signedIn' ? auth : await refreshAuth()
      if (phase !== 'signedIn') {
        guideToSignIn('登录后才能评分与评论 —— 请在「设置 → 账户」登录后再来打分')
        return
      }
      setNotice(null)
      setRating(value)
    })()
  }, [auth, guideToSignIn, refreshAuth])

  /** 提交：没有我的评论 ⇒ R‑b（新写/覆盖），有 ⇒ R‑c（改）。 */
  const onSubmit = useCallback(() => {
    void (async () => {
      if (auth !== 'signedIn') {
        const phase = await refreshAuth()
        if (phase !== 'signedIn') {
          guideToSignIn('登录后才能评分与评论 —— 请在「设置 → 账户」登录后再来打分')
          return
        }
      }
      if (rating < 1 || rating > 5) {
        setNotice({ kind: 'error', text: '请先选择 1–5 星' })
        return
      }
      const text = body.trim()
      if (text === '') {
        setNotice({ kind: 'error', text: '评论正文不能为空' })
        return
      }
      setBusy(true)
      setNotice(null)
      try {
        const mineId = payload?.mineReviewId ?? null
        const result = mineId === null
          ? await rpc<Envelope<{ review: ReviewEntry }>>('corumAccount', 'submitReview', {
            request: { pluginName, rating, body: text },
          })
          : await rpc<Envelope<{ review: ReviewEntry }>>('corumAccount', 'editReview', {
            request: { reviewId: mineId, rating, body: text },
          })
        if (!result.ok) {
          setNotice({ kind: 'error', text: describeFailure(result.error, result.message) })
          return
        }
        setNotice({ kind: 'ok', text: mineId === null ? '评论已发表' : '评论已更新' })
        prefilledRef.current = result.data.review.id
        await load()
      } catch (error) {
        setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
      } finally {
        setBusy(false)
      }
    })()
  }, [auth, body, guideToSignIn, load, payload, pluginName, rating, refreshAuth, rpc])

  /** 删自己的评论（R‑d）。 */
  const onDelete = useCallback(() => {
    void (async () => {
      const mineId = payload?.mineReviewId ?? null
      if (mineId === null) return
      setBusy(true)
      setNotice(null)
      try {
        const result = await rpc<Envelope<{ deleted: boolean }>>('corumAccount', 'deleteReview', {
          request: { reviewId: mineId },
        })
        if (!result.ok) {
          setNotice({ kind: 'error', text: describeFailure(result.error, result.message) })
          return
        }
        prefilledRef.current = null
        setRating(0)
        setBody('')
        setNotice({ kind: 'ok', text: '评论已删除' })
        await load()
      } catch (error) {
        setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
      } finally {
        setBusy(false)
      }
    })()
  }, [load, payload, rpc])

  /* ── 渲染 ── */

  const averageLabel = payload === null
    ? '—'
    : payload.average === null
      // `null` 与 `0` 在界面上是两件事：0 会被读成「大家都打了 0 星」。
      ? '暂无评分'
      : payload.average.toFixed(1)
  const maxBucket = payload === null
    ? 0
    : Math.max(1, ...STARS.map(star => payload.distribution[String(star) as '1' | '2' | '3' | '4' | '5']))
  const canWrite = auth === 'signedIn' && payload !== null && !payload.viewerIsAuthor
  const mineId = payload?.mineReviewId ?? null
  const submittingLabel = mineId === null ? '发表评论' : '更新我的评论'

  return (
    <section className={css.panel} aria-label="评分与评论" data-reviews-panel={pluginName}>
      <div className={css.head}>
        <h3 className={css.title}>评分与评论</h3>
        {payload !== null && (
          <span className={css.count} data-reviews-count={payload.count}>{payload.count} 条</span>
        )}
      </div>

      {/* ① 聚合：平均分 + 分布 */}
      {payload !== null && (
        <div className={css.summary}>
          <div className={css.averageBlock}>
            <span className={css.average} data-reviews-average={payload.average ?? ''}>{averageLabel}</span>
            <span className={css.averageHint}>
              {payload.average === null ? '还没有人评价' : `共 ${payload.count} 条评价`}
            </span>
          </div>
          <div className={css.distribution}>
            {[5, 4, 3, 2, 1].map(star => {
              const value = payload.distribution[String(star) as '1' | '2' | '3' | '4' | '5']
              return (
                <div key={star} className={css.distRow}>
                  <span className={css.distStar}>{star}★</span>
                  <span className={css.distTrack}>
                    <span
                      className={css.distBar}
                      style={{ width: `${Math.round((value / maxBucket) * 100)}%` }}
                    />
                  </span>
                  <span className={css.distValue}>{value}</span>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* 载入 / 失败 / 重试 */}
      {loading && (
        <p className={css.loading}><LoaderCircle size={13} className={css.spin} />正在读取评论…</p>
      )}
      {!loading && loadError !== null && (
        <div className={css.loadError}>
          <TriangleAlert size={13} />
          <span>{loadError}</span>
          <button type="button" className={css.linkBtn} onClick={() => { void load() }}>重试</button>
        </div>
      )}

      {/* ②③④⑤ 写入区 */}
      {!loading && loadError === null && payload !== null && (
        payload.viewerIsAuthor
          ? (
            <p className={css.authorNote} data-reviews-author-note="1">
              这是你发布的插件，不能给自己的插件评分（服务端同样拒绝：<code>self_review</code>）。
            </p>
          )
          : (
            <div className={css.form}>
              <div className={css.starPicker} role="group" aria-label="选择星级">
                {STARS.map(star => {
                  const lit = star <= (hovered > 0 ? hovered : rating)
                  return (
                    <button
                      key={star}
                      type="button"
                      className={lit ? css.starBtnOn : css.starBtnOff}
                      aria-label={`${star} 星`}
                      aria-pressed={star === rating}
                      data-review-star={star}
                      onMouseEnter={() => { setHovered(star) }}
                      onMouseLeave={() => { setHovered(0) }}
                      onClick={() => { onStarClick(star) }}
                    >
                      <Star size={16} />
                    </button>
                  )
                })}
                <span className={css.starHint}>
                  {auth === 'signedIn' ? (rating > 0 ? `已选 ${rating} 星` : '点击选择星级') : '登录后可评分'}
                </span>
              </div>
              <textarea
                className={css.textarea}
                value={body}
                maxLength={BODY_MAX_LENGTH}
                placeholder={auth === 'signedIn' ? '写下你的使用体验（必填）' : '登录后才能评论'}
                data-review-body="1"
                onChange={(event) => {
                  if (auth !== 'signedIn') {
                    guideToSignIn('登录后才能评分与评论 —— 请在「设置 → 账户」登录后再来打分')
                    return
                  }
                  setBody(event.target.value)
                }}
              />
              <div className={css.actions}>
                {auth !== 'signedIn' && (
                  <span className={css.guide} data-reviews-guide="1">
                    登录后才能评分与评论{onOpenAccount === undefined ? '（设置 → 账户）' : ''}
                  </span>
                )}
                {auth !== 'signedIn' && onOpenAccount !== undefined && (
                  <button
                    type="button"
                    className={css.linkBtn}
                    data-reviews-open-account="1"
                    onClick={() => {
                      if (onOpenAccount() === false) {
                        guideToSignIn('请到「设置 → 账户」登录后再来评分')
                      }
                    }}
                  >
                    去登录
                  </button>
                )}
                <span className={css.spacer} />
                {mineId !== null && (
                  <button
                    type="button"
                    className={css.deleteBtn}
                    data-review-delete="1"
                    disabled={busy}
                    onClick={onDelete}
                  >
                    <Trash2 size={12} />删除我的评论
                  </button>
                )}
                <button
                  type="button"
                  className={css.submitBtn}
                  data-review-submit="1"
                  disabled={busy || !canWrite}
                  onClick={onSubmit}
                >
                  {busy ? <LoaderCircle size={12} className={css.spin} /> : <Star size={12} />}
                  {submittingLabel}
                </button>
              </div>
            </div>
          )
      )}

      {/* 提交结果 / 引导（inline，不写 console） */}
      {notice !== null && (
        <p
          className={notice.kind === 'error' ? css.noticeError : notice.kind === 'ok' ? css.noticeOk : css.noticeHint}
          data-reviews-notice={notice.kind}
        >
          {notice.text}
        </p>
      )}

      {/* ① 评论列表 */}
      {!loading && loadError === null && payload !== null && (
        payload.reviews.length === 0
          ? <p className={css.empty}>还没有评论，来做第一个评价的人。</p>
          : (
            <ul className={css.list}>
              {payload.reviews.map(review => (
                <li key={review.id} className={css.item} data-review-item={review.id}>
                  <div className={css.itemHead}>
                    <span className={css.author}>{review.author}</span>
                    {review.id === mineId && <span className={css.mineBadge}>我的</span>}
                    <span className={css.spacer} />
                    <StarRow rating={review.rating} />
                    <span className={css.date}>{dayOf(review.createdAt)}</span>
                  </div>
                  {review.body !== '' && <p className={css.itemBody}>{review.body}</p>}
                </li>
              ))}
            </ul>
          )
      )}
    </section>
  )
}