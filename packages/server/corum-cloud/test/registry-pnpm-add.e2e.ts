import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { eq } from 'drizzle-orm'

import { buildApp } from '../src/app.js'
import { plugins } from '../src/db/schema.js'
import { REGISTRY_BASE_PATH } from '../src/domains/market/registry.js'
import { LocalStorage, pluginTarballKey } from '../src/storage/index.js'
import { createTestDatabase } from './helpers/db.js'
import { createFactory, uniqueName } from './helpers/factory.js'
import { buildHelloPlugin } from './helpers/tarball.js'

/**
 * **MK‑5⑤ 的真实安装验证**：干净目录里跑
 * `pnpm add <name>@<version> --registry=http://127.0.0.1:<port>/api/v1/registry --ignore-scripts`
 * ⇒ `node_modules/<name>` 里真的有那个包。
 *
 * ## 这不是 vitest 用例（文件名不是 `*.spec.ts`，`vitest run` 不会收它）
 *
 * 它要**起一个真 HTTP 服务 + 起一个真 pnpm 子进程**，两件事都依赖宿主环境（pnpm 在 PATH 上、
 * 能监听 loopback 端口）。放进 `pnpm test` 会把「门禁」变成「本机一定装得上 pnpm」——
 * 而门禁的红必须只代表产品坏了。所以它是**显式执行的证据装置**：
 *
 * ```bash
 * cd packages/server/corum-cloud
 * ./node_modules/.bin/tsx test/registry-pnpm-add.e2e.ts          # 正常跑
 * ./node_modules/.bin/tsx test/registry-pnpm-add.e2e.ts --keep   # 失败时留现场
 * ```
 *
 * 退出码：`0` = 装成功且 `node_modules/<name>/package.json` 的 name/version 符合；`1` = 失败
 * （任何一步）。证据（完整 pnpm stdout/stderr、端口、URL、integrity）走 stdout 的 JSON。
 *
 * ## 隔离形态（可复跑，不碰 dev 库、不碰 dev 存储）
 *
 *  · **库**：`createTestDatabase()` —— 每次建一个独立 `corum_test_*` 库、跑完整迁移链，
 *    结束时 drop（与 vitest 用例同一套基座，`KEEP_TEST_DATABASES=1` 可保留）；
 *  · **存储**：`LocalStorage` 指向 `mkdtemp` 出来的临时目录（tarball 是**真字节**写进去的，
 *    `dist.integrity` / `dist.shasum` 都是从这份字节算出来后落库）；
 *  · **服务**：`buildApp()`（HTTP 层唯一装配点）+ 监听 `127.0.0.1` 的临时端口。
 *    `webBaseUrl` 必须**等于**这个实际端口 —— packument 的 `dist.tarball` 是绝对 URL，
 *    端口对不上 pnpm 就会去连一个没人监听的地址（这是本装置里唯一需要小心的一处：
 *    先占位拿端口、再关掉、再用同一个端口监听，失败重试）。
 *  · **消费方**：另一个 `mkdtemp` 目录里只放一个 `package.json`，pnpm 的 store 也指到临时目录
 *    （不污染全局 store、不写用户 home）。
 */

const execFileAsync = promisify(execFile)

/** pnpm 子进程超时（首次装包会初始化 store）。 */
const PNPM_TIMEOUT_MS = 180_000

/** 拿一个「当前空闲」的 loopback 端口（关掉再监听；极窄竞态由重试兜住）。 */
async function takeFreePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  await new Promise<void>((resolve) => server.close(() => resolve()))
  if (port === 0) throw new Error('takeFreePort: 没拿到端口')
  return port
}

function hashesOf(bytes: Buffer): { sha256: string; integrity: string; shasum: string } {
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    shasum: createHash('sha1').update(bytes).digest('hex'),
  }
}

interface E2ESummary {
  readonly ok: boolean
  readonly registryBase: string
  readonly name: string
  readonly version: string
  readonly distIntegrity: string
  readonly distShasum: string
  readonly tarballBytes: number
  readonly pnpmExitCode: number | null
  readonly pnpmArgs: readonly string[]
  readonly pnpmStdout: string
  readonly pnpmStderr: string
  readonly installedPackageJson: Record<string, unknown> | null
  readonly projectDir: string
  readonly storageDir: string
  readonly database: string
}

async function main(): Promise<number> {
  const keep = process.argv.includes('--keep')
  const database = await createTestDatabase()
  const storageDir = mkdtempSync(join(tmpdir(), 'corum-registry-e2e-storage-'))
  const projectDir = mkdtempSync(join(tmpdir(), 'corum-registry-e2e-project-'))
  const storeDir = mkdtempSync(join(tmpdir(), 'corum-registry-e2e-store-'))
  const storage = new LocalStorage(storageDir)

  let app: ReturnType<typeof buildApp> | null = null
  let exitCode = 1
  let summary: E2ESummary | null = null

  try {
    const name = `@corum-e2e/${uniqueName('plugin')}`
    const version = '1.2.3'

    // ── 造「已上架版本」：真字节 → 对象存储；三列哈希 → DB ────────────────────
    const bytes = buildHelloPlugin({ name, version }).tarball
    const hashes = hashesOf(bytes)
    const factory = createFactory(database.db)
    const plugin = await factory.plugin({ name })
    const tarballKey = pluginTarballKey(plugin.id, version, plugin.name)
    await storage.put(tarballKey, bytes)
    await factory.pluginVersion(plugin, {
      version,
      auditStatus: 'approved',
      tarballKey,
      tarballSha256: hashes.sha256,
      tarballIntegrity: hashes.integrity,
      tarballShasum: hashes.shasum,
      sizeBytes: bytes.byteLength,
    })
    await database.db
      .update(plugins)
      .set({ latestApprovedVersion: version })
      .where(eq(plugins.id, plugin.id))

    // ── 起服务（端口 = webBaseUrl 里的那个端口，见文件头）──────────────────────
    let port = await takeFreePort()
    for (let attempt = 0; app === null; attempt += 1) {
      const candidate = buildApp({
        config: database.config,
        db: database.db,
        storage,
        webBaseUrl: `http://127.0.0.1:${port}`,
      })
      try {
        await candidate.ready()
        await candidate.listen({ port, host: '127.0.0.1' })
        app = candidate
      } catch (error) {
        await candidate.close()
        if (attempt >= 4) throw error
        port = await takeFreePort()
      }
    }

    const registryBase = `http://127.0.0.1:${port}${REGISTRY_BASE_PATH}`
    console.log(`[e2e] registry = ${registryBase}`)
    console.log(`[e2e] package  = ${name}@${version}`)
    console.log(`[e2e] db       = ${database.name}`)

    // packument 必须先能取到（否则 pnpm 的报错与「服务没起」不可区分）
    const packument = await fetch(`${registryBase}/${name}`)
    console.log(`[e2e] GET packument → ${packument.status}`)
    if (packument.status !== 200) throw new Error(`packument 不是 200（实际 ${packument.status}）`)

    // ── 真 pnpm 装包 ─────────────────────────────────────────────────────────
    writeFileSync(
      join(projectDir, 'package.json'),
      `${JSON.stringify({ name: 'corum-registry-e2e-consumer', version: '1.0.0', private: true }, null, 2)}\n`,
      'utf8',
    )
    const pnpmArgs = [
      'add',
      `${name}@${version}`,
      `--registry=${registryBase}`,
      '--ignore-scripts',
      `--store-dir=${storeDir}`,
    ]
    let stdout = ''
    let stderr = ''
    let pnpmExitCode: number | null = null
    try {
      const result = await execFileAsync('pnpm', pnpmArgs, {
        cwd: projectDir,
        timeout: PNPM_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        env: {
          ...process.env,
          // pnpm 的交互提示在非 TTY 下也要关掉（否则可能卡在「是否重试」）
          CI: '1',
          npm_config_yes: 'true',
          // 不要用用户的全局配置（可能是内网 npm 镜像）覆盖这里显式给的 --registry
          npm_config_registry: registryBase,
        },
      })
      stdout = result.stdout
      stderr = result.stderr
      pnpmExitCode = 0
    } catch (error) {
      const failure = error as { code?: number | string; stdout?: string; stderr?: string }
      stdout = failure.stdout ?? ''
      stderr = failure.stderr ?? String(error)
      pnpmExitCode = typeof failure.code === 'number' ? failure.code : null
    }

    console.log('──── pnpm stdout ────')
    console.log(stdout.trimEnd())
    console.log('──── pnpm stderr ────')
    console.log(stderr.trimEnd())
    console.log('──── pnpm exit ──────')
    console.log(String(pnpmExitCode))

    // ── 判据：`node_modules/<name>/package.json` 的 name/version 符合 ──────────
    let installed: Record<string, unknown> | null = null
    try {
      installed = JSON.parse(
        readFileSync(join(projectDir, 'node_modules', name, 'package.json'), 'utf8'),
      ) as Record<string, unknown>
    } catch {
      installed = null
    }

    const ok =
      pnpmExitCode === 0 &&
      installed !== null &&
      installed['name'] === name &&
      installed['version'] === version

    summary = {
      ok,
      registryBase,
      name,
      version,
      distIntegrity: hashes.integrity,
      distShasum: hashes.shasum,
      tarballBytes: bytes.byteLength,
      pnpmExitCode,
      pnpmArgs,
      pnpmStdout: stdout,
      pnpmStderr: stderr,
      installedPackageJson: installed,
      projectDir,
      storageDir,
      database: database.name,
    }
    console.log('──── 结论 ────────────')
    console.log(JSON.stringify({ ...summary, pnpmStdout: undefined, pnpmStderr: undefined }, null, 2))
    exitCode = ok ? 0 : 1
  } catch (error) {
    console.error('[e2e] 失败：', error)
    exitCode = 1
  } finally {
    if (app !== null) await app.close().catch(() => undefined)
    await database.dispose().catch(() => undefined)
    if (!keep) {
      rmSync(storageDir, { recursive: true, force: true })
      rmSync(projectDir, { recursive: true, force: true })
      rmSync(storeDir, { recursive: true, force: true })
    } else {
      console.log(`[e2e] --keep：现场留在 ${projectDir} / ${storageDir}`)
    }
  }

  if (summary !== null && !summary.ok) return exitCode
  return exitCode
}

void main().then((code) => {
  process.exitCode = code
})