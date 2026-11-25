# `test/` —— corum-cloud 测试基座（VF-1）

Step 2..8 的**所有**集成用例都建立在这三个 helper 上。**不要**再造第二套夹具：
一个测试基座的价值就在于「同一个 `buildApp()`、同一个迁移链、同一份口令哈希参数」。

```
test/
├── helpers/
│   ├── db.ts       隔离 PostgreSQL 库（建/迁移/清）+ fail-loud 配置 + 孤儿库收敛
│   ├── app.ts      buildApp 注入配置 + Fastify inject + 伪造 IP / 会话 / actor
│   └── factory.ts  user / device / plugin / plugin_version / review / category 工厂
├── base.spec.ts    基座自测（VF-1 ①..⑦，不是任何业务域的用例）
├── domains/        每域一组骨架用例（Step 2..5 在其后追加 HTTP 用例）
│   ├── auth.spec.ts     AUTH-1/2、F-9、T-8 的 DB 契约
│   ├── profile.spec.ts  B-a~B-f、F-4 匿名化、设备撤销
│   ├── market.spec.ts   U-5①、D-5、§6.6 键形状
│   ├── review.spec.ts   MK-11、AD-g、可见评论部分索引
│   └── stats.spec.ts    S-a/S-b、F-12c ip_hash、保留期清理的候选集形状
└── storage.spec.ts  BE-5 的对象存储用例（自包含，不依赖本基座）
```

跑：

```bash
pnpm --filter @corum/corum-cloud test          # 全绿即可
pnpm --filter @corum/corum-cloud test -- test/base.spec.ts   # 只跑基座自测
```

## 1. 前置：一个能建库的 `DATABASE_URL`

基座**真的**建库、迁移、删库，所以没有 `DATABASE_URL` 就 **fail-loud**
（`TestDatabaseConfigError`，指名缺哪个键）——**永远不会静默 skip**：
跳过的测试基座等于没有测试。本机 `.env.local` 已有（dev 栈 `127.0.0.1:5433`），
CI 直接注入同形连接串即可。

要求：该连接的角色需要 **CREATEDB**（dev 的 `corum` 角色有；PG 超级用户当然也有）。
维护库默认 `postgres`，可用 `TEST_DATABASE_MAINTENANCE_DB` 覆盖。

```ts
const t = useTestDatabase()   // beforeAll 里自动建库+迁移，afterAll 里自动删库
const api = useTestApp({ database: t })
const f = createFactory(t.db)
```

## 2. 隔离粒度：**每个 worker / 每次调用一个独立 database**（不是 schema）

这不是偏好，是现有迁移链的硬约束（实测，2026-11-25）：

- `drizzle/0001_init.sql` 里 9 个枚举是 `CREATE TYPE "public"."…"`，
  18 条外键是 `REFERENCES "public"."users"(…)`（如 `:214-216`）；
- 所以在**同一个库**里换 `search_path` 做不到隔离：第二次迁移必撞
  `type "user_role" already exists`，而且外键会把测试表指回 dev 的 `public.users`
  —— 那比不隔离更危险（测试数据写进 dev 表）。

因此隔离发生在**库**这一层：每个测试库有自己的 `public`、自己的扩展、自己的触发器，
迁移链原文一字不改地跑一遍。于是 `search_path` 保持默认（`"$user", public`）即可，
**不需要**、也**不许**在测试里改 `search_path`。

代价：每个测试文件一次「建库 + 迁移」≈ 0.3–0.6 s（本机实测 6 个文件合计 ≈ 3 s）。
收益：并行绝对安全；跑完 `DROP DATABASE … WITH (FORCE)`，连 schema 带数据一起消失。

三条不污染 dev 的保证：

1. 建库走**维护库**，所有 DDL/DML 只发生在 `corum_test_*` 上；
2. 建完库立刻断言 `current_database()` 等于新库名、`public.users` 为空 —— 连错库当场炸；
3. `dispose()` 是真 `DROP DATABASE`，`reset()` 复用的是 `pnpm db:reset` 的同一实现。

## 3. `corum_app`（cluster 级角色）与 roles.sql

`src/db/roles.sql` 里 `CREATE ROLE` / `ALTER ROLE` 是 **cluster 级**写操作，
而 `GRANT … ON SCHEMA public` 与 `ALTER DEFAULT PRIVILEGES` 是 **per-database**，
`GRANT CONNECT` 用的是 `current_database()`。基座的处理：

- 迁移分两步：**先**跑纯 schema 迁移（各库独立，天然并行），**再**单独跑 roles.sql；
- roles.sql 那一步用**维护库上的 session 级 advisory lock** 串行化 —— 因为
  `ALTER ROLE corum_app … PASSWORD` 会写 `pg_authid` 行，两个 worker 并排跑会直接
  `XX000 tuple concurrently updated`（实测踩过）。advisory lock 是 per-database 的，
  所以锁必须挂在所有 worker 共用的维护库上，挂在测试库上等于没锁；
- **只有** `DATABASE_APP_PASSWORD` 存在时才跑 roles.sql（口令即声明值 ⇒ 收敛是幂等 no-op）；
- **绝不**给测试库随机生成 `corum_app` 口令 —— 那会把 cluster 角色口令改掉，
  等于当场打断正在跑的 dev 服务（`DATABASE_URL_APP` 立刻失效）；
- 没给 `DATABASE_APP_PASSWORD` 时不跑 roles.sql，`appUrl` 回落 owner
  （与 `src/config.ts:308` 的回落口径一致），`t.appRoleEnabled === false` 可被用例断言。

`audit_logs` 的只增不改触发器在**每个测试库内**各有一份（迁移文件底部手写段），
不复用 dev 的对象、也不会互相冲突。

## 4. 生命周期与清理

| 入口 | 行为 |
|---|---|
| `useTestDatabase(options?)` | `beforeAll` 建库+迁移，`afterAll` 关连接 + `DROP DATABASE … WITH (FORCE)` |
| `createTestDatabase(options?)` | 手动版（自己 `dispose()`）；基座自测与「两个并行库」用例用它 |
| `reset()` | 清回「刚迁移完」的空壳（同一迁移链重跑） |
| `sweepOrphanTestDatabases()` | 收敛**主人进程已死**的 `corum_test_p<pid>_*`（进程被 Ctrl-C / OOM 打断后的残留）；并行安全 —— 只动 pid 不存活的库 |
| `pnpm test:sweep` | 同一实现的命令行入口（`scripts/test-sweep.ts`）：strict —— 真删孤儿库，缺 `DATABASE_URL` 等前置条件 exit 1；`--dry-run` 只列出会删哪些 |
| `pnpm test` 的 `posttest` | 自动执行 `tsx scripts/test-sweep.ts --posttest`（**best-effort**：清不掉只 warn，不把已经绿的用例改红） |
| `KEEP_TEST_DATABASES=1` | 跳过 drop（排查失败现场用；`posttest` / `test:sweep` 也会**主动跳过**，因为它们不该偷偷清掉「故意保留」的现场） |

库名形如 `corum_test_p<pid>_<seq>_<rand>`：嵌 pid 是 `sweep` 判定「主人还活着吗」的
唯一依据，所以**不要**手工改这个命名规则。

## 5. `app` helper：只能有一个 `buildApp`

`src/app.ts` 是 HTTP 层唯一的装配点（请求上下文 / 错误信封 / `x-request-id` / `/healthz`）。
测试**不许**自己 `Fastify()`，也不许另写一套路由 —— 那样测的是夹具不是服务。
Step 2..5 挂真实路由走同一个接缝：

```ts
const api = useTestApp({
  database: t,
  routes: async (app, config) => {
    await app.register(registerAuthRoutes, { prefix: '/api/v1', config })
  },
})
```

- **伪造 IP**：`api.get('/x', { remoteAddress: '198.51.100.7' })` ⇒ `request.ip` 就是它
  （`buildApp` 的 `trustProxy: false`，`X-Forwarded-For` 覆盖不了）。缺省 `203.0.113.10`。
- **伪造 actor / 会话：默认关闭，必须显式 `fakeAuth: true`**（2026-11-27 收紧）：

  ```ts
  // 用夹具测业务（鉴权不是被测对象）
  const api = useTestApp({ database: t, fakeAuth: true, routes: registerMarketRoutes })
  await api.get('/x', { actor: { userId, role: 'admin', sessionId: 's1' } })

  // 测真鉴权（Step 2 起）：不传 fakeAuth，自己签 token 放 headers
  const api2 = useTestApp({ database: t, routes: registerAuthRoutes })
  await api2.get('/me', { headers: { authorization: `Bearer ${token}` } })
  ```

  - 走 `src/http/context.ts` 的公开 API（`normalizeActor` + `setActor`），于是
    `getActor/requireActor/requireAdmin` 与域代码看到的是同一个 `ActorContext`；
    给了 `sessionId` ⇒ `via: 'webSession'`，否则 `via: 'bearer'`。
  - **传了 `routes`（真实路由）却没有显式 `fakeAuth: true` ⇒ 构造期抛错**。理由：伪造 actor
    与真鉴权写的是同一个状态机，默认开启会让真鉴权用例在没写 token 的情况下拿到身份
    （测试全绿、线上全 401）。基座**拒绝替你做选择**。
  - 没开 `fakeAuth` 时 `inject({ actor })` **直接抛错**（不静默降级成未认证请求 ——
    静默会让失败现场离真因很远）。
- **Cookie**：`api.get('/x', { cookies: { corum_session: 'abc' } })` ⇒ 自动拼 `Cookie` 头。
- `api.get/post/put/patch/del` 是薄封装；`app.decorate('db', …)` 由 `database` 自动完成。

## 6. `factory`：真哈希、真约束、安全实体

```ts
const f = createFactory(t.db)
const alice = await f.user()                       // password 默认 TEST_PASSWORD
const bob = await f.publisher()                    // 带 publisherName（唯一）
const { plugin, version } = await f.publishedPlugin({ version: '2.3.4' })
const review = await f.review({ pluginId: plugin.id, rating: 4 })
```

- 口令走 `src/db/seed.ts` 的 `hashPassword()`，参数就是 AUTH-1 定稿的 `ARGON2ID_PARAMS`
  （argon2id / m=64MiB / t=3 / p=1）。同一明文在一进程内只算一次（缓存的是**真哈希**）。
- 字段满足 DB CHECK：`version` 只发 semver **core**；`rating` 默认 5（越界让 DB 拒）；
  `status='anonymized'` 时邮箱自动变 `deleted-<rand>@invalid`。
- 返回的 `TestUser` **不含 `passwordHash`**，只带本轮明文 `password`。
- 所有名字都带 `<seq>-<随机>` 后缀，并行/多次调用不撞 UNIQUE。

## 7. 已知口径与风险（写给 Step 2..8）

1. **`users` 行目前删不掉**（SQLSTATE 42501）：`audit_logs.actor_user_id` 的
   `ON DELETE SET NULL` RI 动作会发 `UPDATE ONLY audit_logs …`，而
   `audit_logs_append_only` 是**语句级** BEFORE UPDATE 触发器 ⇒ 即使 0 行匹配也炸。
   与 data-model §6.3「不删行、只匿名化」的**结果**一致，但拒绝原因不是业务规则。
   因此涉及「删用户」的 FK 契约（cascade / restrict）当前用 `pg_constraint.confdeltype`
   断言（见 `domains/*.spec.ts`）。**Step 3 的注销流请按匿名化实现，不要依赖删行**；
   若哪天真要支持删行，得先解掉这条冲突（改 SET NULL → NO ACTION 或换行级触发器）。
2. **`test/**` 已在 `tsconfig.json` 的 `include` 里**（实况，2026-11-27 核对）：
   `pnpm --filter @corum/corum-cloud typecheck` 会把本目录一起检查 —— 这是刻意的，
   因为 `vitest` 用 esbuild 转译、**不做类型检查**，只跑测试永远发现不了类型错误。
   所以测试里的类型错误会在 typecheck 阶段红（而不是「运行时才炸」）。
3. **`vitest.config.ts` 归本包所有**，当前口径：`include: test/**/*.spec.ts`、
   `environment: node`、`testTimeout/hookTimeout: 20s`、覆盖率只采 `src/domains/**` 且
   **不设阈值**（阈值门在 Step 10 收）、**不设 `passWithNoTests`**（命中 0 用例必须红）。
   本目录的用例不依赖任何额外配置。
4. **MinIO / PostgreSQL 探不到时的姿态**（2026-11-27 统一）：
   - `postgres` / `jobs` / 基座用例：**fail-loud**（探不到就红），不 skip；
   - `storage.spec.ts` 的 s3 契约组：仍然 `describe.skipIf` 跳过（本机没起 MinIO 时不该整包红），
     但**CI 的 server job 必须提供 MinIO**，并且用 JSON reporter 断言 `skipped=0` ——
     于是「CI 上静默没跑 S3」是一条真实的红，而不是一个被当成通过的 skip。