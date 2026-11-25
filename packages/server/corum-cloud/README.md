# @corum/corum-cloud

corum 官方云后端：**Fastify 5 + Drizzle ORM + PostgreSQL 16 + postgres.js**。
承载用户管理（注册/登录/会话/注销）、插件市场（上传/门禁/检索/下载）、审核后台、统计与 job 调度。
规划与判据的唯一事实源在 `docs/user-management/`（`steps/step-01-backend-foundation.md` 起）。

> 当前阶段：**Step 1 进行中**。本包已交付 BE-1（包骨架 + 配置 + 健康检查）与
> BE-2（Drizzle schema 15 表 + 迁移 + corum_app 角色 + dev compose + 三角色种子）。
> **尚未实现**：HTTP 公共层（BE-4）、路由与各业务域（Step 2+）、对象存储实现（BE-5）、
> job 调度（BE-7）、测试基座（VF-1）、CI job（BE-6）。

## 0. 硬边界（改任何东西前先读）

- **本包永不出现在 `packages/desktop/package.json` 的 dependencies 里**
  （`docs/user-management/reference/risks-redlines.md` X-1）。`scripts/pack*.mjs` 的闭包构建
  假定 `.app` 里没有 Fastify / pg；把 server 变成桌面依赖会直接打断打包路径。
- 桌面侧只能依赖 `@corum/corum-cloud-contract`（纯类型 + zod，零 Node 内置依赖，BE-3）。
- `packages/server/**` **不进** `scripts/verify-plugin-spec.mjs` 的扫描面
  （`PLUGIN_ROOT = join(ROOT,'packages','plugins')`）。`node scripts/verify-plugin-spec.mjs --strict`
  在新建本包后仍是 56 包 0 错 0 警 —— 若它变红，说明扫描面被改过，**立即停手**。
- `scripts/build-all.mjs` 只收 desktop / plugins / tooling / sdk 四组，本包不参与插件构建。

## 1. 本地栈（照抄可执行）

前置：Docker、Node ≥ 22.19（本机 26.4）、pnpm 11。

```bash
cd packages/server/corum-cloud
# 1) 秘密文件（见 §1.1；只需一次）
# 2) dev 栈三件套（PostgreSQL 16 / MinIO / Mailhog），全部只绑 127.0.0.1
docker-compose --env-file .env.local up -d
#    ⚠ 本机 docker 缺 compose 插件（`docker compose` 报 unknown command），
#      用独立可执行文件 `docker-compose`（Compose v5）。CI/Linux 上两者等价。
# 3) 建库 → 角色 → 种子 → 起服务
pnpm db:reset          # 空库重建：drop public+drizzle → 迁移 → corum_app 授权
pnpm seed              # 三角色：admin / publisher / consumer
pnpm dev               # tsx watch，监听 127.0.0.1:8787
curl -s localhost:8787/healthz   # {"ok":true,"version":"0.1.0",...}
```

端口（宿主，均绑 `127.0.0.1`）：PostgreSQL **5433**（本机 Homebrew Postgres 占 5432，**不碰**）、
MinIO **9000**（S3 API）/ **9001**（控制台）、Mailhog **1025**（SMTP）/ **8025**（UI + REST
`/api/v2/messages`）、服务 **8787**。

项目名 `corum-cloud-dev`、卷名同前缀；与 Step 0 的临时栈（`corum-um-step0`）**互不覆盖**。

### 1.1 `.env.local` 的键面与生成方式

`.env.local` 已被**根 `.gitignore` 忽略**，权限必须 `600`。键面（30 个）见 `.env.example`；
**不含任何 OAuth 键**（OAuth 属 P1-16）。值一律由安全随机源生成，**不写进任何文档/证据/日志**：

| 键 | 生成方式 |
|---|---|
| `POSTGRES_PASSWORD` / `DATABASE_APP_PASSWORD` / `MINIO_ROOT_PASSWORD` / `S3_SECRET_ACCESS_KEY` | `node -e "console.log(require('node:crypto').randomBytes(24).toString('base64url').slice(0,32))"` |
| `IP_HASH_SALT` | `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` |
| `JWT_PRIVATE_KEY` / `JWT_PUBLIC_KEY` | 见 §2（**必须 Ed25519**） |

> ⚠ 本机 `openssl` 是 **LibreSSL 3.3.6**（macOS 自带），**不支持** `genpkey -algorithm ED25519`。
> 生成密钥请用 Node（`node:crypto` 的 `generateKeyPairSync('ed25519')`）或 Homebrew 的 openssl@3，
> 不要照抄网上基于 OpenSSL 3 的命令。

## 2. JWT：EdDSA / Ed25519（定稿，Step 0 的临时 RS256 已放弃）

- 算法 **EdDSA（Ed25519）**，claims `{ iss, aud, sub, deviceId, role, iat, exp, jti }`，access TTL 900s
  （`JWT_ACCESS_TTL_SECONDS`）；`kid` = `JWT_KEY_ID`。依据 `reference/api.md` §5.2。
- **启动即硬校验**（`src/config.ts` 的 `assertEd25519KeyPair`）：私钥必须是 PKCS#8 Ed25519、
  公钥必须是 SPKI Ed25519，且两者必须成对。把 RSA 私钥塞进去会直接失败并指出键名：

  ```
  [corum-cloud] 启动失败：JWT_PRIVATE_KEY 的密钥类型是 rsa，必须是 ed25519（本线定稿 EdDSA；Step 0 的临时 RS256 已放弃）
  ```

- 生成（Node，无外部依赖；PEM 需**折成单行**再写进 `.env.local` 的双引号值）：

  ```bash
  node -e '
  const {generateKeyPairSync}=require("node:crypto");
  const {privateKey,publicKey}=generateKeyPairSync("ed25519");
  const one=(p)=>p.toString().trimEnd().split("\n").join("\\n");
  console.log("JWT_PRIVATE_KEY=\"" + one(privateKey.export({type:"pkcs8",format:"pem"})) + "\"");
  console.log("JWT_PUBLIC_KEY=\"" + one(publicKey.export({type:"spki",format:"pem"})) + "\"");'
  ```

### 2.1 轮换（**预告**：多钥 `kid` 选集随 Step 2 / SEC-7 落地）

当前只有**一对**密钥，`kid` 单值。轮换的完整形态（在 Step 2 的 `src/domains/auth/jwt.ts`
里做，本阶段**不要**提前实现）：

1. 生成新密钥对，`kid` 取新值（如 `local-2026q1`），**旧钥继续保留**在签验集合里；
2. 签发侧切到新钥（`JWT_KEY_ID` 改新值）⇒ 新 token 头里 `kid` 变新；
3. 验签侧按 token 头的 `kid` 选钥 ⇒ **旧 token 在 15min 内仍能验**（access 短命，这是免运维轮换的关键）；
4. 至少 15min（建议 24h）后下线旧钥；
5. 轮换会打断**长期**凭证吗？不会 —— refresh 是不透明串（DB 只存 SHA-256），与 JWT 密钥无关；
   WebSession cookie 同理。**唯一不可逆动作是把旧钥从集合里删掉**，删早了 = 所有未过期 access 失效。

## 3. 数据层

- **schema 事实源**：`src/db/schema.ts`（15 张表 / 9 个枚举 / 外键 / UNIQUE / CHECK / 普通索引）。
- **迁移**：`drizzle/0001_init.sql` 由 `pnpm db:generate` 产出（`drizzle-kit generate --name=init`）。
  文件**顶部**（`citext` / `pg_trgm` 扩展）与**底部**（`audit_logs` 只增不改触发器、§6.6 的
  trgm GIN 表达式索引与部分索引）各有一段手写内容，用 `>>> BEGIN hand-written` 标记包裹——
  drizzle-kit 生成不了这三类对象。**改 schema 请改 `schema.ts` 后重新 generate 出新迁移**，
  不要改生成段。
- **迁移台账**：`drizzle/meta/_journal.json`（tag = `0001_init`，文件名与 tag 一一对应）。
  ⚠ drizzle-kit 自己的编号从 `0000` 起，本仓按计划书统一成 `0001_init`：**已把文件名与 journal
  的 tag 一起改成 0001**。下次 `db:generate` 会产出 `0001_<random-name>.sql`（idx=1）——
  **不是冲突**（真正排序看 journal 的 idx），但如果要沿用计划书口径，请把新文件重命名为
  `0002_xxx.sql` 并同步改 journal 里的 `tag`。
- **两条连接串**（`src/db/client.ts`）：
  - `DATABASE_URL`（owner `corum`）：**只**用于迁移 / seed / 运维。
  - `DATABASE_URL_APP`（`corum_app`）：业务运行期用（`createAppDb()`）。
- **审计只增不改（DB 级三腿，F-12d）**：
  1. `corum_app` 对 `audit_logs` 只有 `SELECT, INSERT`（`src/db/roles.sql`，`\dp audit_logs` 显示 `corum_app=ar`）；
  2. `BEFORE UPDATE OR DELETE OR TRUNCATE` **语句级**触发器一律 `RAISE EXCEPTION`（对 owner / 超级用户同样生效；
     行级触发器在零行 `UPDATE ... WHERE false` 时不会触发，故必须语句级）；
  3. 服务内不留写点（Step 5 ADM-5③ 的 grep 断言，第三腿）。

### 3.1 迁移回滚

**没有 down 迁移**（drizzle-kit 不生成 down）。口径：

- **dev**：`pnpm db:reset`（drop `public` + `drizzle` schema 后重跑迁移与授权）。它是**破坏性**的，
  `NODE_ENV=production` 下被硬拒绝。
- **生产（前向修复）**：写一条新迁移把状态改回来（`pnpm db:generate` 出新文件 → review → `db:migrate`）。
  这是默认路径 —— 已上线的迁移**永不编辑**（编辑不会重跑，只会让 ledger 与实际结构不一致）。
- **生产（必须回退时）**：① 停服；② `pg_dump` 现库留证；③ 从备份恢复（OPS-1 的每日 dump）；
  ④ 手动删掉 `drizzle."__drizzle_migrations"` 里对应行，让下次 migrate 重新尝试。
  **不做**「逆向 SQL 脚本」——审计表不可改，任何回退都不得触碰审计历史。
- **回滚前必须确认**：本次迁移是否只加表/加列（可前向修复）还是有数据改写（必须走备份恢复）。

## 4. 脚本与依赖（后续 worker 不要改 `package.json`）

| 脚本 | 作用 |
|---|---|
| `dev` | `tsx watch src/index.ts`（8787） |
| `build` / `typecheck` | `tsc -p tsconfig.json`（产物 `dist/`）/ 加 `--noEmit` |
| `db:generate` | `drizzle-kit generate`（schema → SQL，**不连库**；CI 的漂移守卫用） |
| `db:migrate` | `tsx src/db/migrate.ts`：迁移 + `roles.sql`（幂等，可反复跑） |
| `db:reset` | `tsx src/db/reset.ts`：dev 空库重建 |
| `seed` | `tsx scripts/seed.ts`：三角色种子（`--roles=admin` 只造 admin；`--email` / `--password` / `--help`） |
| `job:run` | `tsx src/jobs/cli.ts` —— **本阶段是桩**（exit 2），BE-7 接管 |
| `test` | `vitest run --passWithNoTests`（`--passWithNoTests` 只为让本阶段绿；VF-1 加用例后可去掉） |
| `coverage` | `vitest run --coverage --passWithNoTests`（覆盖率阈值门在 Step 10 收） |

依赖一次配齐（含后续模块要用的）：`fastify@5` / `dotenv` / `zod`（根 override 钉 4.4.3）/ `drizzle-orm` /
`postgres` / `argon2` / `@aws-sdk/client-s3`；dev：`drizzle-kit` / `tsx` / `typescript@6` / `@types/node` /
`vitest` + `@vitest/coverage-v8`。**`jose` 留给 Step 2**（AUTH-3 才需要签发/验签）。

> `argon2` 的 install 脚本被 pnpm 的 build 白名单拦下（`ERR_PNPM_IGNORED_BUILDS`），**不影响加载**：
> 该包用 N-API prebuild（`prebuilds/<platform>/`，ABI 无关），本机 `argon2id` 已实测可用。
> 若目标平台没有 prebuild（如 musl/小众架构），需在根 `pnpm-workspace.yaml` 的 `allowBuilds` 放行。

## 5. 接线点（并行 worker 请看这张表）

| 文件 | 归属 | 现在是什么状态 |
|---|---|---|
| `src/index.ts` | **jobs worker（BE-7）** | 已做：配置 → buildApp → listen → 优雅关闭。`// 扩展点` 处启动/停止 job 调度 |
| `src/app.ts` | **HTTP worker（BE-4 + 各域）** | 已做：Fastify 装配 + `GET /healthz` + 日志脱敏名单。`// 扩展点` 处注册公共层与各域路由 |
| `src/config.ts` | 共享 | 唯一的 `process.env` 读点；新增键加在这里 + `.env.example` |
| `src/db/client.ts` | 共享（jobs/test 复用） | `createDb` / `createOwnerDb` / `createAppDb` / `redactDatabaseUrl` |
| `src/db/schema.ts` | 共享 | 15 表 schema；**只增不删**，改后 `db:generate` |
| `src/db/migrate.ts` / `reset.ts` | 共享 | `runMigrations()` 可被测试与 CI 直接调用 |
| `src/db/seed.ts` | 共享 | `seedUsers()` / `hashPassword()`（**AUTH-1 必须复用，别抄第二份 argon2 参数**） |
| `scripts/seed.ts` | 共享 | CLI 外壳 |
| `src/jobs/**` | **BE-7 独占** | 只有 `cli.ts` 桩 |
| `src/http/**`、`src/domains/**`、`src/storage/**`、`src/gate/**`、`src/web/**`、`admin/**` | 各自 worker | 尚不存在 |
| `vitest.config.ts`、`test/` | **VF-1 独占** | 尚不存在（`test` 脚本已可用） |

`GET /healthz` 响应：`{ ok: true, version, service, uptimeSeconds }`（`version` 读 `package.json`）。
`/readyz`（带 DB ping）属 OPS-1，不要在 BE-4 里抢。

## 6. 已知偏差 / 未解决项

1. **迁移文件名 `0001_init` 是重命名结果**（drizzle-kit 原生从 `0000` 起），journal 的 tag 已同步；
   后续 generate 的编号会重复前缀，按 §3 的口径重命名。
2. **本机没有 `docker compose` 插件**，用 `docker-compose`（v5）可执行文件；命令与 compose v2 等价。
3. **Step 0 的临时 dev 栈已停**（`docker-compose down`，**不带 `-v`**）：旧卷 `corum-um-step0-pgdata`
   / `corum-um-step0-minio` **仍保留**未删，未触碰其他容器。
4. `job:run` 是**桩**（exit 2），`test` 带 `--passWithNoTests` —— 都随 BE-7 / VF-1 去掉。
5. 邮件：P0 **不接真实服务商**（E-8a），`mailer` 实现与 Mailhog 驱动属 AUTH-2。
6. `minio/minio:latest` 与 `mailhog/mailhog:v1.0.1` 在 arm64 上走 amd64 模拟（`latest` 未钉 tag）——
   生产 compose（Step 9 OPS-1）必须钉 tag。