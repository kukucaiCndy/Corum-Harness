/**
 * 口令哈希的**薄能力层**（AUTH‑1 的唯一入口）。
 *
 * 实施口径（step-02 AUTH‑1、AGENTS 纪律「不复制第二份参数」）：
 *  - 参数与实现在 `src/db/seed.ts`（`ARGON2ID_PARAMS` = argon2id / m=64MiB / t=3 / p=1），
 *    **本文件一行参数都不写**，只做 re‑export。两个调用方（种子与认证域）共用同一份，
 *    任何一处改参数都同时生效，不会出现「seed 造的 hash 与注册造的 hash 参数不同」
 *    这种只有翻库才看得见的漂移；
 *  - 以后若需要「加 pepper / 换算法 / 提升参数并支持旧 hash 平滑迁移」，**改 seed.ts
 *    （或把实现整体搬到这里，同时让 seed 反过来 import 本文件）**，不要在别处再写一份
 *    `argon2.hash(...)` 调用。
 *
 * 为什么仍保留这一层：认证域不该直接 import「种子脚本」的语义（`seed.ts` 里还有
 * 三角色、随机口令、幂等 upsert 等与登录无关的东西）；薄转出把「域 → 种子实现」的
 * 依赖收成两个符号，将来搬家只改这里。
 */

export {
  ARGON2ID_PARAMS,
  hashPassword,
  verifyPassword,
} from '../../db/seed.js'

/** 库里的 `users.password_hash` 是不是 argon2id 形态（用例与自检用，不做安全判定）。 */
export function looksLikeArgon2idHash(hash: string): boolean {
  return hash.startsWith('$argon2id$')
}