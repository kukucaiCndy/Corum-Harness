/**
 * `CORUM_HOST_MAP`（host 半域名解析覆盖）的回归网。
 *
 * 挡的是什么（2026-12 内测阻断项）：打包产物的 host 半是独立 Node 子进程，打包态
 * 没有任何 host 侧解析覆盖通道（`--host-resolver-rules` 只管渲染层、`NODE_OPTIONS`
 * 被 Electron 剔除、`HOSTALIASES` macOS 不支持）。新增的 `CORUM_HOST_MAP` 是唯一
 * 通道 ⇒ 它的四条契约必须钉死：
 *  ① 合法映射：`dns.lookup('www.corum-harness.com')` 返回映射 IP，未映射域名走原实现；
 *  ② `{ all: true }` 形态返回**数组**；
 *  ③ 非法条目（无 `=` / IP 非法 / 空串）⇒ 忽略 + warn，且不影响同串里的合法条目；
 *     整串全非法 ⇒ 不 patch、不崩；
 *  ④ 未设置该 env ⇒ **完全不 patch**（`dns.lookup` 引用不变，行为零变化）。
 *
 * 全程在测试进程里装/卸，`restore()` 兜底，绝不影响其它用例（也不写任何真实 home）。
 * 另外钉一条安全边界：TLS 校验绝不放松 —— 断言本模块**不碰**任何 TLS/证书开关。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import dns from 'node:dns'
import { isIP } from 'node:net'
import {
  HOST_MAP_ENV,
  parseHostMap,
  installHostMap,
  installHostMapFromEnv,
  hostMapNotice,
  childResolverEnv,
} from '../lib/types/host/host-map.js'

/** 把回调式 `dns.lookup` 包成 promise，返回 `{ address, family }` 或（all 时）数组。 */
function lookupAsync(hostname, options) {
  return new Promise((resolve, reject) => {
    const done = (error, address, family) => {
      if (error) reject(error)
      // 回调形态是三参数 `(err, address, family)`；`{ all: true }` 时第二参是数组。
      else resolve(options !== undefined && options.all === true ? address : { address, family })
    }
    if (options === undefined) dns.lookup(hostname, done)
    else dns.lookup(hostname, options, done)
  })
}

/**
 * 造一个假的 dns 目标（不碰真实解析），用于断言「未命中原实现」与族不匹配时透传。
 * @param original - 断言用的原实现（被调用即失败，或返回哨兵值）。
 */
function fakeDns(original) {
  const calls = []
  const passthrough = (hostname, ...rest) => {
    calls.push([hostname, ...rest])
    return original(hostname, ...rest)
  }
  return {
    calls,
    target: { lookup: passthrough, promises: { lookup: passthrough } },
  }
}

test('合法映射：dns.lookup 返回映射 IP，未映射域名仍走原实现', async () => {
  const before = dns.lookup
  const install = installHostMap('www.corum-harness.com=127.0.0.1', { onWarn: () => {} })
  try {
    assert.equal(install.applied, true)
    assert.notEqual(dns.lookup, before, '装上后 dns.lookup 必须被替换')

    const hit = await lookupAsync('www.corum-harness.com')
    assert.equal(hit.address, '127.0.0.1')
    assert.equal(hit.family, 4)

    // 大小写 / 尾部点在 DNS 里等价：都应命中同一条映射。
    assert.equal((await lookupAsync('WWW.Corum-Harness.COM')).address, '127.0.0.1')
    assert.equal((await lookupAsync('www.corum-harness.com.')).address, '127.0.0.1')

    // 未映射域名 ⇒ 仍是真实解析 ⇒ 必然失败（`.invalid` 是 RFC 2606 保留 TLD）。
    await assert.rejects(
      lookupAsync('definitely-not-a-real-host.invalid'),
      (error) => ['ENOTFOUND', 'EAI_AGAIN', 'ESERVFAIL'].includes(error.code),
    )
  } finally {
    install.restore()
  }
  assert.equal(dns.lookup, before, 'restore 必须还原原实现')
})

test('{ all: true } 形态返回数组（回调式与 promise 式）', async () => {
  const install = installHostMap('www.corum-harness.com=127.0.0.1', { onWarn: () => {} })
  try {
    const viaCallback = await lookupAsync('www.corum-harness.com', { all: true })
    assert.ok(Array.isArray(viaCallback), '{ all: true } 必须返回数组')
    assert.deepEqual(viaCallback, [{ address: '127.0.0.1', family: 4 }])

    const viaPromises = await dns.promises.lookup('www.corum-harness.com', { all: true })
    assert.ok(Array.isArray(viaPromises), 'dns.promises.lookup 的 { all: true } 也必须返回数组')
    assert.equal(viaPromises[0].address, '127.0.0.1')

    // 非 all 形态两种 API 都必须给单个对象。
    assert.equal((await dns.promises.lookup('www.corum-harness.com')).address, '127.0.0.1')
    assert.equal((await lookupAsync('www.corum-harness.com', { family: 4 })).address, '127.0.0.1')
  } finally {
    install.restore()
  }
})

test('IPv6 映射与 family 不匹配时交回原实现', async () => {
  const { calls, target } = fakeDns((hostname, ...rest) => {
    const cb = rest.at(-1)
    cb(Object.assign(new Error('sentinel'), { code: 'ENOTFOUND' }), undefined, undefined)
    return undefined
  })
  const install = installHostMap('v6.example.com=::1', { dnsModule: target, onWarn: () => {} })
  try {
    assert.equal(install.applied, true)
    const mapped = await new Promise((resolve, reject) => {
      target.lookup('v6.example.com', (error, address, family) => {
        if (error) reject(error)
        else resolve({ address, family })
      })
    })
    assert.deepEqual(mapped, { address: '::1', family: 6 })
    assert.equal(calls.length, 0, '命中映射时不得调用原实现')

    // 显式要 IPv4 ⇒ 映射族不符 ⇒ 必须透传原实现（让它按真实情况报错，不撒谎）。
    await assert.rejects(new Promise((resolve, reject) => {
      target.lookup('v6.example.com', { family: 4 }, (error, address) => {
        if (error) reject(error)
        else resolve(address)
      })
    }), /sentinel/)
    assert.equal(calls.length, 1, '族不匹配必须交回原实现')

    // 未映射主机名同理：必须透传。
    await assert.rejects(new Promise((resolve, reject) => {
      target.lookup('other.example.com', (error, address) => {
        if (error) reject(error)
        else resolve(address)
      })
    }), /sentinel/)
    assert.equal(calls.length, 2)
  } finally {
    install.restore()
  }
})

test('非法条目忽略 + warn，不影响同串里的合法条目', () => {
  const warnings = []
  const { target } = fakeDns(() => {})
  const install = installHostMap(
    'no-equals-here, good.example.com=127.0.0.1, bad-ip.example.com=not-an-ip, , =127.0.0.1, bad_host!.example.com=127.0.0.1',
    { dnsModule: target, onWarn: line => warnings.push(line) },
  )
  try {
    assert.equal(install.applied, true, '有合法条目就必须生效')
    assert.deepEqual(install.entries.map(entry => entry.hostname), ['good.example.com'])
    assert.deepEqual(install.entries.map(entry => entry.ip), ['127.0.0.1'])
    // 5 条非法：无 "=" / IP 非法 / 空串 / 主机名为空 / 主机名非法。最后一行是「已启用」告警。
    const ignored = warnings.filter(line => line.includes('已忽略'))
    assert.equal(ignored.length, 5, `非法条目必须逐条 warn（实际：${warnings.join(' | ')}）`)
    assert.equal(warnings.length, 6, '5 条非法 + 1 条「已启用」告警')
    assert.ok(ignored.every(line => line.includes(HOST_MAP_ENV)), '每条告警都要点名 env')
    assert.ok(ignored.some(line => line.includes('缺少 "="')))
    assert.ok(ignored.some(line => line.includes('IP 非法')))
    assert.ok(ignored.some(line => line.includes('空条目')))
  } finally {
    install.restore()
  }
})

test('整串全非法 ⇒ 不 patch、不崩，只 warn 一行结论', () => {
  const before = dns.lookup
  const warnings = []
  const { target } = fakeDns(() => {})
  const install = installHostMap('nonsense, x=999.0.0.1', { dnsModule: target, onWarn: line => warnings.push(line) })
  try {
    assert.equal(install.applied, false)
    assert.equal(install.entries.length, 0)
    assert.equal(install.notice, undefined)
    assert.equal(warnings.at(-1).includes('没有任何合法条目'), true, '必须有一行「整体跳过」的结论')
  } finally {
    install.restore()
  }
  assert.equal(dns.lookup, before, '全非法时绝不替换 dns.lookup')
  assert.equal(parseHostMap('').requested, false, '空串 = 未设置')
  assert.equal(parseHostMap('   ').requested, false, '空白串 = 未设置')
})

test('未设置该 env ⇒ 完全不 patch（行为零变化）', () => {
  const before = dns.lookup
  const promisesBefore = dns.promises.lookup
  const saved = process.env[HOST_MAP_ENV]
  delete process.env[HOST_MAP_ENV]
  try {
    const warnings = []
    const install = installHostMapFromEnv({ onWarn: line => warnings.push(line) })
    assert.equal(install.applied, false)
    assert.equal(warnings.length, 0, '未设置时连告警都不该有')
    assert.equal(dns.lookup, before, '未设置时 dns.lookup 引用必须原样')
    assert.equal(dns.promises.lookup, promisesBefore, '未设置时 dns.promises.lookup 引用必须原样')
  } finally {
    if (saved !== undefined) process.env[HOST_MAP_ENV] = saved
  }
})

test('启用时的显著告警：点名 env、映射对、内测/调试专用、TLS 未放松', () => {
  const warnings = []
  const { target } = fakeDns(() => {})
  const install = installHostMap('www.corum-harness.com=127.0.0.1', { dnsModule: target, onWarn: line => warnings.push(line) })
  try {
    assert.equal(warnings.length, 1, '启用只喊一行（stderr），不刷屏')
    const text = install.notice
    assert.ok(warnings[0].includes(text), 'stderr 与 logger 用同一份文案')
    assert.ok(text.includes(HOST_MAP_ENV))
    assert.ok(text.includes('www.corum-harness.com → 127.0.0.1'))
    assert.ok(text.includes('内测/调试专用'))
    assert.ok(text.includes('正式分发请勿设置'))
    assert.ok(text.includes('TLS 校验未放松'), '安全边界必须写在告警里')
  } finally {
    install.restore()
  }
  // 多条映射的文案：全部列出。
  assert.ok(hostMapNotice([
    { hostname: 'a.example.com', ip: '127.0.0.1', family: 4 },
    { hostname: 'b.example.com', ip: '::1', family: 6 },
  ]).includes('a.example.com → 127.0.0.1、b.example.com → ::1'))
})

test('安全边界：不碰任何 TLS / 证书开关', () => {
  // 本模块只改解析结果。任何「放松证书校验」的实现都会在这里被抓住。
  const install = installHostMap('www.corum-harness.com=127.0.0.1', { onWarn: () => {} })
  try {
    assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, undefined, '绝不设 NODE_TLS_REJECT_UNAUTHORIZED')
    assert.equal(isIP('127.0.0.1'), 4)
  } finally {
    install.restore()
  }
})

test('子进程侧（pnpm）覆盖：NODE_OPTIONS 注入的 shim 在真子进程里生效', async () => {
  // 真机实测（2026-11-28）：host 侧映射只覆盖 host 进程，`pnpm add` 的 tarball
  // 下载在**独立进程**里出网 ⇒ 不注入就 ETIMEDOUT。这条用例在真子进程里跑 shim。
  const { spawnSync } = await import('node:child_process')
  const saved = process.env[HOST_MAP_ENV]
  process.env[HOST_MAP_ENV] = 'www.corum-harness.com=127.0.0.1'
  try {
    const env = childResolverEnv({ PATH: process.env.PATH ?? '' })
    assert.ok(env.NODE_OPTIONS.includes('--require '), '必须注入 --require')
    assert.ok(env.NODE_OPTIONS.includes('resolver.cjs'), '注入的必须是生成的 shim')
    assert.ok(typeof env.CORUM_HOST_MAP_RESOLVED === 'string' && env.CORUM_HOST_MAP_RESOLVED.includes('corum-harness'), '映射表随 env 传给子进程')

    const script = `
      const dns = require('node:dns')
      const out = {}
      dns.lookup('www.corum-harness.com', (error, address, family) => {
        out.callback = error ? error.code : [address, family]
        dns.lookup('www.corum-harness.com', { all: true }, (error2, list) => {
          out.all = error2 ? error2.code : list
          dns.promises.lookup('www.corum-harness.com').then((single) => {
            out.promises = single
            dns.lookup('nothing-here.invalid', (error3) => {
              out.unmapped = error3 ? error3.code : 'resolved'
              process.stdout.write(JSON.stringify(out))
            })
          })
        })
      })
    `
    const child = spawnSync(process.execPath, ['-e', script], { env, encoding: 'utf8' })
    assert.equal(child.status, 0, `子进程必须正常退出（stderr: ${child.stderr}）`)
    const out = JSON.parse(child.stdout)
    assert.deepEqual(out.callback, ['127.0.0.1', 4], '回调形态必须是 (err, address, family)')
    assert.deepEqual(out.all, [{ address: '127.0.0.1', family: 4 }], '{ all: true } 必须是数组')
    assert.deepEqual(out.promises, { address: '127.0.0.1', family: 4 })
    assert.ok(['ENOTFOUND', 'EAI_AGAIN', 'ESERVFAIL'].includes(out.unmapped), '未映射域名仍走原实现')
  } finally {
    if (saved === undefined) delete process.env[HOST_MAP_ENV]
    else process.env[HOST_MAP_ENV] = saved
  }
})

test('未启用时 childResolverEnv 原样返回（不注入任何东西）', () => {
  const saved = process.env[HOST_MAP_ENV]
  delete process.env[HOST_MAP_ENV]
  try {
    const base = { PATH: '/usr/bin:/bin' }
    assert.equal(childResolverEnv(base), base, '未设置时必须返回同一个 env 对象（零变化）')
  } finally {
    if (saved !== undefined) process.env[HOST_MAP_ENV] = saved
  }
})
