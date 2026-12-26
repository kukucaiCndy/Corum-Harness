// 外观本地偏好（界面字体 / 界面字号 / 界面密度）必须**落 home**，
// 且 IPC 守卫必须接受本壳所有窗口（主窗 + 浮窗）。
//
// 为什么单独钉这两条：
// 1. **落点**：host 的 webserver 绑临时端口（`cordis.patch.yml` 的 `port: 0`），
//    同源判定含端口 ⇒ 每次 host 重启都是全新 origin，渲染层 `localStorage` 天然为空。
//    2026-12-21 在 Windows 真机实测：端口 55971 写的 `corum.appearance.*`，重启后端口
//    64244 三个键读回全 null（同一机制 mac 上早已在 docs/LESSONS.md §10.31 记过）。
//    所以真源必须是 `desktop-settings.json`（主进程），渲染层只是缓存。
// 2. **守卫**：与编辑器显示偏好同口径 —— 只比主窗 webContents 会让浮窗里的读写被拒
//    （每改一次打一条 console.error 且不落盘）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as desktopSettings from '../lib/types/electron/startup-settings.js'

const ipcSource = readFileSync(new URL('../src/electron/ipc.ts', import.meta.url), 'utf8')
const preloadSource = readFileSync(new URL('../src/electron/preload.ts', import.meta.url), 'utf8')

test('缺省偏好：字号 14 / 密度 standard / 字族 default', () => {
  const prefs = desktopSettings.normalizeAppearancePrefs(undefined)
  assert.deepEqual(prefs, { fontPx: 14, density: 'standard', fontFamily: 'default' })
})

test('越界与非法值逐项回落默认，合法值原样保留', () => {
  assert.deepEqual(
    desktopSettings.normalizeAppearancePrefs({ fontPx: 4, density: 'huge', fontFamily: 'comic' }),
    { fontPx: 14, density: 'standard', fontFamily: 'default' },
  )
  assert.deepEqual(
    desktopSettings.normalizeAppearancePrefs({ fontPx: 17, density: 'relaxed', fontFamily: 'yahei' }),
    { fontPx: 17, density: 'relaxed', fontFamily: 'yahei' },
  )
  // 字号取整（浮点输入不落进磁盘）
  assert.equal(desktopSettings.normalizeAppearancePrefs({ fontPx: 15.6 }).fontPx, 16)
})

test('写读往返：落盘到 desktop-settings.json，且与文件里其它键共存', () => {
  const home = mkdtempSync(join(tmpdir(), 'corum-appearance-'))
  try {
    writeFileSync(join(home, 'desktop-settings.json'), JSON.stringify({ startupAnimationEnabled: false }))
    desktopSettings.writeAppearancePrefs({ fontPx: 16, density: 'compact', fontFamily: 'pingfang' }, home)
    const onDisk = JSON.parse(readFileSync(join(home, 'desktop-settings.json'), 'utf8'))
    assert.deepEqual(onDisk.appearancePrefs, { fontPx: 16, density: 'compact', fontFamily: 'pingfang' })
    assert.equal(onDisk.startupAnimationEnabled, false, '写偏好不得覆盖同一文件里的其它键')
    assert.deepEqual(desktopSettings.readAppearancePrefs(home), { fontPx: 16, density: 'compact', fontFamily: 'pingfang' })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('部分字段写入保留当前值（不把没给的字段打回默认）', () => {
  const home = mkdtempSync(join(tmpdir(), 'corum-appearance-'))
  try {
    desktopSettings.writeAppearancePrefs({ fontPx: 17 }, home)
    desktopSettings.writeAppearancePrefs({ density: 'relaxed' }, home)
    assert.deepEqual(desktopSettings.readAppearancePrefs(home), { fontPx: 17, density: 'relaxed', fontFamily: 'default' })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('文件缺失或损坏时读回默认值（不抛错）', () => {
  const home = mkdtempSync(join(tmpdir(), 'corum-appearance-'))
  try {
    assert.deepEqual(desktopSettings.readAppearancePrefs(home), { fontPx: 14, density: 'standard', fontFamily: 'default' })
    writeFileSync(join(home, 'desktop-settings.json'), '{ not json')
    assert.deepEqual(desktopSettings.readAppearancePrefs(home), { fontPx: 14, density: 'standard', fontFamily: 'default' })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('两个 IPC handler 走 isOwnShellFrame 守卫', () => {
  const at = (channel) => ipcSource.indexOf(`ipcMain.handle('${channel}'`)
  const getStart = at('corum:appearance-get')
  const setStart = at('corum:appearance-set')
  assert.ok(getStart > 0 && setStart > getStart, '未找到外观偏好的两个 handler 注册点')
  const nextHandler = ipcSource.indexOf('ipcMain.handle(', setStart + 1)
  const getBlock = ipcSource.slice(getStart, setStart)
  const setBlock = ipcSource.slice(setStart, nextHandler === -1 ? undefined : nextHandler)
  for (const [name, block] of Object.entries({ get: getBlock, set: setBlock })) {
    assert.ok(block.includes('isOwnShellFrame(event)'), `corum:appearance-${name} 未走 isOwnShellFrame`)
    assert.ok(!block.includes('getWindow()?.webContents.id'), `corum:appearance-${name} 仍与主窗直比（浮窗会被误拒）`)
  }
})

test('preload 暴露了外观偏好的桥方法并绑定到对应 channel', () => {
  assert.match(preloadSource, /getAppearancePrefs:/)
  assert.match(preloadSource, /setAppearancePrefs:/)
  assert.match(preloadSource, /ipcRenderer\.invoke\('corum:appearance-get'\)/)
  assert.match(preloadSource, /ipcRenderer\.invoke\('corum:appearance-set',\s*prefs\)/)
})
