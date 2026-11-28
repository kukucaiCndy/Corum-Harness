# @corum/corum-cloud

corum 官方云后端：**Fastify 5 + Drizzle ORM + PostgreSQL 16 + postgres.js**。
承载用户管理（注册/登录/会话/注销）、插件市场（上传/门禁/检索/下载）、审核后台、统计与 job 调度。
规划与判据的唯一事实源在 `docs/user-management/`（`steps/step-01-backend-foundation.md` 起）。

> 当前阶段：**Step 1 进行中**（BE-1..BE-7 + VF-1 已实现，**待独立终验**）。
> 已交付：包骨架/配置/健康检查（BE-1）、Drizzle schema 15 表 + 迁移 + `corum_app` 角色 + dev compose
> + 三角色种子（BE-2）、contract 包（BE-3）、HTTP 公共层（BE-4）、对象存储双驱动（BE-5）、
> **CI 隔离测试门禁（BE-6，`.github/workflows/pr-gate.yml` 的 `server-tests` job）**、
> job 调度（BE-7）、测试基座与零 skip 判据（VF-1）。
> **尚未实现**：路由与各业务域（Step 2+）。
> **未验**：`server-tests` job **从未在 GitHub 远端跑过**（本轮只做本地实测 + YAML 结构校验），
> 首跑观察点见 `docs/user-management/server/EVIDENCE/step1-test-ci.md` §4。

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

### 2.1 轮换（SEC-7② / SEC-7④，**已实现**）

**已落地的形态**：签发只认当前一对钥（`JWT_KEY_ID` + `JWT_PRIVATE_KEY` + `JWT_PUBLIC_KEY`），
验签按 token 头里的 `kid` 在「**当前公钥** ∪ `JWT_VERIFY_KEYS` 里的**旧公钥**」中选钥
（`src/domains/auth/jwt.ts`）。于是轮换期**新旧 token 都有效**；`kid` 不在集合里 / 头里没有
`kid` ⇒ `token_invalid`（不回落"用当前钥再试一次"——那会让密钥退役变成静默失效）。

| env | 作用 | 轮换时怎么变 |
|---|---|---|
| `JWT_KEY_ID` | 当前签名钥的 `kid` | 改成新值（如 `local-2027q1`） |
| `JWT_PRIVATE_KEY` / `JWT_PUBLIC_KEY` | 当前签名/验签钥（Ed25519） | 换成新密钥对 |
| `JWT_VERIFY_KEYS` | **仅验签**的旧公钥集合（JSON 对象 `{"<旧 kid>":"<base64 SPKI DER 或 PEM>"}`） | 追加旧 `kid`；收口时删掉 |

步骤（脚本把 ①③④ 做掉，②⑤ 由人决定时机）：

```bash
cd packages/server/corum-cloud

# ① 看现状（不生成任何东西）：现在谁的 kid 在签、哪些旧 kid 还认
node scripts/rotate-jwt-key.mjs --dry-run

# ②③④ 生成新钥 + 把旧公钥搬进 JWT_VERIFY_KEYS（输出到 600 权限文件，stdout 只留摘要）
node scripts/rotate-jwt-key.mjs --key-id local-2027q1 --out rotate.env
#   → 合并进 .env.local（或 secret 管理器）后重启服务
#   → 此时：旧 access（旧 kid）仍 200；新登录签出的是新 kid

# ⑤ 至少一个 access TTL（JWT_ACCESS_TTL_SECONDS，缺省 900s）——建议 24h——之后收口：
#      从 JWT_VERIFY_KEYS 里删掉旧 kid 那一条，重启。
node scripts/rotate-jwt-key.mjs --key-id local-2027q2 --dry-run   # 确认集合里只剩该删的那个
```

五条要记住的事实：

1. **旧私钥不需要进运行期配置**。旧 token 只需要旧**公钥**来验；旧私钥留运维备份即可
   （泄了也只能伪造"旧 kid"的 token，而删掉旧 kid 立刻全部失效）。
2. **不做"验签时用当前钥再试一次"**：那会让『旧钥已退役』与『旧 token 还活着』同时为真，
   轮换的收口点消失。
3. **`kid` 唯一性在启动期强制**（`src/config.ts` 的 `parseJwtVerifyKeys`）：旧 kid 与当前
   `JWT_KEY_ID` 重名、或条目重复 ⇒ 启动失败（同一个 kid 两个公钥会让验签结果取决于查表顺序）。
4. **轮换不会打断长期凭证**：refresh 是不透明串（库里只有 SHA-256），WebSession cookie 同理，
   两者与 JWT 密钥无关。**唯一不可逆动作是把旧钥从集合里删掉**，删早了 = 所有未过期 access 失效。
5. 用例（`test/auth/jwt-rotation.spec.ts`，17 条）：轮换期旧 kid 仍验签通过、新 kid 也通过、
   未知 kid 拒、无 kid 拒、`alg: HS256` / `alg: none` 不被绕过、过期仍是 `expired`、
   收口后旧 token 立即失效、脚本端到端（含"更老的 kid 原样保留"）。

### 2.2 传输与浏览器面安全头（SEC-3，**已实现**）

实现：`src/http/security-headers.ts`，在 `src/app.ts` 里装**根实例**（早于所有路由），
所以 `/api/v1/**`、`/admin/**`、网页面、`/avatars/**`、registry 全部继承同一份钩子。

| 头 | 何时下发 | 说明 |
|---|---|---|
| `Location` + **308** | 请求带 `x-forwarded-proto: http`（或 `ws`） | 跳 `https://<Host><原 path?query>`；**没有该头 ⇒ 不跳** |
| `Strict-Transport-Security` | 请求在 https 上（`x-forwarded-proto: https`，或 TLS 直连） | `max-age=31536000`（`HSTS_MAX_AGE_SECONDS` 可调；`HSTS_INCLUDE_SUBDOMAINS` 默认关） |
| `Content-Security-Policy` | **所有 `text/html` 响应**（页面 + HTML 错误页） | `default-src 'self'` 起头；`script-src 'self'`（**没有** `unsafe-inline`）；`style-src 'self' 'unsafe-inline'`（D-1 无构建链，样式内联在 `<style>`） |
| `X-Content-Type-Options` / `Referrer-Policy` | 所有响应 | `nosniff` / `no-referrer` |
| `Access-Control-Allow-Origin` | **默认一枚都不发** | 白名单见 `CORS_ALLOWED_ORIGINS`（逗号分隔，**禁 `*`**，解析期就炸）；桌面出网在 host 进程，不需要浏览器 CORS |

**反代口径（OPS-1 的 nginx，TLS 终止在最外层）**——这是判据的一部分，配错就是静默缺口：

```nginx
location / {
  proxy_pass http://corum_cloud;              # 内网 http
  proxy_set_header Host $host;                # 必须是**对外** authority（拼 308 的 Location 用它）
  proxy_set_header X-Forwarded-Proto $scheme; # 覆盖（不是追加）：http 请求才会被判成 http
  proxy_set_header X-Forwarded-For $remote_addr;
}
```

- **为什么读 `x-forwarded-proto` 不违反 `trustProxy: false`**：那个开关管的是 `request.ip`
  的来源（XFF 可伪造 ⇒ 伪造限流维度）。本安全头只用"协议"这一个信息做跳转/下发决策，
  不参与身份、限流、审计的任何判定。`request.ip` 仍是 TCP 对端地址，`SEC-1` 的口径不变。
- **必须覆盖而不是追加**：追加会把头写成 `https, http`，服务端取**左值**（最靠近客户端），
  于是"https 请求被判成 http"→ 死循环。覆盖后只有一个值，左右都一样。
- **健康检查**：`/healthz` 同样服从 308。编排器的探活要**内网直连**容器（不经过 nginx），
  或带上 `x-forwarded-proto: https`。
- **https 由反代强制**（想关掉服务端那 308）：`SECURITY_ENFORCE_HTTPS=false`。这时
  "http → https"这一半必须真的由 nginx 的 `return 308 https://$host$request_uri;` 承担。

取证（dev 服务 + 模拟反代头，真域名复验归 Step 9/11）：

```bash
# 308：模拟"反代说客户端走的是 http"
curl -sI -H 'x-forwarded-proto: http' -H 'Host: localhost:8787' http://127.0.0.1:8787/login | head -3
#   HTTP/1.1 308 Permanent Redirect / location: https://localhost:8787/login

# HSTS + CSP：模拟"反代说客户端走的是 https"
curl -sI -H 'x-forwarded-proto: https' http://127.0.0.1:8787/login \
  | grep -Ei 'strict-transport-security|content-security-policy|x-content-type-options'
```

用例：`test/security-headers.spec.ts`（32 条：308/取左值/端口处理/Host 注入面/HSTS 开关/
CORS 白名单与禁 `*`/CSP 逐页断言/**页面原文零 `<script>`、零内联事件、零外域资源**）。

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
| `seed` | `tsx scripts/seed.ts`：三角色种子（`--roles=admin` 只造 admin；`--email` / `--help`；**口令走 env：`SEED_PASSWORD` / `SEED_ADMIN_PASSWORD`**，见 §4.1） |
| `job:run` | `tsx src/jobs/cli.ts`：`--list` / `<job> --dry-run` / `<job>`（BE-7 已交付） |
| `test` | `vitest run`（`test/**/*.spec.ts`；**不带 `--passWithNoTests`** —— 命中 0 个用例说明 include 面被改坏，必须红） |
| `posttest` | `tsx scripts/test-sweep.ts --posttest`（`test` 之后自动跑：收敛孤儿测试库，best-effort、失败只 warn） |
| `test:sweep` | `tsx scripts/test-sweep.ts`：**手动/CI 显式**收敛孤儿测试库（strict，拿不到 `DATABASE_URL` 等前置条件即 exit 1；`--dry-run` 只列不删；`KEEP_TEST_DATABASES=1` 整步跳过） |
| `coverage` | `vitest run --coverage`（只统计 `src/domains/**`；**不设阈值**，阈值门在 Step 10 收） |

依赖一次配齐（含后续模块要用的）：`fastify@5` / `dotenv` / `zod`（根 override 钉 4.4.3）/ `drizzle-orm` /
`postgres` / `argon2` / `@aws-sdk/client-s3`；dev：`drizzle-kit` / `tsx` / `typescript@6` / `@types/node` /
`vitest` + `@vitest/coverage-v8`。**`jose` 留给 Step 2**（AUTH-3 才需要签发/验签）。

> **`argon2` 的构建脚本已在根 `pnpm-workspace.yaml` 的 `allowBuilds` 显式批准**
> （`argon2: true`，2026-11-26 起）。理由：它有 N-API prebuild，但**三个平台都有对应预编译产物
> 没有保证**（linux 的 glibc/musl 档、win32 的新版本档都出现过缺档）；缺 prebuild 时它只能走
> 包自带的 node-gyp 回退 —— 不批准就是「本机装得动、CI/另一平台装上但运行即崩」的静默分叉。
> 批准范围**只有 argon2 一个包**，不是「允许插件脚本」的通用开关（同期删掉了 lockfile 里
> 不存在的 `fs-ext` 条目）。

### 4.1 种子口令注入（**用 env，不用命令行**）

```bash
SEED_PASSWORD='<强口令>' pnpm seed                    # 三个账号同一口令
SEED_ADMIN_PASSWORD='<强口令>' pnpm seed --roles=admin # 只给 admin
pnpm seed                                            # 未注入 ⇒ 新用户随机口令（只回显一次）
```

- 优先级：`SEED_PASSWORD` > `--password` > `SEED_ADMIN_PASSWORD`（仅 admin）> 现场随机。
  **env 优先于命令行**：`--password=…` 会进 shell 历史，也会出现在 `ps` 的进程列表里。
- **重跑不会轮换口令**：未注入密码而账号已存在 ⇒ 保留库里已有 `password_hash`
  （输出记 `保留库中已有口令(未注入，不轮换)`），**只有显式注入才更新哈希**。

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
| `src/jobs/**` | **BE-7 独占** | 已交付：注册表 / advisory lock / 循环器 / CLI |
| `src/http/**` | **BE-4 独占** | 已交付：统一信封 + 校验 + 请求上下文 + 日志脱敏 |
| `src/storage/**` | **BE-5 独占** | 已交付：local + S3 双驱动、键规则、Range 归一 |
| `src/domains/**`、`src/gate/**`、`src/web/**`、`admin/**` | 各自 worker | Step 2+ |
| `vitest.config.ts`、`test/` | **VF-1 独占**（`http.spec.ts` / `jobs.spec.ts` / `storage.spec.ts` 已就位） | 已有基座与域用例 |

`GET /healthz` 响应：`{ ok: true, version, service, uptimeSeconds }`（`version` 读 `package.json`）。
`/readyz`（带 DB ping）属 OPS-1，不要在 BE-4 里抢。

## 6. 已知偏差 / 未解决项

1. **迁移文件名 `0001_init` 是重命名结果**（drizzle-kit 原生从 `0000` 起），journal 的 tag 已同步；
   后续 generate 的编号会重复前缀，按 §3 的口径重命名。
2. **本机没有 `docker compose` 插件**，用 `docker-compose`（v5）可执行文件；命令与 compose v2 等价。
3. **Step 0 的临时 dev 栈已停**（`docker-compose down`，**不带 `-v`**）：旧卷 `corum-um-step0-pgdata`
   / `corum-um-step0-minio` **仍保留**未删，未触碰其他容器。
4. ~~`job:run` 是桩、`test` 带 `--passWithNoTests`~~ —— **已收口**：BE-7 交付了真实 CLI，
   `test` 去掉了 `--passWithNoTests`（命中 0 用例必须红，见 §4 脚本表）。
5. **审计 FK 会阻止物理删除用户**（刻意的不变式，不是缺陷）：`audit_logs.actor_user_id` 是
   `ON DELETE SET NULL`，而删用户会触发一条对 `audit_logs` 的 `UPDATE` ⇒ 被
   `audit_logs_append_only` 触发器拦下。注销走 **data-model §6.3 的匿名化**（保留行、清 PII、
   审计全留），**不删行**。dev 库里测试/探针留下的匿名化用户用
   `scripts/dev-cleanup-anonymized-users.sql` 清理（只删「没有任何审计行引用」的那些）。
6. **下载端的 Content-Type 按 key 扩展名推导**：`local` 驱动的 `head().contentType` 恒为
   `null`（不落 sidecar，MK-2 的 `ls` 行数判据），所以 Step 4 的下载端点必须**按对象键的
   扩展名**决定响应 `Content-Type`，不能依赖驱动回读。s3 驱动虽保留 `ContentType`，
   但两驱动必须用同一套推导规则（否则换驱动那天响应头会变）。
7. 邮件：P0 **不接真实服务商**（E-8a），`mailer` 实现与 Mailhog 驱动属 AUTH-2。
8. `minio/minio:latest` 与 `mailhog/mailhog:v1.0.1` 在 arm64 上走 amd64 模拟（`latest` 未钉 tag）——
   生产 compose（Step 9 OPS-1）必须钉 tag。

## 7. CI（BE-6 **已落地**：`pr-gate.yml` 的 `server-tests` job）

本包的用例会**在 CI 上真连 PostgreSQL 与 MinIO**（不是 mock、不是 skip），所以它们不能待在
没有 service 的 job 里。落地形状：

| 位置 | 口径（**实况**，2026-11-27） |
|---|---|
| `gate` / `platform-tests` 的 Unit tests | `pnpm -r --filter './packages/**' --filter '!./packages/server/**' --if-present run test` —— 排除 server 是**执行环境归属**（那两个 job 没有 PG/MinIO），判据一点没少，规则搬到下面的 job。**Typecheck 仍全仓（含 server）**：类型检查不需要服务。 |
| `server-tests`（ubuntu-latest，30min） | services：`postgres:16-alpine`（`5433:5432`，`pg_isready` 健康检查）+ `minio/minio:latest`（`9000`，`/minio/health/live`）；**镜像与健康检查命令都与本包 `docker-compose.yml` 一致**，否则会「CI 绿/本地红」。 |
| 环境变量 | `DATABASE_URL` / `DATABASE_APP_PASSWORD` / `S3_ENDPOINT` / `S3_REGION` / `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` / `S3_BUCKET` / `JWT_KEY_ID` / `JWT_ISSUER` / `JWT_AUDIENCE` 用 **CI 短命固定占位**（不是生产秘密、不落产物、job 结束即消失）；`JWT_PRIVATE_KEY` / `JWT_PUBLIC_KEY`（Ed25519，PKCS#8+SPKI）与 `IP_HASH_SALT` 由 `node:crypto` **现场生成**写进 `GITHUB_ENV`（heredoc 多行形态——把 PEM 压成 `\n` 字面量会让 `assertEd25519KeyPair` 报「不是合法 PEM 私钥」）。 |
| 步骤顺序 | install `--frozen-lockfile` → 生成密钥 → 等 MinIO 健康 → `pnpm --filter @corum/corum-cloud-contract run build` → `corum-cloud typecheck`（**含 `test/**`**）→ `db:migrate`（`corum_ci` + `corum_app` 角色）→ `db:generate` 漂移守卫 → `test` → JSON reporter + 零 skip 断言 → server 面依赖审计 |
| 为什么先建 contract | corum-cloud 的 `@corum/corum-cloud-contract` 解析到该包 exports 的 `lib/`（`tsc -b` 产物），源码里没有；全新 runner 不先建它会报一整片 `Cannot find module`。它**不在** `build-all.mjs` 的构建图里（server 刻意不参与插件构建）。 |
| 迁移漂移守卫 | `pnpm db:generate` 之后 `git status --porcelain -- packages/server/corum-cloud/drizzle` **非空即红**（只看「有没有改动」，不看文件名：drizzle-kit 的编号/随机名不可预测） |
| **零 skip 判据** | 先 `pnpm --filter @corum/corum-cloud test`（人看输出 + posttest 收敛孤儿库），再 `pnpm --filter @corum/corum-cloud exec vitest run --reporter=json --outputFile=<tmp>` + `node packages/server/corum-cloud/scripts/check-vitest-report.mjs <tmp>` **硬断言** `numTotalTests>0 ∧ numFailedTests=0 ∧ numPendingTests=0 ∧ numTodoTests=0`。理由：`vitest run` 的退出码只看用例成败，**「一个用例都没跑」也是 0**；第二遍用 `exec`（不触发 posttest，避免善后动作插进并发）。 |
| posttest 与并发 | `test` 之后的 `tsx scripts/test-sweep.ts --posttest` 是**善后**步骤：vitest 已退出、没有并发 worker，且 `sweepOrphanTestDatabases()` **只删「主人 pid 已死 **且** 库上无活连接」的库**（pid 会被系统复用；`pg_stat_activity` 上有该库的会话一律保留，见 `test/helpers/db.ts` 的 `hasActiveConnections`）⇒ 不会误删别的 worker 的库。它失败只 warn（不改已经绿的测试）。 |
| 孤儿库清理 | CI 里显式用 `pnpm --filter @corum/corum-cloud test:sweep`（strict：前置条件缺失即 exit 1）；本地排查现场用 `--dry-run` 先看会删什么，`KEEP_TEST_DATABASES=1` 保留现场。 |
| 依赖审计（server 面） | `scripts/audit-server-deps.mjs`：吃 `pnpm audit --audit-level=high --json` 的 JSON（文件或 stdin），按 `packages__server` 前缀筛依赖链，**有 high/critical 即 exit 1**；没有则打印全仓基线并 exit 0。⚠️ **不能**用 `\|\| true` 吞非零：网络不通 / registry 无 audit endpoint 时 pnpm 同样非零但不代表没漏洞 ⇒ 脚本对空输入 / 非 JSON / `{"error":…}` / 缺 `advisories` **exit 2（判据失效，必红）**。本机默认 registry 是 npmmirror，它**没有** audit endpoint（实测 `ERR_PNPM_AUDIT_ENDPOINT_NOT_EXISTS`）⇒ 命令显式带 `--registry=https://registry.npmjs.org`。 |
| 仓级守卫（不在本 job） | `node scripts/run-script-tests.mjs` 由 gate/platform-tests 三个平台各跑一遍（含 `scripts/lib/server-isolation.spec.mjs` 的硬隔离判据与 `scripts/lib/audit-server-deps.spec.mjs` 的审计判据回归网）。 |
| 未验声明 | 本 job **没有在 GitHub 远端跑过**（2026-11-27 本轮只做本地逐命令实测 + YAML 结构校验）。首跑真正的未知项是 service 容器就绪时序与 `minio/minio:latest` 的 tag 漂移，观察点与处置写在 `docs/user-management/server/EVIDENCE/step1-test-ci.md` §4。 |

本地等价复跑（与 CI 同一串命令，除 service 用本机 dev 栈）：

```bash
pnpm install --frozen-lockfile
pnpm --filter @corum/corum-cloud-contract run build
pnpm --filter @corum/corum-cloud run typecheck
pnpm --filter @corum/corum-cloud run db:migrate
pnpm --filter @corum/corum-cloud run db:generate && git status --porcelain -- packages/server/corum-cloud/drizzle
pnpm --filter @corum/corum-cloud test
pnpm --filter @corum/corum-cloud exec vitest run --reporter=json --outputFile=/tmp/r.json
node packages/server/corum-cloud/scripts/check-vitest-report.mjs /tmp/r.json
node scripts/run-script-tests.mjs
node scripts/audit-server-deps.mjs <(pnpm audit --audit-level=high --json --registry=https://registry.npmjs.org || true)
```

> ⚠️ 上面最后一行里的 `|| true` **只在本地交互式复跑**用来避免 `process substitution` 中途失败时
> 报错；CI 的写法是 `set +e` 取退出码再交给脚本判定 —— **不是**吞掉失败（见 §7 表最后两行）。

## 8. 部署说明（TLS / `Secure` / 限流后端 / 网页会话边界）

### 8.1 非 localhost 部署**必须** TLS —— `Secure` 没有开关

- 两枚 cookie 的属性**写死在代码里**：`corum_session`（`src/http/web-session.ts` 的
  `buildSessionCookie`）与 `corum_csrf`（`src/http/csrf.ts` 的 `buildCsrfCookie`）都是
  `Secure; SameSite=Lax; Path=/`，**不存在** `COOKIE_SECURE=false` 这类开关。裁决理由：
  为一个「测试方便」开的关子，失效方式是**静默**的（cookie 明文过网），且必然在某次上线时
  被留在关掉的位置。
- 后果：用 `http://<主机名或 IP>`（**非** localhost）访问网页面时，浏览器**不保存** cookie，
  症状是「`POST /login` 303 到 `/account`，下一次 GET 又被打回登录页」，而服务端日志
  一切正常（没有 4xx/5xx）。这正是本条必须写进部署清单的原因。
- dev 之所以能在 `http` 下联调：`127.0.0.1` / `localhost` 是浏览器的「可信来源」例外
  （对 `Secure` cookie 放行），**不是**我们把 `Secure` 关掉了。换成局域网 IP 立刻就红。
- 上线形态：外层 nginx（或等价）终止 TLS，对外只开 **443**（80 仅 301）；应用进程仍可只监听
  `127.0.0.1:8787`。

### 8.2 挂了反代就要同时改 `trustProxy`

`src/app.ts` 现在是 `trustProxy: false`（dev 直连：否则任何客户端都能伪造 `X-Forwarded-For`
绕过按 IP 的限流桶）。一旦前面有反代，必须同时改成 `true` 并配受信代理范围 —— 否则
`request.ip` 恒为反代地址，「同一 IP」这一维退化成「全网共用一个桶」（锁还在，但锁错了人）。
没有反代时**不要**打开它。

### 8.3 限流后端 = **进程内内存**（P0 单实例；多实例换 Redis 属 **P1-13**）

F-12f 要求「权衡必须写进文档，不许只藏在代码注释里」，所以在这里明写：

- 计数活在**本进程的 `Map`** 里（`src/http/rate-limit.ts`）：单实例部署下语义正确；
- **多实例 / 滚动发布时每个实例各算一份** ⇒ 实际配额变成 `N × 阈值`，且实例重启即清零；
- P0 的拓扑是单机 compose + 单个 server 进程，因此这是**明确接受**的权衡，不是遗漏；
- 多实例化时**必须**换成 Redis（或任意共享计数后端），已登记为 **P1-13**。替换边界只有
  `RateLimiter` 这一层：桶名 / 阈值 / 双维（IP + 账户）语义与端点声明都不用动。

### 8.4 网页会话与桌面凭据不混用（部署时别把两者接在一起）

- 网页登录（`POST /login`）复用 API 面的 `login()`，但**只**下发 `corum_session`
  （WebSession cookie）。`login()` 顺带创建的设备行与 refresh 在网页会话建立后**立刻**
  被吊销（`revoked_reason='logout'` + `devices.revoked_at`，见 `src/web/routes.ts` 的
  `discardWebLoginDeviceCredentials()`）⇒ 桌面端 `GET /auth/sessions` 看不到网页登录，
  库里也不留一条「没人持有却仍有效」的 refresh。
- 网页登出（`POST /logout`）清**两枚** cookie（`corum_session` + `corum_csrf`）：会话没了
  却把上一段会话的 CSRF 令牌留在浏览器里，等于给旧页面留一个还能提交的窗口。
- 三层凭证不互替（`docs/user-management/reference/architecture.md` §4.2）：网页面只认
  WebSession，`/api/v1/**` 只认 Bearer。部署时不要把同一份凭据同时喂给两个面。

## 9. 统计（MK-8 / MK-10）：口径与两条**已接受**的权衡

事实源：`docs/user-management/steps/step-04-market-core.md` MK-8 / MK-10、`reference/api.md`
§5.4 M-j + §5.6 S-a/S-b、`reference/data-model.md` §6.1/§6.6。代码：`src/domains/stats/**`、
`src/http/registry.ts`（tarball 落事件）、`src/jobs/stats-*.ts`、`src/domains/market/routes.ts`
（M-j + S-a 的 wire 层）。

### 9.1 数字的口径（先看这张表，再看代码）

| 数字 | 数什么 | 落在哪 |
|---|---|---|
| `downloads`（S-a） | 窗口内 `download_events.kind='tarball'` 的行数 | `domains/stats/query.ts` |
| `installs`（S-a） | 窗口内 `download_events.kind='install'` 的行数（**去重后**） | 同上 |
| `byVersion[]`（S-a） | 窗口内 tarball 按版本分组，**只列有下载的版本** | 同上 |
| `series[]`（S-a） | 窗口内 tarball 按 **UTC 自然日** 分桶，**连续无空洞**（缺的那天补 0） | 同上 |
| `weeklyDownloads`（S-b / `plugins.weekly_downloads`） | `[now-7d, now)` 滚动窗口内 tarball 的行数 | `jobs/stats-refresh-weekly.ts` + `domains/stats/aggregate.ts` |

- **S-a 的窗口 = 最近 N 个 UTC 自然日**（`7d` → 7 个点，`30d` → 30 个点；末点是今天，只统计到今天此刻）。
  这是刻意**不同于** S-b 的滚动窗口：图表要按日切开，滚动窗口切开后图与数会是两份口径。
  两者的区别在两个模块的文件头都写明了，改口径时两处一起看。
- **`install` 绝不进 `downloads` / `weeklyDownloads`**：一次安装不是一次下载；混进去会把检索排序刷两遍。
- **`plugins.weekly_downloads` 是聚合缓存，不是事实源**：事实源永远是 `download_events` 明细，
  该列只由 `stats/refresh-weekly` job 全量重算（`is distinct from` 谓词 ⇒ 值没变不写行）。

### 9.2 `installId` 自报可刷量 = **已接受的权衡**（F-10 / MK-8 ⑥，风险等级 low）

`POST /market/install-events` 的 `installId` 是**客户端生成**的，服务端不校验它的可信度
（也没有可信的来源可用：桌面端离线也能装包）。因此：

- **已知**：有人可以用脚本反复上报不同的 `installId` 刷高 `installs`（**刷不了** `downloads` /
  `weeklyDownloads` —— 那两档来自服务端自己观测到的 tarball 出流，不受客户端自报影响）；
- **P0 的决定**：接受这个数字口径，**不做**假动作式的「防刷」（例如按 IP 去重 —— 同一 NAT /
  公司网络下的正常用户会集体少计，而攻击者换个 IP 就绕过，代价与收益完全不对称）；
- **P0 的边界**：限流仍然在（`download` 桶，120/min/IP），它防的是**打爆服务**，不是**刷量**；
- **P1**：加服务端异常检测（同一 `(IP 段, 包名, 版本)` 的安装/下载比异常、`installId` 分布
  异常、单位时间斜率突变），并考虑在管理后台暴露「可疑 install 计数」。登记在
  `reference/roadmap-p1-p2.md` §9.1 P1-14。
- 因此 **`installs` 只能当「量级参考」**，任何面向作者的排名/奖励都不应该用它当唯一判据。

### 9.3 `ip_hash` 只存 HMAC（F-12c / MK-8 ④）

`ip_hash = HMAC-SHA256(key=IP_HASH_SALT, msg=ip)`，实现唯一一份在
`src/domains/auth/tokens.ts` 的 `hashIp()`。库里、日志里、证据里都**没有**明文 IP：
带盐的理由是无盐的裸 SHA256 对 IPv4 空间可离线穷举（约 40 亿，GPU 分钟级）⇒ 等于没哈希。
盐的轮换口径见 `reference/data-model.md` §6.6（轮换需保留旧盐一季用于历史一致性）。

### 9.4 90 天明细清理（F-12e / MK-8 ⑦）

`stats/purge-events` 按 `DOWNLOAD_EVENTS_RETENTION_DAYS`（缺省 90）删 `download_events` 里
超期的明细行。**聚合口径不依赖 90 天以上的原始行**（7 日滚动 + S-a 最多 30 天），所以删了不会
让任何看板数字变形；保留天数是正整数校验的（写 `0` 会当场抛错，不退化成「删全表」）。

## 10. 审核后台（`/admin`）：首个 admin 的五步引导 + 端点表

事实源：`docs/user-management/steps/step-05-review-admin.md` ADM-2 / ADM-3、`reference/api.md`
§5.5（AD-a..AD-c）。代码：`src/web/admin/**`（页面与路由）、`src/http/admin-guard.ts`（鉴权闸门）、
`src/domains/admin/review.ts`（队列/详情/决策的域实现）、`src/domains/market/review-notify.ts`
（MK-14 审核结果通知）。**整条链路没有第二套密码体系**：admin 用的就是网页登录那一个
`users.password_hash` + 网页会话（`corum_session`）—— `role='admin'` 是唯一的额外门槛。

### 10.1 全新部署怎么走到「见到审核后台」（五步，照抄可执行）

```bash
cd packages/server/corum-cloud

# ① 首启：起本地栈 + 建库（一次即可）
docker-compose --env-file .env.local up -d
pnpm db:reset          # 空库重建 → 迁移 → corum_app 授权
pnpm dev               # 或者 pnpm build && node dist/src/index.js

# ② 只造一个 admin（生产只用这一条：E-8b「生产只造 admin」）
SEED_ADMIN_PASSWORD='<强口令>' pnpm seed --roles=admin
#    输出：[seed] 已创建 admin  <邮箱>（口令来自 env:SEED_ADMIN_PASSWORD）
#    若该邮箱已存在：脚本**不轮换口令**（passwordSource=kept:existing），不会把你现在的口令换掉

# ③ 登录（浏览器，用同一个网页登录页 —— 没有第二个登录入口）
open http://127.0.0.1:8787/login
#    用 ② 打印的邮箱 + 你注入的 SEED_ADMIN_PASSWORD 登录

# ④ 打开 /admin
open http://127.0.0.1:8787/admin
#    应看到「审核后台」+ 「当前操作者：<你的邮箱>」+ 待审条数

# ⑤ 进队列、审一条
open http://127.0.0.1:8787/admin/review/queue
#    作者侧：PATCH /api/v1/plugins/<name>/versions/<version>/status {"action":"submit"}
#    然后刷新队列：这条**立刻**出现在列表里（含提交时间与已等待时长）
```

**走查记录（本次实测，2026-11-27）**：

| 步骤 | 命令/动作 | 预期 | 实际 |
|---|---|---|---|
| ① 首启 | `pnpm db:reset` + `pnpm dev` | `/healthz` 200 | ✅ 见 `docs/user-management/server/EVIDENCE/step5-admin.md` §2 |
| ② seed | `SEED_ADMIN_PASSWORD=… pnpm seed --roles=admin` | 只建 1 个 admin | ✅（自动化：`test/web/admin.spec.ts` 的「⑤ 引导闭环」用同一个 `seedUsers()` 跑通） |
| ③ 登录 | `POST /login`（网页表单） | 303 → `/account` + `corum_session` | ✅ |
| ④ `/admin` | GET | 200 + 「当前操作者」 | ✅ |
| ⑤ 队列 | 作者 `submit` 后刷新 | 条目立刻出现、带等待时长 | ✅（自动化：`test/web/admin-review.spec.ts` 的「① 队列」） |

**卡点与须知（走查时真遇到的，按顺序）**：

1. **`pnpm seed` 的口令必须走 env**（`SEED_PASSWORD` / `SEED_ADMIN_PASSWORD`），不接受命令行
   明文 —— 见 §4.1。没注入就是现场随机口令、只回显一次。
2. **登录页要求邮箱已验证**（注册后点验证链接）。`seed --roles=admin` 造的账号**自带**
   `email_verified_at`（种子用户无需验证），所以 seed 完能直接登录；手工在网页注册的账号不行。
3. **必须是 `role='admin'`**：普通账号打开 `/admin` 得到 **403「无权访问」页面**（判据 ADM-2①：
   非 admin 403，不是 404 也不是白屏）。升权只有一条路：`update public.users set role='admin'`
   或 `seed --roles=admin`（P0 没有「在 UI 里给管理员」的入口，这是刻意的）。
4. **CSRF**：后台表单都带 hidden `_csrf`。用 `curl` 打决策端点时必须同时带
   `corum_session` cookie **和** `X-CSRF-Token` 头（值取自任一后台页面里的 hidden 字段）；
   只带会话会得到 `403 csrf_failed`。
5. **通过后立刻可见**：`/market/search` 是**读时判定**（`domains/market/visibility.ts`：
   `audit_status='approved'` 且 `plugins.status='active'`），不需要重启服务或重建索引。
6. **驳回理由必填**：留空提交会回到详情页并给出页内提示（`400`）；理由原文落
   `plugin_versions.reject_reason` + 审计 + 通知邮件正文（MK-14）。

### 10.2 端点表（`/admin` 面，全部 `role='admin'`）

| # | 方法 + 路径 | 请求形状 | 出参 | 鉴权 | 对应 |
|---|---|---|---|---|---|
| — | `GET /admin` | — | HTML：当前操作者 + 待审条数 + 入口 | admin（匿名 401 / 非 admin 403，都是**页面**） | ADM-2①④ |
| AD-a | `GET /admin/review/queue` | `?status=submitted\|reviewing&cursor=…` | HTML 列表：状态 / 插件·版本 / 作者 / 提交时间 / 已等待 | admin | ADM-3① |
| AD-b | `GET /admin/review/:pluginId/:version` | — | HTML 详情：manifest 关键字段 + 原文、`gate_report` 原文、**README 原文**（未渲染，见下） | admin | ADM-3② |
| AD-c | `POST /admin/review/:pluginId/:version/decision` | 表单：`decision=approve\|reject` + `reason`（reject 必填）+ `_csrf`；JSON：`{decision, reason?}` + `X-CSRF-Token` | 表单 ⇒ `303` 回详情（`?notice=approved\|rejected`）；JSON ⇒ `200 {auditStatus, latestApprovedVersion}` | admin + **CSRF** | ADM-3③④ |
| AD-g | `POST /admin/reviews/:id/hide`（MK-13，已有） | `{reason, hide?}` | `204` | admin（Bearer 不要 CSRF / WebSession 要 CSRF） | MK-13③ |
| AD-b′ | `POST /admin/review/:pluginId/:version/resubmit` | 表单：只带 `_csrf`；JSON：空体 + `X-CSRF-Token` | 表单 ⇒ `303` 回详情（`?notice=resubmitted`）；JSON ⇒ `200 {auditStatus:'submitted'}`；非 `yanked` ⇒ `409 invalid_status_transition` | admin + **CSRF** | ADM-4④（**`yanked → submitted` 重审的可用面**，详情页对 yanked 版本显示「重开审核」） |
| AD-d | `POST /admin/users/:userId/ban` | `{reason}` | `204`（级联：该用户全部 approved 版本 ⇒ `yanked` + `plugins.status='yanked'` + 全会话吊销） | admin | ADM-4① ② |
| AD-d′ | `POST /admin/users/:userId/unban` | `{reason}` | `204`（插件可见性回 `active`，**版本 `audit_status` 仍是 `yanked`**，需重审） | admin | ADM-4④ |
| AD-e | `POST /admin/plugins/:name/yank` | `{reason}` | `204`（只影响本插件；同 owner 其它插件不动） | admin | ADM-4③ |
| AD-e′ | `POST /admin/plugins/:name/restore` | `{reason}` | `204`（恢复可见性 ≠ 重新上架） | admin | ADM-4④ |
| AD-f | `GET /admin/audit` | `?actor=&action=&targetType=&from=&to=&cursor=&limit=` | `200 {entries, nextCursor}`（游标是 `audit_logs.id`） | admin（读面不过 CSRF） | ADM-5④ |

> **AD-d/AD-d′/AD-e/AD-e′/AD-f 是 JSON 面**（`src/domains/admin/{ban,yank}.ts` +
> `src/domains/audit/index.ts`，注册在 `src/app.ts` 的 `registerAdminRoutes`，前缀 `/admin`），
> 与上面 AD-a..AD-c 的**网页**面（`src/web/admin/**`）是两个封装上下文：前者给运维脚本/桌面用
> `Bearer`，后者给审核员用 cookie 表单。两边的鉴权判定是**同一份** `src/http/admin-guard.ts`。

几处**刻意**的取舍（判据要求它们如此，别「补全」）：

- **队列按 `(submitted_at, id)` keyset 分页**，不是 `OFFSET`：审核员每处理一条，后面的行就前移
  一位，`OFFSET` 会跳过正在等的版本。游标是 `base64url("<ISO>|<uuid>")`，脏游标 ⇒ `400
  invalid_review_cursor`（不静默退回第一页）。
- **队列没有「多选 / 一键通过」**（F-8）：一条一条看、一条一条判。`grep -rn "batch\|bulk"
  src/web/admin/` 的输出是 0（证据见 step5-admin.md §5）。
- **详情页没有「与上一个 approved 版本的差异摘要」**（F-8：无判据可测，移 P1）。
- **README 是原文展示，不是渲染结果**：全仓没有 markdown 渲染器，P0 用 `<pre>` 转义原文 + 页内
  明示「未做 HTML/markdown 渲染」；HTML 渲染归 P1。引入渲染器意味着新增一个依赖 + 一套 XSS
  白名单，为一个内部审核页不值得（`src/web/admin/pages.ts` 文件头有完整权衡）。
- **决策不消费限流桶**：12 个桶是固定清单，`review` 桶是 10 次/小时 —— 审核员一小时处理几十条
  是正常量，复用它会把自己的后台打成 `429`。审核面的闸门是「admin + CSRF + 状态机 CAS」。
- **`submitted` 直接点通过**：状态机矩阵里 `submitted → approved` 不是一条边，所以决策在**同一个
  事务**里先领单（`submitted → reviewing`，审计 `review.claim`）再判定（审计 `review.approve`
  / `review.reject`）。两条迁移各自过 CAS，双击/并发会撞 `409 status_conflict`。
- **通知只入队**（MK-14）：请求路径不进 SMTP；作者邮箱未验证/不可用 ⇒ 不影响审核结果，只写一行
  `audit_logs(review.notify_failed)`（`actor_user_id = NULL`）。dev/test 在 Mailhog（`:8025`）看信。