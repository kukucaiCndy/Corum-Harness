/**
 * 建议 chip（候选38 suggestions）——blank 会话里渲染在居中 composer 的下方
 * （无会话空态自带同一组 chip，见 EmptyStateHero）。点一下把提示词填进 composer
 * 草稿，**不直接发送**。
 */
import { SUGGESTIONS } from './suggestions.ts'
import css from './SuggestionChips.module.css'

export function SuggestionChips({ onPick }: { onPick: (prompt: string) => void }) {
  return (
    <div className={css.suggestions} data-suggestion-chips="">
      {SUGGESTIONS.map((s) => (
        <button key={s.label} type="button" className={css.suggestion} onClick={() => { onPick(s.prompt) }}>
          {s.label}
        </button>
      ))}
    </div>
  )
}
