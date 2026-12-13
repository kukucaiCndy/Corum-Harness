import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  LAST_SESSION_FILENAME, lastSessionPath, readLastSession, writeLastSession,
} from '../src/electron/last-session.ts'

/**
 * 「上次选中的会话」主进程侧存取的测试（#258）。
 *
 * 保护三条边界：
 *   ① **绝不猜**：文件缺失 / 损坏 / 字段非法一律返回 `null` —— 猜错会让渲染层
 *      去 `retain` 一个不存在的会话；
 *   ② **原子替换**：写临时文件再 rename，中途失败不留半个 JSON、不破坏已有记录；
 *   ③ **清选择 = 删文件**：不写 `{"sessionId":""}`（那会让「有没有记录」的语义变模糊）。
 *
 * 为什么落 home 而不是渲染层：webserver 绑临时端口（`port: 0`），同源判定含端口
 * ⇒ 每次 host 重启都是全新 origin，`localStorage` 天然为空（2026-12-11 实测）。
 */

async function withDir(run) {
  const dir = await mkdtemp(join(tmpdir(), 'corum-last-session-'))
  try { await run(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}

test('没有文件 ⇒ null（不编造记录）', () => withDir(async (dir) => {
  assert.equal(readLastSession(dir), null)
}))

test('写入后能读回，字段原样', () => withDir(async (dir) => {
  assert.equal(writeLastSession(dir, 'session-a', 1700000000000), true)
  assert.deepEqual(readLastSession(dir), { sessionId: 'session-a', at: 1700000000000 })
}))

test('文件名固定在 home 根（与 desktop-settings.json 同目录）', () => {
  assert.equal(LAST_SESSION_FILENAME, 'last-session.json')
  assert.equal(lastSessionPath('/a/b'), join('/a/b', 'last-session.json'))
})

test('★ 覆盖写：第二次写入替换第一次，不追加', () => withDir(async (dir) => {
  writeLastSession(dir, 'session-a', 1)
  writeLastSession(dir, 'session-b', 2)
  assert.deepEqual(readLastSession(dir), { sessionId: 'session-b', at: 2 })
}))

test('★ 清选择（空串）= 删文件，不是写空记录', () => withDir(async (dir) => {
  writeLastSession(dir, 'session-a', 1)
  assert.equal(writeLastSession(dir, ''), true)
  assert.equal(readLastSession(dir), null)
  // 文件本身也不该留着（语义清晰 + 不留垃圾）
  await assert.rejects(readFile(lastSessionPath(dir), 'utf8'))
}))

test('清选择时文件本来就不存在 ⇒ 仍算成功（幂等）', () => withDir(async (dir) => {
  assert.equal(writeLastSession(dir, ''), true)
  assert.equal(writeLastSession(dir, ''), true)
  assert.equal(readLastSession(dir), null)
}))

test('★ 记录损坏 ⇒ null（不猜，绝不让渲染层 retain 不存在的会话）', () => withDir(async (dir) => {
  await writeFile(lastSessionPath(dir), '{not json')
  assert.equal(readLastSession(dir), null)
}))

test('字段缺失 / 类型错 ⇒ null', () => withDir(async (dir) => {
  const cases = [
    { at: 1 },
    { sessionId: 5, at: 1 },
    { sessionId: '', at: 1 },
    { sessionId: 'a' },
    { sessionId: 'a', at: 'now' },
    { sessionId: 'a', at: Number.NaN },
    { sessionId: 'a', at: Number.POSITIVE_INFINITY },
    null,
    [],
    'string',
    42,
  ]
  for (const value of cases) {
    await writeFile(lastSessionPath(dir), JSON.stringify(value))
    assert.equal(readLastSession(dir), null, `应拒绝: ${JSON.stringify(value)}`)
  }
}))

test('写入失败不抛（记不住不该挡住用户切会话）', () => withDir(async (dir) => {
  // home 指向一个**文件**而非目录 ⇒ mkdirSync / writeFileSync 必然失败。
  const notADir = join(dir, 'iam-a-file')
  await writeFile(notADir, 'x')
  assert.equal(writeLastSession(notADir, 'session-a'), false)
  assert.equal(readLastSession(notADir), null)
}))

test('不残留 .tmp（原子替换完成）', () => withDir(async (dir) => {
  writeLastSession(dir, 'session-a', 1)
  await assert.rejects(readFile(`${lastSessionPath(dir)}.tmp`, 'utf8'))
}))

test('home 目录不存在时自动创建', () => withDir(async (dir) => {
  const nested = join(dir, 'a', 'b', 'c')
  assert.equal(writeLastSession(nested, 'session-a', 1), true)
  assert.deepEqual(readLastSession(nested), { sessionId: 'session-a', at: 1 })
}))

test('剧本：切会话 → 记下 → host 重启（整页重载）→ 读回同一个会话', () => withDir(async (dir) => {
  // 用户在 session-b 上工作
  writeLastSession(dir, 'session-b', 100)
  // host 崩溃 → 外壳重启 → 整页重载：渲染层的选择已归零，靠这条记录恢复
  const record = readLastSession(dir)
  assert.deepEqual(record, { sessionId: 'session-b', at: 100 })
  // 用户关掉会话（清选择）→ 下次启动不该被拉回去
  writeLastSession(dir, '')
  assert.equal(readLastSession(dir), null)
}))
