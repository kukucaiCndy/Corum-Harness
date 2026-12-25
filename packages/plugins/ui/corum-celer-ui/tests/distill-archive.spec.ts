/**
 * 记忆归档（取片台）能力面（设计源 `AI 会话.pen` → `q2El6` / `OklNo`）。
 *
 * celer 的 `layout` 面补齐 `DistillArchiveCapableLayout` 五方法（memory 侧
 * `distill-face.ts` 要求）：open / onOpen / consumePending / getPayload / close。
 * 语义照旧壳 `AppFrame.tsx` 的 pending 模式：occupant 未挂载时 open 存 pending，
 * 挂载时 consumePending 取走一次。
 */
import { describe, expect, it } from 'vitest'
import { createDistillArchiveStore } from '../src/client/distill-archive.ts'
import { createCelerLayout } from '../src/client/celer-layout.ts'
import { createSplitPaneStore } from '../src/client/split-pane.ts'

describe('记忆归档信号源（pending 语义）', () => {
  it('无订阅者时 open 记为 pending，consumePending 取走一次', () => {
    const store = createDistillArchiveStore()
    store.open({ jobId: 'j1', sessionId: 's1' })
    expect(store.getPayload()).toEqual({ jobId: 'j1', sessionId: 's1' })
    expect(store.consumePending()).toEqual({ jobId: 'j1', sessionId: 's1' })
    expect(store.consumePending()).toBeNull()
    // getPayload 可重复读（重挂载恢复用）
    expect(store.getPayload()).toEqual({ jobId: 'j1', sessionId: 's1' })
  })

  it('有订阅者时 open 直接通知，不入 pending', () => {
    const store = createDistillArchiveStore()
    const seen: unknown[] = []
    const off = store.onOpen(p => { seen.push(p) })
    store.open({ jobId: 'j2' })
    expect(seen).toEqual([{ jobId: 'j2' }])
    expect(store.consumePending()).toBeNull()
    off()
    store.open({ jobId: 'j3' })
    expect(seen).toHaveLength(1)
    expect(store.consumePending()).toEqual({ jobId: 'j3' })
  })

  it('close 清空荷载', () => {
    const store = createDistillArchiveStore()
    store.open({ jobId: 'j4' })
    store.close()
    expect(store.getPayload()).toBeNull()
    expect(store.consumePending()).toBeNull()
  })
})

describe('celer layout 面的记忆归档五方法', () => {
  it('五个方法都在（能力探测通过）', () => {
    const layout = createCelerLayout(createSplitPaneStore(), createDistillArchiveStore())
    expect(typeof layout.openDistillArchive).toBe('function')
    expect(typeof layout.onOpenDistillArchive).toBe('function')
    expect(typeof layout.consumePendingDistillArchive).toBe('function')
    expect(typeof layout.getDistillArchivePayload).toBe('function')
    expect(typeof layout.closeDistillArchive).toBe('function')
  })

  it('open → 通知订阅者 → close，全链通', () => {
    const layout = createCelerLayout(createSplitPaneStore(), createDistillArchiveStore())
    const seen: unknown[] = []
    const off = layout.onOpenDistillArchive(p => { seen.push(p) })
    layout.openDistillArchive({ jobId: 'j9', sessionId: 's9' })
    expect(seen).toEqual([{ jobId: 'j9', sessionId: 's9' }])
    expect(layout.getDistillArchivePayload()).toEqual({ jobId: 'j9', sessionId: 's9' })
    layout.closeDistillArchive()
    expect(layout.getDistillArchivePayload()).toBeNull()
    off()
  })
})
