-- dev-only：清理测试/探针留下的**匿名化用户**行（不影响审计链）
-- ─────────────────────────────────────────────────────────────────────────────
-- 为什么需要这个脚本（2026-11-26，step-01 review 收口）
--
-- `audit_logs.actor_user_id` 是 `ON DELETE SET NULL`，而删 `users` 行会让 PG 去执行一条对
-- `audit_logs` 的 `UPDATE` —— 被 `audit_logs_append_only`（BEFORE UPDATE/DELETE/TRUNCATE，
-- 语句级 RAISE EXCEPTION）当场拦下。于是**任何 `DELETE FROM users` 都会失败**。
--
-- 这是**刻意的不变式，不是放行的 bug**：
--   · 生产语义里注销 = data-model §6.3 的**匿名化**（保留 users 行、清 PII、审计全留），
--     永删用户这件事根本不该发生（`plugins.owner_user_id` / `plugin_reviews.user_id` 是
--     `ON DELETE RESTRICT`，本来也拦着）；
--   · 所以**不为了让测试能删用户而改生产约束**，也不降审计表的两条腿（GRANT + 触发器）。
--
-- 那 dev 库里测试留下的一次性行怎么清？只清**同时满足**下面三条的：
--   ① `status='anonymized'` 且邮箱是匿名化终态形状（`deleted-*@invalid`）；
--   ② **没有任何审计行引用它**（`actor_user_id`）—— 这是硬条件，保证删行不会碰审计，
--      也因此不会被触发器拦（无被引用行 ⇒ PG 不会产生 SET NULL 的 UPDATE）；
--   ③ 没有插件 / 评论 / 版本审核等 RESTRICT 引用（否则删不动，也说明它不是一次性探针行）。
--
-- 用法（**dev 库专用**，owner 连接）：
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/server/corum-cloud/scripts/dev-cleanup-anonymized-users.sql
--   先只看不删：把最后的 DELETE 换成分号前的 SELECT（本文件默认先列出候选，再删除）。
--
-- ⚠️ 不要在生产库跑。生产里匿名化行是真实用户的历史，删了就是丢审计主语。

BEGIN;

-- ① 先看候选（dry-run：这一步永远安全）
SELECT u.id,
       u.email,
       u.status,
       u.updated_at
FROM users u
WHERE u.status = 'anonymized'
  AND u.email LIKE 'deleted-%@invalid'
  AND NOT EXISTS (SELECT 1 FROM audit_logs a WHERE a.actor_user_id = u.id)
  AND NOT EXISTS (SELECT 1 FROM plugins p WHERE p.owner_user_id = u.id)
  AND NOT EXISTS (SELECT 1 FROM plugin_reviews r WHERE r.user_id = u.id)
  AND NOT EXISTS (SELECT 1 FROM plugin_versions v WHERE v.reviewer_id = u.id)
ORDER BY u.updated_at;

-- ② 真删（与 ① 同一组条件；三处 NOT EXISTS 是「不损审计行」的保证）
DELETE FROM users u
WHERE u.status = 'anonymized'
  AND u.email LIKE 'deleted-%@invalid'
  AND NOT EXISTS (SELECT 1 FROM audit_logs a WHERE a.actor_user_id = u.id)
  AND NOT EXISTS (SELECT 1 FROM plugins p WHERE p.owner_user_id = u.id)
  AND NOT EXISTS (SELECT 1 FROM plugin_reviews r WHERE r.user_id = u.id)
  AND NOT EXISTS (SELECT 1 FROM plugin_versions v WHERE v.reviewer_id = u.id);

COMMIT;

-- 附：本脚本**故意不**清理 `audit_logs`（append-only 三腿之一），也不改任何 schema。