import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeEach, describe, expect, it } from 'vitest'

import { hashIp } from '../../src/domains/auth/tokens.js'
import {
  REGISTRY_BASE_PATH,
  tarballFileName,
} from '../../src/domains/market/registry.js'
import { LocalStorage, pluginTarballKey } from '../../src/storage/index.js'
import { API, bearer } from '../auth/support.js'
import { FAKE_IP, useTestApp } from '../helpers/app.js'
import { useTestDatabase } from '../helpers/db.js'
import { createFactory, uniqueName, type TestPlugin, type TestPluginVersion } from '../helpers/factory.js'
import { buildHelloPlugin } from '../helpers/tarball.js'

/**
 * **MK‑8 ①②④ 的写入面用例**（真 PostgreSQL + 真 `LocalStorage` + 真 `buildApp()`）。
 *
 * 判据来源：`docs/user-management/steps/step-04-market-core.md` MK‑8 ①–④、
 * `reference/api.md` §5.4 M‑i / M‑j、`reference/data-model.md` §6.1 + §6.6。
 *
 * 四组判据各自的可证形态（**不要**用「跑通」代替判据）：
 *
 * ① **tarball GET 落一条 `kind='tarball'`**：请求一个 approved 版本的 tarball，`download_events`
 *    里恰好一条该 `(plugin_id, version_id)` 的行；404 / 416 的请求**一条都不落**（那是「没下载到」）。
 * ② **`POST /market/install-events` 落 `kind='install'` + 去重**：同一 `installId` 报两次 ⇒
 *    仍 1 行（第二次 `recorded:false`）；不同 `installId`、以及同一 `installId` 但**不同版本**
 *    ⇒ 各 1 行（去重键含 version，MK‑8 ② 的原文）。
 * ③（在 `stats-jobs.spec.ts`）7 日滚动聚合回灌 `plugins.weekly_downloads`。
 * ④ **`ip_hash` 只存 HMAC**：库里 `octet_length(ip_hash)=32`，且逐字等于
 *    `HMAC-SHA256(key=config.ipHashSalt, msg=请求来源 IP)`；明文 IP 在整张表里**搜不到**。
 *
 * 「明文 IP 搜不到」这一条是**可证伪**的判据：它把 `bytea` 按 escape 文本化后扫一遍
 * `203.0.113.10`（`FAKE_IP`）—— 如果哪天有人把 `ip_hash` 换成裸 IP 的 UTF-8 字节，这条立刻红。
 */

interface EventRow {
  plugin_id: string
  version_id: string | null
  kind: string
  install_id: string | null
  ip_bytes: number | null
  ip_hex: string | null
}

describe('MK‑8 · 统计写入（tarball / install 两档 + ip_hash 只存 HMAC）', () => {
  const database = useTestDatabase()
  const storageRoot = mkdtempSync(join(tmpdir(), 'corum-stats-events-'))
  const storage = new LocalStorage(storageRoot)
  const api = useTestApp({ database, storage })

  // 分桶限流是进程内共享的：本文件会反复打 tarball（`download` 桶）与 install-events
  // （同一个 `download` 桶），不清零会互相顶到 429 —— 限流判据不属于本文件。
  beforeEach(() => {
    api.app.auth.rateLimiter.reset()
  })

  afterAll(() => {
    rmSync(storageRoot, { recursive: true, force: true })
  })

  /** 造一个 uploaded 且有真 tarball 字节的版本（写法与 `registry.spec.ts` 的 `publish()` 同形）。 */
  async function publish(options: {
    auditStatus?: 'approved' | 'draft' | undefined
    version?: string | undefined
    plugin?: TestPlugin | undefined
  } = {}): Promise<{
    plugin: TestPlugin
    version: TestPluginVersion
    bytes: Buffer
    tarballKey: string
  }> {
    const factory = createFactory(database.db)
    const plugin = options.plugin ?? (await factory.plugin({ name: `@corum-test/${uniqueName('stats')}` }))
    const version = options.version ?? '1.0.0'
    const bytes = buildHelloPlugin({ name: plugin.name, version }).tarball
    const tarballKey = pluginTarballKey(plugin.id, version, plugin.name)
    await storage.put(tarballKey, bytes)
    const row = await factory.pluginVersion(plugin, {
      version,
      tarballKey,
      auditStatus: options.auditStatus ?? 'approved',
      sizeBytes: bytes.byteLength,
    })
    return { plugin, version: row, bytes, tarballKey }
  }

  function tarballPath(name: string, version: string): string {
    return `${REGISTRY_BASE_PATH}/${name}/-/${tarballFileName(name, version)}`
  }

  /** 读某个插件的全部事件（真值只看库，不看接口回显）。 */
  async function eventsOf(pluginId: string): Promise<EventRow[]> {
    return database.sql.unsafe<EventRow[]>(
      `select plugin_id, version_id, kind, install_id,
              octet_length(ip_hash) as ip_bytes,
              encode(ip_hash, 'hex') as ip_hex
         from public.download_events
        where plugin_id = $1
        order by id`,
      [pluginId],
    )
  }

  /**
   * 全表扫一遍「明文 IP 是否存在」（判据④的第二条腿）。
   *
   * 用 `position(bytea in bytea)` 而不是 `convert_from(ip_hash,'UTF8')`：HMAC 摘要是**任意**
   * 32 字节，绝大多数不是合法 UTF-8，`convert_from` 会当场 22021 报错 —— 那条 SQL 测的是
   * 「摘要能不能被当文本读」，不是「明文在不在」。`position` 在字节层比较，任何摘要都不会炸。
   */
  async function plaintextIpRows(ip: string): Promise<number> {
    const rows = await database.sql.unsafe<Array<{ n: number }>>(
      `select count(*)::int as n from public.download_events
        where position(convert_to($1, 'UTF8') in ip_hash) > 0`,
      [ip],
    )
    return Number(rows[0]?.n ?? 0)
  }

  it('① tarball GET 成功 ⇒ 落一条 kind=tarball（plugin_id/version_id 指对）', async () => {
    const { plugin, version } = await publish()
    const res = await api.get(tarballPath(plugin.name, version.version))
    expect(res.statusCode).toBe(200)

    const rows = await eventsOf(plugin.id)
    expect(rows).toHaveLength(1)
    const row = rows[0]
    expect(row?.kind).toBe('tarball')
    expect(row?.plugin_id).toBe(plugin.id)
    expect(row?.version_id).toBe(version.id)
    // install_id 只属于 install 档（tarball 事件没有它）
    expect(row?.install_id).toBeNull()
  })

  it('① 404（非 approved 版本）与 416（越界 Range）都不落事件', async () => {
    const draft = await publish({ auditStatus: 'draft' })
    const notFound = await api.get(tarballPath(draft.plugin.name, draft.version.version))
    expect(notFound.statusCode).toBe(404)
    expect(await eventsOf(draft.plugin.id)).toHaveLength(0)

    const approved = await publish()
    const unsatisfiable = await api.get(tarballPath(approved.plugin.name, approved.version.version), {
      headers: { range: 'bytes=999999999-1000000000' },
    })
    expect(unsatisfiable.statusCode).toBe(416)
    expect(await eventsOf(approved.plugin.id)).toHaveLength(0)
  })

  it('① 206（Range 命中）也算一次下载：只落一条，不因分块重复计数', async () => {
    const { plugin, version } = await publish()
    const res = await api.get(tarballPath(plugin.name, version.version), {
      headers: { range: 'bytes=0-9' },
    })
    expect(res.statusCode).toBe(206)
    expect(await eventsOf(plugin.id)).toHaveLength(1)
  })

  it('④ ip_hash 是 32 字节 HMAC（与 hashIp(config.ipHashSalt, ip) 逐字相等），库里搜不到明文 IP', async () => {
    const { plugin, version } = await publish()
    expect((await api.get(tarballPath(plugin.name, version.version))).statusCode).toBe(200)

    const rows = await eventsOf(plugin.id)
    const expected = hashIp(database.config.ipHashSalt, FAKE_IP).toString('hex')
    expect(rows[0]?.ip_bytes).toBe(32)
    expect(rows[0]?.ip_hex).toBe(expected)

    // 可证伪的反面：明文 IP 的 UTF-8 字节在整张表里一行都不该出现
    expect(await plaintextIpRows(FAKE_IP)).toBe(0)
  })

  it('② POST /market/install-events ⇒ 202 + 落一条 kind=install（install_id/version 指对，ip_hash 也是 HMAC）', async () => {
    const { plugin, version } = await publish()
    const res = await api.post(`${API}/market/install-events`, {
      name: plugin.name,
      version: version.version,
      installId: 'inst-0001',
      outcome: 'installed',
    })
    expect(res.statusCode).toBe(202)
    expect(res.json<{ accepted: boolean; recorded: boolean }>()).toEqual({
      accepted: true,
      recorded: true,
    })

    const rows = await eventsOf(plugin.id)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.kind).toBe('install')
    expect(rows[0]?.install_id).toBe('inst-0001')
    expect(rows[0]?.version_id).toBe(version.id)
    expect(rows[0]?.ip_hex).toBe(hashIp(database.config.ipHashSalt, FAKE_IP).toString('hex'))
  })

  it('② 去重：同一 installId+plugin+version 报两次 ⇒ 仍 1 行，第二次 recorded=false（仍 202）', async () => {
    const { plugin, version } = await publish()
    const body = { name: plugin.name, version: version.version, installId: 'inst-dup', outcome: 'installed' }

    const first = await api.post(`${API}/market/install-events`, body)
    const second = await api.post(`${API}/market/install-events`, body)
    expect(first.statusCode).toBe(202)
    expect(second.statusCode).toBe(202)
    expect(first.json<{ recorded: boolean }>().recorded).toBe(true)
    expect(second.json<{ recorded: boolean }>().recorded).toBe(false)
    expect(await eventsOf(plugin.id)).toHaveLength(1)
  })

  it('② 去重键含 version：同一 installId + 不同版本 ⇒ 各落一行；不同 installId 同版本 ⇒ 也各落一行', async () => {
    const factory = createFactory(database.db)
    const plugin = await factory.plugin({ name: `@corum-test/${uniqueName('stats-ver')}` })
    const v1 = await publish({ plugin, version: '1.0.0' })
    const v2 = await publish({ plugin, version: '2.0.0' })

    for (const version of [v1.version.version, v2.version.version]) {
      const res = await api.post(`${API}/market/install-events`, {
        name: plugin.name,
        version,
        installId: 'inst-same',
        outcome: 'installed',
      })
      expect(res.statusCode).toBe(202)
    }
    await api.post(`${API}/market/install-events`, {
      name: plugin.name,
      version: v1.version.version,
      installId: 'inst-other',
      outcome: 'installed',
    })

    const rows = await eventsOf(plugin.id)
    expect(rows).toHaveLength(3)
    expect(rows.every((row) => row.kind === 'install')).toBe(true)
    expect(rows.map((row) => row.install_id).sort()).toEqual([
      'inst-other',
      'inst-same',
      'inst-same',
    ])
  })

  it('② 入参/目标校验：缺 installId ⇒ 400；包不存在或版本不存在 ⇒ 404；两者都不落行', async () => {
    const { plugin, version } = await publish()

    const missing = await api.post(`${API}/market/install-events`, {
      name: plugin.name,
      version: version.version,
      outcome: 'installed',
    })
    expect(missing.statusCode).toBe(400)

    const noPlugin = await api.post(`${API}/market/install-events`, {
      name: `@corum-test/nope-${uniqueName('x')}`,
      version: '1.0.0',
      installId: 'inst-1',
      outcome: 'installed',
    })
    expect(noPlugin.statusCode).toBe(404)
    expect(noPlugin.json<{ error: { code: string } }>().error.code).toBe('not_found')

    const noVersion = await api.post(`${API}/market/install-events`, {
      name: plugin.name,
      version: '9.9.9',
      installId: 'inst-2',
      outcome: 'installed',
    })
    expect(noVersion.statusCode).toBe(404)

    expect(await eventsOf(plugin.id)).toHaveLength(0)
  })

  it('② 公开写面：匿名可达（不挂 bearer），带一个坏 token 也不影响', async () => {
    const { plugin, version } = await publish()
    const res = await api.post(
      `${API}/market/install-events`,
      { name: plugin.name, version: version.version, installId: 'inst-anon', outcome: 'installed' },
      { headers: bearer('not-a-real-token') },
    )
    expect(res.statusCode).toBe(202)
    expect(await eventsOf(plugin.id)).toHaveLength(1)
  })
})