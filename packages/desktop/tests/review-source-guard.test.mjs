/**
 * S22「AI 修改审查」源码守卫（用户在 2026-12-31 的四条裁决 + 稿面 `nKnfn` 红线）：
 * 1. 拒绝基线 = `corumReview/fileBefore`（pre-image），**绝不** `rollback` / `git restore` / HEAD；
 * 2. 「接受全部」不注册任何键盘监听（用户裁决 2：只点鼠标）—— 审查代码段不得出现 `shiftKey` + Enter；
 * 3. 「接受」不落盘（不调 `writeFile`）；「拒绝」走二次确认（ConfirmDialog `requestRejectReview`）；
 * 4. 拒绝后**主动刷新**编辑器（写盘成功即同步 `content`/`savedContent` 触发 Monoceo 外值同步，不依赖 fs watch）；
 * 5. 拿不到 pre-image 时隐藏整个横幅（`setReviewBannerVisible(false)`，不降级成禁用钮/只读提示）；
 * 6. 逐块内嵌块用 Monaco view-zone（`changeViewZones` + `setHiddenAreas`），不绝对定位盖代码；
 * 7. 外部冲突横幅并存时禁用一键拒绝 + ⌥N。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const repoFile = rel => resolve(import.meta.dirname, '..', rel)
const colTsx = readFileSync(repoFile('src/client/editor/EditorColumn.tsx'), 'utf8')
const indexPath = readFileSync(repoFile('src/client/index.ts'), 'utf8')
const zoneTs = readFileSync(repoFile('src/client/editor/review-inline-zone.ts'), 'utf8')
const cssFile = readFileSync(repoFile('src/client/editor/EditorColumn.module.css'), 'utf8')
const monacoTsx = readFileSync(repoFile('src/client/editor/MonacoEditor.tsx'), 'utf8')

/** 取「S22 逐块接受 / 拒绝」起的一段源码（审查相关逻辑集中在这里）。 */
function reviewSlice() {
  const start = colTsx.indexOf('S22 逐块接受 / 拒绝')
  assert.ok(start > -1, '找不到 S22 审查实现段')
  return colTsx.slice(start, start + 12000)
}

test('S22 守卫 1：拒绝基线走 fileBefore（pre-image），审查实现不含 rollback / git restore / HEAD', () => {
  const slice = reviewSlice()
  assert.doesNotMatch(slice, /corumReview\/rollback/)
  assert.doesNotMatch(slice, /git\s+restore/)
  assert.doesNotMatch(slice, /restoreRollback/)
  // 反向应用来自 review-inline-diff 的 `applyRejectHunks`（按内容反向应用，不是整文件回滚）。
  assert.match(slice, /applyRejectHunks\(/)
  // 预镜像取数在 index.ts 走 `corumReview/fileBefore`（无当前会话 / 失败 / 非 content|absent → null ⇒ 隐藏横幅）。
  assert.match(indexPath, /corumReview\/fileBefore/)
  assert.match(indexPath, /fetchReviewFileBefore/)
})

test('S22 守卫 2：「接受全部」不注册键盘监听（无 shiftKey+Enter），也不监听 Enter', () => {
  const slice = reviewSlice()
  assert.doesNotMatch(slice, /shiftKey[\s\S]{0,80}Enter/)
  assert.doesNotMatch(slice, /Enter[\s\S]{0,80}acceptAll/)
  assert.doesNotMatch(slice, /acceptAll[\s\S]{0,80}keydown/)
  // 逐块快捷键只认 ⌥Y / ⌥N（物理 code KeyY / KeyN）。
  assert.match(slice, /code === 'KeyY'/)
  assert.match(slice, /code === 'KeyN'/)
  assert.doesNotMatch(slice, /metaKey[\s\S]{0,40}acceptAll/)
})

test('S22 守卫 3：接受仅内存（不写盘）；拒绝必须二次确认（ConfirmDialog）+ 写盘', () => {
  const slice = reviewSlice()
  // 接受：函数体内不得出现 writeFile。
  const acceptIdx = slice.indexOf('const acceptReviewHunk = useCallback(')
  assert.ok(acceptIdx > -1)
  const acceptBody = slice.slice(acceptIdx, slice.indexOf('}, [reviewTargetTab])', acceptIdx))
  assert.doesNotMatch(acceptBody, /writeFile/)
  assert.match(acceptBody, /acceptedIds:/)
  // 接受全部：同样不写盘。
  const acceptAllIdx = slice.indexOf('const acceptAllReview = useCallback(')
  assert.ok(acceptAllIdx > -1)
  const acceptAllBody = slice.slice(acceptAllIdx, slice.indexOf('}, [reviewTargetTab, reviewPendingHunks])', acceptAllIdx))
  assert.doesNotMatch(acceptAllBody, /writeFile/)
  // 拒绝：二次确认弹窗（kind: 'confirm' + danger）+ onConfirm 才写盘。
  assert.match(slice, /setDialog\(\{\s*kind: 'confirm',/)
  assert.match(slice, /warning: '拒绝不可撤销/)
  assert.match(slice, /danger: true/)
  assert.match(slice, /onConfirm: \(\) => \{ void performRejectReview/)
  const performIdx = slice.indexOf('const performRejectReview = useCallback(')
  const performBody = slice.slice(performIdx, slice.indexOf('}, [writeFile, showError, flashSaveFeedback])', performIdx))
  assert.match(performBody, /await writeFile\(tab\.path, nextContent\)/)
})

test('S22 守卫 4：拒绝后主动刷新所有打开该 path 的 tab（不等 fs watch）', () => {
  const slice = reviewSlice()
  const performIdx = slice.indexOf('const performRejectReview = useCallback(')
  const performBody = slice.slice(performIdx, slice.indexOf('}, [writeFile, showError, flashSaveFeedback])', performIdx))
  // 写盘成功后立刻同步 A/B 两组的 content + savedContent（触发 MonacoEditor 外值同步 effect → 立即刷新模型）。
  assert.match(performBody, /setGroupA\(applyRejected\)/)
  assert.match(performBody, /setGroupB\(applyRejected\)/)
  assert.match(performBody, /content: nextContent, savedContent: nextContent/)
  // 不调用 readFile（不依赖 fs watch / 重新读盘）。
  assert.doesNotMatch(performBody, /readFile\(/)
})

test('S22 守卫 5：拿不到 pre-image → 隐藏整个横幅（非禁用钮/只读提示）', () => {
  const slice = colTsx.slice(colTsx.indexOf('S22 AI 修改审查（Agent Inline Diff）状态'), colTsx.indexOf('S22 AI 修改审查（Agent Inline Diff）状态') + 5000)
  assert.match(slice, /result === null \|\| !result\.exists \|\| \(result\.status !== 'content' && result\.status !== 'absent'\)/)
  assert.match(slice, /setReviewBannerVisible\(false\)/)
  // 渲染条件只在有可见性 + 有待审块时出横幅。
  assert.match(colTsx, /const showReviewBanner = isFocused[\s\S]{0,220}reviewBannerVisible[\s\S]{0,200}reviewPendingHunks\.length > 0/)
  // 绝不降级成「禁用一键拒绝」提示（unavailable 时不是 disabled 按钮）。
  assert.doesNotMatch(slice, /unavailable[\s\S]{0,80}button/)
})

test('S22 守卫 6：逐块内嵌块走 Monaco view-zone（文档流），不绝对定位盖代码', () => {
  // view-zone 渲染模块：changeViewZones + addZone + heightInPx + setHiddenAreas。
  assert.match(zoneTs, /changeViewZones/)
  assert.match(zoneTs, /addZone\(/)
  assert.match(zoneTs, /heightInPx: zoneHeight\(hunk\.lines\.length\)/)
  assert.match(zoneTs, /showInHiddenAreas: true/)
  assert.match(zoneTs, /setHiddenAreas\(/)
  // MonacoEditor 把 reviewHunks 接到 applyReviewZones（不再自己堆 DOM）。
  assert.match(monacoTsx, /applyReviewZones\(/)
  assert.match(monacoTsx, /clearReviewZones\(/)
  // CSS：hunk 块不是 absolute/fixed（文档流交给 Monaco view-zone 的 whitespace）。
  const hunkBlock = cssFile.match(/\.reviewHunkZone\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.notEqual(hunkBlock, '', '缺少 .reviewHunkZone 规则')
  assert.doesNotMatch(hunkBlock, /position:\s*(absolute|fixed)/)
  assert.match(hunkBlock, /border-top:\s*1px solid var\(--corum-brand-border-30\)/)
  assert.match(hunkBlock, /border-bottom:\s*1px solid var\(--corum-brand-border-30\)/)
  // 块头 h26 `$glass-2`、行 h22、增删底色与稿面 hex 一致。
  const barBlock = cssFile.match(/\.reviewHunkBar\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(barBlock, /height:\s*26px/)
  assert.match(barBlock, /background:\s*var\(--corum-glass-2\)/)
  const lineBlock = cssFile.match(/\.reviewHunkLine\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(lineBlock, /height:\s*22px/)
  assert.match(cssFile, /\.reviewHunkLineAdd\s*\{[^}]*background:\s*#5FD3A61A/)
  assert.match(cssFile, /\.reviewHunkLineDel\s*\{[^}]*background:\s*#FF7B6E1A/)
  // 块头两个纯文本按钮：拒绝 ⌥N（$state-error）/ 接受 ⌥Y（$state-success 600）。
  assert.match(zoneTs, /reject\.textContent = '拒绝 ⌥N'/)
  assert.match(zoneTs, /accept\.textContent = '接受 ⌥Y'/)
  assert.match(cssFile, /\.reviewHunkReject\s*\{[^}]*color:\s*var\(--dsw-alias-state-error-primary\)/)
  assert.match(cssFile, /\.reviewHunkAccept\s*\{[^}]*font-weight:\s*600[^}]*color:\s*var\(--dsw-alias-state-success-primary\)/)
})

test('S22 守卫 7：外部冲突横幅并存 → 冲突横幅置顶 + 禁用一键拒绝（含 ⌥N）', () => {
  // 审查横幅渲染在 external-conflict 横幅之后（后者置顶）。
  const extIdx = colTsx.indexOf('bannerId="external-conflict"')
  const revIdx = colTsx.indexOf('data-review-banner=""')
  assert.ok(extIdx > -1 && revIdx > extIdx, '冲突横幅必须在审查横幅之前（置顶）')
  assert.match(colTsx, /disabled=\{reviewRejectDisabled\}/)
  assert.match(colTsx, /reviewConflictBannerActive/)
  // 快捷键：冲突横幅活跃时 ⌥N 不触发。
  assert.match(reviewSlice(), /if \(isReject && reviewConflictBannerActive\) return/)
  // 逐块拒绝按钮同样禁用（reviewRejectDisabled 透传给 MonacoEditor → zone）。
  assert.match(colTsx, /reviewRejectDisabled,\s*\}/)
  assert.match(zoneTs, /if \(actions\.rejectDisabled === true\) \{\s*reject\.disabled = true/)
})

test('S22 守卫 8：横幅视觉规格（h40 / $accent-tint / bottom 1px $brand-border-30 / pad[0,12] / gap 8）+ 文案', () => {
  const bannerBlock = cssFile.match(/\.reviewBanner\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.notEqual(bannerBlock, '', '缺少 .reviewBanner 规则')
  assert.match(bannerBlock, /height:\s*40px/)
  assert.match(bannerBlock, /background:\s*var\(--corum-accent-tint\)/)
  assert.match(bannerBlock, /border-bottom:\s*1px solid var\(--corum-brand-border-30\)/)
  assert.match(bannerBlock, /padding:\s*0 12px/)
  assert.match(bannerBlock, /gap:\s*8px/)
  assert.doesNotMatch(bannerBlock, /position:\s*(absolute|fixed)/)
  assert.doesNotMatch(bannerBlock, /border-radius:\s*[1-9]/)
  // 文案精确字符：减号 U+2212。
  const diffMod = readFileSync(repoFile('src/client/editor/review-inline-diff.ts'), 'utf8')
  assert.match(diffMod, /`\$\{pendingHunks\} 处待审查 · \+\\?\$\{added\} −\\?\$\{removed\}`|return `\$\{pendingHunks\} 处待审查 · \+\$\{added\} −\$\{removed\}`/)
  assert.match(colTsx, /Agent 已修改 \{tab\?\.title \?\? ''\}/)
  assert.match(colTsx, /^\s*拒绝全部$/m)
  assert.match(colTsx, /^\s*接受全部$/m)
})
