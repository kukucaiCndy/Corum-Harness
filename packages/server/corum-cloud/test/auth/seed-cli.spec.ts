import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { describe, expect, it } from 'vitest'

import { hashPassword } from '../../src/domains/auth/password.js'
import { users } from '../../src/db/schema.js'
import { useTestDatabase } from '../helpers/db.js'
import { uniqueEmail } from './support.js'

/**
 * **`scripts/seed.ts` 的失败输出不得带出口令派生串**（本域安全修正的回归网）。
 *
 * 起因（实现时实测）：drizzle 的查询错误 message 形态是
 *   `Failed query: insert into "users" (…) values (…)\nparams: <argon2id hash>,<email>,…`
 * —— 也就是说**直接 `console.error(error.message)` 就把 `password_hash` 与邮箱明文
 * 打进了 stderr**（CI 日志 / 工单粘贴 / 截图都会外发）。修法是把 CLI 的错误输出收成
 * 「安全摘要」（`safeErrorMessage()`：砍掉 `params:` 尾巴、只留首行、argon2 串打码）。
 *
 * 两条判据：
 *  ① **负面证据**：drizzle 原始 message 确实含 `params:` + 哈希 ⇒ 修不是多余的；
 *  ② **正面判据**：真跑一次会失败的 seed CLI，stderr 里既没有 `params:`、也没有
 *     `$argon2id$`，但保留了可供定位的根因摘要与退出码 1。
 *
 * ## 为什么「造一个会失败的 seed」换了手法（2026 修正）
 *
 * 原写法靠「3000 字节的邮箱撑爆 `users_email_unique` 的 btree 行长上限（SQLSTATE 54000）」。
 * 这条前提**不是普适的**：本机 dev 栈（PostgreSQL 16.16 / block_size=8192）实测单列 btree
 * 唯一索引连 20 万字节的值都照收不报错（临时表直接验过），于是插入成功 ⇒ 用例红在
 * 「前提不成立」上，而它要证明的「drizzle 会把 params 打进 message」根本没被触发。
 *
 * 现在两条都改成**与数据库实现无关**的确定性失败：
 *  ① 直接撞 `users_email_unique`（23505）：同一个邮箱插两次 —— 普适、无需 DDL；
 *  ② 把**测试库**临时置为 `default_transaction_read_only = on`，再跑真 seed CLI ⇒ 插入在
 *     查询期被拒（25006 `cannot execute INSERT in a read-only transaction`）。仍是**真的**
 *     查询失败（不是伪造的 TypeError），drizzle 的 `params:` 尾巴一定会出现，所以
 *     `safeErrorMessage()` 的裁剪逻辑被真实地走过一遍。
 *     该设置**只影响新会话**（CLI 是独立进程 ⇒ 生效），跑完立即 `RESET`；harness 既有连接
 *     不受影响。
 */

const execFileAsync = promisify(execFile)

/** 包根目录（`test/auth/` 的上两级）。 */
const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url))

describe('seed CLI · 失败输出不含口令派生串', () => {
  const database = useTestDatabase()

  it('① 负面证据：drizzle 原始错误 message 里带 `params:` 与 argon2 哈希', async () => {
    const passwordHash = await hashPassword('seed-cli-password-1')
    const email = uniqueEmail('seed-cli-probe')
    // 第一行成功（只是前置），第二行撞 `users_email_unique` ⇒ 查询期失败
    await database.db.insert(users).values({ email, passwordHash })

    let captured: unknown = null
    try {
      await database.db.insert(users).values({ email, passwordHash })
    } catch (error) {
      captured = error
    }
    expect(captured, '重复邮箱必须让插入失败（否则这条判据的前提不成立）').not.toBeNull()

    const message = captured instanceof Error ? captured.message : String(captured)
    // 这就是必须摘要化的原因：明文派生串与邮箱都在这条 message 里
    expect(message).toContain('params:')
    expect(message).toContain(passwordHash.slice(0, 40))
    expect(message).toContain('@test.corum-harness.com')
  })

  it('② 正面判据：真跑失败的 seed CLI ⇒ 退出码 1，stderr 无 params / 无 argon2 串', async () => {
    const db = await database.ready
    const nameRows = await database.sql.unsafe<Array<{ name: string }>>(
      'select current_database() as name',
    )
    const databaseName = nameRows[0]?.name
    if (databaseName === undefined) throw new Error('取不到隔离测试库的名字')

    let stderr = ''
    let exitCode = 0
    // 让「写库」在查询期必然失败（只影响新会话：CLI 是独立进程）
    await database.sql.unsafe(
      `alter database "${databaseName}" set default_transaction_read_only = on`,
    )
    try {
      try {
        await execFileAsync(
          process.execPath,
          ['--import', 'tsx', 'scripts/seed.ts', '--roles=admin', `--email=${uniqueEmail('seed-cli')}`],
          {
            cwd: PACKAGE_ROOT,
            timeout: 90_000,
            env: {
              ...process.env,
              // 指向**隔离测试库**（绝不碰 dev 库），并显式注入口令让哈希真的进 params
              DATABASE_URL: db.ownerUrl,
              NODE_ENV: 'development',
              SEED_PASSWORD: 'seed-cli-password-1',
            },
          },
        )
      } catch (error) {
        const failure = error as { code?: unknown; stderr?: unknown; stdout?: unknown }
        stderr = typeof failure.stderr === 'string' ? failure.stderr : ''
        exitCode = typeof failure.code === 'number' ? failure.code : 1
        // 便于失败现场定位（只在测试里打印）
        expect(typeof failure.stdout).toBe('string')
      }
    } finally {
      await database.sql.unsafe(
        `alter database "${databaseName}" reset default_transaction_read_only`,
      )
    }

    expect(exitCode, `seed 应当失败（stderr=${stderr.slice(0, 400)}）`).toBe(1)
    expect(stderr).toContain('[seed] 失败：')
    // **判据**：口令派生串与查询参数一个字节都不许出现
    expect(stderr).not.toContain('params:')
    expect(stderr).not.toMatch(/\$argon2[a-z0-9]*\$/u)
    expect(stderr).not.toContain('seed-cli-password-1')
    // 但仍然能定位根因（错误类型 + 一句摘要；数据库的根本原因会以「原因：」附上）
    expect(stderr.length).toBeLessThan(600)
    expect(stderr).toMatch(/DrizzleQueryError|Failed query|read-only|只读/u)
  })
})