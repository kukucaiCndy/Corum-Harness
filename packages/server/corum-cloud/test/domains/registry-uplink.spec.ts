import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeEach, describe, expect, it } from 'vitest'

import {
  DEFAULT_UPSTREAM_BASE_URL,
  DEFAULT_UPSTREAM_PACKUMENT_TTL_SECONDS,
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  loadConfig,
  ConfigError,
} from '../../src/config.js'
import { defaultWebBaseUrl } from '../../src/domains/auth/services.js'
import { REGISTRY_BASE_PATH, tarballFileName } from '../../src/domains/market/registry.js'
import { checkReservedName, checkUpstreamReadName } from '../../src/domains/shared/reserved-names.js'
import { RATE_LIMIT_BUCKETS } from '../../src/http/rate-limit.js'
import {
  createUpstreamRegistry,
  isUpstreamEligibleName,
  isUpstreamEligibleTarballFileName,
  rewritePackumentForSelf,
  selfTarballUrl,
  upstreamTarballUrl,
  type UpstreamFetch,
} from '../../src/http/registry-upstream.js'
import { LocalStorage } from '../../src/storage/index.js'
import { FAKE_IP, useTestApp } from '../helpers/app.js'
import { useTestDatabase } from '../helpers/db.js'
import { createFactory, uniqueName } from '../helpers/factory.js'

/**
 * MK‑UP：registry 的 **npm 上游透传**用例（真库 + 真 Fastify，**mock 上游**）。
 *
 * 判据来源：`steps/step-09-ops-and-docs.md` 的 MK‑UP ①–⑧、预审报告 §5。
 * **本文件一次网络请求都不发**：上游由 `UpstreamFetch` 注入（
 * `createUpstreamRegistry({ fetchImpl })`），所以每条判据都是确定性的。
 * 「服务器出网 npm 可达」属部署侧验证（EVIDENCE 里记），不是单测的职责。
 *
 * ## 逐条判据 ↔ 用例
 *
 * | 判据 | 用例 |
 * |---|---|
 * | ③ 读面保留名（`NEVER_PUBLISH` 绝不上游；`@corum/*` 其余放行） | ①② |
 * | ⑤ 本地命中绝不回源（approve 后立刻可见） | ③ |
 * | ① `dist.tarball` 重写指回本源 | ④ |
 * | ⑥ 上游 packument 原样透传（含 `time`，不裁剪） | ④ |
 * | ② tarball 按重写 URL 上游取流 + `Range` | ⑤ / ⑦ |
 * | 上游 404 ⇒ npm 形状 404 | ⑥ |
 * | ④ 上游地址 env 可配 + 缓存 TTL | ⑧ / ⑨ |
 * | 上游不可达 ⇒ **503**（不是 404） | ⑩ |
 * | ⑦ 上游命中不落 `download_events` | ⑪ |
 * | ⑧ 限流沿用现两桶（不新开桶） | ⑫ |
 */

/** 上游 mock 的调用记录 + 可换的应答（每个用例自己设 `respond`）。 */
interface UpstreamProbe {
  calls: Array<{ url: string; headers: Record<string, string> }>
  /** 假时钟（毫秒）：TTL 用例靠它推进窗口，不 sleep。 */
  nowMs: number
  respond: ((url: string, headers: Record<string, string>) => Response | Promise<Response>) | null
}

const probe: UpstreamProbe = { calls: [], nowMs: 1_760_000_000_000, respond: null }

/** mock 上游：记录每次调用（URL + 头），再交给用例给的应答。 */
const fetchImpl: UpstreamFetch = async (url, init) => {
  const headers = init?.headers ?? {}
  probe.calls.push({ url, headers })
  if (probe.respond === null) return jsonResponse({ error: 'not found' }, 404)
  return probe.respond(url, headers)
}

/** 上游配置（与应用里 `config.upstream` 同形；**启用**，因为本文件就是测 uplink）。 */
const UPSTREAM_CONFIG = {
  enabled: true,
  baseUrl: DEFAULT_UPSTREAM_BASE_URL,
  packumentTtlSeconds: DEFAULT_UPSTREAM_PACKUMENT_TTL_SECONDS,
  timeoutMs: DEFAULT_UPSTREAM_TIMEOUT_MS,
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** 造一份「上游形态」的 packument（tarball 指向上游；带 `time` 与几个要被透传的字段）。 */
function upstreamPackument(
  name: string,
  versions: readonly string[],
  options: { tarballBase?: string | undefined } = {},
): Record<string, unknown> {
  const tarballBase = options.tarballBase ?? DEFAULT_UPSTREAM_BASE_URL
  const basename = name.split('/').pop() ?? name
  const versionEntries: Record<string, unknown> = {}
  const time: Record<string, string> = {
    created: '2019-01-01T00:00:00.000Z',
    modified: '2024-06-01T00:00:00.000Z',
  }
  for (const version of versions) {
    versionEntries[version] = {
      name,
      version,
      dependencies: { dep: '^1.0.0' },
      dist: {
        tarball: `${tarballBase}/${name}/-/${basename}-${version}.tgz`,
        shasum: 'aaaabbbb',
        integrity: 'sha512-upstream',
      },
    }
    time[version] = '2023-03-04T05:06:07.000Z'
  }
  return {
    _id: name,
    name,
    'dist-tags': { latest: versions[versions.length - 1] ?? '0.0.0' },
    versions: versionEntries,
    time,
    maintainers: [{ name: 'upstream-maintainer' }],
  }
}

describe('MK‑UP · registry 上游透传（mock 上游，不出网）', () => {
  const database = useTestDatabase()
  const storageRoot = mkdtempSync(join(tmpdir(), 'corum-uplink-'))
  const storage = new LocalStorage(storageRoot)

  // **进程级一个客户端**（缓存挂在它身上 —— 与 `app.ts` 的装配口径一致）
  const upstream = createUpstreamRegistry({
    config: UPSTREAM_CONFIG,
    fetchImpl,
    now: () => probe.nowMs,
  })

  const api = useTestApp({ database, storage, upstream })

  afterAll(() => {
    rmSync(storageRoot, { recursive: true, force: true })
  })

  beforeEach(() => {
    probe.calls = []
    probe.nowMs = 1_760_000_000_000
    probe.respond = null
    api.app.auth.rateLimiter.reset()
  })

  function packumentPath(name: string): string {
    return `${REGISTRY_BASE_PATH}/${name}`
  }

  function tarballPath(name: string, fileName: string): string {
    return `${REGISTRY_BASE_PATH}/${name}/-/${fileName}`
  }

  /** 装配期注入的对外基址（与 `buildApp` 同一个函数 ⇒ 期望值是生产同源的）。 */
  function webBaseUrl(): string {
    return defaultWebBaseUrl(api.config)
  }

  // ───────────────────── 判据③ 读面保留名 ─────────────────────

  it('① NEVER_PUBLISH 保留名 ⇒ 404 且**一次上游请求都不发**（读面仍禁）', async () => {
    // 上游对任何名字都「有包」（这是最强的反证：如果准入失效，这里会 200 上游内容）
    probe.respond = (url) => {
      const name = url.slice(`${DEFAULT_UPSTREAM_BASE_URL}/`.length)
      return jsonResponse(upstreamPackument(name, ['1.0.0']))
    }

    for (const name of ['@corum/corum-tools', '@corum/corum-fs-local', '@corum/corum-ui-renderer']) {
      const res = await api.get(packumentPath(name))
      expect(res.statusCode, name).toBe(404)
      expect(JSON.parse(res.body), name).toEqual({ error: 'not_found' })
      // tarball 面同样不过去
      const tarball = await api.get(
        tarballPath(name, tarballFileName(name, '1.0.0')),
      )
      expect(tarball.statusCode, name).toBe(404)
    }

    expect(probe.calls).toEqual([])
  })

  it('①b `@corum/*` 中非 NEVER_PUBLISH 的名字 ⇒ **读面放行上游**（第三方插件依赖 SDK 的 P0 回归）', async () => {
    // 实测 P0：`@corum/plugin-sdk` 是 npm 上的真实包，第三方插件把它写在 dependencies
    // 里 ⇒ 读面若整段拦 `@corum` scope，装第三方插件在 `pnpm add` 阶段的
    // `GET /registry/@corum%2Fplugin-sdk` 就是 404，插件根本装不上。
    probe.respond = (url) => {
      const name = url.slice(`${DEFAULT_UPSTREAM_BASE_URL}/`.length)
      return jsonResponse(upstreamPackument(name, ['0.7.0']))
    }

    const res = await api.get(packumentPath('@corum/plugin-sdk'))
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body) as {
      versions: Record<string, { dist: { tarball: string } }>
    }
    expect(Object.keys(body.versions)).toEqual(['0.7.0'])
    // tarball 仍然重写指回本源（判据①），客户端不会下一跳直连 npmjs
    expect(body.versions['0.7.0']?.dist.tarball).toBe(
      selfTarballUrl(webBaseUrl(), '@corum/plugin-sdk', 'plugin-sdk-0.7.0.tgz'),
    )
    expect(probe.calls).toHaveLength(1)

    // **写面不动**：同一个名字在注册/上传面仍是保留名（`422 name_reserved`）。
    // 读面放行不因此获得任何写权限 —— 这条对照是本用例的一半价值。
    expect(checkReservedName('@corum/plugin-sdk')).toMatchObject({
      reserved: true,
      ruleId: 'official-scope',
    })
    expect(checkUpstreamReadName('@corum/plugin-sdk')).toMatchObject({ reserved: false })
  })

  it('② 形状准入：畸形名 / 路径穿越尝试一律不上游（白名单正则，不是过滤）', () => {
    // 合法名（允许走上游）
    for (const name of ['lodash', '@scope/pkg', 'left-pad', '@a/b']) {
      expect(isUpstreamEligibleName(name), name).toBe(true)
    }
    // 读面放行 `@corum` scope（第三方插件的运行时依赖 @corum/plugin-sdk 就在其中）
    expect(isUpstreamEligibleName('@corum/plugin-sdk')).toBe(true)
    expect(isUpstreamEligibleName('@corum/x')).toBe(true)
    // 但 NEVER_PUBLISH 读面仍禁（大小写不敏感：citext 口径）
    expect(isUpstreamEligibleName('@corum/corum-tools')).toBe(false)
    expect(isUpstreamEligibleName('@CORUM/corum-tools')).toBe(false)
    // 畸形名 / 穿越尝试
    for (const name of ['../etc/passwd', 'pkg?x=1', 'pkg#frag', '@scope/pkg/extra', '', 'pkg%2f..', '.hidden', '_under']) {
      expect(isUpstreamEligibleName(name), name).toBe(false)
    }
    // tarball 文件名：只放行单段 `.tgz`
    expect(isUpstreamEligibleTarballFileName('pkg-1.0.0.tgz')).toBe(true)
    expect(isUpstreamEligibleTarballFileName('pkg-1.0.0-beta.1.tgz')).toBe(true)
    for (const file of ['../../etc/passwd', 'a.tgz?x=1', 'a/b.tgz', 'a.tar.gz', '']) {
      expect(isUpstreamEligibleTarballFileName(file), file).toBe(false)
    }
  })

  // ───────────────── 判据⑤ 本地命中绝不回源（approve 后立刻可见）─────────────────

  it('③ 上游包被缓存后，本源 approve 同名包 ⇒ 立刻返回**本地** packument，且不再向上游发请求', async () => {
    const name = `@corum-test/${uniqueName('uplink-priority')}`
    probe.respond = () => jsonResponse(upstreamPackument(name, ['9.9.9']))

    // 1) 本地没有 ⇒ 上游的版本列表被透传出来
    const first = await api.get(packumentPath(name))
    expect(first.statusCode).toBe(200)
    const firstBody = JSON.parse(first.body) as { versions: Record<string, unknown> }
    expect(Object.keys(firstBody.versions)).toEqual(['9.9.9'])
    expect(probe.calls).toHaveLength(1)

    // 2) 再请求一次：走上游缓存（TTL 内）⇒ 不再发请求
    const second = await api.get(packumentPath(name))
    expect(second.statusCode).toBe(200)
    expect(probe.calls).toHaveLength(1)

    // 3) 本源「审核通过」同一个包名（= approve 之后立刻可见）
    const factory = createFactory(database.db)
    await factory.publishedPlugin({ name, version: '2.0.0' })

    // 4) 同一个名字再请求 ⇒ **本地**赢：只有 2.0.0，上游的 9.9.9 不存在，
    //    并且上游缓存里那条**没有**被用来「补全」（判据⑤：本地命中绝不回源）
    const third = await api.get(packumentPath(name))
    expect(third.statusCode).toBe(200)
    const thirdBody = JSON.parse(third.body) as {
      versions: Record<string, { dist: { tarball: string } }>
      'dist-tags': Record<string, string>
    }
    expect(Object.keys(thirdBody.versions)).toEqual(['2.0.0'])
    expect(thirdBody['dist-tags']['latest']).toBe('2.0.0')
    expect(probe.calls).toHaveLength(1)
  })

  // ───────────────── 判据① ⑥：重写 tarball + 原样透传 ─────────────────

  it('④ 上游 packument：`dist.tarball` 全部重写指回本源；`time` 等字段**原样**透传', async () => {
    const name = `@corum-test/${uniqueName('uplink-rewrite')}`
    const versions = ['1.0.0', '1.2.0-beta.1']
    const upstreamBody = upstreamPackument(name, versions)
    probe.respond = () => jsonResponse(upstreamBody)

    const res = await api.get(packumentPath(name))
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('application/json')
    const body = JSON.parse(res.body) as {
      name: string
      versions: Record<string, { dist: { tarball: string; shasum: string; integrity: string } }>
      time: Record<string, string>
      'dist-tags': Record<string, string>
      maintainers: unknown
    }

    const basename = name.split('/').pop() ?? name
    for (const version of versions) {
      const expected = selfTarballUrl(webBaseUrl(), name, `${basename}-${version}.tgz`)
      expect(body.versions[version]?.dist.tarball, version).toBe(expected)
      // 反证：重写后**绝不再指向上游**（否则客户端下一跳绕过本源，缓存与审计都失效）
      expect(body.versions[version]?.dist.tarball).not.toContain('registry.npmjs.org')
      // 其它 dist 字段原样（客户端按它们校验字节）
      expect(body.versions[version]?.dist.integrity).toBe('sha512-upstream')
      expect(body.versions[version]?.dist.shasum).toBe('aaaabbbb')
    }

    // 判据⑥：`time`（年龄策略在客户端侧读它）与其它上游字段不裁剪
    expect(body.time).toEqual(upstreamBody.time as Record<string, string>)
    expect(body.time['1.2.0-beta.1']).toBe('2023-03-04T05:06:07.000Z')
    expect(body['dist-tags']).toEqual({ latest: '1.2.0-beta.1' })
    expect(body.maintainers).toEqual([{ name: 'upstream-maintainer' }])
  })

  // ───────────── 判据② tarball 上游取流（含 prerelease 文件名往返）─────────────

  it('⑤ 重写后的 prerelease tarball URL 能反解回上游并流式透传（字节逐字相等）', async () => {
    const name = `@corum-test/${uniqueName('uplink-tarball')}`
    const basename = name.split('/').pop() ?? name
    // 上游那一个文件名（prerelease 形态）—— 重写要**沿用**它，本地的 `parseTarballFileName()`
    // 只吃 semver core，按本地规范名重算会得出一个取不回来的名字
    const fileName = `${basename}-1.2.0-beta.1.tgz`
    const bytes = Buffer.from('pretend-this-is-a-tgz-with-prerelease-version')
    probe.respond = (url) => {
      if (url.endsWith(`/-/${fileName}`)) {
        return new Response(bytes, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream', 'content-length': String(bytes.byteLength) },
        })
      }
      return jsonResponse(upstreamPackument(name, ['1.2.0-beta.1']))
    }

    // 先取 packument（拿到重写后的 URL），再按那个 URL 取 tarball
    const packument = await api.get(packumentPath(name))
    const body = JSON.parse(packument.body) as {
      versions: Record<string, { dist: { tarball: string } }>
    }
    const rewritten = body.versions['1.2.0-beta.1']?.dist.tarball ?? ''
    expect(rewritten.startsWith(webBaseUrl())).toBe(true)

    const path = rewritten.slice(webBaseUrl().length)
    const download = await api.get(path)
    expect(download.statusCode).toBe(200)
    expect(download.headers['content-type']).toBe('application/octet-stream')
    expect(download.headers['content-length']).toBe(String(bytes.byteLength))
    expect(download.rawPayload.equals(bytes)).toBe(true)

    // 上游收到的正是**反解出来的**地址（这就是判据②「按重写 URL 从上游取流」）
    expect(probe.calls[probe.calls.length - 1]?.url).toBe(
      upstreamTarballUrl(DEFAULT_UPSTREAM_BASE_URL, name, fileName),
    )
  })

  it('⑦ `Range` 透传给上游，206 与 `content-range` / `content-length` 原样回给客户端', async () => {
    const name = `@corum-test/${uniqueName('uplink-range')}`
    const fileName = tarballFileName(name, '1.0.0')
    probe.respond = (url, headers) => {
      if (!url.endsWith(fileName)) return jsonResponse({ error: 'not found' }, 404)
      // 上游只在我们真的转了 `Range` 时才回 206（否则 200 整包）
      const range = headers.range
      if (range === 'bytes=0-9') {
        return new Response(Buffer.alloc(10, 1), {
          status: 206,
          headers: { 'content-range': 'bytes 0-9/1000', 'content-length': '10' },
        })
      }
      return new Response(Buffer.alloc(1000, 2), { status: 200, headers: { 'content-length': '1000' } })
    }

    const ranged = await api.get(tarballPath(name, fileName), { headers: { range: 'bytes=0-9' } })
    expect(ranged.statusCode).toBe(206)
    expect(ranged.headers['content-range']).toBe('bytes 0-9/1000')
    expect(ranged.headers['content-length']).toBe('10')
    expect(ranged.rawPayload.byteLength).toBe(10)
    expect(probe.calls[probe.calls.length - 1]?.headers.range).toBe('bytes=0-9')
  })

  // ───────────────────────── 上游 404 透传 ─────────────────────────

  it('⑥ 上游 404 ⇒ 本源也回 404 且响应体是 npm 形状 `{"error":"not_found"}`', async () => {
    const name = `@corum-test/${uniqueName('uplink-missing')}`
    probe.respond = () => jsonResponse({ error: 'Not found' }, 404)

    const res = await api.get(packumentPath(name))
    expect(res.statusCode).toBe(404)
    // 逐字：npm/pnpm 判的是 `body.error === 'not_found'`（不是上游那句 'Not found'）
    expect(JSON.parse(res.body)).toEqual({ error: 'not_found' })

    // tarball 面同样折成同形 404
    const download = await api.get(tarballPath(name, tarballFileName(name, '1.0.0')))
    expect(download.statusCode).toBe(404)
    expect(JSON.parse(download.body)).toEqual({ error: 'not_found' })
  })

  // ───────────────── 判据④ env 可配 + 缓存 TTL ─────────────────

  it('⑧ 配置：上游地址 / 开关 / TTL / 超时全部 env 可配，缺省值 = 公网 npmjs + 300s', () => {
    const base = validEnv()
    const defaults = loadConfig(base)
    expect(defaults.upstream).toEqual({
      enabled: true,
      baseUrl: DEFAULT_UPSTREAM_BASE_URL,
      packumentTtlSeconds: DEFAULT_UPSTREAM_PACKUMENT_TTL_SECONDS,
      timeoutMs: DEFAULT_UPSTREAM_TIMEOUT_MS,
    })

    const custom = loadConfig({
      ...base,
      NPM_UPSTREAM_URL: 'https://mirror.example.com/npm/',
      NPM_UPSTREAM_ENABLED: '0',
      NPM_UPSTREAM_PACKUMENT_TTL_SECONDS: '15',
      NPM_UPSTREAM_TIMEOUT_MS: '1500',
    })
    // 末尾 `/` 在装配期就被归一化掉（否则会拼出 `//pkg`）
    expect(custom.upstream).toEqual({
      enabled: false,
      baseUrl: 'https://mirror.example.com/npm',
      packumentTtlSeconds: 15,
      timeoutMs: 1500,
    })

    // 写错的上游地址 ⇒ 启动即炸（只报键名）
    expect(() => loadConfig({ ...base, NPM_UPSTREAM_URL: 'not-a-url' })).toThrow(ConfigError)
    expect(() => loadConfig({ ...base, NPM_UPSTREAM_URL: 'ftp://example.com' })).toThrow(ConfigError)
    expect(() => loadConfig({ ...base, NPM_UPSTREAM_TIMEOUT_MS: '0' })).toThrow(ConfigError)
  })

  it('⑨ 缓存 TTL：窗口内只打上游一次，过窗口后重新取（假时钟，不 sleep）', async () => {
    const name = `@corum-test/${uniqueName('uplink-ttl')}`
    probe.respond = () => jsonResponse(upstreamPackument(name, ['1.0.0']))

    expect((await api.get(packumentPath(name))).statusCode).toBe(200)
    expect(probe.calls).toHaveLength(1)
    expect((await api.get(packumentPath(name))).statusCode).toBe(200)
    expect(probe.calls).toHaveLength(1)

    // 推进到 TTL 之内（差 1ms）
    probe.nowMs += UPSTREAM_CONFIG.packumentTtlSeconds * 1000 - 1
    expect((await api.get(packumentPath(name))).statusCode).toBe(200)
    expect(probe.calls).toHaveLength(1)

    // 再 2ms ⇒ 越过 TTL ⇒ 重新取上游
    probe.nowMs += 2
    expect((await api.get(packumentPath(name))).statusCode).toBe(200)
    expect(probe.calls).toHaveLength(2)
  })

  // ───────────────── 上游不可达 ⇒ 503（不是 404）─────────────────

  it('⑩ 上游不可达/5xx ⇒ 503 `upstream_unavailable`（**不能**折成 404：pnpm 会把 404 缓存成「包不存在」）', async () => {
    const name = `@corum-test/${uniqueName('uplink-unavailable')}`
    probe.respond = () => {
      throw new Error('connect ECONNREFUSED 10.0.0.1:443')
    }

    const res = await api.get(packumentPath(name))
    expect(res.statusCode).toBe(503)
    expect(JSON.parse(res.body)).toEqual({ error: 'upstream_unavailable' })

    probe.respond = () => new Response('upstream exploded', { status: 502 })
    const res2 = await api.get(packumentPath(name))
    expect(res2.statusCode).toBe(503)

    // tarball 面同样 503
    const download = await api.get(tarballPath(name, tarballFileName(name, '1.0.0')))
    expect(download.statusCode).toBe(503)
  })

  // ───────────────── 判据⑦ 上游命中不落 download_events ─────────────────

  it('⑪ 上游 tarball 命中**不**落 `download_events`（那张表记的是「本源被服务的次数」）', async () => {
    const name = `@corum-test/${uniqueName('uplink-noevent')}`
    const fileName = tarballFileName(name, '1.0.0')
    probe.respond = () =>
      new Response(Buffer.from('upstream-bytes'), { status: 200, headers: { 'content-length': '14' } })

    const before = await countDownloadEvents()
    const res = await api.get(tarballPath(name, fileName))
    expect(res.statusCode).toBe(200)
    const after = await countDownloadEvents()

    expect(after).toBe(before)
  })

  async function countDownloadEvents(): Promise<number> {
    const rows = await database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from download_events',
    )
    return rows[0]?.n ?? -1
  }

  // ───────────────── 判据⑧ 限流沿用现两桶 ─────────────────

  it('⑫ 上游分支沿用现两桶：packument 记 `search`、tarball 记 `download`（不新开第 13 个桶）', async () => {
    const name = `@corum-test/${uniqueName('uplink-ratelimit')}`
    probe.respond = (url) =>
      url.includes('/-/')
        ? new Response(Buffer.from('x'), { status: 200, headers: { 'content-length': '1' } })
        : jsonResponse(upstreamPackument(name, ['1.0.0']))

    // 打满 `search` 桶 ⇒ 上游 packument 分支先 429（证明它记的是 search 桶）
    api.app.auth.rateLimiter.reset()
    const searchLimit = api.config.rateLimits.buckets.search.limit
    for (let index = 0; index < searchLimit; index += 1) {
      api.app.auth.rateLimiter.consume('search', { ip: FAKE_IP })
    }
    const blocked = await api.get(packumentPath(name))
    expect(blocked.statusCode).toBe(429)
    expect(
      (JSON.parse(blocked.body) as { error: { details: { bucket: string } } }).error.details.bucket,
    ).toBe('search')

    // 打满 `download` 桶 ⇒ 上游 tarball 分支同样 429（bucket=download）
    api.app.auth.rateLimiter.reset()
    const downloadLimit = api.config.rateLimits.buckets.download.limit
    for (let index = 0; index < downloadLimit; index += 1) {
      api.app.auth.rateLimiter.consume('download', { ip: FAKE_IP })
    }
    const blockedDownload = await api.get(tarballPath(name, tarballFileName(name, '1.0.0')))
    expect(blockedDownload.statusCode).toBe(429)
    expect(
      (JSON.parse(blockedDownload.body) as { error: { details: { bucket: string } } }).error.details
        .bucket,
    ).toBe('download')

    // 桶清单没变（12 个）—— 判据⑧「不新增桶」
    expect(Object.keys(api.config.rateLimits.buckets).sort()).toEqual(
      [...RATE_LIMIT_BUCKETS].sort(),
    )
    expect(RATE_LIMIT_BUCKETS).toHaveLength(12)
  })

  // ───────────────── 重写函数的纯函数面（缓存不被污染）─────────────────

  it('⑬ `rewritePackumentForSelf()` 是纯函数：不改入参（缓存里那份原文要留到下一个请求）', () => {
    const name = '@scope/pkg'
    const original = upstreamPackument(name, ['1.0.0'])
    const snapshot = JSON.stringify(original)

    const rewritten = rewritePackumentForSelf(original, name, 'https://corum.example.com')
    expect(JSON.stringify(original)).toBe(snapshot)

    const versions = rewritten.versions as Record<string, { dist: { tarball: string } }>
    expect(versions['1.0.0']?.dist.tarball).toBe(
      'https://corum.example.com/api/v1/registry/@scope/pkg/-/pkg-1.0.0.tgz',
    )
    // 原文那条仍是上游地址（没被就地改掉）
    const originalVersions = original.versions as Record<string, { dist: { tarball: string } }>
    expect(originalVersions['1.0.0']?.dist.tarball).toContain('registry.npmjs.org')
  })
})

/**
 * `loadConfig` 的最小合法 env（与 `test/rate-limit.spec.ts` 同一口径）。
 *
 * 密钥必须是**真 Ed25519 对**：`config.ts` 在装配期硬校验（`assertEd25519KeyPair`），
 * 占位串会让「只测 upstream 段」的用例在别处炸，离真因很远。
 */
function validEnv(): NodeJS.ProcessEnv {
  const pair = generateKeyPairSync('ed25519')
  return {
    DATABASE_URL: 'postgresql://test@127.0.0.1:5432/test',
    JWT_KEY_ID: 'kid',
    JWT_PRIVATE_KEY: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    JWT_PUBLIC_KEY: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    JWT_ISSUER: 'iss',
    JWT_AUDIENCE: 'aud',
    IP_HASH_SALT: 's'.repeat(32),
  }
}