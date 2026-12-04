/**
 * 私有包（闭源四包）的**发现 / 解包 / 身份与闭包校验** —— 纯逻辑、零仓内依赖，可单测。
 *
 * ## 为什么需要它（正式构建 vs 公开默认构建）
 *
 * 仓库有两类构建产物，**源码同一份**：
 *
 *   - **A 线（公开默认构建）**：`node scripts/pack.mjs darwin`，不带任何参数。
 *     闭包里**没有**四个云插件，`cordis.private.patch.yml` 不复制、不加载
 *     ⇒ 不出现任何「找不到包」的 console error（不是「装了但加载失败」，是根本没有行）。
 *   - **B 线（正式构建）**：显式 `--private-packages-dir=/abs/dir`，目录里放四个
 *     `.tgz`（`npm pack` 产物）。打包链把它们解包进 host 闭包、复制并加载
 *     `cordis.private.patch.yml` ⇒ 四个插件正常挂载。
 *
 * 两条线**跑的是同一份代码**，区别只在「有没有显式给参数」。这一点是硬约束：
 * 不允许「B 线在运行时改 yml / 改产物」——那样 A/B 的产物就不是同一套机制了。
 *
 * ## 这个模块钉住的四件事
 *
 * 1. **参数只在显式给出时启用**（`--private-packages-dir` 或 `CORUM_PRIVATE_PACKAGES_DIR`），
 *    且必须是**绝对路径**。相对路径的语义取决于调用者的 cwd，跨平台/跨 shell 会静默
 *    指向不同的目录——这类「以为给了、其实给的是别处」的错误必须在入口就打死。
 * 2. **不凭文件名信身份**：`.tgz` 的名字随便叫，身份一律读归档内的
 *    `package/package.json` 的 `name` + `version`。
 * 3. **安全解包**：自带最小只读 tar 解析（Node 内置 `zlib`，不引第三方依赖，也不依赖
 *    本机 `tar` 的路径语义——Windows 上 `tar` 会把 `C:\…` 当远程主机，本项目已经付过
 *    学费，见 `fetch-node.mjs` / `createPlatformInstaller` 的注释）。拒绝绝对路径、
 *    `..`、反斜杠逃逸、符号链接/硬链接/设备节点、setuid 位，并限制文件数与总字节数。
 * 4. **运行依赖闭包必须齐**：缺一个就 fail loud 并指出「必须扩展 staging install」，
 *    绝不静默漏包（漏包的后果是装到用户机器上才炸，症状是 host exit 1）。
 *
 * @module corum-desktop/scripts/lib/private-packages
 */

import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'

/** 传**目录**（里面放四个 `.tgz`）的参数名。锚点：`pack.mjs` 与 `pack-macos.mjs` 共用。 */
export const PRIVATE_PACKAGES_DIR_FLAG = '--private-packages-dir'

/**
 * 同一个输入的**环境变量通道**。
 *
 * 为什么需要两条通道：`pack.mjs` 是唯一设 env 的入口（`VAR=… cmd` 前缀在 Windows cmd
 * 下不生效，见 pack.mjs 头注释），而 `pack:host` 是 `npm run` 起的**子进程**，它拿不到
 * 父进程的 argv。两条通道都读、值必须一致（冲突即 fail），与 `--platform` /
 * `CORUM_TARGET_PLATFORM` 的双通道约定同款。
 */
export const PRIVATE_PACKAGES_DIR_ENV = 'CORUM_PRIVATE_PACKAGES_DIR'

/** 正式构建专属的 patch 层文件名（B 线复制进 HOST_DIR，A 线不存在该文件）。 */
export const PRIVATE_PATCH_FILENAME = 'cordis.private.patch.yml'

/**
 * 落进 HOST_DIR 的私有包台账（构建产物，不是源码）。
 *
 * 存在的意义有两条：① 出问题时能直接看出「这台机器上的包是从哪批 tarball 来的」
 * （纯 sha256，不含私有目录路径）；② `copyDesktopArtifacts` 拿它做**落盘后**的硬断言
 * ——断言的对象必须是磁盘上的真东西，不能是内存里的变量。
 */
export const PRIVATE_RECORD_FILENAME = 'private-packages.json'

/** 四个私有包的版本（正式发布的版本号，与仓库内源码版本无关）。 */
export const PRIVATE_PACKAGE_VERSION = '0.1.0'

/**
 * **唯一清单**：私有包集合在这里定义一次，别处只许引用。
 *
 * `kind` 决定入口断言：`host` 必须有宿主入口（`lib/index.js`）；`client` 必须有
 * `dsh.client` 声明 + `exports["./client"]` 指向的 client bundle（内含 ModuleLoader 调用）。
 * `entry` 是宿主半的**实际产物路径**（不依赖 exports 的写法，钉死成品布局）。
 *
 * ⚠️ **不含** `corum-cloud` / `cloud-contract`：后端是独立部署的，契约包当前只被
 * `import type` 引用（编译期消失），所以闭包里不需要它们。
 */
export const EXPECTED_PRIVATE_PACKAGES = Object.freeze([
  Object.freeze({
    name: '@corum/corum-account',
    version: PRIVATE_PACKAGE_VERSION,
    kind: 'host',
    entry: 'lib/index.js',
    why: '云端账户 host 半（provide cordis 服务 account）',
  }),
  Object.freeze({
    name: '@corum/corum-ui-account',
    version: PRIVATE_PACKAGE_VERSION,
    kind: 'client',
    why: '云端账户 UI 半（渲染层 accountState 服务 + 活动栏用户菜单 + 设置中心账户分区）',
  }),
  Object.freeze({
    name: '@corum/corum-ide-integrations-ui',
    version: PRIVATE_PACKAGE_VERSION,
    kind: 'client',
    why: '集成中心「插件」内容页',
  }),
  Object.freeze({
    name: '@corum/corum-ide-plugin-manager-ui',
    version: PRIVATE_PACKAGE_VERSION,
    kind: 'client',
    why: '插件中心面板',
  }),
])

/** 四个包名（Set 形态，供「这条依赖是不是目标包」的判定用）。 */
export const PRIVATE_PACKAGE_NAMES = new Set(EXPECTED_PRIVATE_PACKAGES.map((entry) => entry.name))

/** `name → 期望条目`。 */
const EXPECTED_BY_NAME = new Map(EXPECTED_PRIVATE_PACKAGES.map((entry) => [entry.name, entry]))

/** 生命周六钩子里**必须没有**的四个（安装期执行任意代码 ⇒ 供应链风险，且 npm pack 产物里不该有）。 */
const FORBIDDEN_LIFECYCLE_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare']

/** 归档内一切路径都必须落在这个根下（`npm pack` 恒以 `package/` 为根）。 */
const TARBALL_ROOT_PREFIX = 'package/'

/** tar 头长度。 */
const TAR_BLOCK = 512
/** 单包归档的条目数上限（四个包的产物量级是几十到几百个文件）。 */
const MAX_ENTRY_COUNT = 4096
/** 单包归档解压后的总字节上限（防 zip bomb / 误传大文件）。 */
const MAX_UNCOMPRESSED_BYTES = 96 * 1024 * 1024
/** 单文件上限。 */
const MAX_ENTRY_BYTES = 48 * 1024 * 1024

/** `workspace:` / `link:` / `file:` 这类**本地协议**不允许出现在 tarball 的依赖里。 */
const LOCAL_PROTOCOL_RE = /^(workspace|link|file|portal|git\+file|\.\.?\/)/

/**
 * 从 argv 里摘掉 `--private-packages-dir`（两种写法），返回剩余的 argv 与被摘到的值。
 *
 * 为什么要「摘」而不是只「读」：`pack.mjs` 用 `args.find(a => !a.startsWith('--'))` 找
 * 目标平台，空格形式（`--private-packages-dir /abs/dir`）的值会被误当成平台名
 * ⇒ 打包链在第一步就报「必须显式指定目标平台」，而用户明明给了。
 *
 * @param {readonly string[]} argv - 形如 `process.argv.slice(2)`。
 * @returns {{ rest: string[], value: string | undefined }} `rest` 是剔除该参数后的 argv。
 */
export function takePrivatePackagesDir(argv) {
  const rest = []
  let value
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === PRIVATE_PACKAGES_DIR_FLAG) {
      const next = argv[index + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new Error(
          `${PRIVATE_PACKAGES_DIR_FLAG} 后面必须跟一个绝对目录（收到：${next ?? '(无)'}）。`
          + '不要用 `~` 或相对路径 —— 它们由 shell/cwd 解释，跨平台会指向别处。',
        )
      }
      if (value !== undefined) {
        throw new Error(`${PRIVATE_PACKAGES_DIR_FLAG} 只能给一次（收到两个值：${value} / ${next}）`)
      }
      value = next
      index += 1
      continue
    }
    if (arg.startsWith(`${PRIVATE_PACKAGES_DIR_FLAG}=`)) {
      const inline = arg.slice(PRIVATE_PACKAGES_DIR_FLAG.length + 1)
      if (inline === '') {
        throw new Error(`${PRIVATE_PACKAGES_DIR_FLAG}= 的值不能为空`)
      }
      if (value !== undefined) {
        throw new Error(`${PRIVATE_PACKAGES_DIR_FLAG} 只能给一次（收到两个值：${value} / ${inline}）`)
      }
      value = inline
      continue
    }
    rest.push(arg)
  }
  return { rest, value }
}

/**
 * 解析「本次构建是不是正式构建（B 线）」，以及私有 tarball 目录在哪。
 *
 * ## 判据（三个都必须成立）
 *
 *   ① **显式给出**：`--private-packages-dir` 或 `CORUM_PRIVATE_PACKAGES_DIR` 之一；
 *      都没有 ⇒ `{ enabled: false }`，这条路径就是 A 线（公开默认构建）。
 *   ② **绝对路径**：相对路径的语义随 cwd 漂移，拒绝。
 *   ③ **目录存在**：给错目录时**在打包开始前**报错，而不是等 20 分钟的闭购物化之后。
 *
 * 两条通道**同时给出且不同值** ⇒ 冲突 fail（不猜哪个是真的）。同值放行。
 *
 * @param {readonly string[]} argv - `process.argv.slice(2)`。
 * @param {Readonly<Record<string, string | undefined>>} env - 环境变量表。
 * @returns {{ enabled: false } | { enabled: true, dir: string, source: 'flag' | 'env' | 'flag+env' }}
 *   规范化（`resolve`）后的绝对目录。
 * @throws {Error} 输入不合法时（绝不静默退化成 A 线——那会把正式包打成公开包）。
 */
export function parsePrivatePackagesDir(argv, env) {
  const { value: flagValue } = takePrivatePackagesDir(argv)
  const envRaw = env[PRIVATE_PACKAGES_DIR_ENV]
  const envValue = envRaw === undefined || envRaw.trim() === '' ? undefined : envRaw.trim()

  if (flagValue === undefined && envValue === undefined) return { enabled: false }

  if (flagValue !== undefined && envValue !== undefined) {
    const [flagDir, envDir] = [resolve(flagValue), resolve(envValue)]
    if (flagDir !== envDir) {
      throw new Error(
        `私有包目录两条通道给出不同值：${PRIVATE_PACKAGES_DIR_FLAG}=${flagValue} 与 `
        + `${PRIVATE_PACKAGES_DIR_ENV}=${envValue}。二者必须一致（或只给一个）——`
        + '冲突时无从不猜哪个是本次想要的。',
      )
    }
    return requireAbsolutePrivateDir(flagValue, 'flag+env')
  }
  if (flagValue !== undefined) return requireAbsolutePrivateDir(flagValue, 'flag')
  return requireAbsolutePrivateDir(envValue, 'env')
}

/**
 * 规范化 + 绝对 + 存在性校验。
 * @param {string} dir - 已 `resolve` 的绝对路径。
 * @param {'flag' | 'env' | 'flag+env'} source - 哪个通道给的（进错误信息）。
 * @returns {{ enabled: true, dir: string, source: 'flag' | 'env' | 'flag+env' }}
 */
function requireAbsolutePrivateDir(rawDir, source) {
  // ⚠️ 判绝对必须在 `resolve` **之前**：`resolve()` 会把任何相对路径变成「绝对」路径，
  // 于是「相对路径」这条判据会永远为假、门禁静默失效（本仓已经踩过同类坑）。
  if (!isAbsolute(rawDir)) {
    throw new Error(
      `私有包目录必须是绝对路径（收到：${rawDir}）。相对路径取决于调用者的 cwd，`
      + 'Windows 与 POSIX 会指到不同地方 —— 这类静默指错必须在入口打死。',
    )
  }
  const dir = resolve(rawDir)
  let meta
  try {
    meta = statSync(dir)
  } catch {
    throw new Error(`私有包目录不存在或不可读：${dir}（来源 ${source}）`)
  }
  if (!meta.isDirectory()) {
    throw new Error(`私有包目录参数指向的不是目录：${dir}（来源 ${source}）`)
  }
  return { enabled: true, dir, source }
}

/**
 * 正式构建要合并进 host manifest 的精确依赖（`name → '0.1.0'`）。
 *
 * 为什么必须是**精确版本**而不是 `^0.1.0`：这是发布构建的身份记录，`^` 会让下次
 * 打包悄悄用上另一份 tarball 而 manifest 看不出差别；四个包的版本与 tarball 是同一批
 * 产物，精确写死才可对账。
 *
 * @returns {Record<string, string>} 四个 `name → version`。
 */
export function privateDependencyRanges() {
  /** @type {Record<string, string>} */
  const ranges = {}
  for (const entry of EXPECTED_PRIVATE_PACKAGES) ranges[entry.name] = entry.version
  return ranges
}

/**
 * 从一份依赖表里剔除四个私有包。
 *
 * ## 为什么两条线都要剔
 *
 * `packages/desktop/desktop-host/package.json` 用 `workspace:*` 声明过这四个包
 * （那是「从工作区源码补进闭包」的旧通道）。改走 tarball 之后：
 *   - **A 线**：闭包里根本没有它们，manifest 若还写着 `workspace:*`，等于对外宣称
 *     四个**不存在**的依赖（`healProfilesModuleFallbackRegistry` 会解析失败后跳过，
 *     不崩，但这份 manifest 是假的 —— 公开产物不该出现闭源包的名字）；
 *   - **B 线**：这四个要以**精确 0.1.0** 的形态出现（见 {@link privateDependencyRanges}），
 *     不能与工作区旧 spec 混着。
 * 故先剔掉，再由调用方按线决定加不加。
 *
 * @param {Record<string, string> | undefined} dependencies - 原始依赖表。
 * @returns {Record<string, string>} 不含四个私有包的新表（原表不被修改）。
 */
export function withoutPrivatePackages(dependencies) {
  /** @type {Record<string, string>} */
  const kept = {}
  for (const [name, range] of Object.entries(dependencies ?? {})) {
    if (PRIVATE_PACKAGE_NAMES.has(name)) continue
    kept[name] = range
  }
  return kept
}

// ─────────────────────────────────────────────────────────────────────────────
// 最小只读 tar 解析（ustar + pax 长路径 + GNU longname）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 读一个 tar 头里的字符串字段（NUL 或字段末尾终止）。
 * @param {Buffer} block - 512 字节头。
 * @param {number} offset - 字段起始。
 * @param {number} length - 字段长度。
 * @returns {string} 字段文本。
 */
function headerString(block, offset, length) {
  const field = block.subarray(offset, offset + length)
  const end = field.indexOf(0)
  return (end < 0 ? field : field.subarray(0, end)).toString('utf8')
}

/**
 * 读一个 tar 头的数值字段（八进制；兼容 GNU base-256 二进制编码）。
 * @param {Buffer} block - 512 字节头。
 * @param {number} offset - 字段起始。
 * @param {number} length - 字段长度。
 * @returns {number} 解析出的数值。
 */
function headerNumber(block, offset, length) {
  const field = block.subarray(offset, offset + length)
  // base-256：首字节最高位为 1，剩下的是大端整数（GNU tar 用于 >8GB 的 size）。
  if ((field[0] & 0x80) !== 0) {
    let value = field[0] & 0x7f
    for (let index = 1; index < field.length; index += 1) value = value * 256 + field[index]
    if (!Number.isSafeInteger(value)) throw new Error(`tar 头数值超出安全整数范围（字段偏移 ${offset}）`)
    return value
  }
  const text = headerString(block, offset, length).trim()
  if (text === '') return 0
  const value = Number.parseInt(text, 8)
  if (!Number.isFinite(value)) throw new Error(`tar 头的数值字段不是八进制（字段偏移 ${offset}：${text}）`)
  return value
}

/** 一整块是否全 0（归档结束标记）。 */
function isZeroBlock(block) {
  for (const byte of block) if (byte !== 0) return false
  return true
}

/**
 * 校验 tar 头校验和（8 个空格参与求和）。
 *
 * 为什么值得做：这是个**只读**解析器，处理的是不可信输入。校验和不对说明归档损坏或
 * 被人手工拼过——两种情况都该 fail loud，而不是接着往下写文件。
 * @param {Buffer} block - 512 字节头。
 * @returns {boolean} 校验和是否相符。
 */
function headerChecksumMatches(block) {
  const declared = headerNumber(block, 148, 8)
  let sum = 0
  for (let index = 0; index < TAR_BLOCK; index += 1) {
    sum += index >= 148 && index < 156 ? 0x20 : block[index]
  }
  return sum === declared
}

/**
 * 解析 pax 扩展头的数据段（`<len> <key>=<value>\n` 记录串）。
 * @param {Buffer} data - pax 头的数据。
 * @returns {Record<string, string>} 键值表。
 */
function parsePaxRecords(data) {
  /** @type {Record<string, string>} */
  const records = {}
  let cursor = 0
  while (cursor < data.length) {
    const space = data.indexOf(0x20, cursor)
    if (space < 0) break
    const lengthText = data.subarray(cursor, space).toString('utf8')
    const recordLength = Number.parseInt(lengthText, 10)
    if (!Number.isFinite(recordLength) || recordLength <= 0) break
    const end = cursor + recordLength
    if (end > data.length) break
    const record = data.subarray(space + 1, end - 1).toString('utf8')
    const equals = record.indexOf('=')
    if (equals > 0) records[record.slice(0, equals)] = record.slice(equals + 1)
    cursor = end
  }
  return records
}

/**
 * 归档内路径的**规范化 + 逃逸拒绝**。
 *
 * 拒绝的形态与理由：
 *   - 绝对路径（`/…`、`C:…`）：解包目标由我们定，归档无权指定；
 *   - `..`：经典 zip-slip，写出 staging 之外的任何位置；
 *   - 反斜杠：POSIX 上它只是文件名字符，Windows 上是分隔符 ⇒ 同一份归档在 Windows
 *     上会解出**不同的目录结构**，这正是「路径/Windows 陷阱」那一类静默差异；
 *   - NUL：截断解析器视角之外的字符串。
 * 之后要求落在 `package/` 根下（`npm pack` 的固定形态），返回相对包根的路径。
 *
 * @param {string} rawPath - 头里的 path（可能带 `prefix`）。
 * @returns {string} 相对包根（`package/` 之后）的规范化路径。
 */
function normalizeEntryPath(rawPath) {
  if (rawPath.includes('\0')) throw new Error(`归档条目路径含 NUL：${JSON.stringify(rawPath)}`)
  if (rawPath.includes('\\')) {
    throw new Error(`归档条目路径含反斜杠（Windows 上会被当分隔符，等于允许逃逸）：${rawPath}`)
  }
  if (rawPath.startsWith('/')) throw new Error(`归档条目是绝对路径（拒绝）：${rawPath}`)
  if (/^[A-Za-z]:/.test(rawPath)) throw new Error(`归档条目带盘符（拒绝）：${rawPath}`)
  const segments = rawPath.split('/').filter((segment) => segment !== '' && segment !== '.')
  if (segments.includes('..')) throw new Error(`归档条目含 '..' 逃逸（拒绝）：${rawPath}`)
  const normalized = segments.join('/')
  // 包根目录本身的条目（`tar -C base package` 会带一条 `package/`）。
  if (normalized === TARBALL_ROOT_PREFIX.slice(0, -1)) return ''
  if (!normalized.startsWith(TARBALL_ROOT_PREFIX)) {
    throw new Error(
      `归档条目不在 ${TARBALL_ROOT_PREFIX} 根下（拒绝）：${rawPath} —— `
      + 'npm pack 的产物必以 package/ 为根，别的形态说明这不是 npm 产物',
    )
  }
  return normalized.slice(TARBALL_ROOT_PREFIX.length)
}

/**
 * 解析一份**已解压**的 tar 字节流，返回条目表（不写盘）。
 *
 * 只接受普通文件 / 目录 / 以及解析器自身消费的元数据头（pax `x`/`g`、GNU `L`）。
 * 符号链接、硬链接、字符/块设备、FIFO 一律拒绝——私有包是 `npm pack` 产物，带这些
 * 说明归档被改过；而它们正是「解包越界」的载体。
 *
 * @param {Buffer} archive - tar 字节流。
 * @returns {Array<{ path: string, type: 'file' | 'directory', mode: number, data: Buffer }>} 条目表。
 */
export function readTarEntries(archive) {
  /** @type {Array<{ path: string, type: 'file' | 'directory', mode: number, data: Buffer }>} */
  const entries = []
  let pendingPax = /** @type {Record<string, string> | undefined} */ (undefined)
  let pendingLongName = /** @type {string | undefined} */ (undefined)
  let totalBytes = 0
  let offset = 0

  while (offset + TAR_BLOCK <= archive.length) {
    const block = archive.subarray(offset, offset + TAR_BLOCK)
    if (isZeroBlock(block)) break
    if (!headerChecksumMatches(block)) {
      throw new Error(`tar 头校验和不符（偏移 ${offset}）—— 归档损坏或被改写，拒绝解包`)
    }
    const size = headerNumber(block, 124, 12)
    const mode = headerNumber(block, 100, 8)
    const typeFlag = String.fromCharCode(block[156] === 0 ? 0x30 : block[156])
    const dataStart = offset + TAR_BLOCK
    const dataEnd = dataStart + size
    if (dataEnd > archive.length) throw new Error(`tar 条目数据越界（偏移 ${offset}，size=${size}）`)
    const data = archive.subarray(dataStart, dataEnd)
    offset = dataStart + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK

    // ── 元数据头（不落盘，只影响下一条） ──
    if (typeFlag === 'x') {
      pendingPax = parsePaxRecords(data)
      continue
    }
    if (typeFlag === 'g') {
      // 全局 pax 头：只有 `comment` 之类的全局元数据，没有名字语义（`path=` 只属于 `x`）。
      // 解析它只为消费掉这条头，不让它被当成实体条目。
      parsePaxRecords(data)
      continue
    }
    if (typeFlag === 'L') {
      pendingLongName = data.toString('utf8').replace(/\0[\s\S]*$/, '')
      continue
    }
    if (typeFlag === 'K') {
      // GNU 长链接名：链接本身要被拒绝，这个头只是它的附属信息，消费掉即可。
      continue
    }
    if (typeFlag === '1' || typeFlag === '2') {
      throw new Error(
        `归档条目是${typeFlag === '1' ? '硬链接' : '符号链接'}（拒绝）：`
        + `${headerString(block, 0, 100)} —— 链接是解包越界的载体，私有包产物不该有`,
      )
    }
    if (typeFlag === '3' || typeFlag === '4' || typeFlag === '6') {
      throw new Error(`归档条目是设备/FIFO 节点（拒绝）：${headerString(block, 0, 100)}`)
    }
    if (typeFlag !== '0' && typeFlag !== '5') {
      throw new Error(
        `归档条目类型 '${typeFlag}' 不受支持（只允许普通文件 '0'/目录 '5'/pax 长路径）：`
        + `${headerString(block, 0, 100)}`,
      )
    }

    const headerName = headerString(block, 0, 100)
    const prefix = headerString(block, 345, 155)
    const rawPath = pendingPax?.path ?? pendingLongName ?? (prefix === '' ? headerName : `${prefix}/${headerName}`)
    pendingPax = undefined
    pendingLongName = undefined

    if ((mode & 0o7000) !== 0) {
      throw new Error(
        `归档条目带 setuid/setgid/sticky 位（mode=${mode.toString(8)}，拒绝）：${rawPath}`,
      )
    }

    const path = normalizeEntryPath(rawPath)
    if (path === '') continue // `package/` 目录本身

    if (typeFlag === '5') {
      entries.push({ path, type: 'directory', mode, data: Buffer.alloc(0) })
    } else {
      if (data.length > MAX_ENTRY_BYTES) {
        throw new Error(`归档条目过大（${data.length} 字节 > 上限 ${MAX_ENTRY_BYTES}）：${path}`)
      }
      totalBytes += data.length
      if (totalBytes > MAX_UNCOMPRESSED_BYTES) {
        throw new Error(`归档解压总量超过上限 ${MAX_UNCOMPRESSED_BYTES} 字节（疑似 zip bomb）：${path}`)
      }
      entries.push({ path, type: 'file', mode, data: Buffer.from(data) })
    }
    if (entries.length > MAX_ENTRY_COUNT) {
      throw new Error(`归档条目数超过上限 ${MAX_ENTRY_COUNT}（疑似构造的畸形归档）`)
    }
  }
  if (entries.length === 0) throw new Error('归档里没有任何条目（空包或是畸形 tar）')
  return entries
}

/**
 * 把 `.tgz` 解成条目表（`zlib.gunzipSync` + 上面的解析器，不碰系统 `tar`）。
 * @param {string} tgzPath - tarball 路径。
 * @returns {Array<{ path: string, type: 'file' | 'directory', mode: number, data: Buffer }>} 条目表（路径相对包根）。
 */
export function readTarballEntries(tgzPath) {
  const compressed = readFileSync(tgzPath)
  let archive
  try {
    archive = gunzipSync(compressed, { maxOutputLength: MAX_UNCOMPRESSED_BYTES })
  } catch (error) {
    throw new Error(`${tgzPath} 不是可解压的 gzip（${error.message}）`)
  }
  return readTarEntries(archive)
}

/**
 * 只读归档内的 `package/package.json` —— **身份的唯一来源**。
 *
 * 为什么不看文件名：`@corum_corum-account-0.1.0.tgz` 这种名字可以随便改，也可能
 * 是把别的包改了个名。身份必须以包内 manifest 为准。
 *
 * @param {string} tgzPath - tarball 路径。
 * @returns {Record<string, any>} 解析出的 manifest。
 */
export function readTarballManifest(tgzPath) {
  const entries = readTarballEntries(tgzPath)
  const manifestEntry = entries.find((entry) => entry.type === 'file' && entry.path === 'package.json')
  if (manifestEntry === undefined) throw new Error(`${tgzPath} 里没有 package/package.json（不是 npm 包）`)
  try {
    return JSON.parse(manifestEntry.data.toString('utf8'))
  } catch (error) {
    throw new Error(`${tgzPath} 的 package.json 不是合法 JSON（${error.message}）`)
  }
}

/**
 * 解包一个 tarball 到指定目录（逐文件写、任何错误清理 staging）。
 * @param {{ tgzPath: string, destination: string }} options - 归档与目标目录。
 * @returns {number} 写出的文件数。
 */
export function extractPrivatePackage({ tgzPath, destination }) {
  const entries = readTarballEntries(tgzPath)
  const root = resolve(destination)
  rmSync(root, { recursive: true, force: true })
  mkdirSync(root, { recursive: true })
  let written = 0
  try {
    for (const entry of entries) {
      const target = resolve(root, entry.path)
      // 双保险：normalizeEntryPath 已经拒了 `..`/绝对；这里再按**解析后的真实路径**判一次
      // （任何未来的路径规范化改动都不该让这一层失守）。
      if (target !== root && !target.startsWith(root + sep)) {
        throw new Error(`解包越界：${entry.path} → ${target}（staging 根 ${root}）`)
      }
      if (entry.type === 'directory') {
        mkdirSync(target, { recursive: true })
        continue
      }
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, entry.data, { mode: entry.mode & 0o777 })
      written += 1
    }
  } catch (error) {
    // 任何失败都不留半解压的目录（否则「本次失败 + 上次残留」会混成一份看不懂的产物）。
    rmSync(root, { recursive: true, force: true })
    throw error
  }
  return written
}

/**
 * 取一份 manifest 的某个 exports 子路径指向的文件（相对包根）。
 * @param {Record<string, any>} manifest - 包 manifest。
 * @param {string} subpath - `.` 或 `./client` 之类。
 * @returns {string | undefined} 相对路径。
 */
function exportsTarget(manifest, subpath) {
  const exportsField = manifest.exports
  if (typeof exportsField === 'string') return subpath === '.' ? exportsField : undefined
  if (exportsField !== null && typeof exportsField === 'object') {
    const value = exportsField[subpath]
    if (typeof value === 'string') return value
    if (value !== null && typeof value === 'object') {
      const nested = value.default ?? value.import ?? value.require ?? value.types
      if (typeof nested === 'string') return nested
    }
  }
  if (subpath === '.' && typeof manifest.main === 'string') return manifest.main
  return undefined
}

/**
 * 校验一个**已解包**的私有包：身份、生命周期脚本、必要产物。
 *
 * @param {{ dir: string, expected: (typeof EXPECTED_PRIVATE_PACKAGES)[number] }} options - 解包目录与期望身份。
 * @returns {{ manifest: Record<string, any>, clientEntry: string | undefined }} 校验过的 manifest。
 * @throws {Error} 任何一项不满足（绝不「差不多能跑」就放行）。
 */
export function validatePackage({ dir, expected }) {
  const manifestPath = join(dir, 'package.json')
  if (!existsSync(manifestPath)) throw new Error(`${dir} 里没有 package.json —— 不是可用的包`)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))

  // ① 身份：name + version 必须**精确**等于清单里的期望值。
  if (manifest.name !== expected.name) {
    throw new Error(
      `包身份不符：期望 ${expected.name}，归档内 package.json 写的是 ${manifest.name ?? '(缺 name)'}`
      + '（身份一律读包内 manifest，不凭文件名）',
    )
  }
  if (manifest.version !== expected.version) {
    throw new Error(
      `${expected.name} 的版本是 ${manifest.version ?? '(缺 version)'}，本次正式构建要求精确 `
      + `${expected.version} —— 版本不符说明 tarball 不是这一批产物`,
    )
  }

  // ② 生命周期脚本：安装期执行任意代码是供应链风险，npm pack 产物里也不该有。
  const scripts = manifest.scripts ?? {}
  const forbidden = FORBIDDEN_LIFECYCLE_SCRIPTS.filter((name) => typeof scripts[name] === 'string')
  if (forbidden.length > 0) {
    throw new Error(
      `${expected.name} 带生命周期脚本（${forbidden.join('/')}）—— 安装期执行任意代码，拒绝打包。`
      + '正式构建只接受纯产物 tarball。',
    )
  }

  // ③ 宿主入口：`exports['.']` 必须指向真实存在的文件。
  const rootEntry = exportsTarget(manifest, '.')
  if (rootEntry === undefined) {
    throw new Error(`${expected.name} 的 manifest 没有根入口（exports['.'] / main），加载时必崩`)
  }
  if (!existsSync(resolve(dir, rootEntry))) {
    throw new Error(`${expected.name} 的根入口 ${rootEntry} 在产物里不存在（exports 与实际产物不一致）`)
  }
  if (expected.kind === 'host' && !existsSync(join(dir, expected.entry))) {
    throw new Error(
      `${expected.name} 缺宿主入口 ${expected.entry} —— host 半在闭包里必须可被解析`,
    )
  }

  // ④ client 半：`dsh.client` 声明 + client bundle 真实存在且是 ModuleLoader 形态。
  let clientEntry
  if (expected.kind === 'client') {
    if (manifest.dsh?.client === undefined) {
      throw new Error(
        `${expected.name} 缺 dsh.client 声明 —— client bundle 不会被登记进 __DSH_BOOT__，`
        + '该行拿不到浏览器半（整块 UI 起不来）',
      )
    }
    clientEntry = exportsTarget(manifest, './client')
    if (clientEntry === undefined) {
      throw new Error(`${expected.name} 声明了 dsh.client 但没有 exports['./client'] 入口`)
    }
    const clientPath = resolve(dir, clientEntry)
    if (!existsSync(clientPath)) {
      throw new Error(`${expected.name} 的 client 入口 ${clientEntry} 在产物里不存在`)
    }
    const source = readFileSync(clientPath, 'utf8')
    // 判据：dsh 的 client bundle 是 CJS、经 `window.__ModuleLoader__.load(...)` 注入。
    // 没有这个调用，文件在场也不会被装载（典型症状：插件静默不出现）。
    if (!source.includes('ModuleLoader')) {
      throw new Error(
        `${expected.name} 的 client bundle（${clientEntry}）里没有 ModuleLoader 调用 —— `
        + '不是 dsh client 产物的形态，装载时会静默不生效',
      )
    }
  }

  return { manifest, clientEntry }
}

// ─────────────────────────────────────────────────────────────────────────────
// 依赖闭包
// ─────────────────────────────────────────────────────────────────────────────

let semverModule
/**
 * 默认的 semver 判定：用**根已有**的 semver（desktop 的 dependencies 里就有）。
 *
 * 不做「自己实现范围匹配」：`^0.2.1-rc.3` 这种带预发布的形态自己写必然写错，而
 * 错误的 range 判定会让闭包门禁变成「有时绿有时红」的噪声源。
 * @param {string} version - 实际版本。
 * @param {string} range - 声明的范围。
 * @returns {boolean} 是否满足。
 */
function defaultSatisfies(version, range) {
  if (semverModule === undefined) {
    try {
      semverModule = createRequire(import.meta.url)('semver')
    } catch {
      throw new Error(
        'semver 不可用：私有包闭包校验需要 semver（与仓库根同一份 7.x）。'
        + '请先在本包目录跑 pnpm install（不新增依赖）。',
      )
    }
  }
  return semverModule.satisfies(version, range, { includePrerelease: true })
}

/**
 * 从裸模块说明符取包名（`@scope/name/sub` → `@scope/name`）。
 * @param {string} specifier - 说明符。
 * @returns {string} 包名。
 */
function packageNameOf(specifier) {
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

/**
 * 递归收集一个目录下的 JS 文件。
 * @param {string} dir - 目录。
 * @param {(file: string, base: string, relative: string) => void} visit - 回调；
 *   `relative` 是相对**起始扫描根**的 POSIX 路径（如 `types/client/index.js`）。
 * @param {string} [prefix] - 内部用：已累积的相对前缀。
 */
function walkJsFiles(dir, visit, prefix = '') {
  /** @type {import('node:fs').Dirent[]} */
  let items
  try {
    items = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const item of items) {
    const full = join(dir, item.name)
    const relative = prefix === '' ? item.name : `${prefix}/${item.name}`
    if (item.isDirectory()) {
      walkJsFiles(full, visit, relative)
      continue
    }
    if (!item.isFile()) continue
    if (!/\.(?:js|mjs|cjs)$/.test(item.name)) continue
    visit(full, item.name, relative)
  }
}

/**
 * 这个 `lib/**` 相对路径是不是**渲染层半边**的产物。
 *
 * 两种形态都要认（缺一种就会误报，2026-12-03 实测）：
 *   1. `client.js` / `client.mjs` —— tsdown 打出来的浏览器 bundle（原本就排除）；
 *   2. `types/client/**` —— `tsc -b` 的 client 半**中间产物**。UI 包的 tsconfig 是
 *      `outDir: "lib/types"`，于是 client 半的编译结果落在 `lib/types/client/*.js`，
 *      `npm pack` 会把它们一起发出去。它们只是 tsdown 的输入、**运行期不加载**
 *      （`exports["./client"]` 指向 `lib/client.js`），但里面的 `react` / `react-dom`
 *      是**渲染宿主**提供的（`PLATFORM_SEED`），不是 host 闭包的依赖。
 *
 * 实测背景：`@corum/corum-ide-plugin-manager-ui` 的宿主半是一个零 import 的 no-op
 * （`lib/index.js` 只有 `const name/inject/apply`），却因为 `lib/types/client/*.js`
 * 里的 `react` 被闭包校验判成「缺运行依赖」⇒ 正式构建（B 线）直接红。判据原意是
 * 「宿主半运行期解析不到的包必须 fail loud」，扫到渲染层产物是**采样面错**，不是缺包。
 *
 * @param {string} relative - `lib/` 下的相对路径。
 * @returns {boolean} 属于渲染层半边时为 true（不参与宿主半判据）。
 */
function isClientHalfPath(relative) {
  // `client.js` 由调用方的 basename 判定覆盖；这里认目录段：`client/…`。
  return relative.split('/').slice(0, -1).includes('client')
}

/**
 * 取一个包**宿主半**在运行时真正 import 的裸包集合。
 *
 * 只扫 `lib/**` 下除**渲染层半边**以外的 JS（两种形态见 {@link isClientHalfPath}）：
 * 浏览器 bundle 及其 tsc 中间产物的外部依赖（react / dsh-client-* 等）由**渲染宿主**
 * 提供，跟 host 闭包无关，拿它做判据会误报（正是「不强行安装 react」的那条要求）。
 *
 * 扫的是**构建产物**而不是源码：`import type` 在编译后消失，源码扫描会把纯类型依赖
 * 误判成运行依赖。
 *
 * @param {string} dir - 包目录。
 * @returns {Set<string>} 裸包名集合。
 */
export function hostRuntimeDependencies(dir) {
  /** @type {Set<string>} */
  const names = new Set()
  const record = (specifier) => {
    if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:')) return
    if (specifier.startsWith('#')) return // package.json imports 字段
    names.add(packageNameOf(specifier))
  }
  walkJsFiles(join(dir, 'lib'), (file, base, relative) => {
    if (/^client\./.test(base) || isClientHalfPath(relative)) return
    const source = readFileSync(file, 'utf8')
    for (const match of source.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)) record(match[1])
    for (const match of source.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)) record(match[1])
    for (const match of source.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) record(match[1])
  })
  return names
}

/**
 * 读 host 闭包里某个包的版本（hoisted 顶层布局：`<hostNodeModules>/<name>/package.json`）。
 * @param {string} hostNodeModules - `build/host/node_modules`。
 * @param {string} name - 包名。
 * @returns {string | undefined} 版本；不存在则 `undefined`。
 */
function closureVersion(hostNodeModules, name) {
  try {
    return JSON.parse(readFileSync(join(hostNodeModules, ...name.split('/'), 'package.json'), 'utf8')).version
  } catch {
    return undefined
  }
}

/**
 * 四个私有包的**运行依赖闭包**校验（A 线不调用）。
 *
 * 判定分三类，全部 fail loud 并指名「怎么办」：
 *   ① `dependencies` 里指向**四个目标包之间**的边：按 `0.1.0` 校验（目标包自己会装进
 *      闭包，故只判版本范围，不查磁盘）；
 *   ② `dependencies` 里的**其他**包：必须已存在于 host 闭包，且 `semver.satisfies(实际, 范围)`；
 *   ③ 宿主半**运行期真正 import** 的裸包（含 peer）：必须能解析到闭包。`react` /
 *      `react-dom` / `@deepseek-ai/dsh-client-*` 这类由**渲染宿主**提供的，不进这条路径
 *      （它们只出现在 client bundle 里，已被 {@link hostRuntimeDependencies} 排除）。
 *
 * 缺任何一个都意味着「装到用户机器上才炸」（host exit 1 / 面板静默不出现），所以这里
 * 宁可让打包失败。
 *
 * @param {{ packages: ReadonlyArray<{ name: string, dir: string, manifest: Record<string, any> }>,
 *   hostNodeModules: string, satisfies?: (version: string, range: string) => boolean }} options - 校验输入。
 * @throws {Error} 有任一缺口时（信息里带「必须扩展 staging install」）。
 */
export function assertDependencyClosure({ packages, hostNodeModules, satisfies = defaultSatisfies }) {
  const expectedVersion = new Map(EXPECTED_PRIVATE_PACKAGES.map((entry) => [entry.name, entry.version]))
  /** @type {string[]} */
  const problems = []
  /** @type {Set<string>} */
  const seen = new Set()
  const report = (message) => {
    if (seen.has(message)) return
    seen.add(message)
    problems.push(message)
  }

  for (const pkg of packages) {
    for (const [name, range] of Object.entries(pkg.manifest.dependencies ?? {})) {
      if (typeof range !== 'string') {
        report(`${pkg.name} 的依赖 ${name} 范围不是字符串（${JSON.stringify(range)}）`)
        continue
      }
      if (LOCAL_PROTOCOL_RE.test(range)) {
        report(
          `${pkg.name} 的依赖 ${name} 用了本地协议（${range}）—— `
          + 'tarball 里只允许 semver 范围，否则安装到别的机器上指向不存在的路径',
        )
        continue
      }
      const target = expectedVersion.get(name)
      if (target !== undefined) {
        // ① 目标包之间的边：按 0.1.0 校验。
        if (!satisfies(target, range)) {
          report(
            `${pkg.name} 依赖 ${name}@${range}，但本次正式构建的 ${name} 是 ${target} `
            + '—— 四个私有包之间的边必须自洽（否则装进去互相解析不到）',
          )
        }
        continue
      }
      // ② 其他依赖：必须已在 host 闭包里且版本满足。
      const actual = closureVersion(hostNodeModules, name)
      if (actual === undefined) {
        report(
          `${pkg.name} 依赖 ${name}@${range}，但 host 闭包里没有 ${name} `
          + '—— 缺运行依赖：必须扩展 staging install（把它补进闭包），绝不静默漏包',
        )
        continue
      }
      if (!satisfies(actual, range)) {
        report(
          `${pkg.name} 依赖 ${name}@${range}，闭包里是 ${actual} —— 版本不满足，运行时会解析失败`,
        )
      }
    }
  }

  // ③ 宿主半运行期真正 import 的裸包（覆盖 peer 与未声明依赖）。
  for (const pkg of packages) {
    for (const name of hostRuntimeDependencies(pkg.dir)) {
      if (expectedVersion.has(name)) continue
      if (closureVersion(hostNodeModules, name) !== undefined) continue
      report(
        `${pkg.name} 的宿主半在运行时 import ${name}，但 host 闭包里没有它 `
        + '—— 缺运行依赖：必须扩展 staging install，绝不静默漏包',
      )
    }
  }

  if (problems.length > 0) {
    throw new Error(
      `私有包依赖闭包校验未通过（${problems.length} 项）：\n`
      + problems.map((problem) => `  - ${problem}`).join('\n'),
    )
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 目录摘要（sha256）：落盘前后的同一性判定
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 算一个包目录的确定性摘要（路径 + 大小 + 内容，按路径排序）。
 *
 * 用途：staging 时记一次、写进 host 闭包后再算一次，两次必须相同——这样「解包之后
 * 被谁动过 / 写进去的是不是同一份」就有了可断言的判据，而不是只看 name/version。
 * @param {string} dir - 包目录。
 * @returns {string} 十六进制 sha256。
 */
export function digestPackageDirectory(dir) {
  const hash = createHash('sha256')
  const walk = (current, prefix) => {
    const items = readdirSync(current, { withFileTypes: true })
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const item of items) {
      const relative = prefix === '' ? item.name : `${prefix}/${item.name}`
      const full = join(current, item.name)
      if (item.isSymbolicLink()) {
        throw new Error(`私有包里出现符号链接（拒绝）：${relative} —— 产物不该有，且它是越界载体`)
      }
      if (item.isDirectory()) {
        hash.update(`d\0${relative}\0`)
        walk(full, relative)
        continue
      }
      const content = readFileSync(full)
      hash.update(`f\0${relative}\0${content.length}\0`)
      hash.update(content)
    }
  }
  walk(dir, '')
  return hash.digest('hex')
}

// ─────────────────────────────────────────────────────────────────────────────
// 总装：发现 → 解包 → 校验 → 闭包 → 落盘
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 列出目录里的 `.tgz` 并断言**恰好四个**。
 * @param {string} dir - 私有 tarball 目录。
 * @returns {string[]} `.tgz` 的绝对路径（按文件名排序，保证确定性）。
 */
export function listPrivateTarballs(dir) {
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((item) => item.isFile() && item.name.toLowerCase().endsWith('.tgz'))
    .map((item) => item.name)
    .sort()
  if (files.length !== EXPECTED_PRIVATE_PACKAGES.length) {
    throw new Error(
      `${dir} 里必须有**恰好 ${EXPECTED_PRIVATE_PACKAGES.length} 个** .tgz`
      + `（四个私有包各一份），实际 ${files.length} 个：${files.join(', ') || '(无)'}。`
      + `期望的包：${EXPECTED_PRIVATE_PACKAGES.map((entry) => `${entry.name}@${entry.version}`).join(', ')}`,
    )
  }
  return files.map((name) => join(dir, name))
}

/**
 * 完整流水线（**不写 host 闭包**）：
 * 发现 → 逐个按包内 manifest 定身份 → 解包到 staging → 校验产物 → 闭包校验。
 *
 * @param {{ dir: string, stagingRoot: string, hostNodeModules: string,
 *   satisfies?: (version: string, range: string) => boolean }} options - 输入。
 * @returns {Array<{ name: string, version: string, tarballSha256: string, dir: string, digest: string }>}
 *   按 {@link EXPECTED_PRIVATE_PACKAGES} 顺序的落盘前记录。
 */
export function compilePrivatePackages({ dir, stagingRoot, hostNodeModules, satisfies = defaultSatisfies }) {
  const tarballs = listPrivateTarballs(dir)
  const staging = resolve(stagingRoot)
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { recursive: true })
  /** @type {Array<{ name: string, version: string, tarballSha256: string, dir: string, digest: string }>} */
  const records = []
  try {
    /** @type {Map<string, string>} */
    const seen = new Map()
    for (const tgzPath of tarballs) {
      const tarballSha256 = createHash('sha256').update(readFileSync(tgzPath)).digest('hex')
      const manifest = readTarballManifest(tgzPath)
      const expected = EXPECTED_BY_NAME.get(manifest.name)
      if (expected === undefined) {
        throw new Error(
          `${tgzPath} 里的包是 ${manifest.name ?? '(缺 name)'} —— 不在允许清单里。`
          + `正式构建只接受：${[...PRIVATE_PACKAGE_NAMES].join(', ')}`,
        )
      }
      const previous = seen.get(expected.name)
      if (previous !== undefined) {
        throw new Error(
          `两个 tarball 都声明了 ${expected.name}：${previous} 与 ${tgzPath} `
          + '—— 同名重复会让人分不清装进去的是哪一份',
        )
      }
      seen.set(expected.name, tgzPath)
      const destination = join(staging, `${expected.name.replace(/^@/, '').replace(/\//g, '+')}-${tarballSha256.slice(0, 12)}`)
      extractPrivatePackage({ tgzPath, destination })
      const { manifest: validated } = validatePackage({ dir: destination, expected })
      records.push({
        name: validated.name,
        version: validated.version,
        tarballSha256,
        dir: destination,
        digest: digestPackageDirectory(destination),
      })
    }

    const missing = EXPECTED_PRIVATE_PACKAGES.filter((entry) => !seen.has(entry.name))
    if (missing.length > 0) {
      throw new Error(
        `缺少 ${missing.length} 个私有包：${missing.map((entry) => `${entry.name}@${entry.version}`).join(', ')}`
        + `（目录里只有：${[...seen.keys()].join(', ') || '(无)'}）`,
      )
    }

    // 闭包校验要在「目录还在 staging」时做：失败即清理，不把半成品写成 host 闭包。
    assertDependencyClosure({
      packages: records.map((record) => ({
        name: record.name,
        dir: record.dir,
        manifest: JSON.parse(readFileSync(join(record.dir, 'package.json'), 'utf8')),
      })),
      hostNodeModules,
      satisfies,
    })
    return records
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
}

/**
 * 把 staging 里的四个包实体写进 host 闭包，并**复核落盘身份**。
 *
 * ## 「同名已存在」为什么同版也拒绝
 *
 * 同版本也可能是**另一个来源**（工作区的 `workspace:*` 副本、上一次打包残留）。
 * 混源之后「这台机器上的包到底来自哪批 tarball」就说不清了，而这恰恰是正式构建
 * 唯一要对账的东西。A 线（公开默认构建）这条路径根本不存在——`deployHost` 会先
 * `rm -rf build/host`，且工作区补包步骤对四个私有包显式跳过（见 pack-macos 的
 * `topUpCorumPackagesFromWorkspace`）。
 *
 * @param {{ packages: ReadonlyArray<{ name: string, version: string, tarballSha256: string, dir: string, digest: string }>,
 *   hostNodeModules: string }} options - 输入。
 * @returns {Array<{ name: string, version: string, tarballSha256: string, digest: string }>} 落盘后的记录。
 */
export function installPrivatePackages({ packages, hostNodeModules }) {
  /** @type {Array<{ name: string, version: string, tarballSha256: string, digest: string }>} */
  const installed = []
  for (const pkg of packages) {
    const [scope, bare] = pkg.name.split('/')
    const destination = join(hostNodeModules, scope, bare)
    if (existsSync(destination)) {
      let existingVersion = '(不可读)'
      try {
        existingVersion = JSON.parse(readFileSync(join(destination, 'package.json'), 'utf8')).version
      } catch { /* 读不到就报「不可读」，下面照样拒绝 */ }
      throw new Error(
        `host 闭包里已经存在 ${pkg.name}@${existingVersion}（目标版本 ${pkg.version}）—— 拒绝写入。`
        + '同名包已存在说明闭包里混进了另一个来源（工作区副本 / 上次打包残留）：同版也不能覆盖，'
        + '否则「装进去的是哪批 tarball」再也无法对账。',
      )
    }
    mkdirSync(dirname(destination), { recursive: true })
    copyDirectory(pkg.dir, destination)
    // 落盘后复核：身份 + 摘要都必须与 staging 时一致（证明写进去的就是校验过的那份）。
    const manifest = JSON.parse(readFileSync(join(destination, 'package.json'), 'utf8'))
    if (manifest.name !== pkg.name || manifest.version !== pkg.version) {
      throw new Error(
        `落盘后的 ${destination} 身份不对：${manifest.name}@${manifest.version}，`
        + `期望 ${pkg.name}@${pkg.version}`,
      )
    }
    const digest = digestPackageDirectory(destination)
    if (digest !== pkg.digest) {
      throw new Error(
        `${pkg.name} 落盘后摘要不符（${digest} ≠ ${pkg.digest}）—— 写入过程被改动，拒绝出包`,
      )
    }
    installed.push({
      name: pkg.name,
      version: pkg.version,
      tarballSha256: pkg.tarballSha256,
      digest,
    })
  }
  return installed
}

/**
 * 递归复制目录（实体化，不跟随/不创建软链）。
 *
 * 不用 `fs.cp` 的 recursive：这里要的语义更窄（只文件+目录、遇软链报错），
 * 而 `fs.cp` 默认会跟随链接，正好把 `digestPackageDirectory` 拒绝的形态放进来。
 * @param {string} source - 源目录。
 * @param {string} destination - 目标目录（可不存在）。
 */
function copyDirectory(source, destination) {
  mkdirSync(destination, { recursive: true })
  for (const item of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, item.name)
    const to = join(destination, item.name)
    if (item.isSymbolicLink()) throw new Error(`复制私有包时遇到符号链接（拒绝）：${from}`)
    if (item.isDirectory()) {
      copyDirectory(from, to)
      continue
    }
    writeFileSync(to, readFileSync(from))
  }
}

/**
 * **出包前的布局硬断言**（`copyDesktopArtifacts` 末尾调用）——A/B 两条线各判各的。
 *
 * 为什么要有这一层（在 `stagePrivatePackagesIntoClosure` 已经校验过之后）：
 * 上面校验的是「staging 里解出来的那份」，这里校验的是**即将被打进 .app 的成品目录**。
 * 中间还夹着 prune / dedupe / materializeSymlinks 三步（都会改目录集合），断言的对象
 * 必须是最终产物，否则「校验过的」和「发出去的」可以是两份东西。
 *
 *   - **A 线（公开默认构建）**：四个包目录 / 台账 / patch 文件**一个都不许存在**。
 *     （反过来说：只要有一个漏进来，公开包就带上了闭源代码。）
 *   - **B 线（正式构建）**：台账在场，四个包的 `name`/`version`/入口/`dsh.client` 形态
 *     全部复核，且**产物摘要必须等于台账里记的那份**（证明写进去的就是校验过的那份）。
 *
 * @param {{ enabled: boolean, hostRoot: string, hostNodeModules: string }} options - 主机的 layout 根。
 * @returns {Array<{ name: string, version: string, tarballSha256: string, digest: string }>}
 *   复核过的记录（A 线为空数组）。
 * @throws {Error} 任一判据不成立时（把所有问题一次列全）。
 */
export function assertPrivatePackageLayout({ enabled, hostRoot, hostNodeModules }) {
  const recordPath = join(hostRoot, PRIVATE_RECORD_FILENAME)
  const patchPath = join(hostRoot, PRIVATE_PATCH_FILENAME)
  /** @type {string[]} */
  const problems = []

  if (!enabled) {
    for (const expected of EXPECTED_PRIVATE_PACKAGES) {
      const dir = join(hostNodeModules, ...expected.name.split('/'))
      if (existsSync(dir)) {
        problems.push(
          `公开默认构建的闭包里出现了 ${expected.name}（${dir}）—— `
          + 'A 线不允许带任何闭源包（desktop-host 的 workspace:* 声明必须被跳过）',
        )
      }
    }
    if (existsSync(recordPath)) problems.push(`公开默认构建不该有私有包台账：${recordPath}`)
    if (existsSync(patchPath)) {
      problems.push(
        `公开默认构建不该有 ${PRIVATE_PATCH_FILENAME}：它在场 Boot 就会加载那四行，`
        + '而那四个包并不在闭包里 ⇒ 启动即报缺包',
      )
    }
    if (problems.length > 0) throw new Error(formatLayoutProblems(problems, 'A 线（公开默认构建）'))
    return []
  }

  if (!existsSync(recordPath)) {
    throw new Error(
      `正式构建缺私有包台账 ${recordPath} —— stagePrivatePackagesIntoClosure 没跑或没落盘`
      + '（正式模式必须写入四个包的 name/version/sha256）',
    )
  }
  if (!existsSync(patchPath)) {
    throw new Error(
      `正式构建缺 ${PRIVATE_PATCH_FILENAME}（${patchPath}）—— 四个包在闭包里也不会被装载`,
    )
  }
  const patchText = readFileSync(patchPath, 'utf8')
  for (const expected of EXPECTED_PRIVATE_PACKAGES) {
    if (!patchText.includes(`name: '${expected.name}'`)) {
      problems.push(`${PRIVATE_PATCH_FILENAME} 里没有 ${expected.name} 的装载行`)
    }
  }

  const record = JSON.parse(readFileSync(recordPath, 'utf8'))
  const recorded = new Map()
  for (const entry of record.packages ?? []) recorded.set(entry.name, entry)

  /** @type {Array<{ name: string, version: string, tarballSha256: string, digest: string }>} */
  const verified = []
  for (const expected of EXPECTED_PRIVATE_PACKAGES) {
    const staged = recorded.get(expected.name)
    if (staged === undefined) {
      problems.push(`台账里没有 ${expected.name}（正式构建必须四个都在）`)
      continue
    }
    const dir = join(hostNodeModules, ...expected.name.split('/'))
    // 身份 / 宿主入口 / dsh.client / ModuleLoader —— 与解包时同一套判据（复用，不重写）。
    try {
      validatePackage({ dir, expected })
    } catch (error) {
      problems.push(error.message)
      continue
    }
    const digest = digestPackageDirectory(dir)
    if (digest !== staged.digest) {
      problems.push(
        `${expected.name} 的产物摘要与台账不符（台账 ${staged.digest.slice(0, 12)}… / 实际 `
        + `${digest.slice(0, 12)}…）—— 打包过程中被改动过（prune/dedupe 误伤？）`,
      )
      continue
    }
    verified.push({ name: expected.name, version: expected.version, tarballSha256: staged.tarballSha256, digest })
  }

  if (problems.length > 0) throw new Error(formatLayoutProblems(problems, 'B 线（正式构建）'))
  return verified
}

/**
 * 把布局问题列表拼成一条可读的错误。
 * @param {readonly string[]} problems - 问题清单。
 * @param {string} label - 哪条线。
 * @returns {string} 错误信息。
 */
function formatLayoutProblems(problems, label) {
  return `${label}的出包前布局断言未通过（${problems.length} 项）：\n`
    + problems.map((problem) => `  - ${problem}`).join('\n')
}
