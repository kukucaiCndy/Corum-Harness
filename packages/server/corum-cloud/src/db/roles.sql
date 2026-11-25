-- corum_app 角色与授权（data-model §6.5 第一腿 / F-12d）。
--
-- 由 `src/db/migrate.ts` 在**每次迁移之后**执行（`pnpm db:migrate`），因此本文件必须**幂等**：
-- 重跑只会把口令改成 .env.local 里当前的值、把授权重新收敛一遍。
--
-- 占位符 `{{CORUM_APP_PASSWORD}}` 由 migrate.ts 用 `DATABASE_APP_PASSWORD` 环境变量替换
-- （单引号已转义）。**本文件不含任何口令**，可以入库。
--
-- 三条判据（BE-2④）：
--   ① `\dp audit_logs` 显示 corum_app 只有 `arw` 中的 a(INSERT)/r(SELECT)，无 w(UPDATE)/d(DELETE)；
--   ② 以 corum_app 连接执行 `UPDATE audit_logs …` ⇒ `permission denied`；
--   ③ 以 owner 连接执行同一句 ⇒ 被 `audit_logs_append_only` 触发器拒绝（第二腿，见 0001_init.sql）。

-- ── 1. 建角色（已存在则只轮换口令）────────────────────────────────────────────
-- PG 16 允许在 DO 块内执行 CREATE ROLE（已实测），故一个语句即可幂等。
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