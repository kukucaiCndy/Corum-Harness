import type { FastifyReply } from 'fastify'

/**
 * 追加一条 `Set-Cookie`（**唯一**允许写 cookie 的辅助函数）。
 *
 * ## 为什么不能直接 `reply.header('set-cookie', …)`
 *
 * `reply.header()` 是**覆盖**语义：同一个响应里写两次，只剩最后一次。而本服务的响应
 * **天然**会出现两枚 cookie 同时下发：
 *  · 登录 `POST /login` 成功 ⇒ `corum_session`（handler 里发）+ `corum_csrf`
 *    （`csrfPlugin` 的 `onRequest` 里发，因为匿名表单本来没有令牌）；
 *  · 会话滚动续期 + CSRF 轮换落在同一个响应上；
 *  · 登出 ⇒ 清 `corum_session` + 清 `corum_csrf`。
 *
 * 覆盖掉的是哪一枚取决于钩子/处理器的执行顺序 —— 症状是「登录成功但下一次表单 403」
 * 或「CSRF 令牌一直在换、多标签页互毁」，两者都极难从响应里看出真因。所以这里统一走
 * `reply.header('set-cookie', string[])`：Node 的 `setHeader` 对数组会发**多条** `Set-Cookie` 行。
 *
 * ## 为什么不去引 `@fastify/cookie`
 *
 * 属性是**写死**的裁决（`HttpOnly; Secure; SameSite=Lax; Path=/`，见
 * `src/http/web-session.ts` 的文件头）：引一个带「属性选项」的库，等于给 `httpOnly: false`
 * 这类笔误开了一条 API 通道。本服务的 cookie 只有两枚、构造点各一处，自己拼比多一个依赖
 * 更好审。真需要签名 cookie / 解析复杂 cookie 时再换（那时也该换整体方案）。
 */

/** 当前已排在响应上的 `Set-Cookie` 值（不读 `reply.raw.getHeader`：走 Fastify 自己的头表）。 */
function currentSetCookies(reply: FastifyReply): string[] {
  const existing = reply.getHeader('set-cookie')
  if (existing === undefined) return []
  if (Array.isArray(existing)) return existing.map((value) => String(value))
  return [String(existing)]
}

/**
 * 追加一条 `Set-Cookie`；同一枚重复追加是**幂等**的（同一条内容不会出现两次）。
 *
 * 幂等不是洁癖：`onRequest` 钩子与 handler 都可能发了同一枚会话 cookie（例如「续期」
 * 与「续期后紧接登出」两条路径），重复行会让浏览器用**最后**一条覆盖前一条，
 * 而「最后一条」取决于头顺序 —— 直接去重就没有这条歧义。
 */
export function appendSetCookie(reply: FastifyReply, cookie: string): void {
  const list = currentSetCookies(reply)
  if (list.includes(cookie)) return
  reply.header('set-cookie', [...list, cookie])
}

/** 当前响应上的 `Set-Cookie` 列表（用例断言用；生产代码不需要）。 */
export function readSetCookies(reply: FastifyReply): string[] {
  return currentSetCookies(reply)
}