/** Per-Session Chat selection store shared by the transcript and details panel. */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-store'
import type { ChatStoreState, SelectionTarget, TurnProcessViewEntry } from './contract/store.ts'
import type { DensityTier } from '../chat-settings.ts'

type ChatActions = {
  select: (draft: ChatStoreState, target: SelectionTarget | null) => void
  /** 把若干轮次钉在某个密度档上（切档时调用；`T6gd1` D1=A）。 */
  pinDensity: (draft: ChatStoreState, turns: readonly number[], tier: DensityTier) => void
  /** 清空钉住状态（「应用到全部 N 轮」二次确认之后调用）。 */
  clearDensityPins: (draft: ChatStoreState) => void
  setTurnProcessOpen: (
    draft: ChatStoreState,
    turn: number,
    controlAnchorSeq: number,
    open: boolean,
  ) => void
}

/**
 * Resolve the manually expanded answer for one Turn.
 * @param state - Chat store snapshot.
 * @param turn - owning Turn.
 * @returns the Turn's stored entry, when present.
 */
export function storedTurnProcessEntry(
  state: Readonly<ChatStoreState>,
  turn: number,
): Readonly<TurnProcessViewEntry> | undefined {
  return state.turnProcesses.find(entry => entry.turn === turn)
}

/**
 * Create the Chat selection store handle.
 * @returns a handle instantiated once per rendered Session scope.
 */
export function createChatStore(): EngineStoreHandle<ChatStoreState, ChatActions> {
  return defineStore({
    init: (): ChatStoreState => ({ selection: null, turnProcesses: [], densityPins: [] }),
    actions: {
      select: (draft, target: SelectionTarget | null) => { draft.selection = target },
      pinDensity: (draft, turns, tier) => {
        for (const turn of turns) {
          const index = draft.densityPins.findIndex(entry => entry.turn === turn)
          if (index >= 0) continue
          draft.densityPins.push({ turn, tier })
        }
      },
      clearDensityPins: (draft) => { draft.densityPins = [] },
      setTurnProcessOpen: (draft, turn, controlAnchorSeq, open) => {
        const index = draft.turnProcesses.findIndex(entry => entry.turn === turn)
        if (!open) {
          if (index >= 0) draft.turnProcesses.splice(index, 1)
          return
        }
        const next = { turn, controlAnchorSeq } satisfies TurnProcessViewEntry
        if (index < 0) draft.turnProcesses.push(next)
        else draft.turnProcesses[index] = next
      },
    },
  })
}
