import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { eq } from 'drizzle-orm'

import { afterAll, beforeEach, describe, expect, it } from 'vitest'

import { plugins } from '../../src/db/schema.js'
import { defaultWebBaseUrl } from '../../src/domains/auth/services.js'
import {
  compareSemverCore,
  parseTarballFileName,
  REGISTRY_BASE_PATH,
  tarballFileName,
  tarballUrl,
} from '../../src/domains/market/registry.js'
import type { AuditStatus } from '../../src/domains/market/state-machine.js'
import { LocalStorage, pluginTarballKey } from '../../src/storage/index.js'
import { FAKE_IP, useTestApp } from '../helpers/app.js'
import { useTestDatabase } from '../helpers/db.js'
import { createFactory, uniqueName, type TestPlugin, type TestPluginVersion } from '../helpers/factory.js'
import { buildHelloPlugin, helloPluginManifest } from '../helpers/tarball.js'

/**
 * MK‑5 用例：**npm 兼容 registry 子集**（M‑h packument + M‑i tarball）。
 *
 * 判据来源：`docs/user-management/steps/step-04-market-core.md` MK‑5 ①–⑦、`reference/api.md`
 * §5.4（M‑h / M‑i）。全部**实跑**：真 PostgreSQL（`useTestDatabase` 的隔离库）+ 真
 * `LocalStorage`（临时目录里真落 tarball 字节）+ 真 Fastify 实例（`buildApp`，`fakeAuth` 关闭
 * —— registry 面本来就匿名可达，任何用例都**不**伪造身份）。
 *
 * ## 六条判据各自的可证形态（不要用「跑通」代替判据）
 *
 * ① **packument 形状**：`name` / `versions` / `dist-tags.latest` / `time`，且 `dist.tarball`
 *    是**绝对** URL（用 `tarballUrl()` 这个与生产同源的构造器算期望值，不手拼字符串）。
 * ② **只列 approved**：造 5 个状态各一条，packument 里只出现 `approved` 那一个。
 * ③ **`dist.integrity` / `dist.shasum` 与对象存储字节逐字相等**：用例把**真字节**写进
 *    `LocalStorage`，再从存储**读回来**重算 sha512/sha1 与 packument 的两个字段比较；
 *    「改一字节」用例把存储里的一个字节改掉 ⇒ 重算值与 packument 值立刻不等（这条红才证明
 *    上面那条绿有意义）。
 * ④ **非 approved 版本 tarball 404**：`draft` / `submitted` / `rejected` / `yanked` **各一条**
 *    （四个独立用例，不是循环里的一句断言 —— 状态机的四态各自可回归）。
 * ⑤ 真实 `pnpm add`：不在本文件（vitest 里起子进程装包会把门禁变慢且依赖网络栈），
 *    见 `test/registry-pnpm-add.e2e.ts` + 证据文档 `EVIDENCE/step4-registry.md`。
 * ⑥ **404 是 npm 形状** `{"error":"not_found"}`（**不是** BE‑4 信封）—— 用例断言响应体
 *    **逐字相等**，因为客户端就是按这个形状判定的。
 * ⑦ **`Range`**：206 + `content-range` + 精确 `content-length`；越界 416；畸形头忽略（200）。
 *
 * ## 为什么用例不经过上传端点造数据
 *
 * 上传路径（MK‑2）自带门禁与 multipart，跑一次 ~百毫秒，且它自己的用例已经覆盖「服务端复算」。
 * 这里要证的是**读面与存储字节一致**，所以直接把任意字节写进存储、把同一份字节算出的三列写进
 * DB —— 这样「读面有没有原文透出」与「上传有没有算对」是两件独立的事，红在哪边一目了然。
 * （tarball 的内容就是 `buildHelloPlugin()` 造的合法包，不是随机噪声。）
 */

/** packument 的类型化读法（只声明用例读的字段，避免把契约抄一遍）。 */
interface PackumentBody {
  name: string
  'dist-tags': Record<string, string>
  versions: Record<
    string,
    {
      name: string
      version: string
      dist: { tarball: string; shasum: string; integrity: string }
      dsh?: Record<string, unknown>
      corum?: Record<string, unknown>
      dependencies?: Record<string, string>
      optionalDependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
    }
  >
  time: Record<string, string>
}

/** 三个 npm 口径的哈希（与 `upload.ts` 的 `hashTarball()` 逐字同义）。 */
function hashesOf(bytes: Buffer): { sha256: string; integrity: string; shasum: string } {
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    shasum: createHash('sha1').update(bytes).digest('hex'),
  }
}

describe('MK‑5 · npm 兼容 registry（packument + tarball，真库 + 真存储）', () => {
  const database = useTestDatabase()
  const storageRoot = mkdtempSync(join(tmpdir(), 'corum-registry-'))
  const storage = new LocalStorage(storageRoot)
  const api = useTestApp({ database, storage })

  afterAll(() => {
    rmSync(storageRoot, { recursive: true, force: true })
  })

  // 分桶限流是**进程内共享**的：本文件密集打 packument/tarball，不清零会互相顶到 429。
  // 限流本身的判据由本文件最后一个用例单独负责（那一个用例自己把桶打满）。
  beforeEach(() => {
    api.app.auth.rateLimiter.reset()
  })

  /** 造一个「有真 tarball 字节 + 真哈希列」的版本；返回可断言的全部素材。 */
  async function publish(options: {
    name?: string | undefined
    version?: string | undefined
    auditStatus?: AuditStatus | undefined
    pluginStatus?: 'active' | 'yanked' | undefined
    bytes?: Buffer | undefined
    /** 覆盖落库的 manifest（用例要断言「哪些段被原样透出」时用）。 */
    manifest?: Record<string, unknown> | undefined
  } = {}): Promise<{
    plugin: TestPlugin
    version: TestPluginVersion
    bytes: Buffer
    tarballKey: string
    integrity: string
    shasum: string
  }> {
    const name = options.name ?? `@corum-test/${uniqueName('registry')}`
    const version = options.version ?? '1.0.0'
    const bytes = options.bytes ?? buildHelloPlugin({ name, version }).tarball
    const factory = createFactory(database.db)
    // 同一个包名可以有多条用例版本 ⇒ 先查后建（`plugins_name_unique` 是 citext 唯一，
    // 重复 `factory.plugin({name})` 会撞唯一索引）
    const existing = await database.db
      .select()
      .from(plugins)
      .where(eq(plugins.name, name))
      .limit(1)
    const plugin =
      existing[0] ?? (await factory.plugin({ name, status: options.pluginStatus ?? 'active' }))
    const tarballKey = pluginTarballKey(plugin.id, version, plugin.name)
    await storage.put(tarballKey, bytes)
    const hashes = hashesOf(bytes)
    const row = await factory.pluginVersion(plugin, {
      version,
      // manifest 取**包里那一份** package.json（上传路径也是把 manifest 原样落库），
      // 于是 packument 的 `dsh` / `corum` 透出的是真数据而不是夹具默认值
      manifest: options.manifest ?? helloPluginManifest(name, version),
      auditStatus: options.auditStatus ?? 'approved',
      tarballKey,
      tarballSha256: hashes.sha256,
      tarballIntegrity: hashes.integrity,
      tarballShasum: hashes.shasum,
      sizeBytes: bytes.byteLength,
    })
    if ((options.auditStatus ?? 'approved') === 'approved') {
      await database.db
        .update(plugins)
        .set({ latestApprovedVersion: version })
        .where(eq(plugins.id, plugin.id))
    }
    return {
      plugin,
      version: row,
      bytes,
      tarballKey,
      integrity: hashes.integrity,
      shasum: hashes.shasum,
    }
  }

  /** packument 的请求路径（字面形态：`/registry/@scope/name`）。 */
  function packumentPath(name: string): string {
    return `${REGISTRY_BASE_PATH}/${name}`
  }

  /** tarball 的请求路径（与 `dist.tarball` 的 path 部分同一构造器）。 */
  function tarballPath(name: string, version: string): string {
    return `${REGISTRY_BASE_PATH}/${name}/-/${tarballFileName(name, version)}`
  }

  /** 装配期注入的对外基址（`buildApp` 用的是同一个函数，故这是**生产同源**的期望值）。 */
  function expectedWebBaseUrl(): string {
    return defaultWebBaseUrl(api.config)
  }

  // ─────────────────────────── M‑h：packument ───────────────────────────

  it('① packument 形状：name / versions / dist-tags.latest / time，dist.tarball 是绝对 URL', async () => {
    const name = `@corum-test/${uniqueName('packument')}`
    const first = await publish({ name, version: '1.0.0' })
    const second = await publish({ name, version: '2.1.0' })

    const res = await api.get(packumentPath(name))
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('application/json')

    const body = JSON.parse(res.body) as PackumentBody
    expect(body.name).toBe(name)
    expect(Object.keys(body.versions).sort()).toEqual(['1.0.0', '2.1.0'])
    // 判据②：latest = **最新 approved**（按 semver，不按插入顺序、不按字典序）
    expect(body['dist-tags']['latest']).toBe('2.1.0')

    const entry = body.versions['2.1.0']
    expect(entry?.name).toBe(name)
    expect(entry?.version).toBe('2.1.0')
    // 判据①：绝对 URL，且由 `tarballUrl()`（生产同一个构造器）算出期望值
    expect(entry?.dist.tarball).toBe(tarballUrl(expectedWebBaseUrl(), name, '2.1.0'))
    expect(entry?.dist.tarball).toBe(
      `${expectedWebBaseUrl()}${REGISTRY_BASE_PATH}/${name}/-/${tarballFileName(name, '2.1.0')}`,
    )
    expect(entry?.dist.tarball.startsWith('http://')).toBe(true)

    // 判据③：两列与**从对象存储字节重算**的值逐字相等
    const stored = await storage.get(second.tarballKey)
    const recomputed = hashesOf(stored.body)
    expect(entry?.dist.integrity).toBe(recomputed.integrity)
    expect(entry?.dist.shasum).toBe(recomputed.shasum)
    expect(entry?.dist.integrity).toBe(second.integrity)

    // manifest 的 `dsh` / `corum` 段原样透出（api.md M‑h 的可选字段）
    expect(entry?.dsh).toEqual({ client: { platform: 'web' }, bundle: { patch: 'cordis.patch.yml' } })
    expect(entry?.corum).toEqual({ plugin: { api: 1, host: '>=0.1.0 <1.0.0', kind: 'bundle' } })

    // time：每版本一条 + created/modified 两端
    expect(body.time['1.0.0']).toBe(first.version.createdAt.toISOString())
    expect(body.time['created']).toBeDefined()
    expect(body.time['modified']).toBeDefined()
  })

  it('①b 依赖表**原样透出**（pnpm 的传递依赖解析只读 packument；不透出 = 插件装上了却缺模块）', async () => {
    // 实测 P0（2026-11）：`dependencies: {"@corum/plugin-sdk": "^0.7.0"}` 的第三方插件
    // 从本市场装成功后 `node_modules/@corum/` 不存在 —— 因为 pnpm 不读包内 package.json
    // 的依赖段，只认 packument。这条用例钉住三张表的透出（含「非字符串项丢弃」）。
    const name = `@corum-test/${uniqueName('packument-deps')}`
    await publish({
      name,
      version: '1.0.0',
      manifest: {
        ...helloPluginManifest(name, '1.0.0'),
        dependencies: { '@corum/plugin-sdk': '^0.7.0', 'left-pad': '1.3.0' },
        optionalDependencies: { fsevents: '^2.3.3' },
        peerDependencies: { '@deepseek-ai/dsh-client-ui-slots': '^0.1.5' },
      },
    })

    const res = await api.get(packumentPath(name))
    expect(res.statusCode).toBe(200)
    const entry = (JSON.parse(res.body) as PackumentBody).versions['1.0.0']
    expect(entry?.dependencies).toEqual({ '@corum/plugin-sdk': '^0.7.0', 'left-pad': '1.3.0' })
    expect(entry?.optionalDependencies).toEqual({ fsevents: '^2.3.3' })
    expect(entry?.peerDependencies).toEqual({ '@deepseek-ai/dsh-client-ui-slots': '^0.1.5' })

    // 非字符串项丢弃、空表省略（宁可少发一个依赖声明，也不发非法形状）
    const mixed = `@corum-test/${uniqueName('packument-deps-mixed')}`
    await publish({
      name: mixed,
      version: '1.0.0',
      manifest: {
        ...helloPluginManifest(mixed, '1.0.0'),
        dependencies: { 'left-pad': '1.3.0', bogus: 42 },
        optionalDependencies: {},
      },
    })
    const mixedEntry = (JSON.parse((await api.get(packumentPath(mixed))).body) as PackumentBody)
      .versions['1.0.0']
    expect(mixedEntry?.dependencies).toEqual({ 'left-pad': '1.3.0' })
    expect(mixedEntry?.optionalDependencies).toBeUndefined()
    expect(mixedEntry?.peerDependencies).toBeUndefined()
  })

  it('② 只列 approved 版本：draft / submitted / rejected / yanked 一律不出现在 packument 里', async () => {
    const name = `@corum-test/${uniqueName('approved-only')}`
    const approved = await publish({ name, version: '1.0.0', auditStatus: 'approved' })
    await publish({ name, version: '2.0.0', auditStatus: 'draft' })
    await publish({ name, version: '3.0.0', auditStatus: 'submitted' })
    await publish({ name, version: '4.0.0', auditStatus: 'rejected' })
    await publish({ name, version: '5.0.0', auditStatus: 'yanked' })

    const res = await api.get(packumentPath(name))
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body) as PackumentBody
    expect(Object.keys(body.versions)).toEqual(['1.0.0'])
    // latest 必须是 approved 里的最大者的语义：非 approved 的 5.0.0 不能顶上去
    expect(body['dist-tags']['latest']).toBe('1.0.0')
    expect(body.versions['1.0.0']?.dist.integrity).toBe(approved.integrity)
  })

  it('③ 一个 approved 都没有 ⇒ 404（不是「空 versions 的 packument」）', async () => {
    const name = `@corum-test/${uniqueName('no-approved')}`
    await publish({ name, version: '1.0.0', auditStatus: 'draft' })
    const res = await api.get(packumentPath(name))
    expect(res.statusCode).toBe(404)
    expect(JSON.parse(res.body)).toEqual({ error: 'not_found' })
  })

  it('④ 未上架包名 ⇒ 404 且响应体是 npm 兼容形状 {"error":"not_found"}', async () => {
    const res = await api.get(packumentPath(`@corum-test/${uniqueName('missing')}`))
    expect(res.statusCode).toBe(404)
    // **逐字相等**：npm/pnpm 判 `body.error === 'not_found'`，信封形状会让它们误判
    expect(JSON.parse(res.body)).toEqual({ error: 'not_found' })
    // 反证：这里**不是** BE‑4 的信封（`error` 是对象）
    expect(typeof (JSON.parse(res.body) as { error: unknown }).error).toBe('string')
  })

  it('⑤ scope 名的两种线上形态等价：字面 `/@scope/name` 与编码 `/@scope%2fname`', async () => {
    const name = `@corum-test/${uniqueName('encoded')}`
    await publish({ name, version: '1.0.0' })

    const literal = await api.get(`${REGISTRY_BASE_PATH}/${name}`)
    const encoded = await api.get(`${REGISTRY_BASE_PATH}/${encodeURIComponent(name)}`)
    expect(literal.statusCode).toBe(200)
    expect(encoded.statusCode).toBe(200)

    const literalBody = JSON.parse(literal.body) as PackumentBody
    const encodedBody = JSON.parse(encoded.body) as PackumentBody
    expect(encodedBody.name).toBe(name)
    expect(encodedBody.versions).toEqual(literalBody.versions)
    expect(encodedBody['dist-tags']).toEqual(literalBody['dist-tags'])
    // 混写形态（字面 `@` + 小写 `%2f`）：部分客户端的百分号编码大小写与 npm 不同，也必须吃
    const mixed = await api.get(`${REGISTRY_BASE_PATH}/${name.replace('/', '%2f')}`)
    expect(mixed.statusCode).toBe(200)
    expect((JSON.parse(mixed.body) as PackumentBody).name).toBe(name)
  })

  it('⑥ 名字大小写不敏感（citext），但回的是库里的 canonical 名', async () => {
    const name = `@corum-test/${uniqueName('case')}`
    await publish({ name, version: '1.0.0' })
    const res = await api.get(packumentPath(name.toUpperCase()))
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body) as PackumentBody
    // canonical 名：同一个包的两种大小写不能产出两个 dist.tarball 字符串
    expect(body.name).toBe(name)
    expect(body.versions['1.0.0']?.dist.tarball).toBe(tarballUrl(expectedWebBaseUrl(), name, '1.0.0'))
  })

  it('⑦ 插件整体下架（plugins.status=yanked）⇒ packument 与 tarball 一起消失', async () => {
    const name = `@corum-test/${uniqueName('yanked-plugin')}`
    await publish({ name, version: '1.0.0', pluginStatus: 'yanked' })

    const packument = await api.get(packumentPath(name))
    expect(packument.statusCode).toBe(404)
    expect(JSON.parse(packument.body)).toEqual({ error: 'not_found' })

    const tarball = await api.get(tarballPath(name, '1.0.0'))
    expect(tarball.statusCode).toBe(404)
    expect(JSON.parse(tarball.body)).toEqual({ error: 'not_found' })
  })

  // ─────────────────────────── M‑i：tarball ───────────────────────────

  it('⑧ tarball GET 200：字节与对象存储逐字相等 + octet-stream + 精确 content-length', async () => {
    const name = `@corum-test/${uniqueName('tarball')}`
    const published = await publish({ name, version: '1.0.0' })

    const res = await api.get(tarballPath(name, '1.0.0'))
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('application/octet-stream')
    expect(res.headers['accept-ranges']).toBe('bytes')
    expect(res.headers['content-length']).toBe(String(published.bytes.byteLength))
    expect(res.rawPayload.equals(published.bytes)).toBe(true)

    // 下载到的东西必须自证：从**响应体**重算的 sha512 == packument 的 dist.integrity
    const packument = JSON.parse((await api.get(packumentPath(name))).body) as PackumentBody
    expect(hashesOf(res.rawPayload).integrity).toBe(packument.versions['1.0.0']?.dist.integrity)
    expect(hashesOf(res.rawPayload).shasum).toBe(packument.versions['1.0.0']?.dist.shasum)
  })

  it('⑨ Range 单区间：206 + content-range + content-length（首段 / 后缀段 / 尾段）', async () => {
    const name = `@corum-test/${uniqueName('range')}`
    const published = await publish({ name, version: '1.0.0' })
    const size = published.bytes.byteLength
    const path = tarballPath(name, '1.0.0')

    const head = await api.get(path, { headers: { range: 'bytes=0-9' } })
    expect(head.statusCode).toBe(206)
    expect(head.headers['content-range']).toBe(`bytes 0-9/${size}`)
    expect(head.headers['content-length']).toBe('10')
    expect(head.rawPayload.equals(published.bytes.subarray(0, 10))).toBe(true)

    const suffix = await api.get(path, { headers: { range: 'bytes=-16' } })
    expect(suffix.statusCode).toBe(206)
    expect(suffix.headers['content-range']).toBe(`bytes ${size - 16}-${size - 1}/${size}`)
    expect(suffix.headers['content-length']).toBe('16')
    expect(suffix.rawPayload.equals(published.bytes.subarray(size - 16))).toBe(true)

    const openEnded = await api.get(path, { headers: { range: `bytes=${size - 5}-` } })
    expect(openEnded.statusCode).toBe(206)
    expect(openEnded.headers['content-range']).toBe(`bytes ${size - 5}-${size - 1}/${size}`)
    expect(openEnded.rawPayload.equals(published.bytes.subarray(size - 5))).toBe(true)
  })

  it('⑩ Range 越界 ⇒ 416（带 `bytes */size`），且响应不崩', async () => {
    const name = `@corum-test/${uniqueName('range-416')}`
    const published = await publish({ name, version: '1.0.0' })
    const size = published.bytes.byteLength
    const path = tarballPath(name, '1.0.0')

    const past = await api.get(path, { headers: { range: `bytes=${size}-` } })
    expect(past.statusCode).toBe(416)
    expect(past.headers['content-range']).toBe(`bytes */${size}`)

    const reversed = await api.get(path, { headers: { range: 'bytes=100-50' } })
    expect(reversed.statusCode).toBe(416)
    expect(reversed.headers['content-range']).toBe(`bytes */${size}`)
  })

  it('⑪ Range 畸形 / 多区间 / 非 bytes 单位 ⇒ 忽略该头，回 200 整包', async () => {
    const name = `@corum-test/${uniqueName('range-ignore')}`
    const published = await publish({ name, version: '1.0.0' })
    const path = tarballPath(name, '1.0.0')

    for (const header of ['items=0-1', 'bytes=0-1,5-9', 'bytes=abc', 'bytes=', 'bytes=--1']) {
      const res = await api.get(path, { headers: { range: header } })
      expect(res.statusCode, `Range: ${header}`).toBe(200)
      expect(res.headers['content-length']).toBe(String(published.bytes.byteLength))
      expect(res.rawPayload.equals(published.bytes)).toBe(true)
    }
  })

  it('⑫ 文件名不是规范形态 ⇒ 404（不接受任意文件名取任意版本）', async () => {
    const name = `@corum-test/${uniqueName('bad-file')}`
    await publish({ name, version: '1.0.0' })
    const res = await api.get(`${REGISTRY_BASE_PATH}/${name}/-/anything.tgz`)
    expect(res.statusCode).toBe(404)
    expect(JSON.parse(res.body)).toEqual({ error: 'not_found' })
  })

  // ── 判据④：非 approved 版本**各一条**用例（四态，每个状态自己可回归）──

  it('⑬ draft 版本的 tarball ⇒ 404', async () => {
    const name = `@corum-test/${uniqueName('draft')}`
    await publish({ name, version: '1.0.0', auditStatus: 'draft' })
    const res = await api.get(tarballPath(name, '1.0.0'))
    expect(res.statusCode).toBe(404)
    expect(JSON.parse(res.body)).toEqual({ error: 'not_found' })
  })

  it('⑭ submitted 版本的 tarball ⇒ 404', async () => {
    const name = `@corum-test/${uniqueName('submitted')}`
    await publish({ name, version: '1.0.0', auditStatus: 'submitted' })
    const res = await api.get(tarballPath(name, '1.0.0'))
    expect(res.statusCode).toBe(404)
    expect(JSON.parse(res.body)).toEqual({ error: 'not_found' })
  })

  it('⑮ rejected 版本的 tarball ⇒ 404', async () => {
    const name = `@corum-test/${uniqueName('rejected')}`
    await publish({ name, version: '1.0.0', auditStatus: 'rejected' })
    const res = await api.get(tarballPath(name, '1.0.0'))
    expect(res.statusCode).toBe(404)
    expect(JSON.parse(res.body)).toEqual({ error: 'not_found' })
  })

  it('⑯ yanked 版本的 tarball ⇒ 404', async () => {
    const name = `@corum-test/${uniqueName('yanked-version')}`
    await publish({ name, version: '1.0.0', auditStatus: 'yanked' })
    const res = await api.get(tarballPath(name, '1.0.0'))
    expect(res.statusCode).toBe(404)
    expect(JSON.parse(res.body)).toEqual({ error: 'not_found' })
  })

  // ───────────────── 判据③ 的反证：改一个字节必须让校验和对不上 ─────────────────

  it('⑰ 改对象存储里的一个字节 ⇒ 重算的 integrity/shasum 与 packument 透出的值不再相等（测试会红）', async () => {
    const name = `@corum-test/${uniqueName('tamper')}`
    const published = await publish({ name, version: '1.0.0' })

    const before = JSON.parse((await api.get(packumentPath(name))).body) as PackumentBody
    expect(before.versions['1.0.0']?.dist.integrity).toBe(published.integrity)

    // 改动**一个字节**（不是整包换掉）：只要多/少/改一个字节，sha512 与 sha1 都必须变
    const tampered = Buffer.from(published.bytes)
    tampered[Math.floor(tampered.byteLength / 2)] = (tampered[Math.floor(tampered.byteLength / 2)] ?? 0) ^ 0xff
    await storage.put(published.tarballKey, tampered)

    const after = JSON.parse((await api.get(packumentPath(name))).body) as PackumentBody
    const stored = await storage.get(published.tarballKey)
    const recomputed = hashesOf(stored.body)

    // 库里那两列**没变**（读面是原文透出，不是每次重算 —— 见 registry.ts 文件头③）
    expect(after.versions['1.0.0']?.dist.integrity).toBe(before.versions['1.0.0']?.dist.integrity)
    // 而「从对象存储字节重算」的值已经对不上 ⇒ 判据本身可红
    expect(recomputed.integrity).not.toBe(after.versions['1.0.0']?.dist.integrity)
    expect(recomputed.shasum).not.toBe(after.versions['1.0.0']?.dist.shasum)

    // 下载面也不替数据「美化」：客户端拿到的就是被改掉的字节（它自己的 integrity 校验会拦住）
    const download = await api.get(tarballPath(name, '1.0.0'))
    expect(download.statusCode).toBe(200)
    expect(download.rawPayload.equals(tampered)).toBe(true)
  })

  // ─────────────────────────── ⑱ 限流（download 桶）───────────────────────────

  it('⑱ tarball GET 走 `download` 桶（按 IP）：打满 ⇒ 429 + 信封里的 bucket=download', async () => {
    const name = `@corum-test/${uniqueName('ratelimit')}`
    await publish({ name, version: '1.0.0' })
    const path = tarballPath(name, '1.0.0')

    api.app.auth.rateLimiter.reset()
    const limit = api.config.rateLimits.buckets.download.limit
    for (let index = 0; index < limit; index += 1) {
      const decision = api.app.auth.rateLimiter.consume('download', { ip: FAKE_IP })
      expect(decision.allowed, `第 ${index + 1} 次应放行`).toBe(true)
    }

    const blocked = await api.get(path)
    expect(blocked.statusCode).toBe(429)
    const body = JSON.parse(blocked.body) as {
      error: { code: string; details: { bucket: string; dimension: string } }
    }
    expect(body.error.code).toBe('rate_limited')
    // 证明这条路由记的是 **download** 桶（而不是跟着 packument 落到 search 桶）
    expect(body.error.details.bucket).toBe('download')
    expect(body.error.details.dimension).toBe('ip')
  })

  // ─────────────────────────── 纯函数（不做 DB/HTTP）───────────────────────────

  it('⑲ 纯函数：parseTarballFileName / tarballFileName / compareSemverCore', () => {
    expect(tarballFileName('@scope/pkg', '1.2.3')).toBe('pkg-1.2.3.tgz')
    expect(tarballFileName('plain', '0.0.1')).toBe('plain-0.0.1.tgz')
    expect(parseTarballFileName('@scope/pkg', 'pkg-1.2.3.tgz')).toBe('1.2.3')
    // 非规范形态一律 null：包名对不上、版本不是 core、后缀不是 .tgz
    expect(parseTarballFileName('@scope/pkg', 'other-1.2.3.tgz')).toBeNull()
    expect(parseTarballFileName('@scope/pkg', 'pkg-1.2.3-beta.1.tgz')).toBeNull()
    expect(parseTarballFileName('@scope/pkg', 'pkg-1.2.3.tar.gz')).toBeNull()
    expect(parseTarballFileName('@scope/pkg', 'pkg-1.2.tgz')).toBeNull()

    expect(compareSemverCore('1.0.0', '2.0.0')).toBeLessThan(0)
    expect(compareSemverCore('1.10.0', '1.9.0')).toBeGreaterThan(0)
    expect(compareSemverCore('1.0.1', '1.0.1')).toBe(0)
    // 字典序会答错的用例（`"10" < "9"`）—— 这条证明比较不是字符串比较
    expect(compareSemverCore('10.0.0', '9.0.0')).toBeGreaterThan(0)
  })
})