import type { FastifyInstance } from 'fastify'

/**
 * 出参序列化兜底（SEC‑5④：`steps/step-08-security-closeout.md`）。
 *
 * 判据原文：「出参序列化白名单：`password_hash` / `token_hash` / `inner` 键**永不出现**在
 * 任何响应（用「响应字段扫描」单测兜底）」。
 *
 * ── 为什么是「兜底」而不是「唯一投影」──────────────────────────────────────────
 * 出参白名单**已经**是逐端点的正向动作，而且都在：
 *  - `GET /me`：`domains/profile/me.ts` 按 `Me` 投影（`password_hash` 根本不在清单里）；
 *  - 审计列表：`domains/audit/index.ts` 显式列选择（不含 `ip_hash`）；
 *  - 其余端点：契约层 zod `.parse()` 再出站（`@corum/corum-cloud-contract`），
 *    未声明字段在**出站**这一步就被 strip。
 * 这一层的职责是**反向兜底**：万一哪天有人 `return row` 直接把 drizzle 行丢出去、
 * 或把内部错误对象塞进 `details.inner`，这里在 `onSend` 上把它掐掉，同时
 * `test/security/07-response-fields.spec.ts` 的扫描会先一步变红（两条腿互相呼应：
 * 单测报警、这段代码兜住）。
 *
 * ── 为什么不是「每个响应都重新序列化」────────────────────────────────────────
 * 只对**看起来**可能带禁列的 JSON 响应动手（`mayContainForbiddenField` 的子串预筛）：
 *  - 二进制/流式响应（tarball、头像原图、`octet-stream`）不是 JSON ⇒ 原样放行，
 *    **绝不**去 `JSON.parse` 一个几 MB 的 Buffer；
 *  - 绝大多数字节完全不动 ⇒ 不止是性能，也让「这层能改变出参」的边界小到可审计。
 *
 * ── 为什么 `inner` 也在禁列里 ────────────────────────────────────────────────
 * `inner` 是错误信封的**内部字段名**（`errors.ts` 曾经把原始 `ZodError`/驱动错误塞在
 * 这里）。它出现在任何响应里都说明有内部结构泄漏（栈、SQL、字段名），与
 * `password_hash` / `token_hash` 同级：不区分大小写、不区分下划线/驼峰。
 */

/**
 * 禁列（**唯一清单**：代码、测试、证据文档都引这里）。
 *
 * 比对前先归一化（`passwordHash` / `Password_Hash` / `PASSWORD-HASH` 都折成
 * `password_hash`），所以这里只写规范形态。
 */
export const FORBIDDEN_RESPONSE_FIELDS = ['password_hash', 'token_hash', 'inner'] as const

/** 子串预筛用的形态（规范名 + 驼峰名）：命中才值得 `JSON.parse` 一次。 */
const FORBIDDEN_SUBSTRINGS: readonly string[] = [
  'password_hash',
  'passwordHash',
  'token_hash',
  'tokenHash',
  'inner',
]

/** 归一化键名：`passwordHash` / `Password_Hash` ⇒ `password_hash`。 */
export function normalizeFieldName(key: string): string {
  return key
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '_')
    .replaceAll(/^_+|_+$/g, '')
}

/** 这个键名是不是禁列（归一化后比对）。 */
export function isForbiddenFieldName(key: string): boolean {
  return (FORBIDDEN_RESPONSE_FIELDS as readonly string[]).includes(normalizeFieldName(key))
}

/**
 * 递归剥掉禁列（返回**新值**：数组/普通对象逐层重建，其余原样返回）。
 *
 * 只认「键」不认「值」：值级泄露（例如把 `$argon2…` 哈希塞进 `displayName`）由
 * `test/security/07-response-fields.spec.ts` 的值级兜底断言负责，不在这一层猜。
 */
export function stripForbiddenResponseFields<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item: unknown) => stripForbiddenResponseFields(item)) as unknown as T
  }
  if (value === null || typeof value !== 'object') return value
  if (value instanceof Date) return value
  const source = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(source)) {
    if (isForbiddenFieldName(key)) continue
    out[key] = stripForbiddenResponseFields(child)
  }
  return out as unknown as T
}

/** 便宜的子串预筛：连这些词都没有的响应体不必 `JSON.parse`。 */
export function mayContainForbiddenField(payload: string): boolean {
  return FORBIDDEN_SUBSTRINGS.some((needle) => payload.includes(needle))
}

/**
 * 装根实例的 `onSend` 钩子（**应用级兜底**）。
 *
 * 顺序要求与 `installSecurityHeaders` 相同：必须在所有 `app.register(…)` 之前装，
 * 这样各域子上下文都继承到它。两枚 `onSend` 互不干扰（头只加头，这里只可能改 body）。
 */
export function installResponseSerializationGuard(app: FastifyInstance): void {
  app.addHook('onSend', async (_request, reply, payload) => {
    // 只有「字符串形态的 JSON」才可能被这一层改写：
    //  · 204/空体 ⇒ `''`；
    //  · 二进制（tarball / 头像原图）⇒ `Buffer`，连解析都不做；
    //  · HTML 页面 ⇒ 不是 JSON（CSP 由 security-headers 那边管）。
    if (typeof payload !== 'string' || payload === '') return payload
    const contentType = reply.getHeader('content-type')
    if (typeof contentType !== 'string' || !contentType.toLowerCase().includes('json')) {
      return payload
    }
    if (!mayContainForbiddenField(payload)) return payload

    let parsed: unknown
    try {
      parsed = JSON.parse(payload)
    } catch {
      // 不是合法 JSON（理论上不会发生：content-type 已声明 json）⇒ 宁可不改也别造 500
      return payload
    }
    return JSON.stringify(stripForbiddenResponseFields(parsed))
  })
}