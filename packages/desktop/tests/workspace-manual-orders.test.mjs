// 工作区手动排序持久化守卫（与 appearance-prefs 同一套模式）。
//
// 1. **落点**：`desktop-settings.json`（主进程），不用 localStorage（同 origin 隔离问题）。
// 2. **守卫**：`isOwnShellFrame`，与外观偏好同口径。
// 3. **往返**：写一个工作区的顺序不覆盖其它工作区；坏数据回落空对象不抛错。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as desktopSettings from '../lib/types/electron/startup-settings.js'

const ipcSource = readFileSync(new URL('../src/electron/ipc.ts', import.meta.url), 'utf8')
const preloadSource = readFileSync(new URL('../src/electron/preload.ts', import.meta.url), 'utf8')

test('规范化：只保留 string→string[]，坏数据回落空对象', () => {
  assert.deepEqual(desktopSettings.normalizeWorkspaceManualOrders(undefined), {})
  assert.deepEqual(desktopSettings.normalizeWorkspaceManualOrders(null), {})
  assert.deepEqual(desktopSettings.normalizeWorkspaceManualOrders('not object'), {})
  assert.deepEqual(desktopSettings.normalizeWorkspaceManualOrders([]), {})
  assert.deepEqual(
    desktopSettings.normalizeWorkspaceManualOrders({ w1: ['a', 'b'], w2: 'bad', w3: [1, 2, 'c'] }),
    { w1: ['a', 'b'], w3: ['c'] },
  )
})

test('写读往返：落盘到 desktop-settings.json，且与文件里其它键共存', () => {
  const home = mkdtempSync(join(tmpdir(), 'corum-ws-orders-'))
  try {
    writeFileSync(join(home, 'desktop-settings.json'), JSON.stringify({ startupAnimationEnabled: false }))
    desktopSettings.writeWorkspaceManualOrder('w1', ['s1', 's2', 's3'], home)
    const onDisk = JSON.parse(readFileSync(join(home, 'desktop-settings.json'), 'utf8'))
    assert.deepEqual(onDisk.workspaceManualOrders, { w1: ['s1', 's2', 's3'] })
    assert.equal(onDisk.startupAnimationEnabled, false, '写排序不得覆盖同一文件里的其它键')
    assert.deepEqual(desktopSettings.readWorkspaceManualOrders(home), { w1: ['s1', 's2', 's3'] })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('写单个工作区不覆盖其它工作区的顺序', () => {
  const home = mkdtempSync(join(tmpdir(), 'corum-ws-orders-'))
  try {
    desktopSettings.writeWorkspaceManualOrder('w1', ['a', 'b'], home)
    desktopSettings.writeWorkspaceManualOrder('w2', ['c', 'd'], home)
    assert.deepEqual(desktopSettings.readWorkspaceManualOrders(home), {
      w1: ['a', 'b'],
      w2: ['c', 'd'],
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('文件缺失或损坏时读回空对象（不抛错）', () => {
  const home = mkdtempSync(join(tmpdir(), 'corum-ws-orders-'))
  try {
    assert.deepEqual(desktopSettings.readWorkspaceManualOrders(home), {})
    writeFileSync(join(home, 'desktop-settings.json'), '{ not json')
    assert.deepEqual(desktopSettings.readWorkspaceManualOrders(home), {})
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('两个 IPC handler 走 isOwnShellFrame 守卫', () => {
  const at = (channel) => ipcSource.indexOf(`ipcMain.handle('${channel}'`)
  const getStart = at('corum:workspace-orders-get')
  const setStart = at('corum:workspace-order-set')
  assert.ok(getStart > 0 && setStart > getStart, '未找到工作区排序的两个 handler 注册点')
  const nextHandler = ipcSource.indexOf('ipcMain.handle(', setStart + 1)
  const getBlock = ipcSource.slice(getStart, setStart)
  const setBlock = ipcSource.slice(setStart, nextHandler === -1 ? undefined : nextHandler)
  for (const [name, block] of Object.entries({ get: getBlock, set: setBlock })) {
    assert.ok(block.includes('isOwnShellFrame(event)'), `corum:workspace-order-${name} 未走 isOwnShellFrame`)
  }
})

test('set handler 校验参数类型', () => {
  const at = (channel) => ipcSource.indexOf(`ipcMain.handle('${channel}'`)
  const setStart = at('corum:workspace-order-set')
  const nextHandler = ipcSource.indexOf('ipcMain.handle(', setStart + 1)
  const setBlock = ipcSource.slice(setStart, nextHandler === -1 ? undefined : nextHandler)
  assert.ok(setBlock.includes("typeof workspaceId !== 'string'"), 'set handler 未校验 workspaceId 类型')
  assert.ok(setBlock.includes('!Array.isArray(order)'), 'set handler 未校验 order 是数组')
})

test('preload 暴露了工作区排序的桥方法并绑定到对应 channel', () => {
  assert.match(preloadSource, /getWorkspaceManualOrders:/)
  assert.match(preloadSource, /setWorkspaceManualOrder:/)
  assert.match(preloadSource, /ipcRenderer\.invoke\('corum:workspace-orders-get'\)/)
  assert.match(preloadSource, /ipcRenderer\.invoke\('corum:workspace-order-set',\s*workspaceId,\s*order\)/)
})

/* ── 工作区列表的排序与置顶（workspaceListPrefs，2026-12-24 用户要求）────── */

test('workspaceListPrefs 规范化：坏数据逐项回落默认', () => {
  assert.deepEqual(desktopSettings.normalizeWorkspaceListPrefs(undefined), {
    sortMode: 'recency', manualOrder: [], pinned: [], pinnedSessions: [],
  })
  assert.deepEqual(desktopSettings.normalizeWorkspaceListPrefs({ sortMode: 'nope' }), {
    sortMode: 'recency', manualOrder: [], pinned: [], pinnedSessions: [],
  })
  assert.deepEqual(
    desktopSettings.normalizeWorkspaceListPrefs({
      sortMode: 'manual',
      manualOrder: ['w1', 2, 'w1', 'w2'],
      pinned: ['p1', null, 'p1'],
      pinnedSessions: ['s2', '', 's2', 7, 's1'],
    }),
    { sortMode: 'manual', manualOrder: ['w1', 'w2'], pinned: ['p1'], pinnedSessions: ['s2', 's1'] },
  )
  // 任务列表置顶会话：缺失 / 非数组一律回落空数组（旧配置兼容）
  assert.deepEqual(desktopSettings.normalizeWorkspaceListPrefs({ pinnedSessions: 'bad' }).pinnedSessions, [])
})

test('workspaceListPrefs 写读往返：与文件里其它键共存，且与 workspaceManualOrders 分开', () => {
  const home = mkdtempSync(join(tmpdir(), 'corum-ws-list-prefs-'))
  try {
    writeFileSync(join(home, 'desktop-settings.json'), JSON.stringify({ startupAnimationEnabled: false }))
    desktopSettings.writeWorkspaceManualOrder('w1', ['s1'], home)
    desktopSettings.writeWorkspaceListPrefs({ sortMode: 'manual', manualOrder: ['w2', 'w1'], pinned: ['w1'], pinnedSessions: ['s2', 's1'] }, home)
    const onDisk = JSON.parse(readFileSync(join(home, 'desktop-settings.json'), 'utf8'))
    assert.deepEqual(onDisk.workspaceListPrefs, {
      sortMode: 'manual', manualOrder: ['w2', 'w1'], pinned: ['w1'], pinnedSessions: ['s2', 's1'],
    })
    assert.deepEqual(onDisk.workspaceManualOrders, { w1: ['s1'] }, '两块偏好不得互相覆盖')
    assert.equal(onDisk.startupAnimationEnabled, false)
    assert.deepEqual(desktopSettings.readWorkspaceListPrefs(home), {
      sortMode: 'manual', manualOrder: ['w2', 'w1'], pinned: ['w1'], pinnedSessions: ['s2', 's1'],
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('workspaceListPrefs 部分写入保留当前值', () => {
  const home = mkdtempSync(join(tmpdir(), 'corum-ws-list-prefs-'))
  try {
    desktopSettings.writeWorkspaceListPrefs({ pinned: ['w1', 'w2'] }, home)
    desktopSettings.writeWorkspaceListPrefs({ manualOrder: ['w2', 'w1'] }, home)
    assert.deepEqual(desktopSettings.readWorkspaceListPrefs(home), {
      sortMode: 'recency', manualOrder: ['w2', 'w1'], pinned: ['w1', 'w2'], pinnedSessions: [],
    })
    // 写任务列表置顶会话不丢其它字段
    desktopSettings.writeWorkspaceListPrefs({ pinnedSessions: ['s2', 's1'] }, home)
    assert.deepEqual(desktopSettings.readWorkspaceListPrefs(home), {
      sortMode: 'recency', manualOrder: ['w2', 'w1'], pinned: ['w1', 'w2'], pinnedSessions: ['s2', 's1'],
    })
    // 取消全部置顶 → 空数组也落盘
    desktopSettings.writeWorkspaceListPrefs({ pinnedSessions: [] }, home)
    assert.deepEqual(desktopSettings.readWorkspaceListPrefs(home).pinnedSessions, [])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('workspaceListPrefs 两个 IPC handler 走 isOwnShellFrame 守卫 + preload 暴露', () => {
  const at = (channel) => ipcSource.indexOf(`ipcMain.handle('${channel}'`)
  const getStart = at('corum:workspace-list-prefs-get')
  const setStart = at('corum:workspace-list-prefs-set')
  assert.ok(getStart > 0 && setStart > getStart, '未找到 workspace-list-prefs 的两个 handler')
  const nextHandler = ipcSource.indexOf('ipcMain.handle(', setStart + 1)
  const getBlock = ipcSource.slice(getStart, setStart)
  const setBlock = ipcSource.slice(setStart, nextHandler === -1 ? undefined : nextHandler)
  for (const [name, block] of Object.entries({ get: getBlock, set: setBlock })) {
    assert.ok(block.includes('isOwnShellFrame(event)'), `corum:workspace-list-prefs-${name} 未走 isOwnShellFrame`)
  }
  assert.match(preloadSource, /getWorkspaceListPrefs:/)
  assert.match(preloadSource, /setWorkspaceListPrefs:/)
  assert.match(preloadSource, /ipcRenderer\.invoke\('corum:workspace-list-prefs-get'\)/)
  assert.match(preloadSource, /ipcRenderer\.invoke\('corum:workspace-list-prefs-set',\s*prefs\)/)
})
