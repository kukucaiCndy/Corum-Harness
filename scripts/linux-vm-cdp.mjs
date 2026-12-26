#!/usr/bin/env node
/**
 * linux-vm-cdp.mjs —— 在 **x86_64 Linux VM（colima/lima）里** 用自带 node 驱动 CDP 的最小工具。
 *
 * ## 为什么需要它
 *
 * Linux 上没有真机时用 colima 的 x86_64 VM 做诊断性验证（2026-12-26 实测可行）：
 * `colima start --arch x86_64`（需 qemu + lima-additional-guestagents）→ 解包 AppImage →
 * Xvfb 起 `./corum-desktop --no-sandbox`（注意：直接跑 `squashfs-root/AppRun` 会报
 * `/corum-desktop: No such file`）→ VM 内 CDP 在 127.0.0.1:9333。
 *
 * 从 Mac 经 `ssh -L 9399:127.0.0.1:9333` 隧道过去时抓到过**另一套页面清单**（combo 页 vs
 * VM 里的宿主页），排查成本高；直接在 VM 内用 `resources/node/bin/node`（Node ≥ 22 带
 * 全局 WebSocket）连本机 CDP 最省事 —— 就是这个脚本。
 *
 * ## 用法（在 VM 里跑）
 *
 *   node scripts/linux-vm-cdp.mjs '<JS 表达式>'          # Runtime.evaluate（可 await）
 *   node scripts/linux-vm-cdp.mjs --send '<消息文本>'     # 用真实输入事件在 celer 空态发送
 *
 * 环境变量 `LIN_CDP_PORT`（默认 9333）。输出 JSON：{ page, value, error, consoleErrors }。
 */
const port = process.env.LIN_CDP_PORT ?? '9333'
const argv = process.argv.slice(2)
const sendMode = argv[0] === '--send'
const payload = sendMode ? (argv[1] ?? '') : argv[0]
if (payload === undefined || payload === '') {
  console.error("usage: node scripts/linux-vm-cdp.mjs '<expr>' | --send '<text>'")
  process.exit(2)
}

const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
const page = list[0]
if (page === undefined) { console.error('linux-vm-cdp: no CDP page on port ' + port); process.exit(1) }

const ws = new WebSocket(page.webSocketDebuggerUrl)
const pending = new Map()
const consoleErrors = []
let id = 0
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data)
  if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return }
  if (msg.method === 'Runtime.exceptionThrown') {
    consoleErrors.push('EXC ' + (msg.params?.exceptionDetails?.text ?? '').slice(0, 200))
  }
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
    const text = (msg.params.args ?? []).map(a => a.value ?? a.description ?? '').join(' ').slice(0, 200)
    consoleErrors.push('ERR ' + text)
  }
})
const send = (method, params) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params })) })
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  return r.result?.result?.value
}

await new Promise((r) => ws.addEventListener('open', r, { once: true }))
await send('Runtime.enable')

let value
if (sendMode) {
  // 真实输入事件（`Input.insertText` + 回车）：只改 textarea.value 驱动不了 React 状态，
  // 发送按钮会一直是 disabled（2026-12-26 实测）。
  await evaluate(`(() => { const ta = document.querySelector('textarea[placeholder]') ?? document.querySelector('[contenteditable="true"]'); if (ta) ta.focus(); return ta ? 'focused' : 'no-input' })()`)
  await send('Input.insertText', { text: payload })
  await new Promise((r) => setTimeout(r, 700))
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
  await new Promise((r) => setTimeout(r, 45_000))
  value = await evaluate(`JSON.stringify({
    flow: (document.querySelector('[data-chat-flow]')?.innerText || '').replace(/\\s+/g, ' ').slice(-170),
    seal: !!document.querySelector('[data-celer-seal]'),
    rounds: document.querySelector('[data-seal-rounds]')?.textContent ?? null,
  })`)
} else {
  try {
    value = await evaluate(payload)
  } catch (error) {
    value = 'evaluate-failed: ' + String(error).slice(0, 120)
  }
}

console.log(JSON.stringify({
  page: { url: page.url, title: page.title },
  value,
  error: null,
  consoleErrors,
}, null, 1))
try { ws.close() } catch {}
process.exit(0)
