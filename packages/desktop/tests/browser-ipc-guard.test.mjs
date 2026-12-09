// 内置浏览器八条 IPC（七个动作 + 只读状态查询）的 **sender 校验**必须与编辑器偏好同档
//（isOwnShellFrame：本进程自己创建的窗口 + 主 frame），不得退化成「比一下 sender.id」或无校验。
//
// 为什么单独钉这条：内置浏览器视图能导航到任意 http/https 页面、且在 CDP 端口上是一个
// 可被脚本驱动的 page target —— 任何冒名 sender 能调这组 IPC 就等于能替用户开浏览器。
// 判据用源码级断言（照 `editor-display-ipc-guard.test.mjs` 的既有形态）：Electron 的
// IpcMainInvokeEvent 在 node --test 下没法真造，故钉「handler 里那句校验还在」。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../src/electron/ipc.ts', import.meta.url), 'utf8')

const CHANNELS = [
  'corum:browser-open',
  'corum:browser-navigate',
  'corum:browser-back',
  'corum:browser-forward',
  'corum:browser-reload',
  'corum:browser-set-bounds',
  'corum:browser-close',
  // 只读状态查询（2026-12）：与七个动作**同一档**校验 —— 它同样能暴露「用户此刻在看
  // 哪个 URL / 哪个 CDP target」，放宽它等于放宽整组。
  'corum:browser-state',
]

/** 取某个 channel 的 handler 源码块（到下一个 ipcMain.handle/on 为界）。 */
function handlerBlock(channel) {
  const at = source.indexOf(`ipcMain.handle('${channel}'`)
  assert.ok(at > 0, `未找到 ${channel} 的注册点`)
  const next = source.indexOf('ipcMain.handle(', at + 1)
  const nextOn = source.indexOf('ipcMain.on(', at + 1)
  const ends = [next, nextOn].filter(i => i > 0)
  return source.slice(at, ends.length > 0 ? Math.min(...ends) : source.length)
}

test('八条内置浏览器通道全部注册', () => {
  for (const channel of CHANNELS) {
    assert.ok(source.includes(`ipcMain.handle('${channel}'`), `缺 ${channel}`)
  }
})

test('八条通道都经 browserCall，而 browserCall 走 isOwnShellFrame', () => {
  for (const channel of CHANNELS) {
    assert.match(handlerBlock(channel), /browserCall\(event/, `${channel} 未走 browserCall`)
  }
  const helper = source.slice(source.indexOf('const browserCall'), source.indexOf("ipcMain.handle('corum:browser-open'"))
  assert.ok(helper.includes('isOwnShellFrame(event)'), 'browserCall 未做 isOwnShellFrame 校验')
  // 不得出现无校验写法：既不与主窗 webContents.id 直比，也不用 sender.id 放行。
  assert.ok(!helper.includes('webContents.id'), 'browserCall 不得与 webContents.id 直比')
})

test('控制器缺席时如实返回 ok:false（不抛到渲染层、不假装成功）', () => {
  const helper = source.slice(source.indexOf('const builtinBrowser'), source.indexOf('const browserCall'))
  assert.match(helper, /getBuiltinBrowser\?\.\(\) \?\? null/)
  assert.match(helper, /throw new Error\('内置浏览器不可用'\)/)
  const call = source.slice(source.indexOf('const browserCall'), source.indexOf("ipcMain.handle('corum:browser-open'"))
  assert.match(call, /return \{ ok: false, error:/)
})

test('preload 只暴露这八个方法（不多不少）', () => {
  const preload = readFileSync(new URL('../src/electron/preload.ts', import.meta.url), 'utf8')
  // open/navigate/set-bounds 带第二参（不是裸 invoke），故用「通道名出现」统计。
  const exposed = [...preload.matchAll(/ipcRenderer\.invoke\('(corum:browser-[a-z-]+)'/g)].map(m => m[1]).sort()
  assert.deepEqual(exposed, [...CHANNELS].sort())
  // 桥的类型声明与实现一一对应：漏声明会让渲染层 TS 看不见、漏实现会 invoke 一个不存在的通道。
  for (const name of [
    'openBuiltinBrowser', 'navigateBuiltinBrowser', 'builtinBrowserBack',
    'builtinBrowserForward', 'builtinBrowserReload', 'setBuiltinBrowserBounds', 'closeBuiltinBrowser',
    'builtinBrowserState',
  ]) {
    assert.ok(preload.includes(`${name}:`), `preload 缺 ${name}`)
  }
})

test('状态查询是只读的：未打开 = ok:true 且不带 state（不是错误）', () => {
  const block = handlerBlock('corum:browser-state')
  // 必须是「读 controller.state()」，不得在里面调任何动作（open/navigate/close/...）。
  assert.match(block, /controller\.state\(\)/)
  for (const action of ['controller.open', 'controller.navigate', 'controller.close', 'controller.setBounds']) {
    assert.ok(!block.includes(action), `状态查询不得调 ${action}`)
  }
  // 未打开时不得返回 state 字段（否则调用方分不清「没开」与「开着但读到空」）。
  assert.match(block, /state === null \? \{ ok: true \}/)
})
