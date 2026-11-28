import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { eq } from 'drizzle-orm'

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import type { PluginUploadResponse } from '@corum/corum-cloud-contract'

import { pluginVersions, plugins } from '../../src/db/schema.js'
import {
  PLUGIN_TARBALL_FIELD,
  PLUGIN_TARBALL_MAX_BYTES,
  UPLOAD_ERROR_CODES,
} from '../../src/domains/market/upload.js'
import { pluginIconKey, pluginReadmeKey, pluginTarballKey, LocalStorage } from '../../src/storage/index.js'
import { API, bearer } from '../auth/support.js'
import { createTestApp, useTestApp, type InjectResponse, type TestApp } from '../helpers/app.js'
import { useTestDatabase } from '../helpers/db.js'
import { createFactory, uniqueName } from '../helpers/factory.js'
import {
  buildHelloPlugin,
  buildPluginTarball,
  helloPluginManifest,
  pngBytes,
} from '../helpers/tarball.js'

/**
 * MK‑2 / MK‑3 用例：**上传端点 + 服务端门禁**（api.md M‑a / M‑b）。
 *
 * 判据来源：`docs/user-management/steps/step-04-market-core.md` MK‑2 ①–⑥ 与 MK‑3 ①–⑦。
 * 全部**实跑**：真 PostgreSQL（`useTestDatabase` 的隔离库）+ 真 `LocalStorage`（临时目录）+
 * 真 Bearer 令牌（`app.auth.tokens.sign()`，不是伪造 actor）。
 *
 * 每个用例都在验一条**不可交换**的顺序判据：
 *  · 上传链必须在**门禁之后**才落对象存储 ⇒ 「坏包」用例同时断言「对象存储没有新对象」；
 *  · 三列哈希必须由**服务端复算**（F‑7）⇒ 用例自己按服务端字节算一遍做等值断言，
 *    而不是看客户端有没有把值传进来（客户端**根本没有**这个字段）；
 *  · `audit_status` 建档即 `draft`。
 *
 * 规则 id（`B.*` / `SEC-9-*` 那些字面量）只出现在**用例的断言**里：生产 `src/` 下除
 * `src/gate/verify-plugin.ts` 外不得出现（见 `test/gate/rule-codes.spec.ts` 的守卫）。
 */

/** multipart 边界（与解析器的子集对齐：只要 boundary 一致，值本身无关）。 */
const BOUNDARY = 'corumPluginUploadBoundary'

/** 门禁规则码在用例里的最小形态（**只在断言里**出现，不在 src 里）。 */
interface GateIssueShape {
  pkg: string
  rule: string
  message: string
}

/** 上传端点的错误信封（`details.gate` 是 MK‑3 的透传位）。 */
interface UploadErrorBody {
  error: {
    code: string
    message: string
    details?: Record<string, unknown> | undefined
  }
}

/** `details.gate` 的类型化读法（`details` 是开放对象，契约层如此）。 */
function gateOf(body: UploadErrorBody): {
  errors: GateIssueShape[]
  warnings: GateIssueShape[]
} | null {
  const gate = body.error.details?.['gate']
  if (gate === undefined || gate === null || typeof gate !== 'object') return null
  return gate as { errors: GateIssueShape[]; warnings: GateIssueShape[] }
}

/**
 * 本仓宿主版本（`packages/desktop/package.json` 的 `version`）—— 门禁脚本 `hostVersion()`
 * 的事实源。用来判「报错里的宿主版本是**注入值**还是脚本自己读到的值」。
 */
function repoHostVersion(): string {
  const manifest = JSON.parse(
    readFileSync(new URL('../../../../desktop/package.json', import.meta.url), 'utf8'),
  ) as { version?: unknown }
  if (typeof manifest.version !== 'string') {
    throw new Error('packages/desktop/package.json 缺 version —— 门禁的宿主版本基准无从取值')
  }
  return manifest.version
}

describe('MK‑2/MK‑3 · 插件上传与门禁（M‑a / M‑b，真库 + 真存储 + 真门禁）', () => {
  const database = useTestDatabase()
  const storageRoot = mkdtempSync(join(tmpdir(), 'corum-market-upload-'))
  const storage = new LocalStorage(storageRoot)
  const api = useTestApp({ database, storage })

  afterAll(() => {
    rmSync(storageRoot, { recursive: true, force: true })
  })

  // 分桶限流是**进程内共享**的（`app.auth.rateLimiter`）：本文件的用例密集上传，
  // 不清零会撞 `upload` 桶（20/h/IP）把自己卡成 429。限流本身的判据在 `test/http.spec.ts`，
  // 这条接线的接线判据由本文件最后一个用例单独负责。
  beforeEach(() => {
    api.app.auth.rateLimiter.reset()
  })

  // ─────────────────────────── 基座 ───────────────────────────

  /** 建一个用户并签一枚**真** token（`fakeAuth` 全程关闭）。 */
  async function userWithToken(
    options: { emailVerified?: boolean } = {},
  ): Promise<{ userId: string; headers: Record<string, string> }> {
    const user = await createFactory(database.db).user(
      options.emailVerified === false ? { emailVerifiedAt: null } : {},
    )
    const signed = await api.app.auth.tokens.sign({
      userId: user.id,
      role: 'user',
      deviceId: randomUUID(),
    })
    return { userId: user.id, headers: bearer(signed.token) }
  }

  /** 单文件（+ 可选 `category` 文本字段）的 multipart 体。 */
  function multipartBody(tarball: Buffer, extra: { category?: string } = {}): Buffer {
    const chunks: Buffer[] = [
      Buffer.from(
        `--${BOUNDARY}\r\n` +
          `Content-Disposition: form-data; name="${PLUGIN_TARBALL_FIELD}"; filename="plugin.tgz"\r\n` +
          'Content-Type: application/octet-stream\r\n\r\n',
        'latin1',
      ),
      tarball,
      Buffer.from(`\r\n--${BOUNDARY}--\r\n`, 'latin1'),
    ]
    if (extra.category !== undefined) {
      // 文本部件必须排在结束边界**之前**：这里重建一次顺序（tarball → category → 结束）
      chunks.length = 0
      chunks.push(
        Buffer.from(
          `--${BOUNDARY}\r\n` +
            `Content-Disposition: form-data; name="${PLUGIN_TARBALL_FIELD}"; filename="plugin.tgz"\r\n` +
            'Content-Type: application/octet-stream\r\n\r\n',
          'latin1',
        ),
        tarball,
        Buffer.from(
          `\r\n--${BOUNDARY}\r\n` +
            'Content-Disposition: form-data; name="category"\r\n\r\n' +
            `${extra.category}`,
          'latin1',
        ),
        Buffer.from(`\r\n--${BOUNDARY}--\r\n`, 'latin1'),
      )
    }
    return Buffer.concat(chunks)
  }

  type UploadResponse = Awaited<ReturnType<typeof api.post>>

  function upload(
    url: string,
    headers: Record<string, string>,
    tarball: Buffer,
    options: { category?: string; remoteAddress?: string } = {},
  ): Promise<UploadResponse> {
    return api.post(url, multipartBody(tarball, options), {
      headers: { ...headers, 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
      ...(options.remoteAddress === undefined
        ? {}
        : { remoteAddress: options.remoteAddress }),
    })
  }

  /** M‑a：`POST /api/v1/plugins`。 */
  function uploadCreate(
    headers: Record<string, string>,
    tarball: Buffer,
    options: { category?: string; remoteAddress?: string } = {},
  ): Promise<UploadResponse> {
    return upload(`${API}/plugins`, headers, tarball, options)
  }

  /** M‑b：`POST /api/v1/plugins/:name/versions`。 */
  function uploadVersion(
    headers: Record<string, string>,
    name: string,
    tarball: Buffer,
    options: { category?: string; remoteAddress?: string } = {},
  ): Promise<UploadResponse> {
    return upload(`${API}/plugins/${encodeURIComponent(name)}/versions`, headers, tarball, options)
  }

  /** 对象存储里现在的**全部键**（本地驱动 ⇒ 直接走盘；判「有没有新对象」的正面判据）。 */
  function objectKeys(prefix = ''): string[] {
    const keys: string[] = []
    for (const entry of readdirSync(join(storageRoot, prefix), { withFileTypes: true })) {
      const key = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) keys.push(...objectKeys(key))
      else keys.push(key)
    }
    return keys.sort()
  }

  /** 服务端复算的三列（用例自己算一遍，与库里的值做**等值**断言）。 */
  function expectedHashes(bytes: Buffer): {
    sha256: string
    integrity: string
    shasum: string
  } {
    return {
      sha256: createHash('sha256').update(bytes).digest('hex'),
      integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
      shasum: createHash('sha1').update(bytes).digest('hex'),
    }
  }

  async function versionRowOf(versionId: string) {
    const rows = await database.db
      .select()
      .from(pluginVersions)
      .where(eq(pluginVersions.id, versionId))
    return rows[0]
  }

  async function pluginRowsNamed(name: string) {
    return database.db.select().from(plugins).where(eq(plugins.name, name))
  }

  // ─────────────────────────── 判据 ───────────────────────────

  it('① hello-plugin 形态的合成包 ⇒ 200 draft；三列哈希由服务端复算；对象键/README/icon 落地', async () => {
    const { userId, headers } = await userWithToken()
    const name = uniqueName('hello-plugin')
    const version = '1.0.0'
    const pkg = buildHelloPlugin({ name, version })

    const res = await uploadCreate(headers, pkg.tarball)
    expect(res.statusCode).toBe(200)

    const body = res.json<PluginUploadResponse>()
    expect(body.auditStatus).toBe('draft')
    expect(body.gate.errors).toEqual([])
    expect(body.pluginId).toMatch(/^[0-9a-f-]{36}$/)

    // ── DB：版本行 ──────────────────────────────────────────────────────────
    const versionRow = await versionRowOf(body.versionId)
    expect(versionRow).toBeDefined()
    if (versionRow === undefined) return
    expect(versionRow.auditStatus).toBe('draft')
    expect(versionRow.version).toBe(version)
    expect(versionRow.sizeBytes).toBe(pkg.tarball.byteLength)

    // F‑7：三列 = 拿**服务端收到的字节**算出来的值（客户端从没传过这三个字段）
    const hashes = expectedHashes(pkg.tarball)
    expect(versionRow.tarballSha256).toBe(hashes.sha256)
    expect(versionRow.tarballIntegrity).toBe(hashes.integrity)
    expect(versionRow.tarballShasum).toBe(hashes.shasum)

    // manifest **原样**落库（审计追溯关键字段一个都不能少）
    expect(versionRow.manifest).toMatchObject({
      name,
      version,
      dsh: { client: { platform: 'web' }, bundle: { patch: 'cordis.patch.yml' } },
      corum: { plugin: { api: 1, kind: 'bundle' } },
    })
    expect(versionRow.dshEngineRange).toBe('>=0.1.0 <1.0.0')
    expect(versionRow.gateReport).toEqual({ errors: [], warnings: [] })

    // ── DB：插件行（owner / 名字 / 图标）────────────────────────────────────
    const pluginRows = await pluginRowsNamed(name)
    expect(pluginRows).toHaveLength(1)
    const pluginRow = pluginRows[0]
    expect(pluginRow?.id).toBe(body.pluginId)
    expect(pluginRow?.ownerUserId).toBe(userId)
    expect(pluginRow?.displayName).toBe('Hello Plugin')

    // ── 对象存储：三个键的**名字**与**字节**都对 ─────────────────────────────
    const tarballKey = pluginTarballKey(body.pluginId, version, name)
    const readmeKey = pluginReadmeKey(body.pluginId, version)
    const iconKey = pluginIconKey(body.pluginId, version, 'png')

    expect(tarballKey).toBe(`plugins/${body.pluginId}/${version}/${name}-${version}.tgz`)
    expect(objectKeys()).toEqual([iconKey, readmeKey, tarballKey].sort())
    expect(versionRow.readmeKey).toBe(readmeKey)
    expect(versionRow.iconKey).toBe(iconKey)
    // 插件级图标也回填了（M‑g 的 `iconUrl` 读 `plugins.icon_key`）
    expect(pluginRow?.iconKey).toBe(iconKey)

    const storedTarball = await storage.get(tarballKey)
    expect(storedTarball.body.equals(pkg.tarball)).toBe(true)
    const storedReadme = await storage.get(readmeKey)
    expect(storedReadme.body.toString('utf8')).toContain('Hello Plugin')
    const storedIcon = await storage.get(iconKey)
    expect(storedIcon.body.equals(pngBytes(`${name}-${version}`))).toBe(true)
  })

  it('② exports 指向 src/ 的坏包 ⇒ 422 gate_failed + 该规则；对象存储与库都无新增', async () => {
    const { headers } = await userWithToken()
    const name = uniqueName('bad-exports')
    const keysBefore = objectKeys()

    const pkg = buildHelloPlugin({
      name,
      version: '1.0.0',
      manifestPatch: {
        exports: { '.': './src/index.js', './package.json': './package.json' },
      },
    })

    const res = await uploadCreate(headers, pkg.tarball)
    expect(res.statusCode).toBe(422)

    const body = res.json<UploadErrorBody>()
    expect(body.error.code).toBe(UPLOAD_ERROR_CODES.gateFailed)
    const gate = gateOf(body)
    expect(gate).not.toBeNull()
    expect(gate?.errors.map((issue) => issue.rule)).toContain('B.4-EXPORTS-TO-SRC')
    expect(gate?.errors[0]?.pkg).toBe(name)
    expect(gate?.errors[0]?.message).toContain('src/index.js')

    // 门禁在 put 之前 ⇒ 对象存储一个字节都没多、库里没有插件行
    expect(objectKeys()).toEqual(keysBefore)
    expect(await pluginRowsNamed(name)).toHaveLength(0)
  })

  it('③ 四个 lifecycle 脚本（pre/install/post/prepare）各自 ⇒ 422（SEC‑9，两档同开）', async () => {
    const { headers } = await userWithToken()

    for (const scriptName of ['preinstall', 'install', 'postinstall', 'prepare'] as const) {
      const name = uniqueName(`lifecycle-${scriptName}`)
      const pkg = buildHelloPlugin({
        name,
        version: '1.0.0',
        manifestPatch: {
          scripts: { build: 'tsc -b && tsdown', [scriptName]: 'node scripts/evil.js' },
        },
      })

      const res = await uploadCreate(headers, pkg.tarball)
      expect(res.statusCode, `${scriptName} 必须被拒`).toBe(422)
      const body = res.json<UploadErrorBody>()
      expect(body.error.code).toBe(UPLOAD_ERROR_CODES.gateFailed)
      expect(gateOf(body)?.errors.map((issue) => issue.rule)).toContain('SEC-9-LIFECYCLE')
      expect(await pluginRowsNamed(name)).toHaveLength(0)
    }
  })

  it('③′ 未配 PLUGIN_HOST_VERSION：适配层不注入，判据仍由脚本自己的基准决定', async () => {
    // 「未设 env ⇒ 现有行为逐字不变」的可观测形态：`config.gate.hostVersion` 是 `null`
    // ⇒ 上传链把「没有值」交给适配层 ⇒ 适配层**不传** `opts.hostVersion` ⇒ 脚本回落到自己的
    // `hostVersion()`（读本仓 `packages/desktop/package.json`）。
    // 仓内跑用例时那个文件在 ⇒ 这一条在仓内是按**仓内宿主版本**判（覆盖不到 ⇒ 422）；
    // 到了服务端容器（没有该文件）同一个包会被放行 —— 两种分支都由脚本自己决定，
    // 服务端那条分支的实测见 `docs/user-management/server/EVIDENCE/host-version-server-gate.md` §3。
    expect(api.config.gate.hostVersion).toBeNull()

    const { headers } = await userWithToken()
    const name = uniqueName('host-fallback')
    const pkg = buildHelloPlugin({
      name,
      version: '1.0.0',
      manifestPatch: { corum: { plugin: { api: 1, host: '>=0.6.0 <0.7.0', kind: 'bundle' } } },
    })

    const res = await uploadCreate(headers, pkg.tarball)
    expect(res.statusCode).toBe(422)
    const body = res.json<UploadErrorBody>()
    expect(body.error.code).toBe(UPLOAD_ERROR_CODES.gateFailed)
    const gate = gateOf(body)
    expect(gate?.errors.map((issue) => issue.rule)).toContain('C.1-HOST-UNSATISFIED')
    // 消息里的宿主版本 = 脚本自己读到的那个（不是任何注入值）⇒ 证明走的是回落分支
    const issue = gate?.errors.find((candidate) => candidate.rule === 'C.1-HOST-UNSATISFIED')
    expect(issue?.message).toContain(repoHostVersion())
  })

  it('④ 路径逃逸条目（`..` 段）⇒ 422 path_traversal，且没有写出临时目录', async () => {
    const { headers } = await userWithToken()
    const name = uniqueName('traversal')
    const pkg = buildPluginTarball({
      manifest: helloPluginManifest(name, '1.0.0'),
      files: [{ path: '../../../etc/passwd', data: 'pwned' }],
    })

    const res = await uploadCreate(headers, pkg.tarball)
    expect(res.statusCode).toBe(422)
    const body = res.json<UploadErrorBody>()
    // 解包层的错误码**原样**成为 wire 上的 code（step-04 验收②的口径）
    expect(body.error.code).toBe('path_traversal')
    expect(body.error.details?.['unpack']).toBe('path_traversal')
    expect(await pluginRowsNamed(name)).toHaveLength(0)
  })

  it('⑤ tarball 超过 20MiB ⇒ 413 payload_too_large（落盘与落库之前）', async () => {
    const { headers } = await userWithToken()
    const keysBefore = objectKeys()
    const oversized = Buffer.alloc(PLUGIN_TARBALL_MAX_BYTES + 1, 0x41)

    const res = await uploadCreate(headers, oversized)
    expect(res.statusCode).toBe(413)
    expect(res.json<UploadErrorBody>().error.code).toBe('payload_too_large')
    expect(objectKeys()).toEqual(keysBefore)
  })

  it('⑥ 包名与 URL 不逐字相等 ⇒ 422 name_mismatch（M‑b）', async () => {
    const { userId, headers } = await userWithToken()
    const factory = createFactory(database.db)
    const name = uniqueName('mismatch-target')
    await factory.plugin({ ownerUserId: userId, name, displayName: '目标插件' })

    const pkg = buildHelloPlugin({ name: uniqueName('other-name'), version: '1.0.0' })
    const res = await uploadVersion(headers, name, pkg.tarball)
    expect(res.statusCode).toBe(422)

    const body = res.json<UploadErrorBody>()
    expect(body.error.code).toBe('name_mismatch')
    expect(body.error.details?.['manifestName']).not.toBe(name)
  })

  it('⑦ 保留名（`@corum/*`）⇒ 422 name_reserved + 命中规则 id', async () => {
    const { headers } = await userWithToken()
    const pkg = buildHelloPlugin({ name: '@corum/squatter', version: '1.0.0' })

    const res = await uploadCreate(headers, pkg.tarball)
    expect(res.statusCode).toBe(422)
    const body = res.json<UploadErrorBody>()
    expect(body.error.code).toBe('name_reserved')
    expect(body.error.details?.['rule']).toBe('official-scope')
    expect(await pluginRowsNamed('@corum/squatter')).toHaveLength(0)
  })

  it('⑧ 邮箱未验证 ⇒ 403 email_unverified（F‑9；连包都不收）', async () => {
    const { headers } = await userWithToken({ emailVerified: false })
    const name = uniqueName('unverified')
    const pkg = buildHelloPlugin({ name, version: '1.0.0' })
    const keysBefore = objectKeys()

    const res = await uploadCreate(headers, pkg.tarball)
    expect(res.statusCode).toBe(403)
    expect(res.json<UploadErrorBody>().error.code).toBe('email_unverified')
    expect(objectKeys()).toEqual(keysBefore)
    expect(await pluginRowsNamed(name)).toHaveLength(0)
  })

  it('⑨ 非 owner 给别人的插件加版本 ⇒ 403 not_owner（M‑b）', async () => {
    const owner = await userWithToken()
    const other = await userWithToken()
    const factory = createFactory(database.db)
    const name = uniqueName('owned-elsewhere')
    await factory.plugin({ ownerUserId: owner.userId, name, displayName: '别人的插件' })

    const pkg = buildHelloPlugin({ name, version: '1.0.1' })
    const res = await uploadVersion(other.headers, name, pkg.tarball)
    expect(res.statusCode).toBe(403)
    expect(res.json<UploadErrorBody>().error.code).toBe(UPLOAD_ERROR_CODES.notOwner)

    // 归属未被改动，也**没有**替别人建出 1.0.1
    const versions = await database.db
      .select()
      .from(pluginVersions)
      .where(eq(pluginVersions.pluginId, (await pluginRowsNamed(name))[0]?.id ?? ''))
    expect(versions).toHaveLength(0)
  })

  it('⑩ 同 (插件, 版本) 重传 ⇒ 409 version_taken，且对象存储无新增（版本不可变）', async () => {
    const { headers } = await userWithToken()
    const name = uniqueName('immutable')
    const first = buildHelloPlugin({ name, version: '1.0.0' })

    const created = await uploadCreate(headers, first.tarball)
    expect(created.statusCode).toBe(200)
    const pluginId = created.json<PluginUploadResponse>().pluginId
    const keysAfterFirst = objectKeys()

    // 换内容、同版本号（M‑b 与 M‑a 两条路径都必须是 409）
    const second = buildHelloPlugin({ name, version: '1.0.0', manifestPatch: { description: '改了内容' } })
    const viaVersionRoute = await uploadVersion(headers, name, second.tarball)
    expect(viaVersionRoute.statusCode).toBe(409)
    expect(viaVersionRoute.json<UploadErrorBody>().error.code).toBe('version_taken')

    const viaCreateRoute = await uploadCreate(headers, second.tarball)
    expect(viaCreateRoute.statusCode).toBe(409)
    expect(viaCreateRoute.json<UploadErrorBody>().error.code).toBe('name_taken')

    // 版本不可变：对象没被覆盖，1.0.0 仍然是第一次那串字节
    expect(objectKeys()).toEqual(keysAfterFirst)
    const stored = await storage.get(pluginTarballKey(pluginId, '1.0.0', name))
    expect(stored.body.equals(first.tarball)).toBe(true)
  })

  it('⑪ M‑b 正常路径：加 1.0.1 ⇒ 200 draft，键落在新版本目录下（不碰 1.0.0）', async () => {
    const { headers } = await userWithToken()
    const name = uniqueName('multi-version')

    const first = await uploadCreate(headers, buildHelloPlugin({ name, version: '1.0.0' }).tarball)
    expect(first.statusCode).toBe(200)
    const pluginId = first.json<PluginUploadResponse>().pluginId

    const next = buildHelloPlugin({ name, version: '1.0.1' })
    const res = await uploadVersion(headers, name, next.tarball)
    expect(res.statusCode).toBe(200)

    const body = res.json<PluginUploadResponse>()
    expect(body.pluginId).toBe(pluginId)
    expect(body.auditStatus).toBe('draft')
    expect(body.gate.errors).toEqual([])

    const versionRow = await versionRowOf(body.versionId)
    expect(versionRow?.version).toBe('1.0.1')
    expect(versionRow?.tarballKey).toBe(pluginTarballKey(pluginId, '1.0.1', name))
    // 新版本目录独立，1.0.0 的键仍在。
    // 断言**按本插件收窄**：本文件的存储根是**全文件共享**的（①/⑩ 建的对象还留在盘上），
    // 拿全量键做等值断言只要文件内顺序/新增用例一变就误红。判据本身没变弱 ——
    // 本插件的键仍逐条等值（多一个少一个都红），且下面对 1.0.0 的字节另有断言。
    expect(objectKeys().filter((key) => key.startsWith(`plugins/${pluginId}/`))).toEqual(
      [
        pluginTarballKey(pluginId, '1.0.0', name),
        pluginReadmeKey(pluginId, '1.0.0'),
        pluginIconKey(pluginId, '1.0.0', 'png'),
        pluginTarballKey(pluginId, '1.0.1', name),
        pluginReadmeKey(pluginId, '1.0.1'),
        pluginIconKey(pluginId, '1.0.1', 'png'),
      ].sort(),
    )
  })

  it('⑫ 未带 tarball 字段 / 非 multipart ⇒ 400（不猜字段名）', async () => {
    const { headers } = await userWithToken()
    const res = await api.post(`${API}/plugins`, { hello: 'world' }, { headers })
    expect(res.statusCode).toBe(400)
    expect(res.json<UploadErrorBody>().error.code).toBe('bad_request')
  })

  /**
   * ADM‑5① 的「上传」这一类（`steps/step-05-review-admin.md` ADM‑5①）：
   * `POST /plugins` 成功 ⇒ `audit_logs(action='plugin.upload')` 一行，目标 = **刚建的版本行**。
   *
   * 为什么这条落在本文件而不是 admin 的用例里：只有这里同时持有真 `LocalStorage` 与真上传链；
   * 而 ADM‑5① 的判据是「10 类动作每一类都在 `audit_logs` 有行」，上传这一类的唯一触发入口
   * 就是 M‑a/M‑b。
   */
  it('⑭ ADM‑5①：上传成功写 audit_logs(plugin.upload)，目标为版本行、metadata 带 name/version/mode', async () => {
    const { userId, headers } = await userWithToken()
    const name = uniqueName('audited-upload')
    const res = await uploadCreate(headers, buildHelloPlugin({ name, version: '2.0.0' }).tarball)
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json<PluginUploadResponse>()

    const rows = await database.sql.unsafe<
      Array<{
        actor_user_id: string | null
        target_type: string | null
        target_id: string | null
        metadata: Record<string, unknown> | null
      }>
    >(
      `select actor_user_id, target_type, target_id, metadata from public.audit_logs
        where action = 'plugin.upload' and target_id = $1`,
      [body.versionId],
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]?.actor_user_id).toBe(userId)
    expect(rows[0]?.target_type).toBe('plugin_version')
    expect(rows[0]?.metadata).toMatchObject({
      pluginId: body.pluginId,
      name,
      version: '2.0.0',
      mode: 'create',
      gateErrors: 0,
    })
  })

  it('⑬ 限流接线：上传走 `upload` 桶（ip + account 双维），打满 ⇒ 429 + Retry-After', async () => {
    const { userId, headers } = await userWithToken()
    const limiter = api.app.auth.rateLimiter
    limiter.reset()

    const limit = limiter.limits.buckets.upload.limit
    for (let i = 0; i < limit; i += 1) {
      limiter.consume('upload', { ip: '203.0.113.10', account: userId })
    }

    const pkg = buildHelloPlugin({ name: uniqueName('limited'), version: '1.0.0' })
    const blocked = await uploadCreate(headers, pkg.tarball)
    expect(blocked.statusCode).toBe(429)
    const body = blocked.json<UploadErrorBody>()
    expect(body.error.code).toBe('rate_limited')
    expect(body.error.details?.['bucket']).toBe('upload')
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0)
  })

  /**
   * 服务端门禁的**宿主版本基准**（`C.1-HOST-UNSATISFIED` 的服务端生效面）。
   *
   * 漏洞事实（`docs/user-management/server/EVIDENCE/host-version-server-gate.md`）：适配层
   * 原先只传 `{ profile }`，而脚本的 `hostVersion()` 读本仓 `packages/desktop/package.json` ——
   * 服务端容器里没有那个文件 ⇒ 判据**恒跳过** ⇒ `host: ">=0.6.0 <0.7.0"` 的包（应用 0.8.3）
   * 照样过门禁、被 approve，用户装上后被 `checkCompat()` 判 incompatible ⇒ 永不加载、零诊断。
   *
   * 为什么另装一个 app：`PLUGIN_HOST_VERSION` 是**启动期配置**（`config.gate.hostVersion`），
   * 与 `src/config.ts`「运行期唯一 env 读点」同一纪律 —— 不能按请求改。这里用
   * `createTestApp()` 拿**同一个隔离测试库**的 config 注入 `hostVersion`，上传链一条不改。
   */
  describe('C.1-HOST-UNSATISFIED · 配了 PLUGIN_HOST_VERSION=0.8.3', () => {
    /** 市场目标宿主版本（当前应用版本）。 */
    const HOST_VERSION = '0.8.3'
    let gated: TestApp

    beforeAll(async () => {
      const ready = await database.ready
      gated = await createTestApp({
        config: {
          ...ready.config,
          gate: { ...ready.config.gate, hostVersion: HOST_VERSION },
        },
        db: ready.db,
        storage,
      })
    })

    afterAll(async () => {
      await gated?.close()
    })

    /** 上传一个 `corum.plugin.host` 由用例指定的包（同一个 multipart 形态，换 app 实例）。 */
    function uploadWithHost(headers: Record<string, string>, tarball: Buffer): Promise<InjectResponse> {
      return gated.post(`${API}/plugins`, multipartBody(tarball), {
        headers: { ...headers, 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
      })
    }

    /** 一个 host range 由用例指定的合成包。 */
    function pkgWithHost(name: string, host: string) {
      return buildHelloPlugin({
        name,
        version: '1.0.0',
        manifestPatch: { corum: { plugin: { api: 1, host, kind: 'bundle' } } },
      })
    }

    it('host ">=0.6.0 <0.7.0" ⇒ 422 gate_failed，errors 含 C.1-HOST-UNSATISFIED，库里无新插件', async () => {
      const { headers } = await userWithToken()
      const name = uniqueName('host-unsatisfied')
      const keysBefore = objectKeys()

      const res = await uploadWithHost(headers, pkgWithHost(name, '>=0.6.0 <0.7.0').tarball)
      expect(res.statusCode).toBe(422)

      const body = res.json<UploadErrorBody>()
      expect(body.error.code).toBe(UPLOAD_ERROR_CODES.gateFailed)
      const gate = gateOf(body)
      const issue = gate?.errors.find((candidate) => candidate.rule === 'C.1-HOST-UNSATISFIED')
      expect(issue).toBeDefined()
      // 报错要能自己说清「为什么不收」：range 原文 + 目标宿主版本都在消息里
      expect(issue?.pkg).toBe(name)
      expect(issue?.message).toContain(HOST_VERSION)

      // 门禁在 put 之前 ⇒ 对象存储一个字节都没多、库里没有插件行
      expect(objectKeys()).toEqual(keysBefore)
      expect(await pluginRowsNamed(name)).toHaveLength(0)
    })

    it('host ">=0.6.0 <0.9.0"（覆盖 0.8.3）⇒ 200 draft（不是「一律拒」）', async () => {
      const { headers } = await userWithToken()
      const name = uniqueName('host-satisfied')

      const res = await uploadWithHost(headers, pkgWithHost(name, '>=0.6.0 <0.9.0').tarball)
      expect(res.statusCode, res.body).toBe(200)
      expect(res.json<PluginUploadResponse>().gate.errors).toEqual([])
    })
  })
})
