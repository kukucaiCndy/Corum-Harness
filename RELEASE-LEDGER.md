# 发布台账（npm `@corum/*`）

> 应用版 ↔ dsh 基座版映射见 `docs/VERSIONING.md`；本文件只记 npm 包发布事实。

## 2026-12-04 两仓拆分发布（10 包，本地 stage + 网页 2FA 批准）

**公开层（tag latest）：**

| 包 | 版本 | 说明 |
|---|---|---|
| `@corum/plugin-spec-verifier` | `0.1.0` | 新包：插件规范判据的唯一事实源（库 + `corum-plugin-spec` CLI） |
| `@corum/corum-rpc-client` | `0.8.4` | 公开框架，随应用线 |
| `@corum/corum-ui-base` | `0.8.4` | 公开框架，随应用线 |
| `@corum/corum-ide-ui` | `0.8.4` | 公开 IDE 壳，随应用线 |

**私有层（tag `cloud-0.1`，刻意不抢 latest——0.1.0 低于历史 0.8.3）：**

| 包 | 版本 | 说明 |
|---|---|---|
| `@corum/corum-cloud` | `0.1.0` | 云后端（Fastify + Drizzle + PG16） |
| `@corum/corum-cloud-contract` | `0.1.0` | wire 类型 + zod schema |
| `@corum/corum-account` | `0.1.0` | 账户 host 半 |
| `@corum/corum-ui-account` | `0.1.0` | 账户 UI 半 |
| `@corum/corum-ide-integrations-ui` | `0.1.0` | 集成中心「插件」页 + 市场页 |
| `@corum/corum-ide-plugin-manager-ui` | `0.1.0` | 插件中心 |

**旧版弃用（精确版本，不动整个包）：**
- `@corum/corum-cloud-contract@0.8.3` → deprecated（指向 0.1.x 线）
- `@corum/corum-ide-plugin-manager-ui@0.8.3` → deprecated（同上）

**4 条旧 0.8.3 待审暂存已由用户驳回**（integrations-pages-ui / integrations-ui / ui-account / account）。

对应合并提交：公开 `37f479bc`（PR #253）、私有 `4e36af7b`（PR #5）。
验证证据：`/private/tmp/ab-run/`（A/B 双构建 + 实机验收）、`/private/tmp/corum-release-tarballs/REPORT.md` + `PRIVATE-REPORT.md`（tarball 清单与 sha256）。
