-- corum_app 角色与授权（data-model §6.5 第一腿 / F-12d）。
--
-- 由 `src/db/migrate.ts` 在**每次迁移之后**执行（`pnpm db:migrate`），因此本文件必须**幂等**：
-- 重跑只会把口令改成 .env.local 里当前的值、把授权重新收敛一遍。
--
-- 口令占位符（`src/db/migrate.ts` 的 `APP_ROLE_PASSWORD_PLACEHOLDER`）由 migrate.ts 用
-- `DATABASE_APP_PASSWORD` 环境变量替换
-- （单引号已转义）。**本文件不含任何口令**，可以入库。
--
-- 三条判据（BE-2④）：
--   ① `\dp audit_logs` 显示 corum_app 只有 `arw` 中的 a(INSERT)/r(SELECT)，无 w(UPDATE)/d(DELETE)；
--   ② 以 corum_app 连接执行 `UPDATE audit_logs …` ⇒ `permission denied`；
--   ③ 以 owner 连接执行同一句 ⇒ 被 `audit_logs_append_only` 触发器拒绝（第二腿，见 0001_init.sql）。

-- ── 1. 建角色（已存在则只轮换口令）────────────────────────────────────────────
-- ⚠️ 本段（含口令占位符）是**唯一**会写 cluster 级 `pg_authid` 的部分。
--    `src/db/migrate.ts` 的 `renderRolesSql(password, { includeRoleDefinition: false })`
--    靠下面两行标记把它**整段删掉**，于是「grants-only」变体只做 per-database 授权、
--    绝不改 cluster 角色口令（测试基座建库时走的就是这一档，见 test/README §3）。
--    两行标记是机器读的，删/改会让 grants-only 渲染直接抛错（fail-loud，不静默降级）。
-- >>> BEGIN role-definition
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'corum_app') THEN
    ALTER ROLE corum_app WITH LOGIN PASSWORD '{{CORUM_APP_PASSWORD}}';
  ELSE
    CREATE ROLE corum_app WITH LOGIN PASSWORD '{{CORUM_APP_PASSWORD}}'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;
-- <<< END role-definition

-- ── 2. 库 / schema 级连接权 ──────────────────────────────────────────────────
DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO corum_app', current_database());
END
$$;

GRANT USAGE ON SCHEMA public TO corum_app;

-- ── 3. 业务表：既能读也能写（业务域需要 INSERT/UPDATE/DELETE）──────────────────
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO corum_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO corum_app;

-- 后续迁移新建的表/序列自动获得同样的授权（避免「新表忘了 GRANT」的静默故障）
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO corum_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO corum_app;

-- ── 4. 审计表：只增不改（先全撤，再只给 SELECT/INSERT —— 显式到不依赖默认授权）──
REVOKE ALL PRIVILEGES ON TABLE public.audit_logs FROM corum_app;
GRANT SELECT, INSERT ON TABLE public.audit_logs TO corum_app;
-- TRUNCATE 是 DELETE 的旁路，一并挡掉
REVOKE TRUNCATE ON TABLE public.audit_logs FROM corum_app;

-- ── 5. 兜底：任何角色都不许改审计（第二腿在触发器，这里再挡 schema 级 DDL 风险）──
-- 说明：表 owner（DATABASE_URL 的角色）天然拥有全部权限，无法用 GRANT 限制；
--       对 owner 的防线是 0001_init.sql 里的 BEFORE UPDATE/DELETE/TRUNCATE 触发器。
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.audit_logs FROM PUBLIC;