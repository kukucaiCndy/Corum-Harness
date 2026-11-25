/**
 * 可注入时钟（AUTH-4 宽限期判据的前提）。
 *
 * 为什么认证域不直接 `Date.now()`：
 *  - F‑2 的宽限期是 45 秒，端到端用例要覆盖「宽限期内 / 超宽限期」两条分支。若各处现取
 *    系统时间，用例只能 `sleep(45_000)` —— 共享 CI 上必 flaky，且把整个套件拖成分钟级；
 *  - `refresh_tokens.grace_until` / `expires_at` / 审计时间必须是**同一个时间源**的产物，
 *    混用会出现「库里写的是 now()、判定用的是 Date.now()、两者差几十毫秒」的边界抖动。
 *
 * 于是：认证域的一切时间判定都通过 `Clock`，测试用 `auth.overrideClock(...)` 注入可控时钟
 * （见 `services.ts` 的测试接缝），生产用 `createClock()`（包 `Date.now`）。
 */

export interface Clock {
  /** 毫秒（epoch）。 */
  nowMs(): number
  /** 秒（epoch；JWT 的 `iat`/`exp` 口径）。 */
  nowSeconds(): number
  /** `Date`（写 DB 的 `timestamptz`）。**每次调用返回新对象**，不要缓存后在多处改写。 */
  nowDate(): Date
}

/** 由「毫秒时间源」造一个 `Clock`（缺省用 `Date.now`）。 */
export function createClock(nowMs: () => number = () => Date.now()): Clock {
  return {
    nowMs: () => nowMs(),
    nowSeconds: () => Math.floor(nowMs() / 1000),
    nowDate: () => new Date(nowMs()),
  }
}

/** 只读快照（测试断言「现在是哪一刻」时避免拿到会变的引用）。 */
export function snapshot(clock: Clock): { ms: number; seconds: number; iso: string } {
  const ms = clock.nowMs()
  return { ms, seconds: Math.floor(ms / 1000), iso: new Date(ms).toISOString() }
}