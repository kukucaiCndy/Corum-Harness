/**
 * server-isolation.spec.mjs —— 云端服务端与桌面侧的**硬隔离**守卫（X-1）。
 *
 * 为什么需要一条自动守卫：`packages/server/**` 不在 `verify-plugin-spec.mjs` 的扫描面里
 * （它只扫 `packages/plugins`），所以「服务端包混进桌面依赖 / 构建图」这件事**没有任何
 * 现成门禁会红**。而它的失败形态极其昂贵却又很容易发生：
 *   · `packages/desktop` 依赖里出现 `@corum/corum-cloud` ⇒ 打包闭包拖进 Fastify / pg /
 *     drizzle，`.app` 体积与启动面同时恶化，且 `pack*.mjs` 的闭包断言假定 `.app` 里没有它们；
 *   · `scripts/build-all.mjs` 把整个 `packages/server` 收进构建图 ⇒ `--clean` 删服务端产物、
 *     服务端被拖进桌面构建链；
 *   · `corum-cloud-contract` 的「运行时依赖只有 zod、零 Node 内置」前提被打破 ⇒ 它是
 *     **唯一允许进桌面闭包**的 server 侧包，前提一破，隔离就只是个名字。
 *
 * 判据（每条都直接读磁盘上的真实声明/源码，不做推断）：
 *   ① 桌面两个包的 dependencies / devDependencies 都不含 `@corum/corum-cloud`
 *      （`corum-cloud-contract` **允许**出现，但只能是被显式点名的那个）；
 *   ② `scripts/build-all.mjs` 对 `packages/server` 的例外**恰好一处**，且指向
 *      `corum-cloud-contract`，不指向 `corum-cloud`、不用 glob；
 *   ③ `corum-cloud-contract` 的运行时 `dependencies` **只有 zod**（devDependencies 不限）；
 *   ④ `corum-cloud-contract/src/**` 里没有 `node:` / `fastify` / `pg` / `drizzle` 的 import。
 *
 * 本文件由 `scripts/run-script-tests.mjs` 自动收进门禁（它枚举 `scripts/lib/*.spec.mjs`），
 * 新增用例不需要改任何清单。
 */

import assert from 'node:assert/strict'
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..', '..')

const DESKTOP_DIRS = ['packages/desktop', 'packages/desktop/desktop-host']
const CONTRACT_DIR = join(ROOT, 'packages', 'server', 'corum-cloud-contract')
const SERVER_DIR = join(ROOT, 'packages', 'server')

/** 读 JSON 声明（缺文件直接 fail —— 探针面丢了必须可见）。 */
function readJson(path) {
  assert.ok(existsSync(path), `缺少文件：${path}`)
  return JSON.parse(readFileSync(path, 'utf8'))
}

/** 递归列出目录下的 `.ts` 源文件（跳过 node_modules / dist）。 */
function listSourceFiles(dir) {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'lib') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listSourceFiles(full))
    else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) out.push(full)
  }
  return out
}

describe('X-1 服务端 ⇄ 桌面硬隔离', () => {
  it('① 桌面依赖里没有 @corum/corum-cloud（服务端永不被桌面加载）', () => {
    for (const rel of DESKTOP_DIRS) {
      const manifest = readJson(join(ROOT, rel, 'package.json'))
      const declared = {
        ...(manifest.dependencies ?? {}),
        ...(manifest.devDependencies ?? {}),
        ...(manifest.optionalDependencies ?? {}),
        ...(manifest.peerDependencies ?? {}),
      }
      assert.equal(
        Object.hasOwn(declared, '@corum/corum-cloud'),
        false,
        `${rel}/package.json 不得依赖 @corum/corum-cloud（X-1）`,
      )
      // 名字相近的兄弟包（contract）是唯一允许的那一个 —— 但也不该由 desktop 壳直接声明，
      // 它由真正用它的 UI 插件声明（这里只锁「不能有 corum-cloud 本体」）。
    }
  })

  it('② build-all.mjs 对 packages/server 的例外恰好一处，且指向 contract 不是 corum-cloud', () => {
    const raw = readFileSync(join(ROOT, 'scripts', 'build-all.mjs'), 'utf8')
    // 只判**代码**：注释里出现 `server/*` / `corum-cloud` 是在解释「不要这么写」，
    // 把它们当违规会逼着人删掉最有价值的警告（2026-11-26 一次实测踩到）。
    // 顺序很重要：**先剥行注释再剥块注释** —— 注释里的 `server/*` 含 `/*`，反过来剥会把
    // 后面整段代码（含真正的例外行）一起吞掉，守卫于是永远判「0 处例外」。
    const source = raw
      .replace(/(^|[^:])\/\/.*$/gm, '$1')
      .replace(/\/\*[\s\S]*?\*\//g, '')
    // 例外只允许以「单个具体包目录」的形式出现
    const contractPins = source.match(/packages['"]?,\s*['"]server['"]\s*,\s*['"]corum-cloud-contract['"]/g) ?? []
    assert.equal(contractPins.length, 1, `build-all.mjs 里 packages/server 的例外应恰好一处，实得 ${contractPins.length}`)
    // 不允许把服务端本体或整个 server 组收进构建图
    assert.equal(
      /packages['"]?,\s*['"]server['"]\s*,\s*['"]corum-cloud['"]/.test(source),
      false,
      'build-all.mjs 不得点名 corum-cloud（服务端不进桌面构建图）',
    )
    assert.equal(
      source.includes('server/*'),
      false,
      'build-all.mjs 不得用 server/* glob（写死单个包名）',
    )
    // 目录形式收整个 server 组（`join(ROOT,'packages','server')`）同样禁止
    assert.equal(
      /join\(\s*ROOT\s*,\s*['"]packages['"]\s*,\s*['"]server['"]\s*\)/.test(source),
      false,
      'build-all.mjs 不得用目录形式收整个 packages/server',
    )
  })

  it('③ contract 的运行时依赖只有 zod（前提一破，隔离就只是个名字）', () => {
    const manifest = readJson(join(CONTRACT_DIR, 'package.json'))
    assert.deepEqual(
      Object.keys(manifest.dependencies ?? {}),
      ['zod'],
      'corum-cloud-contract 的 dependencies 必须只有 zod（BE-3①）',
    )
    // devDependencies 只允许构建/类型工具，不允许把服务端运行时拖进来
    for (const forbidden of ['fastify', 'postgres', 'drizzle-orm', '@aws-sdk/client-s3', 'argon2']) {
      assert.equal(
        Object.hasOwn(manifest.devDependencies ?? {}, forbidden),
        false,
        `contract 的 devDependencies 不得含 ${forbidden}`,
      )
      assert.equal(
        Object.hasOwn(manifest.dependencies ?? {}, forbidden),
        false,
        `contract 的 dependencies 不得含 ${forbidden}`,
      )
    }
  })

  it('④ contract/src 没有 node: / fastify / pg / drizzle 的 import', () => {
    const files = listSourceFiles(join(CONTRACT_DIR, 'src'))
    assert.ok(files.length > 0, 'corum-cloud-contract/src 下没有源文件（探针面丢了）')
    const offenders = []
    const importRe = /(?:^|\n)\s*(?:import|export)[^;\n]*?from\s*['"]([^'"]+)['"]/g
    const requireRe = /require\(\s*['"]([^'"]+)['"]\s*\)/g
    for (const file of files) {
      const source = readFileSync(file, 'utf8')
      for (const re of [importRe, requireRe]) {
        re.lastIndex = 0
        let match
        while ((match = re.exec(source)) !== null) {
          const spec = match[1]
          if (
            spec.startsWith('node:') ||
            spec === 'fastify' ||
            spec.startsWith('fastify/') ||
            spec === 'pg' ||
            spec === 'postgres' ||
            spec.startsWith('drizzle-orm') ||
            spec.startsWith('@aws-sdk/') ||
            spec === 'argon2'
          ) {
            offenders.push(`${file.replace(`${ROOT}/`, '')} → ${spec}`)
          }
        }
      }
    }
    assert.deepEqual(offenders, [], `contract 源码不得有服务端依赖的 import：\n${offenders.join('\n')}`)
  })

  it('⑤ 服务端包自身存在且不进 verify-plugin-spec 的扫描面（packages/plugins 之外）', () => {
    assert.ok(existsSync(join(SERVER_DIR, 'corum-cloud', 'package.json')), '缺少服务端包 corum-cloud')
    const verify = readFileSync(join(ROOT, 'scripts', 'verify-plugin-spec.mjs'), 'utf8')
    // 扫描面必须仍是 packages/plugins：改它就会把服务端包拖进插件门禁（误报面爆炸）
    assert.match(
      verify,
      /PLUGIN_ROOT\s*=\s*join\(\s*ROOT,\s*'packages',\s*'plugins'\s*\)/,
      'verify-plugin-spec.mjs 的 PLUGIN_ROOT 必须指向 packages/plugins（服务端不在扫描面）',
    )
  })
})