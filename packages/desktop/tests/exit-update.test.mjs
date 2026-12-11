import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  ATTEMPT_FILENAME, attemptMarkerPath, clearAttemptMarker, judgeAttemptOutcome,
  planExitInstall, readAttemptMarker, writeAttemptMarker,
} from '../src/electron/exit-update.ts'

/**
 * Windows「退出时安装」的判定与结果观测测试。
 *
 * 这组断言保护两条边界：
 *   ① **不该装的绝不装**（`planExitInstall` 复用 `judgePendingUpdate` 的保守判定）；
 *   ② **装失败必须被看见**（`judgeAttemptOutcome` 靠「版本是否前进」判定 ——
 *      安装器是 detached + `stdio: 'ignore'`，主进程拿不到它的退出码）。
 *
 * ② 尤其重要：判据写错的话，要么把成功误报成失败（用户白紧张），要么把失败
 * 静默吞掉（= 「点了更新、什么都没发生」，正是这次要消灭的体验）。
 */

async function withDir(run) {
  const dir = await mkdtemp(join(tmpdir(), 'corum-exit-update-'))
  try { await run(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}

const stateFile = (version, filename, size) => JSON.stringify({ version, filename, size })

// ── 标记读写 ────────────────────────────────────────────────────────────────

test('没有标记 ⇒ readAttemptMarker 返回 null（不编造一次尝试）', () => withDir(async (dir) => {
  assert.equal(readAttemptMarker(dir), null)
}))

test('写入后能读回，字段原样（version + at）', () => withDir(async (dir) => {
  assert.equal(writeAttemptMarker(dir, '0.8.5', 1700000000000), true)
  const marker = readAttemptMarker(dir)
  assert.deepEqual(marker, { version: '0.8.5', at: 1700000000000 })
}))

test('标记文件名固定在 updates 目录内（与 update-state.json 同目录）', () => {
  assert.equal(ATTEMPT_FILENAME, 'update-attempt.json')
  assert.equal(attemptMarkerPath('/a/b'), join('/a/b', 'update-attempt.json'))
})

test('标记损坏 ⇒ null（不当成「有尝试」）', () => withDir(async (dir) => {
  await writeFile(join(dir, ATTEMPT_FILENAME), '{not json')
  assert.equal(readAttemptMarker(dir), null)
}))

test('标记缺字段 / 字段类型错 ⇒ null（不猜）', () => withDir(async (dir) => {
  await writeFile(join(dir, ATTEMPT_FILENAME), JSON.stringify({ version: '0.8.5' }))
  assert.equal(readAttemptMarker(dir), null)
  await writeFile(join(dir, ATTEMPT_FILENAME), JSON.stringify({ version: 5, at: 1 }))
  assert.equal(readAttemptMarker(dir), null)
  await writeFile(join(dir, ATTEMPT_FILENAME), JSON.stringify({ version: '', at: 1 }))
  assert.equal(readAttemptMarker(dir), null)
  await writeFile(join(dir, ATTEMPT_FILENAME), JSON.stringify({ version: '0.8.5', at: Number.NaN }))
  assert.equal(readAttemptMarker(dir), null)
}))

test('clearAttemptMarker：删掉后不再判定；本来不存在也算成功（幂等）', () => withDir(async (dir) => {
  assert.equal(clearAttemptMarker(dir), true)
  writeAttemptMarker(dir, '0.8.5', 1)
  assert.equal(clearAttemptMarker(dir), true)
  assert.equal(readAttemptMarker(dir), null)
  assert.equal(clearAttemptMarker(dir), true)
}))

// ── 结果判定（核心）────────────────────────────────────────────────────────

test('★ 装成功：当前版本已前进到标记版本 ⇒ applied（不误报失败）', () => {
  const v = judgeAttemptOutcome({ version: '0.8.5', at: 1 }, '0.8.5')
  assert.deepEqual(v, { kind: 'applied', version: '0.8.5' })
})

test('★ 装成功：当前版本比标记还新（连跳两版）⇒ applied', () => {
  const v = judgeAttemptOutcome({ version: '0.8.5', at: 1 }, '0.8.6')
  assert.deepEqual(v, { kind: 'applied', version: '0.8.5' })
})

test('★ 装失败：当前版本仍低于标记版本 ⇒ failed（必须让用户看见）', () => {
  const v = judgeAttemptOutcome({ version: '0.8.5', at: 1 }, '0.8.4')
  assert.deepEqual(v, { kind: 'failed', version: '0.8.5' })
})

test('没有标记 ⇒ none（用户还没退出过，不该报错）', () => {
  assert.deepEqual(judgeAttemptOutcome(null, '0.8.4'), { kind: 'none' })
})

test('版本号不可解析 ⇒ none（不猜；既不谎报成功也不谎报失败）', () => {
  assert.deepEqual(judgeAttemptOutcome({ version: 'garbage', at: 1 }, '0.8.5'), { kind: 'none' })
  assert.deepEqual(judgeAttemptOutcome({ version: '0.8.5', at: 1 }, 'unknown'), { kind: 'none' })
  assert.deepEqual(judgeAttemptOutcome({ version: '', at: 1 }, '0.8.5'), { kind: 'none' })
})

test('版本号是数字比较而非字符串（0.9.0 < 0.10.0 不能判成 failed）', () => {
  // 当前 0.10.0、标记 0.9.0 ⇒ 已前进 ⇒ applied（字符串比较会判反）。
  assert.deepEqual(judgeAttemptOutcome({ version: '0.9.0', at: 1 }, '0.10.0'), { kind: 'applied', version: '0.9.0' })
  // 当前 0.9.0、标记 0.10.0 ⇒ 落后 ⇒ failed。
  assert.deepEqual(judgeAttemptOutcome({ version: '0.10.0', at: 1 }, '0.9.0'), { kind: 'failed', version: '0.10.0' })
})

test('预发布段不参与判定（只比 X.Y.Z，避免 rc 版本互相误判）', () => {
  assert.deepEqual(judgeAttemptOutcome({ version: '0.8.5', at: 1 }, '0.8.5-rc.1'), { kind: 'applied', version: '0.8.5' })
})

// ── 退出时是否该装（复用 judgePendingUpdate 的保守判定）──────────────────

test('全部条件满足 ⇒ ready（退出时该装）', () => withDir(async (dir) => {
  const name = 'Corum-0.8.5-win-x64.exe'
  const payload = 'x'.repeat(100)
  await writeFile(join(dir, name), payload)
  await writeFile(join(dir, 'update-state.json'), stateFile('0.8.5', name, 100))
  const v = planExitInstall(dir, '0.8.4')
  assert.equal(v.kind, 'ready')
  assert.equal(v.version, '0.8.5')
  assert.equal(v.path, join(dir, name))
}))

test('没有 update-state.json ⇒ none（不该装）', () => withDir(async (dir) => {
  assert.equal(planExitInstall(dir, '0.8.4').kind, 'none')
}))

test('记录版本不比当前新 ⇒ none（已装过，不重复装）', () => withDir(async (dir) => {
  const name = 'Corum-0.8.4-win-x64.exe'
  await writeFile(join(dir, name), 'payload')
  await writeFile(join(dir, 'update-state.json'), stateFile('0.8.4', name, 7))
  assert.equal(planExitInstall(dir, '0.8.4').kind, 'none')
}))

test('下载文件缺失 ⇒ invalid（不该装）', () => withDir(async (dir) => {
  await writeFile(join(dir, 'update-state.json'), stateFile('0.8.5', 'Corum-0.8.5-win-x64.exe', 7))
  assert.equal(planExitInstall(dir, '0.8.4').kind, 'invalid')
}))

test('大小与记录不一致（半包）⇒ invalid（不该装）', () => withDir(async (dir) => {
  const name = 'Corum-0.8.5-win-x64.exe'
  await writeFile(join(dir, name), 'short')
  await writeFile(join(dir, 'update-state.json'), stateFile('0.8.5', name, 999))
  const v = planExitInstall(dir, '0.8.4')
  assert.equal(v.kind, 'invalid')
  assert.match(v.reason, /size mismatch/)
}))

// ── 端到端时序（模拟「退出时装 → 下次启动判定」的真实剧本）────────────────

test('剧本①：退出时拉起安装器且装成功 ⇒ 下次启动判 applied', () => withDir(async (dir) => {
  const name = 'Corum-0.8.5-win-x64.exe'
  await writeFile(join(dir, name), 'x'.repeat(100))
  await writeFile(join(dir, 'update-state.json'), stateFile('0.8.5', name, 100))
  // 退出时：判定 ready → spawn → 写标记。
  const verdict = planExitInstall(dir, '0.8.4')
  assert.equal(verdict.kind, 'ready')
  writeAttemptMarker(dir, verdict.version, 1700000000000)
  // 安装器把版本换掉了（模拟：app.asar 换成 0.8.5），下次启动读到的当前版本 = 0.8.5。
  const outcome = judgeAttemptOutcome(readAttemptMarker(dir), '0.8.5')
  assert.equal(outcome.kind, 'applied')
  clearAttemptMarker(dir)
  assert.equal(readAttemptMarker(dir), null)
}))

test('剧本②：退出时拉起安装器但装失败 ⇒ 下次启动判 failed，且标记被清（只提示一次）', () => withDir(async (dir) => {
  const name = 'Corum-0.8.5-win-x64.exe'
  await writeFile(join(dir, name), 'x'.repeat(100))
  await writeFile(join(dir, 'update-state.json'), stateFile('0.8.5', name, 100))
  const verdict = planExitInstall(dir, '0.8.4')
  writeAttemptMarker(dir, verdict.version, 1700000000000)
  // 安装器失败：版本没变，仍是 0.8.4。
  const outcome = judgeAttemptOutcome(readAttemptMarker(dir), '0.8.4')
  assert.equal(outcome.kind, 'failed')
  assert.equal(outcome.version, '0.8.5')
  // 判定后清标记：再启动一次不再重复提示（用户已经看到了）。
  clearAttemptMarker(dir)
  assert.deepEqual(judgeAttemptOutcome(readAttemptMarker(dir), '0.8.4'), { kind: 'none' })
}))

test('剧本③：用户还没退出过（有 update-state 无标记）⇒ 不报错、也不装', () => withDir(async (dir) => {
  const name = 'Corum-0.8.5-win-x64.exe'
  await writeFile(join(dir, name), 'x'.repeat(100))
  await writeFile(join(dir, 'update-state.json'), stateFile('0.8.5', name, 100))
  // 没写过标记 ⇒ none，不谎报失败。
  assert.deepEqual(judgeAttemptOutcome(readAttemptMarker(dir), '0.8.4'), { kind: 'none' })
  // 但退出时仍然该装。
  assert.equal(planExitInstall(dir, '0.8.4').kind, 'ready')
}))
