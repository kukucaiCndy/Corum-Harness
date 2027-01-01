/**
 * S22 第三阶段「AI 修改审查 · 与左侧 Review 卡双向同步」—— cordis 服务
 * `corumReviewSync` 的实现（cordis-free 纯库：无 cordis import；provide 在
 * `client/index.ts` 的 apply，与 `corumEditor` 同款模式，见 corum-editor.ts）。
 *
 * 为什么必须是 cordis 服务（红线 1）：桌面 bundle（@corum/corum-desktop）与 chat
 * bundle（@corum/corum-ui-chat）各被 dsh 内联一份，模块级 / window 挂的状态会被切成
 * 多份且永不协调。Review 卡要读编辑器侧的审查块状态、并把「保留 / 撤销」打回编辑器，
 * 只能经 root reflect.store 保证跨 bundle 单例的 cordis 服务。
 *
 * 状态归属：**编辑器侧**（只有它有 pre-image 与块切分能力，见 review-inline-diff.ts）。
 * 本服务只是状态寄存器 + 订阅广播 + 动作转发的协议面：
 *   - 编辑器挂载时 `setHandler` 登记执行面（卸载置 null），审查态变化时
 *     `publish(文件 → 待审块数 / 总块数)`；
 *   - Review 卡（chat 侧）经收窄能力接口只读（getSnapshot / getPendingCount /
 *     onChange）并触发（acceptFile / rejectFile / acceptAll / rejectAll）。
 *
 * 路径口径：编辑器路径带前导 `/`（`workspaceRelativePath` 产物），Review 卡路径是
 * 裸 git 相对路径 ⇒ 本服务统一归一（`normalizeReviewPath`）后广播，动作入参同样归一
 * 再映射回编辑器的原始路径键（`editorPath`）转发给 handler。
 *
 * @module corum-desktop/client/editor/review-sync
 */

/**
 * 单个文件的审查状态快照（给 Review 卡渲染「待审 N 块」用）。
 *
 * `publish` 的入参路径用**编辑器侧原始路径**（带前导 `/`）：服务只用它算归一键，
 * 同时记住原始键，好把 Review 卡的动作按原始键转发回编辑器（`editorPath`）。
 * `getSnapshot()` 吐出的 `path` 一律是归一后的裸相对路径（与 Review 卡 / host 同口径）。
 */
export interface ReviewSyncFileSnapshot {
  /** `getSnapshot` 吐出的是归一后路径（无前导 `/`）；`publish` 入参可带前导 `/`。 */
  readonly path: string
  /** 待审块数；0 = 该文件在编辑器里已全部处理完（可接受 / 已拒绝）。 */
  readonly pending: number
  /** 该文件当前的改动块总数（含已接受的块）。 */
  readonly total: number
}

/** 审查态快照（**稳定引用**：只有内容真的变了才换对象 —— uSES 消费方依赖它，见 React error #185）。 */
export interface ReviewSyncSnapshot {
  readonly files: readonly ReviewSyncFileSnapshot[]
}

/**
 * 跨 bundle 消费面（Review 卡经收窄能力接口消费，dev-conventions §2.4 红线 2/3；
 * 与 chat 侧 `ReviewSyncCapability` 逐字段同形）。
 */
export interface ReviewSyncService {
  /** 某文件当前待审块数（未知文件 / 编辑器未打开 ⇒ 0）。 */
  getPendingCount(path: string): number
  /** 快照：给 Review 卡渲染「待审 N 块」与「全部处理完 → 从卡片消失」用。 */
  getSnapshot(): ReviewSyncSnapshot
  /** 订阅变更，返回取消函数。 */
  onChange(listener: () => void): () => void
  /** Review 卡触发：该文件所有待审块标为已接受（已接受的不动、不写盘）。 */
  acceptFile(path: string): void
  /** Review 卡触发：该文件所有待审块走拒绝（已接受的不动）。 */
  rejectFile(path: string): Promise<void>
  acceptAll(): void
  rejectAll(): Promise<void>
}

/**
 * 编辑器侧实现的执行面（EditorColumn 挂载时经 `setHandler` 登记；卸载置 null）。
 * 入参 `path` 是**编辑器侧路径**（编辑器 reviewStates 的原始键，带前导 `/`）。
 */
export interface ReviewSyncHandler {
  acceptFile(path: string): void
  rejectFile(path: string): Promise<void>
  acceptAll(): void
  rejectAll(): Promise<void>
}

/** 服务实现面（desktop bundle 内部用：provide 的对象带内部写口；对外只暴露 ReviewSyncService）。 */
export interface CorumReviewSyncService extends ReviewSyncService {
  /** 编辑器挂载 / 卸载时登记执行面（null = 编辑器未挂载，动作按 no-op 处理）。 */
  setHandler(handler: ReviewSyncHandler | null): void
  /** 编辑器发布「当前持有审查态的文件 + 待审 / 总块数」（内容没变不通知）。 */
  publish(files: readonly ReviewSyncFileSnapshot[]): void
}

/** 路径归一：两侧路径形态不同（编辑器侧带前导 `/`，Review 卡 / host 是裸相对路径）。 */
export function normalizeReviewPath(path: string): string {
  return path.replace(/^\/+/, '')
}

/** 内部条目：归一路径 + 编辑器原始路径键（动作转发时按它回查编辑器状态）。 */
interface SyncEntry extends ReviewSyncFileSnapshot {
  readonly editorPath: string
}

/** 两条快照是否逐项相等（相等则不动快照引用、不通知订阅者）。 */
function sameFiles(a: readonly SyncEntry[], b: readonly SyncEntry[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!
    const y = b[i]!
    if (x.path !== y.path || x.pending !== y.pending || x.total !== y.total) return false
  }
  return true
}

/**
 * 创建 `corumReviewSync` 服务实例（index.ts 的 ctx.inject 回调里 new 出并 provide，
 * 与 `createCorumEditor` 同位置同款；跨 bundle 单例由 root reflect.store 保证）。
 */
export function createCorumReviewSync(): CorumReviewSyncService {
  let entries: SyncEntry[] = []
  /** 稳定引用快照（内容不变就复用同一对象 —— uSES 消费方不能被无限重渲染）。 */
  let snapshot: ReviewSyncSnapshot = { files: [] }
  const listeners = new Set<() => void>()
  let handler: ReviewSyncHandler | null = null

  const notify = (): void => {
    for (const fn of [...listeners]) fn()
  }

  /** 归一后的路径 → 编辑器原始路径键（找不到就原样回退）。 */
  const editorPathOf = (path: string): string => {
    const key = normalizeReviewPath(path)
    return entries.find(entry => entry.path === key)?.editorPath ?? key
  }

  return {
    getPendingCount: (path: string): number => {
      const key = normalizeReviewPath(path)
      return entries.find(entry => entry.path === key)?.pending ?? 0
    },
    getSnapshot: (): ReviewSyncSnapshot => snapshot,
    onChange: (listener: () => void): (() => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    acceptFile: (path: string): void => {
      handler?.acceptFile(editorPathOf(path))
    },
    rejectFile: async (path: string): Promise<void> => {
      if (handler === null) return
      await handler.rejectFile(editorPathOf(path))
    },
    acceptAll: (): void => {
      handler?.acceptAll()
    },
    rejectAll: async (): Promise<void> => {
      if (handler === null) return
      await handler.rejectAll()
    },

    setHandler: (next: ReviewSyncHandler | null): void => {
      handler = next
    },
    publish: (files: readonly ReviewSyncFileSnapshot[]): void => {
      const next: SyncEntry[] = files.map(file => ({
        path: normalizeReviewPath(file.path),
        pending: file.pending,
        total: file.total,
        editorPath: file.path,
      }))
      if (sameFiles(next, entries)) return
      entries = next
      snapshot = {
        files: entries.map(({ path, pending, total }) => ({ path, pending, total })),
      }
      notify()
    },
  }
}
