import type { Config } from 'drizzle-kit'

/**
 * Drizzle Kit 配置。
 *
 * `drizzle/0001_init.sql` 由 `pnpm db:generate` 产出（`drizzle-kit generate --name=init`），
 * **不要手写 DDL**；只允许在生成文件的顶部（扩展）与底部（触发器 / 表达式索引，
 * 见 `src/db/schema.ts` 顶部的说明）追加 drizzle-kit 不认识的语句。
 *
 * `db:generate` **不需要连数据库**（纯 schema→SQL 的 diff），所以 `dbCredentials.url`
 * 只用作占位：CI 里 db:generate 是「schema 与迁移无漂移」的守卫，不连 PG。
 */
export default {
  schema: './src/db/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: {
    url: process.env.DATABASE_URL ?? 'postgresql://generate-only@127.0.0.1:5432/generate_only',
  },
  verbose: true,
  strict: true,
} satisfies Config