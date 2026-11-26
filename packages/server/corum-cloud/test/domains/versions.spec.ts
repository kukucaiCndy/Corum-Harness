import { describe, expect, it } from 'vitest'

import { createPlugin, type CreatePluginInput } from '../../src/domains/market/plugins.js'
import {
  SEMVER_CORE_PATTERN,
  VERSION_ERROR_CODES,
  assertSemverCore,
  assertVersionNotRegression,
  compareSemverCore,
  createVersion,
  parseSemver,
  readLatestVersion,
  type CreateVersionInput,
} from '../../src/domains/market/versions.js'
import { ApiError } from '../../src/http/errors.js'
import { useTestDatabase } from '../helpers/db.js'
import { createFactory, tarballKeyFor, uniqueName } from '../helpers/factory.js'

/**
 * **MK‑4 用例（仓储面）：semver 拆分 + 版本不可回退**（`steps/step-04-market-core.md` MK‑4②⑥）。
 *
 * 判据来源与**为什么这一层要单独测**：
 *  · ⑥ prerelease 禁令的两种拒绝语义 —— `version_invalid`（形态畸形）与
 *    `prerelease_not_allowed`（合法 semver 但带后缀）—— 是**两个码**。合并成一个码时
 *    桌面侧无法把「写错了」与「换个版本号形态」提示成两句不同的话，而这条区分只有在这里
 *    （写库前的那道闸门）能被直接撞到；
 *  · ② 版本必须**严格大于**已有最大版本 —— 判据在 `createVersion()` 里，于是 M‑b 上传路径
 *    自动覆盖（上传路由**不重写**这条判据）。用例断言「一行都没落库」，不是「函数抛了异常」；
 *  · 同版本号与回退是**两条正交禁令**（`409 version_taken` vs `422 version_regression`）：
 *    「重传同一版本」与「发一个更旧的版本」要能被调用方分开处理。
 *
 * 全部实跑真库（`useTestDatabase()` 的隔离库）；不 mock 任何东西。
 */

const database = useTestDatabase()
const factory = () => createFactory(database.db)

/** 建插件的入参（`manifestName` 与 `name` 相同 ⇒ 不触发逐字相等判据）。 */
function pluginInput(ownerUserId: string, name: string): CreatePluginInput {
  return { ownerUserId, name, manifestName: name }
}

/** 建版本的入参（tarball 四列用占位值：仓储层不做哈希，复算属上传路径）。 */
function versionInput(pluginId: string, pluginName: string, version: string): CreateVersionInput {
  return {
    pluginId,
    version,
    tarballKey: tarballKeyFor(pluginName, pluginId, version),
    tarballSha256: 'a'.repeat(64),
    tarballIntegrity: `sha512-${'b'.repeat(43)}=`,
    tarballShasum: 'c'.repeat(40),
    sizeBytes: 1024,
    manifest: { 'dsh.client': '0.1.0', 'corum.plugin': { name: pluginName } },
  }
}

/** 把「应该抛」的 promise 收成 `ApiError`（不抛反而是一条难看懂的红）。 */
async function rejection(promise: Promise<unknown>): Promise<ApiError> {
  const caught = await promise.then(
    () => null,
    (error: unknown) => error,
  )
  expect(caught).toBeInstanceOf(ApiError)
  return caught as ApiError
}

/** 该插件名下的版本号全集（直接读物理行：断言「一行都没落库」用）。 */
async function storedVersions(pluginId: string): Promise<string[]> {
  const rows = await database.sql.unsafe<Array<{ version: string }>>(
    'select version from public.plugin_versions where plugin_id = $1 order by version',
    [pluginId],
  )
  return rows.map((row) => row.version)
}

describe('MK‑4 · semver 校验与版本不可回退（真库）', () => {
  // ─────────────────── ① 纯函数面：解析与比较（不碰 DB） ───────────────────

  it('parseSemver：合法 semver 与畸形的分界线（core / prerelease / build 三段都认）', () => {
    expect(parseSemver('1.2.3')).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: [],
      build: [],
    })
    expect(parseSemver('1.2.3-beta.1')).toMatchObject({
      prerelease: ['beta', '1'],
      build: [],
    })
    expect(parseSemver('1.2.3+build.5')).toMatchObject({ prerelease: [], build: ['build', '5'] })
    expect(parseSemver('1.2.3-rc.0+sha.abc')).toMatchObject({
      prerelease: ['rc', '0'],
      build: ['sha', 'abc'],
    })

    // 畸形：v 前缀 / 缺段 / core 前导零 / prerelease 的**纯数字前导零** / 空标识符 / 空串
    for (const malformed of ['v1.2.3', '1.2', '1.2.3.4', '01.2.3', '1.2.3-01', '1.2.3-', '']) {
      expect(parseSemver(malformed), malformed).toBeNull()
    }
    // 与 DB CHECK 用的那条正则逐字一致（core ⇒ 两处都认）
    for (const core of ['0.0.0', '1.2.3', '10.20.30']) {
      expect(SEMVER_CORE_PATTERN.test(core)).toBe(true)
      expect(parseSemver(core)?.prerelease).toEqual([])
    }
  })

  it('compareSemverCore：按三段数字比（不是字典序；1.10.0 > 1.9.0）', () => {
    expect(compareSemverCore('1.10.0', '1.9.0')).toBeGreaterThan(0)
    expect(compareSemverCore('2.0.0', '1.99.99')).toBeGreaterThan(0)
    expect(compareSemverCore('1.0.1', '1.0.0')).toBeGreaterThan(0)
    expect(compareSemverCore('1.0.0', '1.0.0')).toBe(0)
    expect(compareSemverCore('0.9.9', '1.0.0')).toBeLessThan(0)
    // 畸形值直接抛（比较失败绝不能静默变成「没有回退」）
    expect(() => compareSemverCore('1.0', '1.0.0')).toThrow()
  })

  it('⑥ assertSemverCore：畸形 ⇒ version_invalid，合法但带 prerelease/build ⇒ prerelease_not_allowed', () => {
    // 合法 core：不抛
    for (const ok of ['0.0.0', '1.2.3', '10.20.30']) expect(() => assertSemverCore(ok)).not.toThrow()

    // MK‑4⑥ 的三条正交用例（error.code 与 details 都要能操作）
    for (const suffixed of ['1.2.3-beta.1', '1.2.3-rc.0', '1.2.3+build.5']) {
      let caught: unknown = null
      try {
        assertSemverCore(suffixed)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(ApiError)
      const apiError = caught as ApiError
      expect(apiError.statusCode).toBe(422)
      expect(apiError.code).toBe(VERSION_ERROR_CODES.prereleaseNotAllowed)
      expect(apiError.details).toMatchObject({ field: 'version', version: suffixed })
    }
    // `1.2.3+build.5` 的 build 段原文要出现在 details（桌面侧据此显示「哪一段不被接受」）
    try {
      assertSemverCore('1.2.3+build.5')
    } catch (error) {
      expect((error as ApiError).details).toMatchObject({ build: 'build.5', prerelease: '' })
    }

    // 畸形形态是**另一个码**
    for (const malformed of ['v1.2.3', '1.2', '01.2.3', 'latest', '']) {
      let caught: unknown = null
      try {
        assertSemverCore(malformed)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(ApiError)
      const apiError = caught as ApiError
      expect(apiError.statusCode).toBe(422)
      expect(apiError.code).toBe(VERSION_ERROR_CODES.versionInvalid)
    }
  })

  // ─────────────────── ② 写库面：严格递增（MK‑4②） ───────────────────

  it('② 新版本必须严格大于当前最大版本：回退 ⇒ 422 version_regression，且一行都没落库', async () => {
    const publisher = await factory().publisher()
    const name = `@corum-test/${uniqueName('regress')}`
    const plugin = await createPlugin(database.db, pluginInput(publisher.id, name))

    await createVersion(database.db, versionInput(plugin.id, plugin.name, '1.9.0'))
    // 「1.10.0」比「1.9.0」大（字典序会判反 —— 这条就是 max(version) 的坑）
    await createVersion(database.db, versionInput(plugin.id, plugin.name, '1.10.0'))
    expect(await readLatestVersion(database.db, plugin.id)).toBe('1.10.0')

    // 回退：1.9.9 < 1.10.0
    const regression = await rejection(
      createVersion(database.db, versionInput(plugin.id, plugin.name, '1.9.9')),
    )
    expect(regression.statusCode).toBe(422)
    expect(regression.code).toBe(VERSION_ERROR_CODES.versionRegression)
    expect(regression.details).toMatchObject({
      field: 'version',
      version: '1.9.9',
      latestVersion: '1.10.0',
    })

    // 相等走的是另一条禁令（409 version_taken，**不是** 422 version_regression）
    const duplicate = await rejection(
      createVersion(database.db, versionInput(plugin.id, plugin.name, '1.10.0')),
    )
    expect(duplicate.statusCode).toBe(409)
    expect(duplicate.code).toBe(VERSION_ERROR_CODES.versionTaken)

    // 两条被拒的请求都没有落库：库里仍是原来那两个版本
    expect(await storedVersions(plugin.id)).toEqual(['1.10.0', '1.9.0'])

    // 更大的版本照常
    const next = await createVersion(database.db, versionInput(plugin.id, plugin.name, '1.11.0'))
    expect(next.version).toBe('1.11.0')
    expect(next.auditStatus).toBe('draft')
  })

  it('② 第一个版本不受递增约束（任何合法 core 都行）；第二个必须更大', async () => {
    const publisher = await factory().publisher()
    const name = `@corum-test/${uniqueName('first')}`
    const plugin = await createPlugin(database.db, pluginInput(publisher.id, name))

    // 空版本表 ⇒ 没有「当前最大版本」，2.0.0 是合法的首发
    await createVersion(database.db, versionInput(plugin.id, plugin.name, '2.0.0'))
    const lower = await rejection(
      createVersion(database.db, versionInput(plugin.id, plugin.name, '1.0.0')),
    )
    expect(lower.code).toBe(VERSION_ERROR_CODES.versionRegression)
    // 断言器本身在空表上也放行（不因「没有最大版本」误判回退）
    const emptyName = `@corum-test/${uniqueName('empty')}`
    const emptyPlugin = await createPlugin(database.db, pluginInput(publisher.id, emptyName))
    await expect(
      assertVersionNotRegression(database.db, emptyPlugin.id, '0.0.1'),
    ).resolves.toBeUndefined()
    expect(await readLatestVersion(database.db, emptyPlugin.id)).toBeNull()
  })
})