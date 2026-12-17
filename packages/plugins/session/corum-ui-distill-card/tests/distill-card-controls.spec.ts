/**
 * 经验沉淀 dock 卡片的「缩小 / 关闭」与「Agent 运行期间不闪烁」回归网（2026-12-16）。
 *
 * 用户报障：
 *   ① 经验沉淀卡片在 Agent 运行期间会闪烁；
 *   ② 且无法缩小或者关闭。
 *
 * ① 的真因（实测 8s 内 95 次 distillListPending）：dock 渲染闭包每次重渲染都现取
 * `ctx.remote` 当 prop，`useEffect([..., remote])` 随高频流式重渲染反复 cleanup/重装，
 * 每次重装调用 refresh() → setJob → 再渲染 → 再重装（自持循环）。修法 = apply 里
 * 取一次 `const remote = ctx.remote` 固化成闭包常量。
 * ② 的修法 = DistillCard 增加缩小/展开与关闭控件；DistillDock 持久化两项偏好
 * （localStorage）；关闭后该 jobId 不再弹卡（候选仍在取片台）。
 *
 * 不起 jsdom：对源码做静态断言（渲染参数/状态逻辑是字面量，漂移即红）。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const indexSource = readFileSync(join(__dirname, '..', 'src', 'client', 'index.tsx'), 'utf8')
const cardSource = readFileSync(join(__dirname, '..', 'src', 'client', 'DistillCard.tsx'), 'utf8')
const strippedIndex = indexSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
const strippedCard = cardSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')

describe('remote 引用稳定（防 Agent 运行期间 RPC 风暴 / 卡片闪烁）', () => {
  it('★ apply 里把 ctx.remote 固化成一个闭包常量', () => {
    expect(strippedIndex).toContain('const remote = ctx.remote')
  })

  it('★ 渲染闭包里不再现取 ctx.remote 当 prop（否则 effect 依赖每帧变化）', () => {
    expect(strippedIndex).not.toContain('remote={ctx.remote}')
  })

  it('★ DistillDock / AutoWrittenDock 拿到的都是同一个 remote 常量', () => {
    expect(strippedIndex).toContain('remote={remote}')
  })

  it('★ distillListPending 失败时保留上一次已知卡片（不清 null 造成闪烁）', () => {
    // catch 分支不得再 setJob(null)。
    const catchIndex = strippedIndex.indexOf('} catch {')
    expect(catchIndex).toBeGreaterThan(-1)
    expect(strippedIndex.slice(catchIndex, catchIndex + 500)).not.toContain('setJob(null)')
  })
})

describe('经验沉淀卡片：可缩小 / 可关闭', () => {
  it('★ DistillCard 有缩小（收起为单行）与关闭控件', () => {
    expect(strippedCard).toContain('aria-label="缩小经验沉淀卡片"')
    expect(strippedCard).toContain('aria-label="展开经验沉淀卡片"')
    expect(strippedCard).toContain('aria-label="关闭经验沉淀卡片"')
    expect(strippedCard).toContain('data-distill-collapsed')
  })

  it('★ DistillDock 持久化缩小偏好 + 关闭 jobId，且关闭后的 job 不再渲染', () => {
    expect(strippedIndex).toContain("'corum.distillCard.collapsed'")
    expect(strippedIndex).toContain("'corum.distillCard.dismissed'")
    expect(strippedIndex).toContain('dismissed.includes(job.jobId)')
  })

  it('★ 缩小/关闭偏好经 localStorage 持久化（读写都走 guard 后的 helper）', () => {
    expect(strippedIndex).toContain('readCollapsedPreference')
    expect(strippedIndex).toContain('writeCollapsedPreference')
    expect(strippedIndex).toContain('readDismissedJobs')
    expect(strippedIndex).toContain('writeDismissedJobs')
  })
})
