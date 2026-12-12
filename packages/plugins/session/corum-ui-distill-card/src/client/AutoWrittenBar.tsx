/**
 * AutoWrittenBar —— A 写入方直写后的常驻条（`conversation.input.dock`）。
 *
 * ## 为什么是常驻条而不是瀑布流里的工具调用
 *
 * A 写入方是**宿主后台动作**（在 Agent 循环之外直调 LLM），不产生 `tool/call`
 * 事件。要让它在瀑布流里「看起来像工具调用」只能伪造 `tool/call` + `tool/result`
 * —— 但官方 `repair` 会把**未配对**的调用补成合成错误结果（「outcome is unknown」，
 * 正是 #259 那段文案），本仓无此先例。故只在 dock 槽告知。
 *
 * ## 与沉淀卡（DistillCard）的分工
 *
 * 语义相反，不能合用一条：
 * - **沉淀卡**：N 条候选**待取舍** ⇒ 用户必须去取片台处理（要行动）；
 * - **本条**：N 条**已经写进库** ⇒ 用户只需知情（可关掉通知）。
 *
 * ## 形态
 *
 * 与「文件变更」ReviewDock 同槽同形态：一条贴输入框上方的玻璃条，
 * 摘要 + 数字 + 关闭。**不占满高**（单行），不遮盖对话。
 *
 * 样式全部走 CSS 变量（零硬编码 hex），字号跟随 `--corum-ui-font-scale`。
 */
import { Sparkles, X } from 'lucide-react'
import css from './AutoWrittenBar.module.css'

export interface AutoWrittenBarProps {
  /** 直写成功条数。 */
  readonly written: number
  /** 直写被记忆库拒绝的条数。 */
  readonly rejected: number
  /** 同一轮里进候选待复核的条数。 */
  readonly reviewCount: number
  /** 关闭（本次不再提示；不撤销已写入的记忆）。 */
  readonly onDismiss: () => void
  /** 打开记忆页看已写入的条目（可选能力；缺省则不渲染该按钮）。 */
  readonly onOpenMemory?: () => void
}

/**
 * A 直写常驻条。
 * @param props - 条数 + 关闭/打开回调。
 */
export function AutoWrittenBar({ written, rejected, reviewCount, onDismiss, onOpenMemory }: AutoWrittenBarProps) {
  return (
    <div className={css.shell}>
      <div className={css.bar} role="status" data-auto-written-bar="">
        <span className={css.icon}>
          <Sparkles size={12} aria-hidden="true" />
        </span>
        <span className={css.text}>
          <span className={css.title}>已自动记入 {written} 条记忆</span>
          {/* 被拒 / 待复核只在真有的时候显示 —— 不铺「0 条」这种噪音。 */}
          {(rejected > 0 || reviewCount > 0) && (
            <span className={css.detail}>
              {rejected > 0 && `失败 ${rejected}`}
              {rejected > 0 && reviewCount > 0 && ' · '}
              {reviewCount > 0 && `待取舍 ${reviewCount}`}
            </span>
          )}
        </span>
        {onOpenMemory !== undefined && (
          <button type="button" className={css.link} onClick={onOpenMemory}>
            查看
          </button>
        )}
        <button
          type="button"
          className={css.close}
          onClick={onDismiss}
          aria-label="关闭提示"
          title="关闭提示（已写入的记忆不受影响）"
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}
