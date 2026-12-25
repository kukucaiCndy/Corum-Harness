/**
 * 信息流密度三档策略（设计源 `AI 会话.pen` → `LnRWd`「信息流密度 · 三档会话」；
 * 用户 2026-12-25 决策 7：密度是**独立字段**，不复用官方 `transcriptView`）。
 *
 * 三档语义（设计稿三块 chip 的简写）：
 *
 * | 档 | 设计稿 chip | 会话区行为 |
 * |---|---|---|
 * | `compact` 紧凑 | 「12 步 → 3 块」 | 整轮过程折成一行（组行 + 改动摘要 + 结论） |
 * | `standard` 标准 | 「12 步 → 6 块」 | 保留关键步骤（读 → 改 → 跑），其余就地折叠 |
 * | `full` 完整 | 「12 步全部展开」 | 全展开（思考仍默认折叠） |
 *
 * 本模块只做「读 / 写 / 广播」这一件事；渲染侧的折叠判定由
 * `ChatNodeSeat`（`foldable` 开关）+ `TurnProcessNodeView`（组行）消费。
 *
 * 与 `transcript-view.ts` 同款（Host 持久化 + uSES 订阅），但**两个独立字段**：
 * `transcriptView` 留给官方设置面，`density` 是本次设计稿的落点。
 *
 * @module @corum/corum-ui-chat/client/density
 */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import {
  DEFAULT_DENSITY, DENSITY_FIELD,
  type ChatSettings, type DensityTier,
} from '../chat-settings.ts'

/**
 * 某一密度档下，**一轮已完成的 Turn 的过程是否「全部」折掉**。
 *
 * - `compact`（紧凑，设计稿 A 板）：true —— 全部步骤并进一行；
 * - `standard`（标准，B 板）：false —— 它折的是**一部分**（保留读 → 改 → 跑的关键
 *   步骤），那条规则在 `chat/standard-fold.ts` 的 `standardFoldOf` 里，不走本函数；
 * - `full`（完整，C 板）：false —— 全展开。
 *
 * @param tier - 当前密度档。
 * @returns 是否把过程折叠成一行。
 */
export function foldProcessForDensity(tier: DensityTier): boolean {
  return tier === 'compact'
}

/**
 * 某一轮实际用哪一档渲染：钉住优先于当前档（`T6gd1` D1=A「只影响后续轮次」）。
 * @param pins - 被钉住的历史轮次。
 * @param turn - 轮次号（`undefined` = 用当前档）。
 * @param current - 当前密度档。
 * @returns 该轮实际渲染档。
 */
export function effectiveTierOf(
  pins: readonly { readonly turn: number; readonly tier: DensityTier }[],
  turn: number | undefined,
  current: DensityTier,
): DensityTier {
  if (turn === undefined) return current
  return pins.find(pin => pin.turn === turn)?.tier ?? current
}

/** Live density preference consumed by the topbar seg control and Chat transcript. */
export class DensityPolicy {
  /** Reactive current tier; defaults to 标准（设计稿 B 板）before Host settings arrive. */
  readonly mode: SnapshotStore<DensityTier> = createSnapshotStore(DEFAULT_DENSITY)

  /**
   * @param host - durable Chat settings scope.
   */
  constructor(private readonly host: ConfigForm<ChatSettings>) {
    host.subscribe(() => { this.adopt() })
    this.adopt()
  }

  /**
   * Publish and persist one explicit user choice.
   * @param tier - 紧凑 / 标准 / 完整。
   */
  setMode(tier: DensityTier): void {
    if (this.mode.getSnapshot() === tier) return
    this.mode.set(tier)
    void this.host.set(DENSITY_FIELD, tier)
  }

  /** Adopt the latest accepted Host section without writing it back. */
  private adopt(): void {
    const section = this.host.getSnapshot().value
    const tier = section?.density
    if (tier === undefined || this.mode.getSnapshot() === tier) return
    this.mode.set(tier)
  }
}
