#!/usr/bin/env node
/**
 * scripts/console-probe.mjs —— 直连一个 CDP 页面，收集**渲染层 console / 异常 / Log**，给出判决
 *
 *   node scripts/console-probe.mjs --port 9371 --seconds 8
 *   node scripts/console-probe.mjs --port 9371 --seconds 8 --filter error --fail-on error
 *   node scripts/console-probe.mjs --ws ws://127.0.0.1:9371/devtools/page/XXXX
 *
 * 退出码：`--fail-on error` 且出现 error/exception ⇒ 1；否则 0。
 *
 * ## 为什么需要它
 *
 * 本工作线已经多次要回答「**渲染层到底报没报错**」，而每次都是临时拼一段 JS 去 eval，
 * 结果是：**主进程的 stdout 看不到渲染层 console**（`--enable-logging=stderr` 也不一定把
 * 所有 `console.*` 路由过去）。2026‑11‑29 核查一条「打包产物未签名 + 沙盒」的疑似噪声时
 * 又撞上同一堵墙——grep 主进程日志得到 0，但那**不能**证明渲染层干净。
 *
 * 本脚本走 CDP 的 `Runtime.consoleAPICalled` / `Runtime.exceptionThrown` / `Log.entryAdded`
 * 三个事件，直接拿渲染层真实输出。
 *
 * ## 判据口径
 *
 * - `error`：console.error + 未捕获异常
 * - `warn`：console.warn
 * - `log` / `info` / `debug`：其余
 * - `Log.entryAdded`（浏览器侧：网络失败、证书、脚本加载失败等）按 severity 归入 error/warn
 *
 * **默认只报不判**（退出码 0）；要当门禁用必须显式 `--fail-on error` ——
 * 免得把「有 warning」误当成失败（warning 在真机上很常见且经常是良性的）。
 */

const args = process.argv.slice(2)
function arg(name, dflt) {
  const i = args.indexOf(`--${name}`)
  return i === -1 ? dflt : args[i + 1]
}
const port = arg('port', '')
const wsArg = arg('ws', '')
const seconds = Number.parseInt(arg('seconds', '8'), 10)
const failOn = arg('fail-on', '') // '' | 'error'
const pageUrlIncludes = arg('page', '')

if (port === '' && wsArg === '') {
  console.error('必须给 --port <调试端口> 或 --ws <webSocketDebuggerUrl>')
  process.exit(2)
}

/** 选页面：优先 URL 含 --page 的；否则第一个 type=page。 */
async function pickTarget() {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`)
  const list = await res.json()
  const pages = list.filter(t => t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string')
  const chosen = pageUrlIncludes === '' ? pages : pages.filter(t => (t.url ?? '').includes(pageUrlIncludes))
  if (chosen.length === 0) throw new Error(`端口 ${port} 上没有匹配的 page（共 ${pages.length} 个）`)
  return chosen[0]
}

const entries = []

function record(kind, text) {
  const t = String(text).replace(/\s+/g, ' ').trim()
  if (t === '') return
  entries.push({ kind, text: t.slice(0, 300) })
}

async function main() {
  let url = wsArg
  let label = '（--ws 直连）'
  if (url === '') {
    const t = await pickTarget()
    url = t.webSocketDebuggerUrl
    label = t.url ?? '(无 url)'
  }

  const ws = new WebSocket(url)
  let id = 0
  const send = (method, params = {}) => { ws.send(JSON.stringify({ id: ++id, method, params })) }

  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })

  ws.addEventListener('message', ev => {
    let msg
    try { msg = JSON.parse(ev.data) } catch { return }
    const m = msg.method
    if (m === 'Runtime.consoleAPICalled') {
      const type = msg.params?.type ?? 'log'
      const text = (msg.params?.args ?? [])
        .map(a => a.value ?? a.description ?? a.unserializableValue ?? a.type ?? '')
        .join(' ')
      record(type === 'error' ? 'error' : type === 'warning' ? 'warn' : 'log', `[console.${type}] ${text}`)
    } else if (m === 'Runtime.exceptionThrown') {
      const d = msg.params?.exceptionDetails
      record('error', `[exception] ${d?.exception?.description ?? d?.text ?? '(无描述)'}`)
    } else if (m === 'Log.entryAdded') {
      const e = msg.params?.entry
      const sev = e?.level === 'error' ? 'error' : e?.level === 'warning' ? 'warn' : 'log'
      record(sev, `[log:${e?.source ?? '?'}] ${e?.text ?? ''}`)
    }
  })

  send('Runtime.enable')
  send('Log.enable')
  send('Page.enable')

  console.log(`监听 ${seconds}s：${label}`)
  await new Promise(r => setTimeout(r, seconds * 1000))
  try { ws.close() } catch { /* 忽略 */ }

  const errs = entries.filter(e => e.kind === 'error')
  const warns = entries.filter(e => e.kind === 'warn')
  console.log(`\n共 ${entries.length} 条：error ${errs.length} / warn ${warns.length} / 其它 ${entries.length - errs.length - warns.length}`)
  for (const e of [...errs, ...warns].slice(0, 20)) console.log(`  ${e.kind === 'error' ? '✗' : '·'} ${e.text}`)

  if (failOn === 'error' && errs.length > 0) {
    console.log('\n判失败（--fail-on error）')
    process.exit(1)
  }
  console.log('\n（默认只报不判；当门禁请加 --fail-on error）')
}

main().catch(err => {
  console.error(`[console-probe] ${err instanceof Error ? err.message : String(err)}`)
  process.exit(3)
})
