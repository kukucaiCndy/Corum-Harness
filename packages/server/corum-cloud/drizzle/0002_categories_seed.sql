-- ═════════════════════════════════════════════════════════════════════════════
-- 0002_categories_seed —— 六分类种子（MK‑1 ④）
--
-- 事实源：`docs/user-management/reference/data-model.md` §6.1（`categories.id` 枚举
-- `agent`/`tool`/`theme`/`search`/`terminal`/`other`）+ DT‑8（取代 `PluginManagerPanel.tsx`
-- 里写死的 chips）。`sort_order` 就是 chips 的显示次序 0..5。
--
-- ## 为什么是迁移而不是 `src/db/seed.ts`
--
-- `scripts/seed.ts` 是**三角色开发种子**（E‑8b，只在 dev/联调用），而六分类是**结构的一部分**：
-- 任何环境（含每个隔离测试库）都必须有这六行，否则 M‑f `GET /market/categories` 会返回空
-- 数组、`plugins.category_id` 的 FK 也无处可落。种子写进迁移链 ⇒ `pnpm db:migrate` 之后
-- 数据即就位，不依赖任何一次请求，也不靠某个人记得去跑 seed。
--
-- ## 幂等口径
--
-- `ON CONFLICT (id) DO NOTHING`（不是 DO UPDATE）：重复执行（迁移链重放 / `db:reset` 后重跑）
-- 不报错、不新增行；而且**运营改过的 label / 排序不会被迁移回滚** —— 数据种子不该覆盖人工调整。
--
-- 本文件由 `drizzle-kit generate --custom --name=categories_seed` 生成的空壳填充而来
-- （纯 DML、无 schema 变更 ⇒ 不产生 snapshot 漂移，`pnpm db:generate` 仍是「No schema changes」）。
-- ═════════════════════════════════════════════════════════════════════════════

INSERT INTO "public"."categories" ("id", "label", "sort_order") VALUES
  ('agent',    'Agent', 0),
  ('tool',     '工具',  1),
  ('theme',    '主题',  2),
  ('search',   '检索',  3),
  ('terminal', '终端',  4),
  ('other',    '其他',  5)
ON CONFLICT ("id") DO NOTHING;