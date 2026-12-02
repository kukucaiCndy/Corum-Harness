/**
 * 受控的 **host 半域名解析覆盖**（`CORUM_HOST_MAP`）。
 *
 * ## 为什么需要（内测最后一个阻断项）
 *
 * 桌面打包产物的 **host 半是独立 Node 子进程**（`host/bridge.js`，由 Electron main
 * 用随包 node spawn），所有云端请求（登录 / 市场 / 装包）都在那里出网。而：
 *  · `--host-resolver-rules` 只作用于 Chromium 渲染层，**对 host 子进程无效**；
 *  · 打包态 Electron **剔除 `NODE_OPTIONS`**（`--require` 预载补丁这条路被封）；
 *  · `HOSTALIASES` 在 macOS 上不受支持；
 *  · `CORUM_HOST_NODE` 只在 `!isPackaged()` 生效。
 * ⇒ 打包产物**没有任何 host 侧解析覆盖开关**，把 `www.corum-harness.com` 指向本机
 * 隧道端口（`ssh -L 8443:127.0.0.1:8443 …`）就无法验证「登录 → 市场 → 装包 → 加载」
 * 全链。证据：`docs/user-management/desktop/EVIDENCE/staging-https-desktop-loop.md`
 * （上一轮用「clone .app + 换随包 node 为 `NODE_OPTIONS=--require` 补丁」的**临时**
 * 手段验证过：只改 `dns.lookup` 后登录成功、装包成功 ⇒ 机制成立，缺的是产品化）。
 *
 * ## 做法
 *
 * 只换 `node:dns` 的 `lookup`（含 `dns.promises.lookup`）：命中映射返回映射 IP，
 * 未命中走原实现。Node 的 `fetch`（undici）与 `http(s)`/`net` 出网都经
 * `dns.lookup`，所以一个覆盖点对登录 / 市场 / 装包同时生效。**不碰 `resolve*`**
 * （undici 不走它，改它反而扩大口子）。
 *
 * ## 安全边界（**红线，改这段之前先读**）
 *
 *  ① **TLS 校验绝不放松**：不设 `rejectUnauthorized: false`、不设
 *     `NODE_TLS_REJECT_UNAUTHORIZED`。映射错误 ⇒ 证书对不上 ⇒ 连接失败（可见的
 *     失败），而不是静默 MITM。本模块**只**改解析结果，不碰任何 TLS/证书选项。
 *  ② **显著告警**：启用时一行 stderr + 一次 `ctx.logger.warn`（见 `announceHostMap`），
 *     写明「内测/调试专用，正式分发请勿设置」。
 *  ③ **不静默**：非法条目逐条 warn 后忽略；整串全非法 ⇒ warn 一行并**完全跳过**
 *     （不 patch、不崩）。
 *  ④ **该值不进任何诊断/上报**：不写 `boot-diagnostics.json`、不进「复制诊断信息」、
 *     不进遥测 —— 避免把它当成配置外泄。（告警里只出现被忽略的**单条**原因，
 *     不打印整串原始值。）
 *  ⑤ 未设置（或空串）⇒ **完全不 patch**，行为零变化。
 *
 * @module corum-desktop/host/host-map
 */

import dns from 'node:dns'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 环境变量名：`<hostname>=<ip>[,<hostname>=<ip>...]`。 */
export const HOST_MAP_ENV = 'CORUM_HOST_MAP'

/**
 * 子进程 shim 读的映射表（JSON）环境变量 —— **只在 spawn pnpm 时**设置，
 * 不进任何落盘配置/诊断，随子进程结束消失。
 */
const CORUM_HOST_MAP_RESOLVED_ENV = 'CORUM_HOST_MAP_RESOLVED'

/** 宿主日志前缀（与 host 侧其它告警一致）。 */
const LOG_PREFIX = '[corum-desktop]'

/** 一条合法映射。 */
export interface HostMapEntry {
  /** 规范化后的主机名（小写、去尾点）。 */
  hostname: string
  /** 映射到的 IP 字面量。 */
  ip: string
  /** IP 族（4 / 6），由 `net.isIP` 判定。 */
  family: 4 | 6
}

/** `parseHostMap` 的结果。 */
export interface HostMapParse {
  /** 合法条目（按出现顺序，重复主机名后者覆盖前者）。 */
  entries: HostMapEntry[]
  /** 需要 warn 的行（每条已自带前缀语义，调用方原样输出）。 */
  warnings: string[]
  /** 是否设置过（非空）。false ⇒ 调用方必须完全不 patch。 */
  requested: boolean
}

/** 可被 patch 的 dns 目标（真实 `node:dns`，或测试注入的假对象）。 */
export interface HostMapDnsTarget {
  lookup: typeof dns.lookup
  promises: { lookup: typeof dns.promises.lookup }
}

/** `installHostMap` 的结果。 */
export interface HostMapInstall {
  /** 是否真的 patch 了（false = 没设置 / 全非法 / 已装过）。 */
  applied: boolean
  /** 生效的映射条目。 */
  entries: readonly HostMapEntry[]
  /** 非法条目等告警行。 */
  warnings: readonly string[]
  /** 启用时的显著告警正文（供 `ctx.logger.warn` 再说一遍）；未启用为 undefined。 */
  notice?: string
  /** 还原原实现（测试与自检用；生产不调用）。 */
  restore: () => void
}

/** 已 patch 目标上的标记（Symbol 挂在目标自身，不引入模块级共享可变状态）。 */
const PATCHED = Symbol.for('corum.host-map.patched')

/** 主机名判据：字母数字开头结尾，中间允许 `.` `-` `_`；总长 ≤ 253。 */
const HOSTNAME_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/

/**
 * 规范化主机名用于查表：小写、去尾部点（`foo.` 与 `foo` 是同一个名字）。
 * @param hostname - 原始主机名。
 * @returns 查表键。
 */
function mapKey(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.$/, '')
}

/**
 * 解析 `CORUM_HOST_MAP` 的值。**纯函数**，不 patch、不写日志。
 * @param raw - 环境变量原文（`undefined` = 未设置）。
 * @returns 合法条目 + 告警行 + 是否被要求启用。
 */
export function parseHostMap(raw: string | undefined): HostMapParse {
  const entries: HostMapEntry[] = []
  const warnings: string[] = []
  if (raw === undefined || raw.trim() === '') return { entries, warnings, requested: false }
  const seen = new Map<string, HostMapEntry>()
  const segments = raw.split(',')
  for (const segment of segments) {
    const text = segment.trim()
    if (text === '') {
      warnings.push(`${LOG_PREFIX} ${HOST_MAP_ENV} 空条目，已忽略`)
      continue
    }
    const eq = text.indexOf('=')
    if (eq < 0) {
      warnings.push(`${LOG_PREFIX} ${HOST_MAP_ENV} 条目缺少 "="（形如 <hostname>=<ip>），已忽略：${text}`)
      continue
    }
    const hostname = text.slice(0, eq).trim()
    const ip = text.slice(eq + 1).trim()
    if (hostname === '') {
      warnings.push(`${LOG_PREFIX} ${HOST_MAP_ENV} 条目主机名为空，已忽略：${text}`)
      continue
    }
    if (!HOSTNAME_PATTERN.test(hostname)) {
      warnings.push(`${LOG_PREFIX} ${HOST_MAP_ENV} 条目主机名非法，已忽略：${hostname}`)
      continue
    }
    const family = isIP(ip)
    if (family !== 4 && family !== 6) {
      warnings.push(`${LOG_PREFIX} ${HOST_MAP_ENV} 条目 IP 非法（${hostname} → ${ip === '' ? '空' : ip}），已忽略`)
      continue
    }
    seen.set(mapKey(hostname), { hostname: mapKey(hostname), ip, family })
  }
  entries.push(...seen.values())
  if (entries.length === 0) {
    warnings.push(`${LOG_PREFIX} ${HOST_MAP_ENV} 没有任何合法条目，已整体跳过（解析覆盖未启用）`)
  }
  return { entries, warnings, requested: true }
}

/**
 * 组装「已启用」的显著告警正文（stderr 一行 + logger.warn 共用同一份文案）。
 * @param entries - 生效的映射。
 * @returns 告警正文。
 */
export function hostMapNotice(entries: readonly HostMapEntry[]): string {
  const pairs = entries.map(entry => `${entry.hostname} → ${entry.ip}`).join('、')
  return `${LOG_PREFIX} ⚠️ ${HOST_MAP_ENV} 已启用：${pairs}（共 ${String(entries.length)} 条）`
    + ' —— 这是内测/调试专用，正式分发请勿设置。'
    + '（TLS 校验未放松：映射错误只会让连接失败，不会静默降级。）'
}

/**
 * 把映射表转成 `dns.lookup` 的返回形态。
 * @param entry - 命中的映射。
 * @param all - 调用方是否要 `{ all: true }` 形态。
 * @returns `{ address, family }` 或 `[{ address, family }]`。
 */
function shapeResult(entry: HostMapEntry, all: boolean):
  | { address: string; family: 4 | 6 }
  | Array<{ address: string; family: 4 | 6 }> {
  const single = { address: entry.ip, family: entry.family }
  return all ? [single] : single
}

/**
 * 从实际调用参数里读出 `family` 与 `all`（兼容 `(host, family, cb)` 简写形态）。
 * @param options - 第二个参数（可能为 undefined / number / object）。
 * @returns `family`（0 = 不限）与 `all`。
 */
function readOptions(options: unknown): { family: number; all: boolean } {
  if (typeof options === 'number') return { family: options, all: false }
  if (options === null || typeof options !== 'object') return { family: 0, all: false }
  const bag = options as { family?: unknown; all?: unknown }
  const family = typeof bag.family === 'number' ? bag.family : 0
  return { family, all: bag.all === true }
}

/**
 * 造一个只在命中映射时改道的 `dns.lookup`。
 * @param original - 原实现。
 * @param table - 映射表（键已规范化）。
 * @returns 包装后的 lookup（签名与 Node 一致）。
 */
function wrapLookup(
  original: typeof dns.lookup,
  table: ReadonlyMap<string, HostMapEntry>,
): typeof dns.lookup {
  const wrapped = function lookup(
    hostname: string,
    options?: unknown,
    callback?: unknown,
  ): void {
    // `(hostname, cb)` 与 `(hostname, options, cb)` 两种形态都要支持。
    let opts = options
    let cb = callback
    if (typeof opts === 'function') {
      cb = opts
      opts = undefined
    }
    const entry = typeof hostname === 'string' ? table.get(mapKey(hostname)) : undefined
    const emit = (...result: unknown[]): void => {
      // 必须异步回调（Node 的契约），同步回调会让调用方在 await 链外继续。
      process.nextTick(() => (cb as (...args: unknown[]) => void)(null, ...result))
    }
    if (entry !== undefined && typeof cb === 'function') {
      const { family, all } = readOptions(opts)
      // 显式要 IPv4/IPv6 而映射族不符 ⇒ 交回原实现（让它按真实情况报错，不撒谎）。
      if (family === 0 || family === entry.family) {
        // ⚠️ **回调形态是三参数 `(err, address, family)`，不是对象**：`net`/`http`/
        // `tls` 出网走的就是这条形态，给对象会让连接拿到 `address`=对象 ⇒ 真实
        // 请求全炸（`{ all: true }` 才是「一个数组当第二参」）。
        if (all) emit(shapeResult(entry, true))
        else emit(entry.ip, entry.family)
        return
      }
    }
    // 交回原实现：按调用方实际形态透传（`(host, cb)` / `(host, options, cb)`）。
    // Node 的 `dns.lookup` 是重载签名，`call` 的元组推断会挑错重载，故按普通函数调用。
    const passthrough = original as unknown as (host: string, ...args: unknown[]) => void
    if (opts === undefined) return passthrough(hostname, cb)
    return passthrough(hostname, opts, cb)
  }
  return wrapped as unknown as typeof dns.lookup
}

/**
 * 造一个只在命中映射时改道的 `dns.promises.lookup`。
 * @param original - 原实现。
 * @param table - 映射表。
 * @returns 包装后的 promise 版 lookup。
 */
function wrapPromisesLookup(
  original: typeof dns.promises.lookup,
  table: ReadonlyMap<string, HostMapEntry>,
): typeof dns.promises.lookup {
  const wrapped = function lookup(
    hostname: string,
    options?: unknown,
  ): Promise<unknown> {
    const entry = typeof hostname === 'string' ? table.get(mapKey(hostname)) : undefined
    if (entry !== undefined) {
      const { family, all } = readOptions(options)
      if (family === 0 || family === entry.family) return Promise.resolve(shapeResult(entry, all))
    }
    const passthrough = original as unknown as (host: string, ...args: unknown[]) => Promise<unknown>
    return passthrough(hostname, options)
  }
  return wrapped as unknown as typeof dns.promises.lookup
}

/**
 * 安装解析覆盖。**只改 `lookup`**，未命中一律走原实现。
 * @param raw - `CORUM_HOST_MAP` 原文（`undefined` = 未设置 ⇒ 完全不 patch）。
 * @param options - 注入点（测试用）：`dnsModule` 换目标、`onWarn` 换告警落点。
 * @returns 安装结果（含 `restore`）。
 */
export function installHostMap(
  raw: string | undefined,
  options: {
    dnsModule?: HostMapDnsTarget
    onWarn?: (line: string) => void
  } = {},
): HostMapInstall {
  const target = options.dnsModule ?? (dns as unknown as HostMapDnsTarget)
  const warn = options.onWarn ?? ((line: string): void => { process.stderr.write(`${line}\n`) })
  const parsed = parseHostMap(raw)
  for (const line of parsed.warnings) warn(line)
  if (!parsed.requested || parsed.entries.length === 0) {
    return { applied: false, entries: [], warnings: parsed.warnings, restore: () => {} }
  }
  const notice = hostMapNotice(parsed.entries)
  const table = new Map(parsed.entries.map(entry => [entry.hostname, entry] as const))
  const bag = target as unknown as Record<symbol, unknown>
  if (bag[PATCHED] === true) {
    // 幂等：重复安装不叠包装（叠了也只是多一层同样逻辑的调用，但没必要）。
    return { applied: true, entries: parsed.entries, warnings: parsed.warnings, notice, restore: () => {} }
  }
  const originalLookup = target.lookup
  const originalPromises = target.promises.lookup
  target.lookup = wrapLookup(originalLookup, table)
  target.promises.lookup = wrapPromisesLookup(originalPromises, table)
  bag[PATCHED] = true
  warn(notice)
  return {
    applied: true,
    entries: parsed.entries,
    warnings: parsed.warnings,
    notice,
    restore: (): void => {
      target.lookup = originalLookup
      target.promises.lookup = originalPromises
      bag[PATCHED] = false
    },
  }
}

/**
 * 从 `process.env` 读并安装（host 子进程启动最早处调用一次）。
 * @param options - 注入点（测试用）。
 * @returns 安装结果。
 */
export function installHostMapFromEnv(options: {
  dnsModule?: HostMapDnsTarget
  onWarn?: (line: string) => void
} = {}): HostMapInstall {
  // 注意：这是进程环境的一次性读取，**不写回任何配置/诊断**（见模块头 ④）。
  return installHostMap(process.env[HOST_MAP_ENV], options)
}

/**
 * 子进程侧的覆盖源码（CJS）—— 与 {@link installHostMap} **同一条映射、同一条语义**，
 * 但它跑在**另一个进程**里（`NODE_OPTIONS=--require`），故无法共享本模块（本模块被
 * inline 进 `bridge.js`，不是可 require 的独立文件）。
 *
 * ## 为什么必须有它（2026-11-28 真机实测）
 *
 * 映射装到 host 进程后，登录 / 市场检索立刻通，但**装包失败**：
 *
 *     [WARN] GET https://www.corum-harness.com:8443/…/xxx-1.0.3.tgz error (ETIMEDOUT)
 *     TypeError: fetch failed
 *
 * 根因：`pnpm add` 是 host 起的**独立进程**（`spawnPnpm`，`#!/usr/bin/env node`
 * 的 pnpm 脚本 → 系统 node），tarball 下载在**它里面**出网，host 的 `dns.lookup`
 * 覆盖管不到 ⇒ 解析回到公网 IP、8443 只绑回环 ⇒ 超时。
 *
 * 注入面**只有 pnpm 那一个 spawn**（见 {@link childResolverEnv} 的调用点），不给
 * 其它子进程（ACP / bash / 终端）加这层覆盖——它们的网络行为不在本能力范围内。
 *
 * ⚠️ 这是「姊妹实现」：改 {@link installHostMap} 的 lookup 语义时必须同步改这里
 * （tests/host-map.test.mjs 有专门用例在真子进程里跑它）。
 * @returns CJS 源码（读 `CORUM_HOST_MAP_RESOLVED` 里那张表）。
 */
export function hostMapResolverSource(): string {
  return `'use strict'
// corum-desktop CORUM_HOST_MAP 子进程解析覆盖（由 host 生成，内测/调试专用）
const dns = require('node:dns')
const table = new Map(JSON.parse(process.env.CORUM_HOST_MAP_RESOLVED || '[]'))
const key = hostname => String(hostname).trim().toLowerCase().replace(/\\.$/, '')
const shape = (entry, all) => (all
  ? [{ address: entry.ip, family: entry.family }]
  : { address: entry.ip, family: entry.family })
const readOptions = options => (typeof options === 'number'
  ? { family: options, all: false }
  : (options === null || typeof options !== 'object')
    ? { family: 0, all: false }
    : { family: typeof options.family === 'number' ? options.family : 0, all: options.all === true })
if (table.size > 0) {
  const originalLookup = dns.lookup
  dns.lookup = function lookup(hostname, options, callback) {
    let opts = options
    let cb = callback
    if (typeof opts === 'function') { cb = opts; opts = undefined }
    const entry = table.get(key(hostname))
    if (entry !== undefined && typeof cb === 'function') {
      const { family, all } = readOptions(opts)
      if (family === 0 || family === entry.family) {
        if (all) process.nextTick(() => cb(null, shape(entry, true)))
        else process.nextTick(() => cb(null, entry.ip, entry.family))
        return
      }
    }
    return opts === undefined
      ? originalLookup.call(dns, hostname, cb)
      : originalLookup.call(dns, hostname, opts, cb)
  }
  const originalPromises = dns.promises.lookup
  dns.promises.lookup = function lookup(hostname, options) {
    const entry = table.get(key(hostname))
    if (entry !== undefined) {
      const { family, all } = readOptions(options)
      if (family === 0 || family === entry.family) return Promise.resolve(shape(entry, all))
    }
    return originalPromises.call(dns.promises, hostname, options)
  }
}
`
}

/** 已写出的 shim 路径（进程级一次；同一进程多次装包复用同一份）。 */
let resolverShimPath: string | undefined

/**
 * 生成子进程用的解析覆盖 shim（幂等）并返回其绝对路径。
 * @param entries - 生效的映射（写进 `CORUM_HOST_MAP_RESOLVED`，不进任何落盘配置）。
 * @returns shim 绝对路径。
 */
function ensureResolverShim(entries: readonly HostMapEntry[]): string {
  const table = JSON.stringify(entries.map(entry => [entry.hostname, { ip: entry.ip, family: entry.family }]))
  if (resolverShimPath !== undefined) return resolverShimPath
  // 落在 mkdtemp 出来的私有目录里（0600）：路径不可预测 ⇒ 避开共享 /tmp 的
  // 预置文件/符号链接问题；只在 CORUM_HOST_MAP 启用时才写，不污染 home。
  const dir = mkdtempSync(join(tmpdir(), 'corum-host-map-'))
  const path = join(dir, 'resolver.cjs')
  writeFileSync(path, hostMapResolverSource(), { mode: 0o600 })
  resolverShimPath = path
  process.stderr.write(
    `${LOG_PREFIX} ${HOST_MAP_ENV} 同时注入 pnpm 子进程（NODE_OPTIONS=--require ${path}），`
    + '否则 tarball 下载会绕过映射（实测 ETIMEDOUT）。\n',
  )
  // 表只随进程活着；shim 每次读 env，所以不必把表写进文件。
  process.env[CORUM_HOST_MAP_RESOLVED_ENV] = table
  return path
}

/**
 * 给 **pnpm 子进程**加解析覆盖（`NODE_OPTIONS` + 映射表），未启用时**原样返回**。
 *
 * 调用点是 `plugin-manager.spawnPnpm` 一处：装/卸/更新三个 RPC 共用它，所以
 * 「装包也能解析到隧道入口」这一点只在这里兜住。
 * @param base - 原来的子进程 env（通常是 `pnpmEnv()`）。
 * @returns 追加了覆盖的 env（原对象不改；未启用时返回原对象）。
 */
export function childResolverEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const parsed = parseHostMap(process.env[HOST_MAP_ENV])
  if (parsed.entries.length === 0) return base
  let shim: string
  try {
    shim = ensureResolverShim(parsed.entries)
  } catch (error) {
    // 写不出 shim 不能让装包整个失败：退回不注入，并说清楚原因。
    process.stderr.write(
      `${LOG_PREFIX} ${HOST_MAP_ENV} 子进程覆盖不可用（写 shim 失败：`
      + `${error instanceof Error ? error.message : String(error)}），本次装包按原解析进行。\n`,
    )
    return base
  }
  // 正斜杠 + 双引号：Windows 的临时目录常含空格/反斜杠，NODE_OPTIONS 按 shell
  // 规则切词，不引号会断，反斜杠转义规则又各平台不一致（正斜杠两端都能解析）。
  const requireFlag = `--require "${shim.replace(/\\/g, '/')}"`
  const existing = base.NODE_OPTIONS ?? ''
  return {
    ...base,
    NODE_OPTIONS: existing === '' ? requireFlag : `${existing} ${requireFlag}`,
    [CORUM_HOST_MAP_RESOLVED_ENV]: process.env[CORUM_HOST_MAP_RESOLVED_ENV],
  }
}

/**
 * 用 `ctx.logger.warn` 再喊一次（stderr 那行已在安装时输出）。
 *
 * 为什么不只在安装处 warn：安装发生在 `boot()` **之前**，那时没有 ctx；而 host 的
 * 长期日志载体名义上是 ctx.logger（stderr 在 launchd 拉起的打包态会被重定向，见
 * `HostBridgeClient` 的 stderrLogPath 注释）。两处都写，才既有「最早期」又有「长期」。
 *
 * ⚠️ 实测边界（2026-11-28）：`dsh-app-boot` 的 `boot()` 只注册了**一个内存
 * exporter**（把 warn/error 收进 `startupLogs` 供启动审计），**没有** console/文件
 * exporter ⇒ 这一份 `logger.warn` **不会出现在 `<home>/run/host.log`**（同一现象也
 * 适用于 boot.ts 的 `reportAssemblyFailures`，它同样是「stderr + logger」双写）。
 * ⇒ **当前持久可见的载体是安装时那行 stderr**；本调用保留是为了「将来有人接了
 * exporter 就自然进日志」与启动审计可达，不是当前可见性的来源。
 * @param install - `installHostMap*` 的结果。
 * @param logger - cordis logger（缺省则只留 stderr）。
 */
export function announceHostMap(
  install: HostMapInstall,
  logger?: { warn: (message: string) => void },
): void {
  if (!install.applied || install.notice === undefined) return
  if (logger === undefined) return
  try {
    logger.warn(install.notice)
  } catch {
    // 日志通道异常不影响启动：安装时那行 stderr 已经留痕。
  }
}
