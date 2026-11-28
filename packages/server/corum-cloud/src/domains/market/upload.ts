import { createHash } from 'node:crypto'

import { eq } from 'drizzle-orm'
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify'

import {
  CLOUD_ERROR_EMAIL_UNVERIFIED,
  pluginNameParamSchema,
  pluginUploadMetaSchema,
  pluginUploadResponseSchema,
  type PluginUploadResponse,
} from '@corum/corum-cloud-contract'

import type { AppConfig } from '../../config.js'
import type { CorumCloudDb } from '../../db/client.js'
import { categories, pluginVersions, plugins, users } from '../../db/schema.js'
import { UNPACK_HTTP_STATUS, UnpackError, unpackPluginTarball } from '../../gate/unpack.js'
import type { UnpackResult } from '../../gate/unpack.js'
import {
  assertVerifierScriptPresent,
  verifyPluginFiles,
  type PluginGateReport,
} from '../../gate/verify-plugin.js'
import { createBearerGuard } from '../auth/bearer.js'
import type { TokenService } from '../auth/jwt.js'
import { hashIp } from '../auth/tokens.js'
// ⑫ 审计（ADM‑5① 的「上传」这一类）：动作名与目标类型取自 `domains/audit` 的**唯一登记处**，
// 写入实现仍是 `domains/auth/audit.ts` 的 `writeAudit()`（只 insert，不 update/delete）。
import { AUDIT_ACTIONS, AUDIT_TARGET_TYPE, writeAudit } from '../audit/index.js'
import { apiErrors, createApiError } from '../../http/errors.js'
import {
  MultipartFormatError,
  extractBoundary,
  multipartBodyLimit,
  parseMultipart,
  pickNamedFilePart,
  readTextField,
  type MultipartPart,
} from '../../http/multipart.js'
import { clientIpOf, enforceRateLimit, type RateLimiter } from '../../http/rate-limit.js'
import { parseInput, readMultipartBody, validateParams } from '../../http/validate.js'
import { requireBearerActor } from '../../http/web-session.js'
import {
  pluginIconKey,
  pluginReadmeKey,
  pluginTarballKey,
  type ObjectStorage,
} from '../../storage/index.js'
import {
  assertManifestNameMatches,
  assertPluginNameAllowed,
  createPlugin,
  getPluginByName,
} from './plugins.js'
import { assertSemverCore, createVersion } from './versions.js'

/**
 * MK‑2：插件上传端点（api.md **M‑a** `POST /plugins` 与 **M‑b** `POST /plugins/:name/versions`）。
 *
 * 事实源：`steps/step-04-market-core.md` 的 MK‑2、`reference/api.md` §5.4（M‑a/M‑b）、
 * `reference/data-model.md` §6.6（对象键与 tarball 四列）。
 *
 * ## 上传链的顺序（**每一条都是判据，不要重排**）
 *
 * ```
 * ① upload 桶限流（ip + account 双维）
 * ② Bearer 认证（createBearerGuard）
 * ③ 邮箱必须已验证（F‑9）              ← 未验 ⇒ 403 email_unverified
 * ④ 收 multipart（≤ 20MiB + 协议开销）
 * ⑤ 服务端复算 sha256 / sha512-base64 / sha1-hex（F‑7，**绝不读客户端自报**）
 * ⑥ 解包（SEC‑4，纯内存白名单提取）      ← 坏包 ⇒ 422/413 + 解包码
 * ⑦ 保留名（422 name_reserved）
 * ⑧ 包名与 URL/manifest 逐字相等（422 name_mismatch）+ M‑b 的 owner 闸门（403）
 * ⑨ 门禁（MK‑3，仓内脚本 third-party 档）  ← error ⇒ 422 gate_failed，**一个字节都不落对象存储**
 * ⑩ DB 建档（createPlugin / getPluginByName + createVersion，`audit_status='draft'`）
 * ⑪ 对象存储 put（tarball / README / icon，键由 storage 助手给）
 * ```
 *
 * **为什么门禁在 put 之前**：`gate.errors` 非空的上传必须「什么都没发生」——对象存储里留一个
 * 被拒的 tarball 既是空间浪费，也是「未审核内容已可被下载」的隐患（M‑i 的可见性判据只挡
 * approved，挡不住「键存在」这件事本身）。用例 `test/domains/market-upload.spec.ts` 的
 * 「坏包 ⇒ 对象存储无新对象」就是这条顺序的正面证据。
 *
 * ## 补偿方向（与 brief 的字面顺序有一处偏差，理由在此）
 *
 * brief 写的是「DB 失败 ⇒ 补偿 `storage.delete`」。但 M‑a 的对象键里**含 `pluginId`**，
 * 而 `pluginId` 只有 `createPlugin()` 之后才存在 ⇒ 物理上不可能「先 put 再 createPlugin」。
 * 于是真实顺序是 **⑩ → ⑪**，补偿方向也随之反过来：**put 失败 ⇒ 删掉已写的对象 + 回滚刚建的
 * DB 行**。两种顺序的净效果相同（失败后既无孤儿对象、也无指向空对象的 DB 行），但只有这一个
 * 方向能实现 M‑a —— 而「DB 行存在、对象不存在」比「孤儿对象」更糟：前者会让 M‑h/M‑i 生成一个
 * 200 的 packument 指向 404 的 tarball。
 *
 * ## 幂等与并发
 *
 * 唯一性冲突（`409 name_taken` / `409 version_taken`）与 semver 形态（`422 version_invalid`）
 * 由仓储层（`plugins.ts` / `versions.ts`）的唯一实现给出：本文件**不重写**这些判据、也不吞异常。
 * 撞名时对象存储里不会有新对象（DB 写在 put 之前，异常在 put 之前抛出）。
 *
 * @module src/domains/market/upload
 */

/** 本单元新增的错误码（与 `MARKET_ERROR_CODES` 同一口径：域码在域内登记一处）。 */
export const UPLOAD_ERROR_CODES = {
  /** 包未通过门禁（MK‑3）。`details.gate = {errors, warnings}`，`errors` 非空才会出现。 */
  gateFailed: 'gate_failed',
  /** M‑b 给别人的插件加版本（403；api.md M‑c 的「仅 owner」同一口径）。 */
  notOwner: 'not_owner',
} as const

/** tarball 的 multipart 字段名（api.md M‑a：「multipart `tarball`」—— 客户端契约）。 */
export const PLUGIN_TARBALL_FIELD = 'tarball'

/** MK‑2 的体积上限：**20MiB**（与 SEC‑4 的 `maxCompressedBytes` 同一数字，两处都由判据给定）。 */
export const PLUGIN_TARBALL_MAX_BYTES = 20 * 1024 * 1024

/** 可选文本字段名（api.md M‑a 的 `{category?}`）。 */
export const PLUGIN_CATEGORY_FIELD = 'category'

/** icon 扩展名 ⇒ MIME（落对象存储的 `Content-Type`；**没有 svg**，见 SEC‑4 的取舍）。 */
const ICON_MIME: Readonly<Record<'png' | 'jpg' | 'jpeg' | 'webp', string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
}

/** tarball 的服务端复算结果（F‑7；三列的口径与 DB 列注释逐字对应）。 */
export interface TarballHashes {
  /** `tarball_sha256`：sha256 hex。 */
  sha256: string
  /** `tarball_integrity`：npm `dist.integrity` 口径 —— `sha512-<base64>`。 */
  integrity: string
  /** `tarball_shasum`：npm `dist.shasum` 口径 —— sha1 hex。 */
  shasum: string
}

/**
 * 复算三个校验和（F‑7）：**输入只有字节**，签名里刻意没有任何「客户端自报值」的位置。
 *
 * `integrity` 带 `sha512-` 前缀：这是 npm `dist.integrity` 的**完整口径**（M‑h 的 packument
 * 要原样透出这一个字符串），也是 `plugin_versions.tarball_integrity` 列注释的口径。
 * 存裸 base64 会让 M‑h 每次都要「拼一次前缀」，而那种拼接迟早有一处忘掉。
 */
export function computeTarballHashes(bytes: Buffer): TarballHashes {
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    shasum: createHash('sha1').update(bytes).digest('hex'),
  }
}

export interface MarketUploadOptions {
  db: CorumCloudDb
  /** 令牌服务（本插件自己挂 `createBearerGuard()`；`auth/**` 的 preHandler 不继承到这里）。 */
  tokens: TokenService
  storage: ObjectStorage
  /**
   * 分桶限流器（`upload` 桶：ip + account 双维）。
   *
   * **必填且必须是进程内那一个实例**（`app.auth.rateLimiter`）：上传是最贵的可放大操作
   * （20MiB 体 + 解包 + 门禁 + 多次对象写 + DB 写）。新建一份计数等于把配额拆成两份。
   */
  rateLimiter: RateLimiter
  /** 配置（只用 `gate` 段：MK‑3 的档位 + 门禁的宿主版本基准）。 */
  config: AppConfig
  /** 覆盖 tarball 字节上限（缺省 `PLUGIN_TARBALL_MAX_BYTES`；用例用它造「刚好超限」）。 */
  maxBytes?: number | undefined
}

/** 上传链里两个端点共用的依赖（`handleUpload()` 的入参）。 */
interface UploadDeps {
  db: CorumCloudDb
  storage: ObjectStorage
  config: AppConfig
  maxBytes: number
}

/** `manifest` 的只读视图（解包层已保证是对象；这里只做字符串收窄）。 */
type Manifest = Readonly<Record<string, unknown>>

/** 上传模式：M‑a（建插件）还是 M‑b（加版本）。 */
type UploadMode = 'create' | 'version'

/**
 * 装两个上传端点（Fastify 插件片段：**导出、不自己挂 app**）。
 *
 * `addContentTypeParser` 注册在**本插件作用域**内 ⇒ 不影响其它路由的解析器，
 * 也不会把全局 `bodyLimit`（1MiB）抬高（tarball 有自己的一档上限）。
 *
 * 装配期就做 `assertVerifierScriptPresent()`：门禁脚本是**部署产物的一部分**，
 * 缺了它上传端点根本无法判定 —— 让它在启动时炸，而不是等第一个作者上传才 500。
 */
export async function registerMarketUploadRoutes(
  app: FastifyInstance,
  options: MarketUploadOptions,
): Promise<void> {
  assertVerifierScriptPresent()

  const maxBytes = options.maxBytes ?? PLUGIN_TARBALL_MAX_BYTES
  const bodyLimit = multipartBodyLimit(maxBytes)
  const bearerGuard = createBearerGuard(options.tokens)
  const deps: UploadDeps = {
    db: options.db,
    storage: options.storage,
    config: options.config,
    maxBytes,
  }

  app.addContentTypeParser(
    'multipart/form-data',
    { parseAs: 'buffer', bodyLimit },
    (_request, body, done) => {
      done(null, body)
    },
  )

  /**
   * 上传的分桶闸门（`upload` 桶：ip + account 双维）。
   *
   * 顺序是判据：**先认人**（`bearerGuard` 已先跑）**再记桶** —— `upload` 桶声明了 `account`
   * 维，而 account 就是 `actor.userId`；反过来的话要么拿不到账户（`RateLimitKeysError`），
   * 要么只能按 IP 计（等于把「同一账户换 IP 刷」这把锁拆掉）。
   */
  const uploadRateLimitGuard = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> => {
    const actor = requireBearerActor(request)
    enforceRateLimit(reply, options.rateLimiter, {
      bucket: 'upload',
      keys: { ip: clientIpOf(request), account: actor.userId },
    })
  }

  const routeOptions = {
    bodyLimit,
    preHandler: [bearerGuard, uploadRateLimitGuard] as preHandlerHookHandler[],
  }

  // ── M‑a：首次上传建插件 ────────────────────────────────────────────────────
  app.post('/plugins', routeOptions, async (request): Promise<PluginUploadResponse> =>
    handleUpload(deps, request, 'create'),
  )

  // ── M‑b：给已有插件加版本（仅 owner）────────────────────────────────────────
  app.post('/plugins/:name/versions', routeOptions, async (request): Promise<PluginUploadResponse> =>
    handleUpload(deps, request, 'version'),
  )
}

/**
 * 两个端点的**共同主链**（①..⑪）。
 *
 * 差异只在两处：
 *  · 名字来源（M‑a 来自 manifest，M‑b 来自 URL 且必须与 manifest 逐字相等）；
 *  · M‑b 多一道 owner 闸门（403）+ 「插件必须已存在」（404）。
 */
async function handleUpload(
  deps: UploadDeps,
  request: FastifyRequest,
  mode: UploadMode,
): Promise<PluginUploadResponse> {
  // ① 限流已在 preHandler 里做过（见 uploadRateLimitGuard）；这里拿到的是已认过的调用方。
  const actor = requireBearerActor(request)

  // ②③：邮箱已验证（F‑9）。放在收包之前 —— 未验证的上传连 20MiB 都不该被读进内存。
  await assertUploaderVerified(deps.db, actor.userId)

  // ④ multipart
  const upload = await readUploadBody(request, deps.maxBytes)

  // ⑤ 服务端复算（F‑7）
  const hashes = computeTarballHashes(upload.tarball)

  // ⑥ 解包（SEC‑4）
  const unpacked = unpackOrThrow(upload.tarball)
  const name = readManifestString(unpacked.manifest, 'name')
  const version = readManifestString(unpacked.manifest, 'version')

  // ⑦ 保留名（唯一实现在 `reserved-names.ts`，这里只调用）
  assertPluginNameAllowed(name)

  // ⑧ 模式相关：owner / 逐字相等 / semver core
  let routeName: string | null = null
  if (mode === 'version') {
    routeName = readRouteName(request)
    const existing = await getPluginByName(deps.db, routeName)
    if (existing === null) {
      throw apiErrors.notFound(
        '插件不存在（M‑b 只能给已存在的插件加版本；首次上传请走 POST /plugins）',
      )
    }
    if (existing.ownerUserId !== actor.userId) {
      throw createApiError(403, UPLOAD_ERROR_CODES.notOwner, '只有插件所有者可以上传新版本', {
        field: 'name',
        name: routeName,
        pluginId: existing.id,
      })
    }
    assertManifestNameMatches(routeName, name)
    // semver core 前置判（D‑5）：`createVersion()` 还会再判一次，这里先拒掉明显不合规的
    assertSemverCore(version)
  }

  // ⑨ 门禁（MK‑3）：error 非空 ⇒ 422，且此时**对象存储一个字节都没写**
  // `gate.hostVersion` 一并传：服务端容器里没有 `packages/desktop`，脚本自己读不到宿主版本
  // ⇒「host range 必须覆盖宿主版本」那条判据会恒跳过。配了 `PLUGIN_HOST_VERSION` 就按市场目标宿主版本判
  // （未配 ⇒ `null` ⇒ 适配层不传该 opts，保持原有降级行为）。见 `src/config.ts` 同名键的注释。
  const gate = await verifyPluginFiles(
    unpacked.files,
    deps.config.gate.profile,
    deps.config.gate.hostVersion,
  )
  if (gate.errors.length > 0) {
    throw createApiError(
      422,
      UPLOAD_ERROR_CODES.gateFailed,
      '插件包未通过门禁校验（详见 error.details.gate.errors）',
      { gate: gatePayload(gate) },
    )
  }

  const categoryId = await resolveCategoryId(deps.db, upload.category)

  // ⑩⑪
  return persistUpload({
    deps,
    mode,
    routeName,
    ownerUserId: actor.userId,
    name,
    version,
    tarball: upload.tarball,
    unpacked,
    hashes,
    gate,
    categoryId,
    // ⑫ 审计的 IP：在这里算（request 只在这个函数作用域里），库里永远只有 HMAC（F‑12c）
    ipHash: hashIp(deps.config.ipHashSalt, clientIpOf(request)),
  })
}

/**
 * ⑩⑪：DB 建档 + 对象落盘（含失败补偿）。
 *
 * 单独抽出来是为了让「先 DB 后对象」以及回滚集中在一处 —— 主链读起来是一条判据序列，
 * 而不是被 try/catch 切碎。
 */
async function persistUpload(input: {
  deps: UploadDeps
  mode: UploadMode
  routeName: string | null
  ownerUserId: string
  name: string
  version: string
  tarball: Buffer
  unpacked: UnpackResult
  hashes: TarballHashes
  gate: PluginGateReport
  categoryId: string | null
  /** 已哈希的来源 IP（`hashIp()`；未配盐为 `null`）—— 只进审计的 `ip_hash`，不进 metadata。 */
  ipHash: Buffer | null
}): Promise<PluginUploadResponse> {
  const { deps, mode, name, version, unpacked, hashes, gate, categoryId } = input
  const manifest = unpacked.manifest
  const display = manifestDisplay(manifest)

  // ── ⑩ DB 建档 ─────────────────────────────────────────────────────────────
  const pluginRow =
    mode === 'create'
      ? await createPlugin(deps.db, {
          ownerUserId: input.ownerUserId,
          name,
          // 逐字相等判据：M‑a 的库内名字**就是**从包里读出来的那一个，故两边同源
          // （M‑b 走 `assertManifestNameMatches()`，那条路径上两者才有可能是不同的值）
          manifestName: name,
          displayName: display.displayName ?? name,
          description: display.description,
          categoryId,
          license: display.license,
          homepage: display.homepage,
          repositoryUrl: display.repositoryUrl,
          iconKey: null,
        })
      : await getPluginByName(deps.db, input.routeName ?? name)
  if (pluginRow === null) {
    // M‑b 的 owner 闸门已查过一次；走到这里说明插件在两次查询之间被删了（极窄竞态）
    throw apiErrors.notFound('插件不存在')
  }

  const pluginId = pluginRow.id
  const tarballKey = pluginTarballKey(pluginId, version, name)
  const readmeKey = unpacked.readme === null ? null : pluginReadmeKey(pluginId, version)
  const iconKey =
    unpacked.icon === null ? null : pluginIconKey(pluginId, version, unpacked.icon.ext)

  const versionRow = await createVersion(deps.db, {
    pluginId,
    version,
    tarballKey,
    tarballSha256: hashes.sha256,
    tarballIntegrity: hashes.integrity,
    tarballShasum: hashes.shasum,
    // `size_bytes` = **tarball 的字节数**（对象存储里那个对象的大小；下载端点的长度判据用它）
    sizeBytes: input.tarball.byteLength,
    // manifest **原样**落库（含 `dsh.client` / `dsh.bundle.patch` / `corum.plugin` —— 审计追溯）
    manifest: { ...manifest },
    readmeKey,
    iconKey,
    dshEngineRange: display.engineRange,
    gateReport: gatePayload(gate),
  })

  // ── ⑪ 对象落盘 + 补偿 ─────────────────────────────────────────────────────
  const written: string[] = []
  try {
    await deps.storage.put(tarballKey, input.tarball, {
      contentType: 'application/octet-stream',
    })
    written.push(tarballKey)
    if (readmeKey !== null && unpacked.readme !== null) {
      await deps.storage.put(readmeKey, unpacked.readme, {
        contentType: 'text/markdown; charset=utf-8',
      })
      written.push(readmeKey)
    }
    if (iconKey !== null && unpacked.icon !== null) {
      await deps.storage.put(iconKey, unpacked.icon.data, {
        contentType: ICON_MIME[unpacked.icon.ext],
      })
      written.push(iconKey)
    }
    // 插件级图标（M‑g 的 `iconUrl` 读 `plugins.icon_key`）：只有「M‑a 建档 + 包带 icon」时
    // 才有值 —— 建档时 `pluginId` 还不存在（键里含它），所以只能在这一步回填。
    // 放在 put 成功之后：**DB 不指向尚未写入的对象**。
    if (mode === 'create' && iconKey !== null) {
      await deps.db.update(plugins).set({ iconKey }).where(eq(plugins.id, pluginId))
    }

    // ── ⑫ 审计（ADM‑5① 的「上传」这一类）─────────────────────────────────
    // 目标 = **刚建的版本行**（不是插件行）：AD‑f 按 `targetType=plugin_version` 查一次
    // 就能把「这个版本是谁在什么时候传上来的」对上一个具体的审核链。
    // 位置刻意在 try 内、且在所有对象写入之后：审计写失败会走下面同一条补偿路径
    // （删对象 + 删版本行 + 删刚建的插件行），于是**不会**留下「传上去了但没人知道」的行。
    // `metadata` 只放 id/名字/版本/入口类别与门禁计数 —— 不放 tarball 内容、不放 IP 明文
    // （IP 只以 `ip_hash` 落库，F‑12c）。
    await writeAudit(deps.db, {
      action: AUDIT_ACTIONS.pluginUpload,
      actorUserId: input.ownerUserId,
      targetType: AUDIT_TARGET_TYPE.pluginVersion,
      targetId: versionRow.id,
      ipHash: input.ipHash,
      metadata: {
        pluginId,
        name,
        version,
        // `create` = M‑a 首次建档；`version` = M‑b 给已有插件加版本
        mode,
        gateErrors: gate.errors.length,
        gateWarnings: gate.warnings.length,
      },
    })
  } catch (error) {
    // 回滚方向见文件头「补偿方向」：删已写对象 + 删刚建的版本行（M‑a 再删刚建的插件行）
    await deleteObjects(deps.storage, written)
    await rollbackVersion(deps.db, versionRow.id)
    if (mode === 'create') await rollbackPlugin(deps.db, pluginId)
    throw error
  }

  return pluginUploadResponseSchema.parse({
    pluginId,
    versionId: versionRow.id,
    auditStatus: 'draft',
    gate: gatePayload(gate),
  })
}

// ─────────────────────────── 主链的小步骤 ───────────────────────────

/** multipart 的读入结果（④）。 */
interface UploadBody {
  tarball: Buffer
  /** 可选的 `category` 文本字段（M‑a 的 `{category?}`）。 */
  category: string | null
}

/** ④：收 multipart、挑 `tarball`、判体积（`413` 在**落盘之前**给出）。 */
async function readUploadBody(request: FastifyRequest, maxBytes: number): Promise<UploadBody> {
  const body = readMultipartBody(request, PLUGIN_TARBALL_FIELD)
  const boundary = extractBoundary(request.headers['content-type'])
  if (boundary === null) throw apiErrors.badRequest('multipart/form-data 缺少 boundary')

  let parts: MultipartPart[]
  try {
    parts = parseMultipart(body, boundary)
  } catch (error) {
    if (error instanceof MultipartFormatError) throw apiErrors.badRequest(error.message)
    throw error
  }

  const part = pickNamedFilePart(parts, [PLUGIN_TARBALL_FIELD])
  if (part === null) {
    throw apiErrors.badRequest(
      `multipart 里没有 tarball 文件部件（字段名必须是 ${PLUGIN_TARBALL_FIELD}）`,
    )
  }
  if (part.data.byteLength === 0) throw apiErrors.badRequest('tarball 部件为空')
  // 路由级 bodyLimit 已按「文件上限 + 协议开销」挡掉大部分；这里按**文件字节**再判一次
  // （协议开销不算进作者配额，所以不能只看 bodyLimit）
  if (part.data.byteLength > maxBytes) {
    throw apiErrors.payloadTooLarge(`插件包不得超过 ${maxBytes} 字节`)
  }
  return { tarball: part.data, category: readTextField(parts, PLUGIN_CATEGORY_FIELD) }
}

/** ⑥：解包并把 SEC‑4 的错误码折成同一套信封（422/413 + 解包码）。 */
function unpackOrThrow(tarball: Buffer): UnpackResult {
  try {
    return unpackPluginTarball(tarball)
  } catch (error) {
    if (!(error instanceof UnpackError)) throw error
    throw createApiError(
      UNPACK_HTTP_STATUS[error.code],
      error.code,
      error.message,
      error.entryPath === null
        ? { unpack: error.code }
        : { unpack: error.code, entryPath: error.entryPath },
    )
  }
}

/** M‑b 的 `:name`（zod 校验；`params` 的路径前缀由 `parseInput` 补上）。 */
function readRouteName(request: FastifyRequest): string {
  return validateParams(request, pluginNameParamSchema).name
}

/** ③：F‑9 —— 上传要求邮箱已验证（`403 email_unverified`）。 */
async function assertUploaderVerified(db: CorumCloudDb, userId: string): Promise<void> {
  const rows = await db
    .select({ emailVerifiedAt: users.emailVerifiedAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
  const row = rows[0]
  if (row === undefined) throw apiErrors.unauthorized('访问令牌对应的用户不存在')
  if (row.emailVerifiedAt === null) {
    throw createApiError(
      403,
      CLOUD_ERROR_EMAIL_UNVERIFIED,
      '上传插件要求邮箱已验证：请先完成邮箱验证（F‑9）',
      { field: 'email' },
    )
  }
}

/**
 * `category` 字段：**存在性也要判**。
 *
 * 直接把未知 id 交给 `createPlugin()` 会让外键违反（23503）折成 500，而「分类不存在」
 * 是可操作的客户端错误 ⇒ 写之前查一次，给 `422` + `details.field`。
 */
async function resolveCategoryId(
  db: CorumCloudDb,
  raw: string | null,
): Promise<string | null> {
  if (raw === null) return null
  const meta = parseInput(pluginUploadMetaSchema, { category: raw }, 'body')
  const categoryId = meta.category
  if (categoryId === undefined) return null
  const rows = await db
    .select({ id: categories.id })
    .from(categories)
    .where(eq(categories.id, categoryId))
    .limit(1)
  if (rows.length === 0) {
    throw apiErrors.unprocessable('分类不存在', { field: 'category', category: categoryId })
  }
  return categoryId
}

/** 读 manifest 里的一个必填字符串（解包层已保证 `name`/`version` 存在；这里兜类型）。 */
function readManifestString(manifest: Manifest, key: 'name' | 'version'): string {
  const value = manifest[key]
  if (typeof value !== 'string' || value === '') {
    throw apiErrors.unprocessable(`package.json 缺 ${key}（解包层应已拒绝这种包）`, {
      field: key,
    })
  }
  return value
}

/**
 * `plugins` 行 / `plugin_versions.manifest` 的展示字段。
 *
 * 缺失一律 `null`，**不编造**（`displayName` 在 DB 是 NOT NULL，故那里用包名兜底）。
 */
function manifestDisplay(manifest: Manifest): {
  displayName: string | null
  description: string | null
  license: string | null
  homepage: string | null
  repositoryUrl: string | null
  engineRange: string | null
} {
  const repository = manifest['repository']
  const repositoryUrl =
    typeof repository === 'string'
      ? repository
      : typeof repository === 'object' && repository !== null
        ? readOptionalString((repository as Record<string, unknown>)['url'])
        : null
  const corumBlock = manifest['corum']
  const compat =
    typeof corumBlock === 'object' && corumBlock !== null
      ? (corumBlock as Record<string, unknown>)['plugin']
      : null

  return {
    displayName: readOptionalString(manifest['displayName']),
    description: readOptionalString(manifest['description']),
    license: readOptionalString(manifest['license']),
    homepage: readOptionalString(manifest['homepage']),
    repositoryUrl,
    // `dsh_engine_range` 取 `corum.plugin.host`（门禁已判定它是合法 semver range）：
    // 这是包**声明的宿主兼容范围**，M‑g 的 `versions[].dshEngine` 就展示它。
    engineRange:
      typeof compat === 'object' && compat !== null
        ? readOptionalString((compat as Record<string, unknown>)['host'])
        : null,
  }
}

/** 读可空字符串（非字符串 / 空串 ⇒ `null`）。 */
function readOptionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

/** wire 上的 `gate` 载荷（成功响应与 422 的 `details.gate` 共用同一个形状）。 */
function gatePayload(gate: PluginGateReport): {
  errors: PluginGateReport['errors']
  warnings: PluginGateReport['warnings']
} {
  return { errors: gate.errors, warnings: gate.warnings }
}

/** 补偿：删掉刚写的对象（幂等；失败只吞，因为原始异常更重要）。 */
async function deleteObjects(storage: ObjectStorage, keys: readonly string[]): Promise<void> {
  for (const key of keys) {
    await storage.delete(key).catch(() => false)
  }
}

/** 补偿：删掉刚建的版本行（失败只吞，保持原始异常）。 */
async function rollbackVersion(db: CorumCloudDb, versionId: string): Promise<void> {
  await db.delete(pluginVersions).where(eq(pluginVersions.id, versionId)).catch(() => undefined)
}

/** 补偿：删掉本次新建的插件行（M‑a 专用）。 */
async function rollbackPlugin(db: CorumCloudDb, pluginId: string): Promise<void> {
  await db.delete(plugins).where(eq(plugins.id, pluginId)).catch(() => undefined)
}