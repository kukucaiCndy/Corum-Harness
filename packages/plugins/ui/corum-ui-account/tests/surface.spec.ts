/**
 * DT‑3 的**可执行判据**（源码形状 + 客户端行为）。
 *
 * | 判据 | 断言位置 |
 * |---|---|
 * | ①② 红线 1：不把账户状态挂在 window 上 | `禁窗挂载` |
 * | ② 红线 4：消费方不经 `ctx.get` 现取本服务（本包自身也不写） | `禁裸取服务` |
 * | ③ 服务名只注册一次（`super(ctx, …)` 恰好一处） | `服务注册唯一` |
 * | ④ 构建三步齐全（`tsc -b` + `tsdown` + inline-css） | `构建三步` |
 * | ⑤ 双层信封拆解 + 异常收敛成失败信封（**不抛**） | `客户端信封` |
 *
 * 注：本文件里**不写出**那两条 grep 判据的逐字 token（否则审计命令会命中测试文件
 * 自身，判据就失效了——本项目已因此踩过三次）。需要比较的字符串在断言里**拼**出来。
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { createAccountClient } from '../src/client/client.ts'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'

const PKG_ROOT = new URL('../', import.meta.url).pathname
const SRC = join(PKG_ROOT, 'src')

/** 读 `src` 下全部 `.ts`（含子目录）。 */
function sourceFiles(): { name: string; text: string }[] {
  return readdirSync(SRC, { withFileTypes: true, recursive: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.ts'))
    .map(entry => {
      const path = join(entry.parentPath ?? SRC, entry.name)
      return { name: path.slice(SRC.length), text: readFileSync(path, 'utf8') }
    })
}

describe('源码形状守卫（红线 1 / 4）', () => {
  it('禁窗挂载：src 里没有 window 级的账户状态全局', () => {
    const offenders = sourceFiles()
      .filter(file => /window\.__\w*account/i.test(file.text))
      .map(file => file.name)
    expect(offenders).toEqual([])
  })

  it('禁裸取：不出现现取本服务的写法（红线 4）', () => {
    // 逐字 token 在这里**拼**出来：直接写进本文件会让审计 grep 命中测试自身。
    const bare = `ctx.get(${JSON.stringify('accountState')})`
    const offenders = sourceFiles()
      .filter(file => file.text.includes(bare.replaceAll('"', '\'')))
      .map(file => file.name)
    expect(offenders).toEqual([])
  })

  it('服务注册唯一：super(ctx, ACCOUNT_STATE_SERVICE) 恰好一处', () => {
    const hits = sourceFiles().flatMap(file => {
      // 只数**代码行**（去掉注释与字符串字面量），否则文档里的同形写法会被误判。
      const code = file.text
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '')
        .replace(/'(?:[^'\\]|\\.)*'/g, "''")
        .replace(/"(?:[^"\\]|\\.)*"/g, '""')
      const count = code.match(/super\(ctx,\s*ACCOUNT_STATE_SERVICE\)/g) ?? []
      return count.map(() => file.name)
    })
    expect(hits).toEqual(['/client/service.ts'])
  })

  it('服务名是不可变的字符串字面量（跨 bundle 必须逐字一致）', () => {
    const service = readFileSync(join(SRC, 'client/service.ts'), 'utf8')
    expect(service).toContain("export const ACCOUNT_STATE_SERVICE = 'accountState'")
  })

  it('插件入口三件套齐备（name / inject / apply），且 inject 只要 connection', () => {
    const entry = readFileSync(join(SRC, 'client/index.ts'), 'utf8')
    expect(entry).toContain("export const name = '@corum/corum-ui-account'")
    expect(entry).toContain("export const inject = ['connection']")
    expect(entry).toContain('export function apply(ctx: Context): void')
  })

  it('构建三步齐全（tsc -b + tsdown + corum-inline-css）', () => {
    const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
    expect(pkg.scripts.build).toBe('tsc -b && tsdown && corum-inline-css')
  })
})

describe('createAccountClient —— 双层信封与失败收敛', () => {
  /** 造一个只实现 `rpc.call` 的假 connection。 */
  function fakeConnection(answer: (endpoint: string, payload: unknown) => unknown): ConnectionHandle {
    return {
      rpc: {
        call: async (channel: string, endpoint: string, payload: unknown) => {
          expect(channel).toBe('/api')
          return answer(endpoint, payload)
        },
      },
    } as unknown as ConnectionHandle
  }

  it('成功：传输层 {ok:true,value} 里再拆 host 信封，返回 data', async () => {
    const client = createAccountClient(fakeConnection(() => ({
      ok: true,
      value: { ok: true, data: { authorized: false } },
    })))
    const result = await client.authStatus()
    expect(result).toEqual({ ok: true, data: { authorized: false } })
  })

  it('wire 形状：endpoint 是 corumAccount/<method>（避开官方 account 争用），零形参方法发 { args: {} }', async () => {
    const seen: { endpoint: string; payload: unknown }[] = []
    const client = createAccountClient(fakeConnection((endpoint, payload) => {
      seen.push({ endpoint, payload })
      return { ok: true, value: { ok: true, data: { authorized: true } } }
    }))
    await client.authStatus()
    expect(seen[0]?.endpoint).toBe('corumAccount/authStatus')
    expect(seen[0]?.payload).toEqual({ args: {} })
  })

  it('host 失败信封原样上抛（error 码与 message 都不改写）', async () => {
    const client = createAccountClient(fakeConnection(() => ({
      ok: true,
      value: { ok: false, error: 'network', message: '连不上云端' },
    })))
    const result = await client.getProfile()
    expect(result).toEqual({ ok: false, error: 'network', message: '连不上云端' })
  })

  it('传输层失败折成同形失败信封（error = 传输码）', async () => {
    const client = createAccountClient(fakeConnection(() => ({
      ok: false,
      error: { code: 'gateway/method-not-found', message: '没有这个方法' },
    })))
    const result = await client.listMyPlugins()
    expect(result).toEqual({ ok: false, error: 'gateway/method-not-found', message: '没有这个方法' })
  })

  it('rpc.call reject 也收敛成失败信封（不许冒成未捕获拒绝 ⇒ 零 console error）', async () => {
    const client = createAccountClient({
      rpc: { call: async () => { throw new Error('connection generation lost') } },
    } as unknown as ConnectionHandle)
    const result = await client.authStart()
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('transport')
  })

  it('返回值不是信封 ⇒ bad-envelope（而不是把假数据当成功）', async () => {
    const client = createAccountClient(fakeConnection(() => ({ ok: true, value: { hello: 'world' } })))
    const result = await client.refresh()
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('bad-envelope')
  })

  it('形参包装：单标量 authPoll 发 { args: { deviceCode } }；单对象形参方法必须包在形参名 request 下（A/B 回归守卫）', async () => {
    const seen: unknown[] = []
    const client = createAccountClient(fakeConnection((_endpoint, payload) => {
      seen.push(payload)
      return { ok: true, value: { ok: true, data: { status: 'pending' } } }
    }))
    await client.authPoll('dc-1')
    await client.updateProfile({ displayName: '甲' })
    await client.changePassword({ oldPassword: 'o', newPassword: 'n' })
    await client.signOut({ allDevices: true })
    expect(seen[0]).toEqual({ args: { deviceCode: 'dc-1' } })
    // typert 描述符按形参名生成：updateProfile(request)/changePassword(request)/signOut(request)
    // 期望顶层键 request；扁平塞载荷会报 unexpected …（Step 6 真机 A/B 缺陷）。
    expect(seen[1]).toEqual({ args: { request: { displayName: '甲' } } })
    expect(seen[2]).toEqual({ args: { request: { oldPassword: 'o', newPassword: 'n' } } })
    expect(seen[3]).toEqual({ args: { request: { allDevices: true } } })
  })

  /**
   * DT‑9 的形参包装（Step 6 教训② 的第二次投影）。
   *
   * `listReviews` 是**单标量**形参（host 声明 `listReviews(pluginName)`）⇒ 按名发；
   * 其余三个是单对象形参 `request` ⇒ 必须包在 `request` 下。两种形状混用的代价是真机
   * 报 `args fields do not match the descriptor`，而单测里只要断言 payload 就能拦住。
   */
  it('DT-9：listReviews 按标量名发，submit/edit/deleteReview 包在 request 下', async () => {
    const seen: { endpoint: string; payload: unknown }[] = []
    const client = createAccountClient(fakeConnection((endpoint, payload) => {
      seen.push({ endpoint, payload })
      return {
        ok: true,
        value: {
          ok: true,
          data: {
            average: null,
            count: 0,
            distribution: { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 },
            reviews: [],
            mineReviewId: null,
            viewerIsAuthor: false,
          },
        },
      }
    }))
    await client.listReviews('corum-market-probe')
    await client.submitReview({ pluginName: 'corum-market-probe', rating: 5, body: '好' })
    await client.editReview({ reviewId: 'rev_1', rating: 4 })
    await client.deleteReview('rev_1')
    expect(seen[0]?.endpoint).toBe('corumAccount/listReviews')
    expect(seen[0]?.payload).toEqual({ args: { pluginName: 'corum-market-probe' } })
    expect(seen[1]?.endpoint).toBe('corumAccount/submitReview')
    expect(seen[1]?.payload).toEqual({ args: { request: { pluginName: 'corum-market-probe', rating: 5, body: '好' } } })
    expect(seen[2]?.endpoint).toBe('corumAccount/editReview')
    expect(seen[2]?.payload).toEqual({ args: { request: { reviewId: 'rev_1', rating: 4 } } })
    expect(seen[3]?.endpoint).toBe('corumAccount/deleteReview')
    expect(seen[3]?.payload).toEqual({ args: { request: { reviewId: 'rev_1' } } })
  })
})