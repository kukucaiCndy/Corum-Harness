import { gunzipSync } from 'node:zlib'

/**
 * SEC‑4：上传包（tarball）安全解包 —— **纯模块**，不依赖 Fastify / DB / 对象存储 / 文件系统。
 *
 * 定稿依据：`docs/user-management/steps/step-04-market-core.md` SEC‑4（验收①..⑥）、
 * `docs/user-management/reference/risks-redlines.md` F‑1（服务端永不执行包内代码）、
 * `docs/user-management/reference/architecture.md` §4.3（上传 → 门禁 → 状态机）。
 *
 * 六条不变式（缺一条就等于这件事没做）：
 *  ① **不写盘**：整条链路只读内存 —— 本文件**没有** `node:fs`，不创建临时目录。于是
 *     「解包后清理」是结构性的（不靠「记得 rm」）：恶意 payload 再怎么样也只是一段 Buffer。
 *     对应验收⑤（目录已删）在这里是更强的形态：**从未有过目录**。
 *  ② **不执行**：没有子进程模块、没有动态求值（`eval` / Function 构造）、没有 `vm`。
 *     包内脚本（`postinstall` 等）在本模块里只是 `manifest.scripts` 里的**字符串**；拒收是
 *     门禁的事（MK‑3⑥），本模块只如实报告（`findLifecycleScripts()`）。
 *  ③ **先校验后提取**：任何条目的路径不合法 ⇒ **整个包拒收**（`path_traversal`），绝不
 *     「清洗后继续」——静默改写路径会让 DB 里的键与审计追溯对不上（同 storage 层口径）。
 *  ④ **白名单式提取**：只取 `package/package.json`、包根级 `README.md`（不区分大小写）、
 *     `lib/**`、manifest 声明的 icon、**manifest 声明的 `dsh.bundle.patch` 文件**；其余条目
 *     **只被跳过**，不进结果表（不落整包）。patch 进白名单的唯一理由是「门禁必须看得见它」
 *     （见 {@link declaredBundlePatchPaths}）——没有它，`kind=bundle ⇒ 必须有 patch` 这条判据
 *     在服务端会被解包层挡在门外，只能误杀合法包。
 *  ⑤ **两侧都限体积**：压缩侧（输入字节）与解压侧（gunzip `maxOutputLength` + 提取总字节）
 *     各有上限，默认都是 20MiB —— zip bomb 在任一侧都会以 `too_large` 收场。
 *  ⑥ **错误码稳定**：一切失败都是 `UnpackError`，`code` 是闭集（`UnpackErrorCode`），
 *     调用方按码分支、**不解析 message**；HTTP 状态用 `UNPACK_HTTP_STATUS` 映射。
 *
 * 架构位置：Step 4 的**步内第一件事**（SEC‑4 先于 MK‑2，见 step-04 的「步内顺序」）。
 * MK‑2 的上传端点 = `multipart → unpackPluginTarball() → 门禁 → 落对象存储`；
 * MK‑3 的 `verifyPackage()` 吃本模块的 `files` 表做静态校验（两份消费者共用一份解包结果，
 * 不各自再解一遍）。
 *
 * 实现取舍（写在这里免得后来者再纠结）：
 *  - **手写 ustar 解析而不是引 `tar`/`tar-stream`**：那两个包在仓库的 hoisted store 里存在，
 *    但**不是本包的依赖**（pnpm 严格 node_modules 下 import 会失败），新增依赖要装包 + 改
 *    lockfile；而安全解包需要的恰是「校验和必须验、上限必须卡在解压那一层、路径必须全量
 *    校验、链接/设备一律拒」，手写反而更短更可控，且零供应链面。
 *  - **同时接受 gzip 与裸 tar**：npm 生态的包恒为 `.tgz`，但裸 tar 不需要额外放宽任何判据
 *    （内容既不执行也不落盘），接受它对测试与内部工具更方便。
 *  - **同步 API**：纯 CPU + 全内存，20MiB 的解压 + 遍历在毫秒级；上传路径直接调即可，
 *    改成流式只会把「先校验后提取」这条不变式拆散。
 */

// ───────────────────────────── 错误 ─────────────────────────────

/**
 * 稳定的失败码闭集。
 *
 * - `bad_tarball`：不是合法 tar/gzip、头校验和不符、结构残缺、条目重复、路径结构畸形。
 * - `invalid_manifest`：`package.json` 缺失 / 不是合法 JSON / 顶层不是对象 / 缺 `name`|`version`。
 * - `path_traversal`：条目路径有逃逸意图（`..`、绝对路径、盘符、反斜杠、unicode 变体、
 *   控制字符、非 NFC 规范化）。**含 manifest 里声明的 icon 路径**。
 * - `symlink_escape`：包内含任何链接条目（`typeflag '1'`/`'2'`）。一律拒收，不看指向。
 * - `unsupported_entry_type`：设备/管道/稀疏等非常规条目类型。
 * - `too_large`：压缩体积、解压体积、提取总字节、或 `package.json` 单项超上限。
 * - `too_many_entries`：条目数超上限。
 */
export type UnpackErrorCode =
  | 'bad_tarball'
  | 'invalid_manifest'
  | 'path_traversal'
  | 'symlink_escape'
  | 'unsupported_entry_type'
  | 'too_large'
  | 'too_many_entries'

/** 解包失败（调用方按 `code` 分支；`message` 只给人看）。 */
export class UnpackError extends Error {
  readonly code: UnpackErrorCode
  readonly reason: string
  /** 触发失败的条目路径（归档内原文；无条目上下文时为 `null`）。 */
  readonly entryPath: string | null

  constructor(code: UnpackErrorCode, reason: string, entryPath: string | null = null) {
    super(
      `上传包解包失败（${code}）：${reason}${entryPath === null ? '' : `；条目 ${JSON.stringify(entryPath)}`}`,
    )
    this.name = 'UnpackError'
    this.code = code
    this.reason = reason
    this.entryPath = entryPath
  }
}

/**
 * 失败码 → HTTP 状态（MK‑2 直接查表，别在路由里另写一份 if）。
 *
 * `413` 只给**体积/条目数**这类「资源超限」；其余都是「内容不可接受」⇒ `422`。
 */
export const UNPACK_HTTP_STATUS: Readonly<Record<UnpackErrorCode, number>> = {
  bad_tarball: 422,
  invalid_manifest: 422,
  path_traversal: 422,
  symlink_escape: 422,
  unsupported_entry_type: 422,
  too_large: 413,
  too_many_entries: 413,
}

// ───────────────────────────── 上限 ─────────────────────────────

const MIB = 1024 * 1024

/**
 * 体积/数量上限（都可覆盖，默认见 `DEFAULT_UNPACK_LIMITS`）。
 *
 * **两侧都卡**是 zip bomb 的正解：只看压缩后体积挡不住「1KiB 压成 20MiB」，
 * 只看解压后体积挡不住「预先吃掉 2GiB 内存」——所以输入字节、gunzip 输出、提取总字节
 * 各有一个数。
 */
export interface UnpackLimits {
  /** 输入 Buffer（压缩后）字节上限。 */
  maxCompressedBytes: number
  /** gunzip 输出（tar 归档）字节上限。 */
  maxDecompressedBytes: number
  /** 白名单提取出的文件字节总和的上限。 */
  maxUnpackedBytes: number
  /** `package.json` 单项上限（超了直接拒，没有 manifest 什么都做不了）。 */
  maxManifestBytes: number
  /** 根级 `README.md` 单项上限（超了 ⇒ `readme=null`，不拒收）。 */
  maxReadmeBytes: number
  /** icon 单项上限（超了 ⇒ `icon=null`，不拒收）。 */
  maxIconBytes: number
  /** 归档内条目数上限（防「十万个空文件」型消耗）。 */
  maxEntries: number
}

/** SEC‑4③：默认 20MiB（压缩前/后各自一份预算）。 */
export const DEFAULT_UNPACK_LIMITS: Readonly<UnpackLimits> = {
  maxCompressedBytes: 20 * MIB,
  maxDecompressedBytes: 20 * MIB,
  maxUnpackedBytes: 20 * MIB,
  maxManifestBytes: 1 * MIB,
  maxReadmeBytes: 1 * MIB,
  maxIconBytes: 1 * MIB,
  maxEntries: 4096,
}

/** 解包选项（`limits` 只覆盖想改的那几项）。 */
export interface UnpackOptions {
  limits?: Partial<UnpackLimits> | undefined
}

// ───────────────────────────── 结果 ─────────────────────────────

/** 白名单内提取出的一个文件；`path` 是**相对包根**的路径（`lib/index.js`，不含 `package/`）。 */
export interface UnpackedFile {
  readonly path: string
  /** 该文件的完整字节。**可能是输入/解压缓冲的只读视图**：调用方不得原地改写。 */
  readonly data: Buffer
}

/** web 安全的 icon 扩展名（见 `ICON_EXTENSIONS` 的取舍说明）。 */
export type IconExtension = 'png' | 'jpg' | 'jpeg' | 'webp'

/** 声明的 icon；`ext` 就是对象键的后缀（`plugins/<id>/<ver>/icon.<ext>`）。 */
export interface UnpackedIcon {
  readonly ext: IconExtension
  readonly data: Buffer
}

/** 解包结果（**不落盘**的内存表）。 */
export interface UnpackResult {
  /** `package/package.json` 解析后的对象（已校验 `name`/`version` 为非空字符串）。 */
  readonly manifest: Readonly<Record<string, unknown>>
  /** 包根级 `README.md`（不区分大小写）的字节；缺失/超上限 ⇒ `null`。 */
  readonly readme: Buffer | null
  /** manifest 声明的 icon；缺失/扩展名不在白名单/内容与扩展名不符/超上限 ⇒ `null`。 */
  readonly icon: UnpackedIcon | null
  /**
   * 白名单提取出的文件表（按 `path` 字典序，**含** `package.json` / `README.md` / icon
   * 本身）：MK‑2 用它落对象存储，MK‑3 用它做静态校验（`exports` 指向是否存在等）。
   */
  readonly files: readonly UnpackedFile[]
}

// ───────────────────────────── 常量 ─────────────────────────────

/** npm 生态 tarball 的单一包根目录名（`package/…`）。 */
const MANIFEST_ROOT = 'package'

/** 包根级 README 的文件名口径（`README.md` / `readme.md` / `Readme.MD` 全算）。 */
const README_FILENAME = 'readme.md'

/** 白名单内的二级目录前缀（`lib/**`）。 */
const LIB_PREFIX = 'lib/'

/**
 * 允许的 icon 扩展名。
 *
 * **`svg` 刻意排除**（`reference/api.md` M‑g 的 `iconUrl` 会以 `image/svg+xml` 直接回给
 * 浏览器）：SVG 是**可执行文档**，可内嵌 `<script>`、`onload`、外链 `<image href>`，而 P0
 * 没有服务端 SVG 消毒器 —— 一个「图标」就能在插件详情页拿到同源脚本执行权。宁可让这类包
 * 的 icon 为 `null`（渲染层退回默认占位图），也不把 XSS 面接进市场首页。
 * `gif`/`avif` 同样排除：不在 brief 的白名单里，且收益只是「多一点图标格式」。
 */
const ICON_EXTENSIONS: readonly IconExtension[] = ['png', 'jpg', 'jpeg', 'webp']

/** lifecycle 脚本键（F‑1 / MK‑3⑥ / 出口门 3 的唯一事实源，别在门禁里另抄一份）。 */
export const LIFECYCLE_SCRIPT_KEYS = ['preinstall', 'install', 'postinstall', 'prepare'] as const

/** lifecycle 脚本键的类型。 */
export type LifecycleScriptKey = (typeof LIFECYCLE_SCRIPT_KEYS)[number]

const TAR_BLOCK_SIZE = 512
const MAX_ARCHIVE_PATH_LENGTH = 1024

/** ustar 头部的字段偏移（POSIX 1003.1‑1990；写死常量比魔数好查）。 */
const HEADER_NAME = { start: 0, length: 100 } as const
const HEADER_SIZE = { start: 124, length: 12 } as const
const HEADER_CHECKSUM = { start: 148, length: 8 } as const
const HEADER_TYPEFLAG = 156
const HEADER_MAGIC = { start: 257, length: 5 } as const
const HEADER_PREFIX = { start: 345, length: 155 } as const

/**
 * 与 `/` 视觉等价或会被某些文件系统/工具归一化成分隔符的码点（unicode 变体逃逸）。
 *
 * `0x2215` DIVISION SLASH、`0x2044` FRACTION SLASH、`0xFF0F` FULLWIDTH SOLIDUS、
 * `0xFF3C` FULLWIDTH REVERSE SOLIDUS、`0xFE68` SMALL REVERSE SOLIDUS、
 * `0xFF0E` FULLWIDTH FULL STOP（全角点：`..` 的全角写法）。
 */
const OBFUSCATED_SEPARATORS: ReadonlyMap<number, string> = new Map([
  [0x2215, 'DIVISION SLASH'],
  [0x2044, 'FRACTION SLASH'],
  [0xff0f, 'FULLWIDTH SOLIDUS'],
  [0xff3c, 'FULLWIDTH REVERSE SOLIDUS'],
  [0xfe68, 'SMALL REVERSE SOLIDUS'],
  [0xff0e, 'FULLWIDTH FULL STOP'],
])

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

// ───────────────────────────── 入口 ─────────────────────────────

/**
 * 解包并白名单式提取一个插件 tarball。
 *
 * 全内存、纯函数式（不写盘、不执行、不联网）；失败一律抛 `UnpackError`。
 *
 * @param input `.tgz`（gzip）或裸 tar 的完整字节
 * @param options `limits` 可覆盖任意上限项
 */
export function unpackPluginTarball(
  input: Buffer | Uint8Array,
  options: UnpackOptions = {},
): UnpackResult {
  const limits = resolveLimits(options.limits)
  const compressed = toBuffer(input)
  if (compressed.length === 0) throw new UnpackError('bad_tarball', '输入为空')
  if (compressed.length > limits.maxCompressedBytes) {
    throw new UnpackError(
      'too_large',
      `压缩后 ${compressed.length} 字节超过上限 ${limits.maxCompressedBytes}`,
    )
  }

  const archive = inflateTarball(compressed, limits)
  const entries = parseTarArchive(archive, limits)
  const manifestBytes = extractManifest(archive, entries, limits)
  const manifest = parseManifest(manifestBytes)
  const iconPath = declaredIconPath(manifest)
  const iconExt = iconPath === null ? null : iconExtensionOf(iconPath)
  const bundlePatchPaths = declaredBundlePatchPaths(manifest)

  const files = new Map<string, Buffer>()
  let extractedBytes = 0
  let readme: Buffer | null = null
  let readmePath: string | null = null
  let icon: UnpackedIcon | null = null

  const addFile = (path: string, data: Buffer): void => {
    extractedBytes += data.length
    if (extractedBytes > limits.maxUnpackedBytes) {
      throw new UnpackError(
        'too_large',
        `白名单提取总字节超过上限 ${limits.maxUnpackedBytes}`,
        path,
      )
    }
    files.set(path, data)
  }

  for (const entry of entries) {
    if (!entry.path.startsWith(`${MANIFEST_ROOT}/`)) continue
    const relative = entry.path.slice(MANIFEST_ROOT.length + 1)
    if (relative === '') continue
    // 归档器附带的元数据文件（macOS `bsdtar` 会给每个文件补一份 AppleDouble `._*`，
    // 还有 `.DS_Store`）不是包内容：跳过，免得它们以 `lib/**` 的白名单身份混进提取结果
    // （实测：用系统 `tar` 手工打的包会带一串 `lib/._index.js`）。
    if (isArchiverMetadata(relative)) continue

    const isManifest = relative === 'package.json'
    const isReadme = !relative.includes('/') && relative.toLowerCase() === README_FILENAME
    const isLib = relative.startsWith(LIB_PREFIX)

    // 单条目的字节视图（不拷贝；提取结果与归档共用同一段内存）。
    const data = archive.subarray(entry.dataOffset, entry.dataOffset + entry.size)

    if (isReadme) {
      // 超上限 ⇒ 视为「没有 README」，不拒收（验收：缺 README 不报错）。
      if (entry.size > limits.maxReadmeBytes) continue
      // 多份大小写变体（README.md / readme.md）时取字典序最小者，结果可复现。
      if (readmePath !== null && relative >= readmePath) continue
      readme = data
      readmePath = relative
      addFile(relative, data)
      continue
    }

    if (iconExt !== null && iconPath !== null && relative === iconPath) {
      // 超上限 / 内容与扩展名不符 ⇒ `icon=null`，不拒收（「不因缺图拒收」的同一口径）。
      if (entry.size > limits.maxIconBytes) continue
      if (!matchesIconSignature(iconExt, data)) continue
      icon = { ext: iconExt, data }
      addFile(relative, data)
      continue
    }

    if (!isManifest && !isLib && !bundlePatchPaths.has(relative)) continue
    addFile(relative, data)
  }

  return {
    manifest,
    readme,
    icon,
    files: [...files.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([path, data]) => ({ path, data })),
  }
}

/**
 * manifest 里声明的 lifecycle 脚本（F‑1 服务端侧 / MK‑3⑥ 的唯一判据）。
 *
 * **只报告不拒收**：解包不是门禁。MK‑3 见到非空数组 ⇒ 记 error 拒收（出口门 3）。
 * 判据是「**声明了键**」（值哪怕是空串也算）—— 空串是合法的 npm 脚本，且「声明了但没跑」
 * 与「声明了跑了」在审计上必须可区分。
 */
export function findLifecycleScripts(
  manifest: Readonly<Record<string, unknown>>,
): LifecycleScriptKey[] {
  const scripts = manifest['scripts']
  if (!isRecord(scripts)) return []
  return LIFECYCLE_SCRIPT_KEYS.filter((key) => Object.hasOwn(scripts, key))
}

// ───────────────────────────── 白名单细则 ─────────────────────────────

/**
 * 是否归档器附带的元数据文件（不是包内容）。
 *
 * `._<name>`：macOS 的 AppleDouble（资源分支）；`.DS_Store`：Finder 目录状态。
 * 这两类会在「用系统 `tar` 手工打包」的真实场景里成批出现，且都是二进制噪声 ——
 * 让它们以 `lib/**` 的白名单身份进入提取结果没有意义（还会污染 MK‑3 的静态校验面）。
 */
function isArchiverMetadata(relativePath: string): boolean {
  const basename = relativePath.slice(relativePath.lastIndexOf('/') + 1)
  return basename === '.DS_Store' || basename.startsWith('._')
}

// ───────────────────────────── 上限解析 ─────────────────────────────

function resolveLimits(partial: Partial<UnpackLimits> | undefined): UnpackLimits {
  const defaults = DEFAULT_UNPACK_LIMITS
  const merged: UnpackLimits = {
    maxCompressedBytes: partial?.maxCompressedBytes ?? defaults.maxCompressedBytes,
    maxDecompressedBytes: partial?.maxDecompressedBytes ?? defaults.maxDecompressedBytes,
    maxUnpackedBytes: partial?.maxUnpackedBytes ?? defaults.maxUnpackedBytes,
    maxManifestBytes: partial?.maxManifestBytes ?? defaults.maxManifestBytes,
    maxReadmeBytes: partial?.maxReadmeBytes ?? defaults.maxReadmeBytes,
    maxIconBytes: partial?.maxIconBytes ?? defaults.maxIconBytes,
    maxEntries: partial?.maxEntries ?? defaults.maxEntries,
  }
  for (const [key, value] of Object.entries(merged)) {
    // 上限本身写错是**调用方的编程错误**（不是包的错）：当场 RangeError，别静默当 0 用。
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(`解包上限 ${key} 必须是正整数（收到 ${String(value)}）`)
    }
  }
  return merged
}

function toBuffer(input: Buffer | Uint8Array): Buffer {
  return Buffer.isBuffer(input)
    ? input
    : Buffer.from(input.buffer, input.byteOffset, input.byteLength)
}

// ───────────────────────────── gzip ─────────────────────────────

function isGzip(input: Buffer): boolean {
  return input.length >= 2 && input[0] === 0x1f && input[1] === 0x8b
}

/**
 * 解压到内存（zip bomb 的第一道腿：`maxOutputLength`）。
 *
 * 裸 tar 直接原样返回；其余一律按 gzip 处理 —— 魔数不对就是 `bad_tarball`。
 */
function inflateTarball(input: Buffer, limits: UnpackLimits): Buffer {
  if (!isGzip(input)) {
    if (input.length > limits.maxDecompressedBytes) {
      throw new UnpackError(
        'too_large',
        `归档 ${input.length} 字节超过解压上限 ${limits.maxDecompressedBytes}`,
      )
    }
    return input
  }
  try {
    return gunzipSync(input, { maxOutputLength: limits.maxDecompressedBytes })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ERR_BUFFER_TOO_LARGE') {
      // 第二道腿：解压后超过 20MiB（典型 zip bomb 形状）⇒ 413 而不是「解完了才发现」。
      throw new UnpackError('too_large', `解压后超过上限 ${limits.maxDecompressedBytes}`)
    }
    throw new UnpackError('bad_tarball', `gzip 解压失败（${code ?? 'unknown'}）`)
  }
}

// ───────────────────────────── ustar 解析 ─────────────────────────────

/** 归档内一个条目的元数据（数据用 `dataOffset`+`size` 切片，不做无谓拷贝）。 */
interface TarEntry {
  /** 已通过安全校验的归档内路径（`/` 分隔、无前导 `./`）。 */
  path: string
  /** `'0'` 普通文件 / `'5'` 目录 / `'7'` contiguous（后两者不进结果表）。 */
  typeflag: string
  size: number
  dataOffset: number
}

function isZeroBlock(buffer: Buffer, start: number, end: number): boolean {
  for (let index = start; index < end; index += 1) {
    if (buffer[index] !== 0) return false
  }
  return true
}

/**
 * 解析一个 tar 数字字段（八进制，或 GNU 的 base‑256 二进制形态）。
 *
 * 返回 `null` 表示字段是垃圾（→ `bad_tarball`）：不猜、不截断、不当 0。
 */
function parseTarNumber(field: Buffer): number | null {
  if (field.length === 0) return null
  const first = field[0] ?? 0

  if ((first & 0x80) !== 0) {
    // GNU base-256：最高位是标记，`0x40` 位置是符号位。tar 里没有合法的负数长度。
    if ((first & 0x40) !== 0) return null
    let value = BigInt(first & 0x7f)
    for (let index = 1; index < field.length; index += 1) {
      value = value * 256n + BigInt(field[index] ?? 0)
    }
    return value > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(value)
  }

  let index = 0
  while (index < field.length && ((field[index] ?? 0) === 0x20 || (field[index] ?? 0) === 0)) {
    index += 1
  }
  let digits = ''
  while (index < field.length) {
    const byte = field[index] ?? 0
    if (byte === 0 || byte === 0x20) break
    if (byte < 0x30 || byte > 0x37) return null
    digits += String.fromCharCode(byte)
    index += 1
  }
  // 数字后面只允许 NUL/空格填充；别的字节说明字段被污染了。
  for (let rest = index; rest < field.length; rest += 1) {
    const byte = field[rest] ?? 0
    if (byte !== 0 && byte !== 0x20) return null
  }
  if (digits === '') return 0
  const value = Number.parseInt(digits, 8)
  return Number.isSafeInteger(value) ? value : null
}

/**
 * 头校验和：字段本身按空格（0x20）参与求和。
 *
 * 同时算 unsigned 与 signed 两版：POSIX 规定 unsigned，但少数老实现按 signed char 求和 ——
 * 两者都接受不会削弱判据（都能挡住「随手改头部一个字节」）。
 */
function headerChecksums(block: Buffer): { unsigned: number; signed: number } {
  let unsigned = 0
  let signed = 0
  for (let index = 0; index < TAR_BLOCK_SIZE; index += 1) {
    const byte =
      index >= HEADER_CHECKSUM.start && index < HEADER_CHECKSUM.start + HEADER_CHECKSUM.length
        ? 0x20
        : (block[index] ?? 0)
    unsigned += byte
    signed += byte > 0x7f ? byte - 0x100 : byte
  }
  return { unsigned, signed }
}

/**
 * 读一个 NUL 结尾的字符串字段，**严格 UTF‑8**。
 *
 * 非法编码直接拒：overlong 编码、孤立代理项这类技巧能让「校验时看到的」与「落盘/日志里
 * 看到的」不是同一个字符串（同形字攻击面）。往返编码比对 + 替换字符检测两条都查。
 */
function decodeTarString(field: Buffer, what: string): string {
  let end = field.length
  for (let index = 0; index < field.length; index += 1) {
    if ((field[index] ?? 0) === 0) {
      end = index
      break
    }
  }
  const sliced = field.subarray(0, end)
  const text = sliced.toString('utf8')
  if (text.includes('\ufffd') || Buffer.byteLength(text, 'utf8') !== sliced.length) {
    throw new UnpackError('bad_tarball', `${what} 不是合法 UTF‑8`)
  }
  return text
}

/**
 * 解析 PAX 扩展头（`'x'`）的 `"%d key=value\n"` 记录序列。
 *
 * **只收 `path` 与 `size` 两条**（其余记录忽略，只做结构校验）。这不是懒：
 * macOS 的 `bsdtar` 会写 `SCHILY.xattr.com.apple.provenance` 这类记录，其值是**二进制**
 * （含 NUL）。若对所有记录都要求「合法 UTF‑8 且无 NUL」，一个用系统 `tar` 手工打的合法包
 * 会被判 `bad_tarball`（实测复现）；而我们本来就只消费 `path`/`size`，其余记录既不读也不
 * 往下传 —— 忽略它既更兼容、也把「任意扩展记录」这个攻击面直接删掉。
 */
function parsePaxRecords(payload: Buffer, entryPath: string | null): Map<string, string> {
  const records = new Map<string, string>()
  let cursor = 0
  while (cursor < payload.length) {
    if (isZeroBlock(payload, cursor, payload.length)) break
    const space = payload.indexOf(0x20, cursor)
    if (space < 0) throw new UnpackError('bad_tarball', 'PAX 记录缺少长度/键分隔符', entryPath)
    const lengthText = payload.toString('latin1', cursor, space)
    if (!/^\d+$/.test(lengthText)) {
      throw new UnpackError('bad_tarball', 'PAX 记录长度不是十进制整数', entryPath)
    }
    const length = Number.parseInt(lengthText, 10)
    if (!Number.isSafeInteger(length) || length <= 0 || cursor + length > payload.length) {
      throw new UnpackError('bad_tarball', 'PAX 记录长度越界', entryPath)
    }
    const record = payload.subarray(space + 1, cursor + length)
    if ((record[record.length - 1] ?? 0) !== 0x0a) {
      throw new UnpackError('bad_tarball', 'PAX 记录未以换行结束', entryPath)
    }
    const body = record.subarray(0, record.length - 1)
    const equals = body.indexOf(0x3d)
    if (equals <= 0) throw new UnpackError('bad_tarball', 'PAX 记录缺少 key=value', entryPath)
    const key = body.toString('latin1', 0, equals)
    if (key === 'path' || key === 'size') {
      // 这两条会被真正消费 ⇒ 严格校验（NUL 截断与非法编码都不接受）。
      const rawValue = body.subarray(equals + 1)
      if (rawValue.includes(0)) {
        throw new UnpackError('bad_tarball', `PAX 记录 ${key} 的值含 NUL`, entryPath)
      }
      records.set(key, decodeTarString(rawValue, `PAX ${key}`))
    }
    cursor += length
  }
  return records
}

/**
 * 遍历归档，产出**已通过路径校验**的条目表。
 *
 * 处理：512 字节块 / 头校验和 / `typeflag` / GNU 长名（`'L'`、`'K'`）/ POSIX PAX（`'x'`、`'g'`）
 * / ustar `prefix` / 结尾零块。链接（`'1'`/`'2'`）与设备/管道/稀疏（`'3'`/`'4'`/`'6'`/`'S'`）
 * 一律在**这里**拒 —— 不往下传，避免下游再判一次。
 */
function parseTarArchive(buffer: Buffer, limits: UnpackLimits): TarEntry[] {
  const entries: TarEntry[] = []
  const seen = new Set<string>()
  let offset = 0
  let pendingLongName: string | null = null
  let pendingPax: Map<string, string> | null = null

  while (offset + TAR_BLOCK_SIZE <= buffer.length) {
    const header = buffer.subarray(offset, offset + TAR_BLOCK_SIZE)
    if (isZeroBlock(header, 0, TAR_BLOCK_SIZE)) {
      offset += TAR_BLOCK_SIZE
      break
    }

    const magic = header.toString('latin1', HEADER_MAGIC.start, HEADER_MAGIC.start + HEADER_MAGIC.length)
    if (magic !== 'ustar') {
      // 不兼容 v7（无 magic）老格式：没有理由为它放宽「先认 header 再谈内容」这条线。
      throw new UnpackError('bad_tarball', '不是 ustar 归档（头部 magic 不匹配）')
    }

    const storedChecksum = parseTarNumber(
      header.subarray(HEADER_CHECKSUM.start, HEADER_CHECKSUM.start + HEADER_CHECKSUM.length),
    )
    if (storedChecksum === null) {
      throw new UnpackError('bad_tarball', '头部校验和字段不是合法八进制')
    }
    const { unsigned, signed } = headerChecksums(header)
    if (storedChecksum !== unsigned && storedChecksum !== signed) {
      throw new UnpackError('bad_tarball', '头部校验和不匹配（归档被截断或改写过）')
    }

    const typeByte = header[HEADER_TYPEFLAG] ?? 0
    const typeflag = typeByte === 0 ? '0' : String.fromCharCode(typeByte)

    const headerSize = parseTarNumber(
      header.subarray(HEADER_SIZE.start, HEADER_SIZE.start + HEADER_SIZE.length),
    )
    if (headerSize === null || headerSize < 0) {
      throw new UnpackError('bad_tarball', '头部 size 字段不合法')
    }

    const isMeta = typeflag === 'L' || typeflag === 'K' || typeflag === 'x' || typeflag === 'g'
    let size = headerSize
    if (!isMeta) {
      const paxSize = pendingPax?.get('size')
      if (paxSize !== undefined) {
        if (!/^\d+$/.test(paxSize)) {
          throw new UnpackError('bad_tarball', 'PAX size 不是十进制整数')
        }
        const parsed = Number.parseInt(paxSize, 10)
        if (!Number.isSafeInteger(parsed)) {
          throw new UnpackError('bad_tarball', 'PAX size 超出安全整数范围')
        }
        size = parsed
      }
    }

    const dataOffset = offset + TAR_BLOCK_SIZE
    const blocks = Math.ceil(size / TAR_BLOCK_SIZE)
    const dataEnd = dataOffset + blocks * TAR_BLOCK_SIZE
    if (dataEnd > buffer.length) {
      throw new UnpackError('bad_tarball', `条目数据被截断（声明 ${size} 字节）`)
    }
    const payload = buffer.subarray(dataOffset, dataOffset + size)

    if (typeflag === 'L') {
      pendingLongName = decodeTarString(payload, 'GNU 长路径')
      offset = dataEnd
      continue
    }
    if (typeflag === 'x') {
      pendingPax = parsePaxRecords(payload, pendingLongName)
      offset = dataEnd
      continue
    }
    if (typeflag === 'K' || typeflag === 'g') {
      // `'K'` 是下一条目的长链接名、`'g'` 是全局 PAX：两者只可能**放宽**后续条目
      // （覆盖 path/size），而链接本身会被拒 ⇒ 消费掉、忽略。安全侧的唯一选择。
      offset = dataEnd
      continue
    }

    const rawName = decodeTarString(
      header.subarray(HEADER_NAME.start, HEADER_NAME.start + HEADER_NAME.length),
      '条目名',
    )
    const prefix = decodeTarString(
      header.subarray(HEADER_PREFIX.start, HEADER_PREFIX.start + HEADER_PREFIX.length),
      'ustar prefix',
    )
    const paxPath = pendingPax?.get('path')
    let rawPath =
      paxPath ?? pendingLongName ?? (prefix === '' ? rawName : `${prefix}/${rawName}`)
    pendingPax = null
    pendingLongName = null

    // 目录条目（`typeflag '5'`）按 tar 惯例以 `/` 结尾（`package/lib/`）：去掉这一个收尾斜杠
    // 再校验，否则它会被当成「空段」拒收 —— 而真实 npm tarball 里目录条目很常见。
    // 只有目录类型享受这个豁免：普通文件带尾斜杠本身就是畸形形态，照拒。
    if (typeflag === '5' && rawPath.endsWith('/')) rawPath = rawPath.slice(0, -1)

    const path = safeRelativePath(rawPath)

    if (typeflag === '1' || typeflag === '2') {
      // 验收②：任何 link 条目（符号链接 `'2'` / 硬链接 `'1'`）**一律拒收**，不看指向。
      // 理由：解包结果会被下游当「包内容」消费，链接让「包内路径」与「归档外实体」产生
      // 隐式绑定（既可能是逃逸，也可能是 `node_modules` 注入），而合法插件包不需要链接。
      throw new UnpackError(
        'symlink_escape',
        `包内含链接条目（typeflag '${typeflag}'）`,
        path,
      )
    }
    if (typeflag === '3' || typeflag === '4' || typeflag === '6' || typeflag === 'S') {
      throw new UnpackError('unsupported_entry_type', `不支持的条目类型 '${typeflag}'`, path)
    }
    if (typeflag !== '0' && typeflag !== '5' && typeflag !== '7') {
      throw new UnpackError('unsupported_entry_type', `未知条目类型 '${typeflag}'`, path)
    }

    if (typeflag !== '5') {
      if (seen.has(path)) {
        // 同名两条目：谁覆盖谁是歧义（不同实现的取舍不一致）⇒ 直接拒，别留解释空间。
        throw new UnpackError('bad_tarball', '同一路径在归档内出现两次', path)
      }
      seen.add(path)
      if (entries.length >= limits.maxEntries) {
        throw new UnpackError(
          'too_many_entries',
          `条目数超过上限 ${limits.maxEntries}`,
          path,
        )
      }
      entries.push({ path, typeflag, size, dataOffset })
    }

    offset = dataEnd
  }

  // 允许尾部零填充；非零残片说明归档结构被破坏了（可能是截断的伪造包）。
  if (offset < buffer.length && !isZeroBlock(buffer, offset, buffer.length)) {
    throw new UnpackError('bad_tarball', '归档尾部存在非零残片')
  }
  if (entries.length === 0) throw new UnpackError('bad_tarball', '归档内没有任何文件条目')
  return entries
}

// ───────────────────────────── 路径安全 ─────────────────────────────

/**
 * 校验并归一化一个归档内路径，返回**无前导 `./`、`/` 分隔**的相对路径。
 *
 * 拒绝清单（每条都有实际攻击形态，别「优化」掉）：
 *  - 空路径、空段（`a//b`）、长度超限、非 UTF‑8（在 `decodeTarString` 处）；
 *  - `..` 段 → `path_traversal`（验收①）；
 *  - 绝对路径（`/etc/passwd`）、盘符（`C:\`、`C:foo`）、反斜杠变体（`..\..\x`）；
 *  - 控制字符 / C1 / 双向控制 / 零宽字符（日志与 UI 里「看见的」不是真名）；
 *  - 与 `/` 等价的 unicode 变体（`／`、`∕`、`⁄`）、全角点（`‥` 的近亲 `．`）；
 *  - **非 NFC 规范化**：macOS/HFS+ 会把分解形态归一成另一种字节，使「校验的名字」与
 *    「落盘/存储的名字」不同（同形字与键碰撞的入口）。
 */
function safeRelativePath(raw: string): string {
  if (raw === '') throw new UnpackError('bad_tarball', '条目路径为空')
  if (Buffer.byteLength(raw, 'utf8') > MAX_ARCHIVE_PATH_LENGTH) {
    throw new UnpackError('bad_tarball', `条目路径超过 ${MAX_ARCHIVE_PATH_LENGTH} 字节`, raw)
  }
  if (raw.includes('\\')) {
    throw new UnpackError('path_traversal', '路径含反斜杠（Windows 分隔符变体）', raw)
  }
  if (raw.startsWith('/')) {
    throw new UnpackError('path_traversal', '路径是绝对路径', raw)
  }
  if (/^[A-Za-z]:/.test(raw)) {
    throw new UnpackError('path_traversal', '路径以盘符开头', raw)
  }
  if (raw.normalize('NFC') !== raw) {
    throw new UnpackError('path_traversal', '路径不是 NFC 规范化形态', raw)
  }

  for (const char of raw) {
    const codepoint = char.codePointAt(0) ?? 0
    if (codepoint < 0x20 || codepoint === 0x7f || (codepoint >= 0x80 && codepoint <= 0x9f)) {
      throw new UnpackError('path_traversal', '路径含控制字符', raw)
    }
    if (
      (codepoint >= 0x202a && codepoint <= 0x202e) ||
      (codepoint >= 0x2066 && codepoint <= 0x2069) ||
      (codepoint >= 0x200b && codepoint <= 0x200f) ||
      codepoint === 0x2028 ||
      codepoint === 0x2029 ||
      codepoint === 0xfeff
    ) {
      throw new UnpackError('path_traversal', '路径含双向/零宽控制字符', raw)
    }
    const obfuscated = OBFUSCATED_SEPARATORS.get(codepoint)
    if (obfuscated !== undefined) {
      throw new UnpackError('path_traversal', `路径含 unicode 分隔符变体 ${obfuscated}`, raw)
    }
  }

  let normalized = raw
  while (normalized.startsWith('./')) normalized = normalized.slice(2)
  if (normalized === '') throw new UnpackError('bad_tarball', '条目路径为空', raw)

  for (const segment of normalized.split('/')) {
    if (segment === '') throw new UnpackError('bad_tarball', '路径含空段（`//`）', raw)
    if (segment === '..') throw new UnpackError('path_traversal', '路径含 `..` 段', raw)
    if (segment === '.') throw new UnpackError('bad_tarball', '路径含 `.` 段', raw)
  }
  return normalized
}

// ───────────────────────────── manifest ─────────────────────────────

function extractManifest(archive: Buffer, entries: readonly TarEntry[], limits: UnpackLimits): Buffer {
  const entry = entries.find((candidate) => candidate.path === `${MANIFEST_ROOT}/package.json`)
  if (entry === undefined) {
    throw new UnpackError(
      'invalid_manifest',
      `包根缺少 package.json（要求 ${MANIFEST_ROOT}/package.json）`,
    )
  }
  if (entry.size > limits.maxManifestBytes) {
    throw new UnpackError(
      'too_large',
      `package.json ${entry.size} 字节超过上限 ${limits.maxManifestBytes}`,
      entry.path,
    )
  }
  return archive.subarray(entry.dataOffset, entry.dataOffset + entry.size)
}

/**
 * 解析并做**最小形状校验**的 manifest。
 *
 * 只钉到「MK‑2 落键需要什么」为止：顶层是对象、`name`/`version` 是非空字符串。
 * 更细的规则（semver、prerelease 禁令、`exports` 指向、脚本声明）属于门禁/版本管理的
 * 判据（MK‑3 / MK‑4），**不在这里复制第二套规则集**。
 */
function parseManifest(bytes: Buffer): Record<string, unknown> {
  let text = bytes.toString('utf8')
  if (text.startsWith('\ufeff')) text = text.slice(1)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new UnpackError('invalid_manifest', 'package.json 不是合法 JSON')
  }
  if (!isRecord(parsed)) {
    throw new UnpackError('invalid_manifest', 'package.json 顶层不是对象')
  }
  const name = parsed['name']
  if (typeof name !== 'string' || name.trim() === '') {
    throw new UnpackError('invalid_manifest', 'package.json 缺少非空的 name')
  }
  const version = parsed['version']
  if (typeof version !== 'string' || version.trim() === '') {
    throw new UnpackError('invalid_manifest', 'package.json 缺少非空的 version')
  }
  return parsed
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// ───────────────────────────── icon ─────────────────────────────

/**
 * 取 manifest 声明的 icon 路径（包根相对），并**按条目路径同一套规则**做安全校验。
 *
 * 顺序：`corum.plugin.icon` 优先，退回顶层 `icon`（两个位置都出现过在真实插件里）。
 * 声明值不合法时的两种待遇：
 *  - **不是非空字符串**（缺失/数字/对象）⇒ `null`，不拒收（「不因缺图拒收」）；
 *  - **有逃逸意图**（绝对路径 / `..` / 反斜杠 / unicode 变体）⇒ 抛 `path_traversal`。
 *    这种字段只可能被写成攻击形态，静默吞掉等于把「有人试过」这条信号丢掉。
 */
function declaredIconPath(manifest: Readonly<Record<string, unknown>>): string | null {
  const corum = manifest['corum']
  const plugin = isRecord(corum) ? corum['plugin'] : undefined
  const candidates: unknown[] = [
    isRecord(plugin) ? plugin['icon'] : undefined,
    manifest['icon'],
  ]
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    const trimmed = candidate.trim()
    if (trimmed === '') continue
    return safeRelativePath(trimmed)
  }
  return null
}

/**
 * manifest 里声明的 `dsh.bundle.patch`（`string | string[]`，与官方 `bundlePatchFiles`
 * 及 host 侧预检同口径）。
 *
 * ## 为什么这些文件必须在白名单里
 *
 * patch 是 `dsh.bundle` 形态插件的**装载入口**（`profile-precheck` 关 2 只认它），却是
 * 包根的源级文件、既不在 `lib/**` 也不叫 README —— 白名单原本把它丢掉，于是 MK‑3 的门禁
 * 在临时目录里**永远看不到 patch**，「声明 kind=bundle 就必须真有 patch」
 * （`C.1-BUNDLE-NEEDS-PATCH` / `C.1-BUNDLE-PATCH-MISSING`，Step 11 缺陷 B）这条判据
 * 就没法判（判了会把所有合法包误杀）。所以：**让门禁看得见它**，是这条判据成立的前提。
 *
 * 返回值只是**待提取的路径集合**，不是判据：
 *  - 非法形态（空串 / 数字 / 数组混非字符串 / 绝对路径 / `..` 段 / 反斜杠）**直接丢弃**，
 *    不在这里拒收 —— 判据归门禁（`C.1-BUNDLE-NEEDS-PATCH`），解包层保持「只解包不判决」；
 *  - 包内根本没有这个文件时什么都不会被提取，同样交给门禁判 `C.1-BUNDLE-PATCH-MISSING`。
 */
function declaredBundlePatchPaths(manifest: Readonly<Record<string, unknown>>): Set<string> {
  const dsh = manifest['dsh']
  const bundle = isRecord(dsh) ? dsh['bundle'] : undefined
  const rawPatch = isRecord(bundle) ? bundle['patch'] : undefined
  const list = typeof rawPatch === 'string'
    ? [rawPatch]
    : Array.isArray(rawPatch) ? rawPatch : []
  const paths = new Set<string>()
  for (const entry of list) {
    if (typeof entry !== 'string' || entry === '') continue
    const normalized = entry.startsWith('./') ? entry.slice(2) : entry
    if (normalized === '' || normalized.startsWith('/') || normalized.includes('\\')) continue
    if (normalized.split('/').includes('..')) continue
    paths.add(normalized)
  }
  return paths
}

function iconExtensionOf(path: string): IconExtension | null {
  const basename = path.slice(path.lastIndexOf('/') + 1)
  const dot = basename.lastIndexOf('.')
  if (dot < 0) return null
  const extension = basename.slice(dot + 1).toLowerCase()
  const match = ICON_EXTENSIONS.find((allowed) => allowed === extension)
  return match ?? null
}

/**
 * icon 字节与扩展名是否相符（防「拿 SVG/HTML 冒充 .png」）。
 *
 * 只认文件头签名：`png` 8 字节魔数、`jpeg` `FF D8 FF`、`webp` RIFF…WEBP。
 * 不符 ⇒ 当作没有 icon（`null`），不拒收。
 */
function matchesIconSignature(extension: IconExtension, data: Buffer): boolean {
  switch (extension) {
    case 'png':
      return data.length >= PNG_SIGNATURE.length && data.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
    case 'jpg':
    case 'jpeg':
      return (data[0] ?? 0) === 0xff && (data[1] ?? 0) === 0xd8 && (data[2] ?? 0) === 0xff
    case 'webp':
      return (
        data.length >= 12 &&
        data.toString('latin1', 0, 4) === 'RIFF' &&
        data.toString('latin1', 8, 12) === 'WEBP'
      )
  }
}