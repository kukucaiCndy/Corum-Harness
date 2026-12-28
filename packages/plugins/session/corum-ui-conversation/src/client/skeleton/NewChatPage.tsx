/**
 * 新建对话页 —— **两个空态共用的统一视觉壳**（`AI 会话.pen` → `pg00474` `vqdIs` 1:1）。
 *
 * 两个入口共用本组件（同一份舞台布局、光斑、铭牌、标语、3 张快捷卡与样式）：
 * - `!hasSession`：`<EmptyStateHero>` 自带草稿输入卡（发送时建会话）；
 * - `summaryBlank === true`：`<ConversationRoot>` 直接放入会话真 `composer`（`InputBar`）。
 *
 * 舞台几何（`center-stage N1sWBA`）：flex column 居中、gap 30、padding 40。
 * 铭牌 246×96 → 标语组（34/700 + 14 gap + 15/400 = 73 高）→ 快捷卡组（688×99，gap 14）
 * → 输入卡 720×112（左上币 34 凸出 22px 落在 30 gap 内，距快捷卡底 8px 净空）。
 */
import type { ReactNode } from 'react'
import { Compass, History, Wand } from 'lucide-react'
import css from './NewChatPage.module.css'

/** S4 快捷指令卡数据（通用三张；点击只填词并聚焦到末尾，不直接发送）。 */
export interface QuickPromptCard {
  readonly key: string
  readonly title: string
  readonly desc: string
  readonly prompt: string
  readonly icon: 'history' | 'wand' | 'compass'
}

export const QUICK_PROMPT_CARDS: readonly QuickPromptCard[] = [
  {
    key: 'resume',
    title: '继续未完成的任务',
    desc: '从上次中断的地方接着推进当前工作区的工作',
    prompt: '继续未完成的任务：从上次中断的地方接着推进当前工作区的工作。',
    icon: 'history',
  },
  {
    key: 'tidy',
    title: '整理代码',
    desc: '清理结构、统一风格，让项目更易维护',
    prompt: '整理代码：清理结构、统一风格，让项目更易维护。',
    icon: 'wand',
  },
  {
    key: 'explore',
    title: '帮我探索项目',
    desc: '梳理项目结构，说明各模块职责与关联',
    prompt: '帮我探索项目：梳理项目结构，说明各模块职责与关联。',
    icon: 'compass',
  },
]

/**
 * 铭牌左侧 74×74 三层开口环标识（`u2c4T`：与 SealMark / CelerMark 同源 24 尺寸几何放大
 * 74/24，innerRadius 0.8527 / 0.8155 / 0.7534，startAngle 35.5、sweepAngle 289，含 caret 与粉点）。
 */
const RINGS_24 = [
  { size: 24, x: 0, y: 0, innerRadius: 0.8527 },
  { size: 19.1616, x: 2.4192, y: 2.4192, innerRadius: 0.8155 },
  { size: 14.328, x: 4.836, y: 4.836, innerRadius: 0.7534 },
] as const
const CARET = { x: 9.588, y: 11.1, width: 1.4544, height: 2.1864, stroke: 0.54 } as const
const DOT = { x: 12.228, y: 11.196, size: 2.0016, radius: 0.140112 } as const

function arcPath(cx: number, cy: number, r: number, startDeg: number, sweepDeg: number): string {
  const rad = (deg: number): number => (deg * Math.PI) / 180
  const a0 = rad(startDeg)
  const a1 = rad(startDeg + sweepDeg)
  const x0 = cx + r * Math.cos(a0)
  const y0 = cy + r * Math.sin(a0)
  const x1 = cx + r * Math.cos(a1)
  const y1 = cy + r * Math.sin(a1)
  return `M ${x0} ${y0} A ${r} ${r} 0 ${sweepDeg > 180 ? 1 : 0} 1 ${x1} ${y1}`
}

function BrandMark74() {
  const size = 74
  const k = size / 24
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} fill="none" aria-hidden="true" data-brand-mark={size}>
      {RINGS_24.map((ring, index) => {
        const outer = ring.size / 2
        const inner = outer * ring.innerRadius
        const mid = (outer + inner) / 2
        return (
          <path
            key={index}
            d={arcPath((ring.x + outer) * k, (ring.y + outer) * k, mid * k, 35.5, 289)}
            stroke="var(--dsw-alias-label-primary, #F2EFE5)"
            strokeWidth={(outer - inner) * k}
            strokeLinecap="butt"
          />
        )
      })}
      <svg x={CARET.x * k} y={CARET.y * k} width={CARET.width * k} height={CARET.height * k} viewBox="0 0 26 40" overflow="visible">
        <path d="M7 6l13 14-13 14" stroke="var(--dsw-alias-label-primary, #F2EFE5)" strokeWidth={CARET.stroke} strokeLinecap="butt" fill="none" />
      </svg>
      <rect
        x={DOT.x * k}
        y={DOT.y * k}
        width={DOT.size * k}
        height={DOT.size * k}
        rx={DOT.radius * k}
        fill="var(--corum-mark-pink, var(--celer-mark-pink, #F5276C))"
      />
    </svg>
  )
}

function cardIcon(kind: QuickPromptCard['icon']) {
  if (kind === 'history') return <History size={16} />
  if (kind === 'wand') return <Wand size={16} />
  return <Compass size={16} />
}

export interface NewChatPageProps {
  /** 输入区（会话内真 composer / 无会话草稿 composer）。 */
  composer: ReactNode
  /** 根节点上附加的 data 属性（调试/测试标记，如 `data-empty-hero`）。 */
  dataAttrs?: Record<string, string>
}

export function NewChatPage({ composer, dataAttrs }: NewChatPageProps) {
  const fillSuggestion = (item: QuickPromptCard): void => {
    // 用 window.CustomEvent 构造（测试 DOM 环境 globalThis.CustomEvent 与 window 不互通）。
    const Ctor = window.CustomEvent
    window.dispatchEvent(new Ctor<string>('corum:empty-fill-suggestion', { detail: item.prompt }))
  }

  return (
    <div className={css.page} data-new-chat-page="" {...dataAttrs}>
      <div className={css.ambient} aria-hidden="true">
        <div className={`${css.glow} ${css.glowTr}`} />
        <div className={`${css.glow} ${css.glowBl}`} />
        <div className={`${css.glow} ${css.glowC}`} />
      </div>
      <div className={css.stage} data-empty-stage="">
        <div className={css.brand} data-empty-brand="">
          <BrandMark74 />
          <span className={css.wordmark}>eler</span>
        </div>
        <div className={css.heroText}>
          <h1 className={css.slogan}>输入指令，开始新的任务</h1>
          <p className={css.sub}>在当前工作区直接开始 · 首条消息前可换 Agent / 权限 / 模型</p>
        </div>
        <div className={css.shortcuts} role="group" aria-label="快捷指令" data-empty-shortcuts="">
          {QUICK_PROMPT_CARDS.map((item) => (
            <button
              key={item.key}
              type="button"
              className={css.shortcutCard}
              data-quick-card={item.key}
              onClick={() => { fillSuggestion(item) }}
            >
              <span className={css.shortcutHead}>
                <span className={css.shortcutIcon}>{cardIcon(item.icon)}</span>
                <span className={css.shortcutTitle}>{item.title}</span>
              </span>
              <span className={css.shortcutDesc}>{item.desc}</span>
            </button>
          ))}
        </div>
        <div className={css.composerSlot}>{composer}</div>
      </div>
    </div>
  )
}
