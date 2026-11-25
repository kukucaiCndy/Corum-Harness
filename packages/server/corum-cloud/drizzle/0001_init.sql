-- ═════════════════════════════════════════════════════════════════════════════
-- 0001_init —— corum-cloud 初始 schema（15 张表）
-- 由 `pnpm db:generate` 生成（drizzle-kit，schema 源 = src/db/schema.ts）。
--
-- 本文件顶部（扩展）与底部（触发器 / 表达式与部分索引）各有一段**手写**内容，
-- 均以 `>>> BEGIN hand-written` / `<<< END hand-written` 标记包裹：
-- drizzle-kit 不生成 `CREATE EXTENSION`、不生成触发器、也不生成表达式/部分索引。
-- ⚠ 改 schema 请改 src/db/schema.ts 后重新 generate（生成新迁移），**不要**改本文件的
--   生成段；底部手写段随首次迁移一次性生效，后续迁移如需同类对象请另起新迁移。
-- ═════════════════════════════════════════════════════════════════════════════

-- >>> BEGIN hand-written: extensions（citext = 大小写不敏感 email/插件名；pg_trgm = 模糊检索）
-- 两者在 PG13+ 均属 trusted extension，库 owner 可直接创建（无需超级用户）。
CREATE EXTENSION IF NOT EXISTS citext;--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
-- <<< END hand-written: extensions

CREATE TYPE "public"."device_code_status" AS ENUM('pending', 'approved', 'denied', 'expired', 'redeemed');--> statement-breakpoint
CREATE TYPE "public"."download_event_kind" AS ENUM('tarball', 'install');--> statement-breakpoint
CREATE TYPE "public"."identity_provider" AS ENUM('github', 'google');--> statement-breakpoint
CREATE TYPE "public"."plugin_review_status" AS ENUM('visible', 'hidden');--> statement-breakpoint
CREATE TYPE "public"."plugin_status" AS ENUM('active', 'yanked');--> statement-breakpoint
CREATE TYPE "public"."plugin_version_audit_status" AS ENUM('draft', 'submitted', 'reviewing', 'approved', 'rejected', 'yanked');--> statement-breakpoint
CREATE TYPE "public"."refresh_token_revoked_reason" AS ENUM('logout', 'rotated', 'reuse_detected', 'admin', 'password_reset');--> statement-breakpoint
CREATE TYPE "public"."user_role" AS ENUM('user', 'admin');--> statement-breakpoint
CREATE TYPE "public"."user_status" AS ENUM('active', 'deleted_pending', 'banned', 'anonymized');--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"actor_user_id" uuid,
	"action" text NOT NULL,
	"target_type" text,
	"target_id" text,
	"ip_hash" "bytea",
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "categories" (
	"id" text PRIMARY KEY NOT NULL,
	"label" text NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "device_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"device_code_hash" "bytea" NOT NULL,
	"user_code" text NOT NULL,
	"user_id" uuid,
	"client_id" text NOT NULL,
	"device_name" text,
	"platform" text,
	"status" "device_code_status" DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"interval_s" smallint DEFAULT 5 NOT NULL,
	"last_polled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "device_codes_interval_s_range" CHECK ("device_codes"."interval_s" BETWEEN 1 AND 60)
);
--> statement-breakpoint
CREATE TABLE "devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"platform" text NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "download_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"plugin_id" uuid NOT NULL,
	"version_id" uuid,
	"kind" "download_event_kind" NOT NULL,
	"install_id" text,
	"ip_hash" "bytea",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_verifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" "bytea" NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_states" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"state_hash" "bytea" NOT NULL,
	"provider" "identity_provider" NOT NULL,
	"next_path" text,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "password_resets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" "bytea" NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "plugin_reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"plugin_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"rating" smallint NOT NULL,
	"body" text,
	"status" "plugin_review_status" DEFAULT 'visible' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plugin_reviews_rating_range" CHECK ("plugin_reviews"."rating" BETWEEN 1 AND 5)
);
--> statement-breakpoint
CREATE TABLE "plugin_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"plugin_id" uuid NOT NULL,
	"version" text NOT NULL,
	"tarball_key" text NOT NULL,
	"tarball_sha256" text NOT NULL,
	"tarball_integrity" text NOT NULL,
	"tarball_shasum" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"manifest" jsonb NOT NULL,
	"readme_key" text,
	"icon_key" text,
	"dsh_engine_range" text,
	"gate_report" jsonb,
	"audit_status" "plugin_version_audit_status" DEFAULT 'draft' NOT NULL,
	"submitted_at" timestamp with time zone,
	"reviewed_at" timestamp with time zone,
	"reviewer_id" uuid,
	"reject_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plugin_versions_semver_core_only" CHECK ("plugin_versions"."version" ~ '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$')
);
--> statement-breakpoint
CREATE TABLE "plugins" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"name" "citext" NOT NULL,
	"display_name" text,
	"description" text,
	"category_id" text,
	"license" text,
	"homepage" text,
	"repository_url" text,
	"icon_key" text,
	"latest_approved_version" text,
	"status" "plugin_status" DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "refresh_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"token_hash" "bytea" NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"rotated_from_id" uuid,
	"revoked_at" timestamp with time zone,
	"grace_until" timestamp with time zone,
	"revoked_reason" "refresh_token_revoked_reason",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "refresh_tokens_grace_requires_rotation" CHECK ("refresh_tokens"."grace_until" IS NULL OR "refresh_tokens"."revoked_reason" = 'rotated')
);
--> statement-breakpoint
CREATE TABLE "user_identities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" "identity_provider" NOT NULL,
	"provider_user_id" text NOT NULL,
	"provider_email" "citext",
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" "citext" NOT NULL,
	"email_verified_at" timestamp with time zone,
	"password_hash" text,
	"display_name" text,
	"avatar_key" text,
	"bio" text,
	"locale" text,
	"role" "user_role" DEFAULT 'user' NOT NULL,
	"publisher_name" "citext",
	"status" "user_status" DEFAULT 'active' NOT NULL,
	"deletion_scheduled_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_anonymized_email_reset" CHECK ("users"."status" <> 'anonymized' OR "users"."email" LIKE 'deleted-%@invalid')
);
--> statement-breakpoint
CREATE TABLE "web_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_hash" "bytea" NOT NULL,
	"user_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_codes" ADD CONSTRAINT "device_codes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "download_events" ADD CONSTRAINT "download_events_plugin_id_plugins_id_fk" FOREIGN KEY ("plugin_id") REFERENCES "public"."plugins"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "download_events" ADD CONSTRAINT "download_events_version_id_plugin_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."plugin_versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_verifications" ADD CONSTRAINT "email_verifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "password_resets" ADD CONSTRAINT "password_resets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_reviews" ADD CONSTRAINT "plugin_reviews_plugin_id_plugins_id_fk" FOREIGN KEY ("plugin_id") REFERENCES "public"."plugins"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_reviews" ADD CONSTRAINT "plugin_reviews_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_versions" ADD CONSTRAINT "plugin_versions_plugin_id_plugins_id_fk" FOREIGN KEY ("plugin_id") REFERENCES "public"."plugins"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_versions" ADD CONSTRAINT "plugin_versions_reviewer_id_users_id_fk" FOREIGN KEY ("reviewer_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugins" ADD CONSTRAINT "plugins_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugins" ADD CONSTRAINT "plugins_category_id_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."categories"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_rotated_from_id_refresh_tokens_id_fk" FOREIGN KEY ("rotated_from_id") REFERENCES "public"."refresh_tokens"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_identities" ADD CONSTRAINT "user_identities_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "web_sessions" ADD CONSTRAINT "web_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_logs_action_created_at_idx" ON "audit_logs" USING btree ("action","created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_target_type_target_id_idx" ON "audit_logs" USING btree ("target_type","target_id");--> statement-breakpoint
CREATE INDEX "audit_logs_actor_user_id_idx" ON "audit_logs" USING btree ("actor_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "device_codes_device_code_hash_unique" ON "device_codes" USING btree ("device_code_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "device_codes_user_code_unique" ON "device_codes" USING btree ("user_code");--> statement-breakpoint
CREATE INDEX "device_codes_status_expires_at_idx" ON "device_codes" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "device_codes_user_id_idx" ON "device_codes" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "devices_user_id_idx" ON "devices" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "devices_revoked_at_idx" ON "devices" USING btree ("revoked_at");--> statement-breakpoint
CREATE INDEX "download_events_plugin_id_kind_created_at_idx" ON "download_events" USING btree ("plugin_id","kind","created_at");--> statement-breakpoint
CREATE INDEX "download_events_created_at_idx" ON "download_events" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "download_events_version_id_idx" ON "download_events" USING btree ("version_id");--> statement-breakpoint
CREATE UNIQUE INDEX "email_verifications_token_hash_unique" ON "email_verifications" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "email_verifications_user_id_idx" ON "email_verifications" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "oauth_states_state_hash_unique" ON "oauth_states" USING btree ("state_hash");--> statement-breakpoint
CREATE INDEX "oauth_states_expires_at_idx" ON "oauth_states" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "password_resets_token_hash_unique" ON "password_resets" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "password_resets_user_id_idx" ON "password_resets" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "plugin_reviews_plugin_id_user_id_unique" ON "plugin_reviews" USING btree ("plugin_id","user_id");--> statement-breakpoint
CREATE INDEX "plugin_reviews_user_id_idx" ON "plugin_reviews" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "plugin_versions_plugin_id_version_unique" ON "plugin_versions" USING btree ("plugin_id","version");--> statement-breakpoint
CREATE INDEX "plugin_versions_plugin_id_audit_status_idx" ON "plugin_versions" USING btree ("plugin_id","audit_status");--> statement-breakpoint
CREATE INDEX "plugin_versions_audit_status_submitted_at_idx" ON "plugin_versions" USING btree ("audit_status","submitted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "plugins_name_unique" ON "plugins" USING btree ("name");--> statement-breakpoint
CREATE INDEX "plugins_owner_user_id_idx" ON "plugins" USING btree ("owner_user_id");--> statement-breakpoint
CREATE INDEX "plugins_category_id_idx" ON "plugins" USING btree ("category_id");--> statement-breakpoint
CREATE INDEX "plugins_status_idx" ON "plugins" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "refresh_tokens_token_hash_unique" ON "refresh_tokens" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "refresh_tokens_user_id_idx" ON "refresh_tokens" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "refresh_tokens_device_id_idx" ON "refresh_tokens" USING btree ("device_id");--> statement-breakpoint
CREATE INDEX "refresh_tokens_expires_at_idx" ON "refresh_tokens" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "user_identities_provider_provider_user_id_unique" ON "user_identities" USING btree ("provider","provider_user_id");--> statement-breakpoint
CREATE INDEX "user_identities_user_id_idx" ON "user_identities" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_unique" ON "users" USING btree ("email");--> statement-breakpoint
CREATE UNIQUE INDEX "users_publisher_name_unique" ON "users" USING btree ("publisher_name");--> statement-breakpoint
CREATE INDEX "users_status_idx" ON "users" USING btree ("status");--> statement-breakpoint
CREATE INDEX "users_deletion_scheduled_at_idx" ON "users" USING btree ("deletion_scheduled_at");--> statement-breakpoint
CREATE UNIQUE INDEX "web_sessions_session_hash_unique" ON "web_sessions" USING btree ("session_hash");--> statement-breakpoint
CREATE INDEX "web_sessions_user_id_idx" ON "web_sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "web_sessions_expires_at_idx" ON "web_sessions" USING btree ("expires_at");

-- >>> BEGIN hand-written: §6.6 特殊索引 + §6.5 审计只增不改触发器
-- 以下四组对象 drizzle-kit 生成不出来（表达式索引 / 部分索引 / 触发器），故手写在迁移里。

-- ① §6.6 检索索引：`plugins(name)` 与 `plugins(description)` 的 pg_trgm GIN。
--    `name` 是 citext，trgm opclass 只接受 text ⇒ 必须用表达式 `name::text`；
--    直接写 `gin (name gin_trgm_ops)` 会报 operator class does not accept data type citext。
CREATE INDEX IF NOT EXISTS "plugins_name_trgm_idx"
  ON "plugins" USING gin (("name"::text) gin_trgm_ops);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "plugins_description_trgm_idx"
  ON "plugins" USING gin ("description" gin_trgm_ops);--> statement-breakpoint

-- ② §6.6 评分聚合：`plugin_reviews(plugin_id) WHERE status='visible'` 部分索引
--    （MK-12④ 的 EXPLAIN 判据就查它；average 只聚合 visible 行）。
CREATE INDEX IF NOT EXISTS "plugin_reviews_plugin_id_visible_idx"
  ON "plugin_reviews" ("plugin_id") WHERE "status" = 'visible';--> statement-breakpoint

-- ③ §6.5 第二腿：审计表只增不改 —— BEFORE UPDATE/DELETE/TRUNCATE 一律 RAISE。
--    语句级触发器（不是行级）：行级在 `UPDATE ... WHERE false` 时**不触发**，
--    等于给「零行改动」留了后门；语句级无论命中几行都炸。
--    对 owner / 超级用户同样生效（触发器不受 GRANT 影响），这正是要防的「迁移脚本手滑」。
CREATE OR REPLACE FUNCTION "public"."audit_logs_reject_mutation"()
  RETURNS trigger
  LANGUAGE plpgsql
  AS $fn$
BEGIN
  RAISE EXCEPTION 'audit_logs 只增不改（data-model §6.5 / F-12d）：拒绝 % 操作', TG_OP
    USING ERRCODE = '42501',
          HINT = '审计行永不修改或删除；如需纠正请追加一条新的审计事件。';
END;
$fn$;--> statement-breakpoint

DROP TRIGGER IF EXISTS "audit_logs_append_only" ON "public"."audit_logs";--> statement-breakpoint
CREATE TRIGGER "audit_logs_append_only"
  BEFORE UPDATE OR DELETE OR TRUNCATE ON "public"."audit_logs"
  FOR EACH STATEMENT EXECUTE FUNCTION "public"."audit_logs_reject_mutation"();--> statement-breakpoint
-- <<< END hand-written