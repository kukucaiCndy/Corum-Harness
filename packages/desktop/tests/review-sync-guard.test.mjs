/**
 * S22 第三阶段「AI 修改审查 · 与左侧 Review 卡双向同步」源码守卫：
 *
 * 红线 1（dev-conventions / AGENTS.md）：跨 bundle 共享状态**必须是 cordis 服务**，
 * 不得用 window 全局或模块级单例承载 —— dsh 把 `@corum/*` 源码内联进每个 consumer
 * bundle，模块级 / window 挂的状态会被切成多份且永不协调。
 *
 * 本守卫逐条钉死本阶段的接线：
 * 1. `corumReviewSync` 由 desktop client 的 apply 创建并 provide（与 corumEditor 同点）；
 * 2. 服务实现 cordis-free（无 cordis import、无 window、无模块级可变状态）；
 * 3. 状态归属在编辑器侧：EditorColumn 发布待审块数 + 登记接受/拒绝执行面；
 * 4. Review 卡（corum-ui-chat）经 cordis inject + 收窄能力接口消费（不走 window / 事件）；
 * 5. 没有为同步新开任何 window 全局 / CustomEvent 通道。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const repoFile = rel => resolve(import.meta.dirname, '..', rel)
const repoUp = rel => resolve(import.meta.dirname, '../../..', rel)

const syncTs = readFileSync(repoFile('src/client/editor/review-sync.ts'), 'utf8')
const indexPath = readFileSync(repoFile('src/client/index.ts'), 'utf8')
const colTsx = readFileSync(repoFile('src/client/editor/EditorColumn.tsx'), 'utf8')
const chatApply = readFileSync(repoUp('packages/plugins/session/corum-ui-chat/src/client/apply.ts'), 'utf8')
const chatReviewSource = readFileSync(repoUp('packages/plugins/session/corum-ui-chat/src/client/chat/review-source.ts'), 'utf8')

test('S22 同步守卫 1：状态寄存器是 cordis 服务（desktop client 的 apply 里创建并 provide）', () => {
  // 服务在 index.ts 的 apply 里创建（非模块级）；provide 与 corumEditor 同点（editorCtx）。
  assert.match(syncTs, /export function createCorumReviewSync\(/)
  assert.match(indexPath, /import \{ createCorumReviewSync, type CorumReviewSyncService \} from '\.\/editor\/review-sync\.ts'/)
  assert.match(indexPath, /const corumReviewSync = createCorumReviewSync\(\)/)
  assert.match(indexPath, /editorCtx\.provide\('corumReviewSync', corumReviewSync\)/)
  // 编辑器经 inject 面拿到同一个实例（发布状态 + 登记执行面）。
  assert.match(indexPath, /reviewSync: corumReviewSync,/)
  // Context 合并声明（跨 bundle 单例的编译期面）。
  assert.match(indexPath, /corumReviewSync: CorumReviewSyncService/)
  // 创建点必须在 apply / editorCtx 的 inject 闭包内（不在模块顶层）——按缩进判定：
  // 顶层（0 缩进）不得出现 `createCorumReviewSync()` 调用。
  assert.doesNotMatch(indexPath, /^\s{0,2}const corumReviewSync = createCorumReviewSync\(\)/m)
})

test('S22 同步守卫 2：服务实现 cordis-free 且不承载 window 全局 / 模块级可变状态', () => {
  // cordis-free 纯库（与 corum-editor.ts 同纪律）：无 cordis import、无 React/DOM。
  assert.doesNotMatch(syncTs, /from '@deepseek-ai\/cordis'/)
  assert.doesNotMatch(syncTs, /from 'react'/)
  // 不得往 window / globalThis 挂状态（代码面；注释里提到「window 全局」不算）：
  // 状态只能在 `createCorumReviewSync` 的闭包里。
  assert.doesNotMatch(syncTs, /\bwindow\s*\./)
  assert.doesNotMatch(syncTs, /\bglobalThis\s*\./)
  assert.doesNotMatch(syncTs, /\(window as/)
  // 模块级可变状态（`let` / `var` / 模块级 Map 单例）一律不许：唯一状态持有者是闭包。
  assert.doesNotMatch(syncTs, /^(?:export\s+)?(?:let|var)\s/m)
  assert.doesNotMatch(syncTs, /^(?:export\s+)?const\s+\w+\s*=\s*new\s+(?:Map|Set|WeakMap)\s*\(/m)
  // 快照对象在闭包里（`let snapshot` 位于 createCorumReviewSync 内）。
  const factoryAt = syncTs.indexOf('export function createCorumReviewSync(')
  assert.ok(factoryAt > -1)
  assert.match(syncTs.slice(factoryAt), /let snapshot: ReviewSyncSnapshot = \{ files: \[\] \}/)
})

test('S22 同步守卫 3：没有为同步新开 window 全局 / CustomEvent 通道（红线 1）', () => {
  for (const [name, src] of [
    ['review-sync.ts', syncTs],
    ['client/index.ts', indexPath],
    ['EditorColumn.tsx', colTsx],
    ['corum-ui-chat/apply.ts', chatApply],
    ['corum-ui-chat/review-source.ts', chatReviewSource],
  ]) {
    assert.doesNotMatch(src, /__corumReviewSync/, `${name} 不得挂 window.__corumReviewSync`)
    assert.doesNotMatch(src, /corum:review-sync/, `${name} 不得新开 CustomEvent 通道`)
    assert.doesNotMatch(src, /__corumReviewState/, `${name} 不得挂窗级审查状态`)
  }
})

test('S22 同步守卫 4：状态归属在编辑器侧（发布待审块数 + 登记接受/拒绝执行面）', () => {
  // 发布：按「有审查态且打开了 tab」的文件算待审块数。
  assert.match(colTsx, /reviewSync\?\.publish\(reviewSyncFiles\)/)
  assert.match(colTsx, /const reviewSyncFiles = useMemo<ReviewSyncFileSnapshot\[\]>/)
  // 编辑器发布**原始路径**（带前导 `/`），归一与动作路由都在服务层（单一归一点）。
  assert.match(colTsx, /files\.push\(\{[\s\S]{0,400}?\n\s*path,/)
  assert.match(syncTs, /path: normalizeReviewPath\(file\.path\),/)
  assert.match(syncTs, /editorPath: file\.path,/)
  // 执行面登记 / 注销（卸载即失去组件内存里的审查态）。
  assert.match(colTsx, /reviewSync\.setHandler\(handler\)/)
  assert.match(colTsx, /reviewSync\.setHandler\(null\)/)
  assert.match(colTsx, /reviewSync\.publish\(\[\]\)/)
  // Review 卡触发拒绝走既有拒绝路径（performRejectReview：反向应用 + 撤销点 + 主动刷新）。
  assert.match(colTsx, /performRejectReviewRef\.current\(tab, state, ids\)/)
  // 接受只改内存 acceptedIds（复用既有状态表）。
  assert.match(colTsx, /acceptedIds: \[\.\.\.state\.acceptedIds, \.\.\.fresh\]/)
})

test('S22 同步守卫 5：Review 卡经 cordis inject + 收窄能力接口消费（红线 2/3/4）', () => {
  // inject 声明：红线 4 必须经 inject 拿服务（不是 ctx.get 未装配面）。
  const injectBlock = chatApply.slice(chatApply.indexOf('export const inject = ['), chatApply.indexOf(']\n', chatApply.indexOf('export const inject = [')))
  assert.match(injectBlock, /'corumReviewSync'/)
  // Context 合并用收窄能力接口（不 import desktop 实现包）。
  assert.match(chatApply, /corumReviewSync: ReviewSyncCapability/)
  assert.match(chatApply, /import \{ createReviewSource, type ReviewSource, type ReviewSyncCapability \} from '\.\/chat\/review-source\.ts'/)
  // 能力接口与 desktop 实现面逐字段同名（两侧同步改时这条会提醒）。
  const capabilityTs = chatReviewSource.slice(chatReviewSource.indexOf('export interface ReviewSyncCapability'), chatReviewSource.indexOf('export interface EditorReviewFileSnapshot'))
  for (const method of ['getPendingCount', 'getSnapshot', 'onChange', 'acceptFile', 'rejectFile', 'acceptAll', 'rejectAll']) {
    assert.match(capabilityTs, new RegExp(`${method}(\\(|:)`), `能力接口缺 ${method}`)
    assert.match(syncTs, new RegExp(`${method}(\\(|:)`), `desktop 服务面缺 ${method}`)
  }
  // 数据源创建点把服务传进去（Review 卡据此投影 / 触发）。
  assert.match(chatApply, /ctx\.corumReviewSync,/)
  // chat 侧不碰 window 承载审查状态（review-source.ts 纯数据源）。
  assert.doesNotMatch(chatReviewSource, /\bwindow\s*\./)
  // 双向：订阅编辑器侧变更 → 立刻重新投影（不等轮询）。
  assert.match(chatReviewSource, /sync\?\.onChange\(\(\) => \{ commit\(\) \}\)/)
})
