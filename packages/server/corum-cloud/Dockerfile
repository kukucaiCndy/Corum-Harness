# syntax=docker/dockerfile:1.7
#
# corum-cloud 生产镜像（OPS-1①：多阶段构建 + **非 root 运行时**）。
#
# ## 构建上下文是**仓库根**，不是本包目录
#
# `@corum/corum-cloud` 依赖工作区包 `@corum/corum-cloud-contract`（`workspace:*`），
# 而 pnpm 的锁文件 / 工作区声明都在仓库根。所以构建命令必须是：
#
#   docker build -f packages/server/corum-cloud/Dockerfile -t corum-cloud:<tag> .
#   # 本目录：pnpm build:image        （根 deploy/build-image.sh 包了这条命令）
#
# 对应的 `.dockerignore` 在**仓库根**（没有它，上下文会把 node_modules / .git 整个搬进去）。
#
# ## 阶段
#
#   base      —— node + 固定版本的 pnpm（与根 package.json 的 packageManager 对齐）
#   build     —— 全量依赖（含 dev）+ 编译 contract → corum-cloud 的 dist
#   prod-deps —— 只装**生产**依赖（同一个 pnpm store 缓存，不重复下载）
#   runtime   —— 只带生产依赖 + 构建产物，以 uid 10001 运行
#
# ## 为什么默认用 Debian slim 而不是 alpine
#
# 依赖里有原生模块（`argon2`）。glibc 的预编译二进制开箱可用；musl 上要么走源码编译
# （镜像里要留编译链）要么换二进制，两种都让「构建成功」变得依赖网络与工具链细节。
# 生产镜像里没有编译器，所以 glibc 这一侧更可预测。
#
# ## 网络受限环境
#
# 构建期只有两处出网：拉基础镜像、装 npm 依赖。两者都可覆盖：
#
#   --build-arg NODE_IMAGE=<镜像仓库>/library/node:22-bookworm-slim
#   --build-arg NPM_REGISTRY=https://registry.npmmirror.com
#
# 默认值保持官方口径（不把某个镜像源的口味写死进产物）。

ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
# pnpm 版本与根 package.json 的 `packageManager: pnpm@11.7.0` 对齐（锁文件即该版本产出）
RUN corepack enable && corepack prepare pnpm@11.7.0 --activate
WORKDIR /app

# ── 构建：全量依赖 + 编译 ────────────────────────────────────────────────────
FROM base AS build
ARG NPM_REGISTRY=https://registry.npmjs.org
# 只装本包及其工作区依赖（不是整仓），但**清单/锁文件是整仓的**，所以上下文要完整
COPY . .
RUN npm config set registry "$NPM_REGISTRY" \
 && pnpm install --frozen-lockfile \
      --filter "@corum/corum-cloud..." \
      --filter "@corum/corum-cloud-contract..."
# contract 必须先构建：corum-cloud 的类型检查与运行期都从它的 `lib/` 解析
RUN pnpm --filter @corum/corum-cloud-contract run build \
 && pnpm --filter @corum/corum-cloud run build

# ── 生产依赖：只装运行时需要的 ───────────────────────────────────────────────
FROM base AS prod-deps
ARG NPM_REGISTRY=https://registry.npmjs.org
COPY . .
RUN npm config set registry "$NPM_REGISTRY" \
 && pnpm install --frozen-lockfile --prod \
      --filter "@corum/corum-cloud..." \
      --filter "@corum/corum-cloud-contract..."

# ── 运行时 ──────────────────────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS runtime

# 容器内路径全 POSIX（OPS-1⑧）。HOST 必须是 0.0.0.0：镜像外（反代 / 同网络容器）要连得进来；
# `.env` 里若写 127.0.0.1，服务只在容器自己的回环上监听 ⇒ 外面永远连不上。
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    STORAGE_LOCAL_ROOT=/app/var/storage

# 非 root（OPS-1①）：固定 uid/gid 10001。用**数字**声明 USER，别名解析不了时也不会掉回 0。
RUN groupadd --system --gid 10001 corum \
 && useradd --system --uid 10001 --gid 10001 --home-dir /app --shell /usr/sbin/nologin corum

WORKDIR /app

# 生产依赖（含 `node_modules/.pnpm` 目录；pnpm 的符号链接是同目录内的相对路径，
# 所以只要目录布局不变、整棵树一起搬，链接就成立）
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=prod-deps /app/packages/server/corum-cloud/package.json ./packages/server/corum-cloud/
COPY --from=prod-deps /app/packages/server/corum-cloud/node_modules ./packages/server/corum-cloud/node_modules
COPY --from=prod-deps /app/packages/server/corum-cloud-contract/package.json ./packages/server/corum-cloud-contract/
COPY --from=prod-deps /app/packages/server/corum-cloud-contract/node_modules ./packages/server/corum-cloud-contract/node_modules

# 构建产物
COPY --from=build /app/packages/server/corum-cloud/dist ./packages/server/corum-cloud/dist
COPY --from=build /app/packages/server/corum-cloud/drizzle ./packages/server/corum-cloud/drizzle
# `db:migrate` 的两个运行时输入（两者都是纯 .sql / 由 PKG_ROOT 定位，不进 dist）：
#   · drizzle/      —— drizzle-kit 产物（schema 迁移）
#   · src/db/roles.sql —— corum_app 角色与权限（含 cluster 级 role-definition 段）
COPY --from=build /app/packages/server/corum-cloud/src/db/roles.sql ./packages/server/corum-cloud/src/db/roles.sql
COPY --from=build /app/packages/server/corum-cloud-contract/lib ./packages/server/corum-cloud-contract/lib

# `COPY` **保留源文件权限位**，而仓库里的 `src/db/roles.sql` 是本机 600（`-rw-------`）：
# 到镜像里就变成 `root:root 600`，而运行期是 USER 10001 ⇒ `db:migrate` 读 roles.sql 时
# `EACCES: permission denied`（2026-11-28 在 staging 首次部署时实测撞到）。
# 迁移的两个输入（drizzle/ 与 roles.sql）显式放开到「任何人可读」，其余产物的权限不动。
RUN chmod -R a+rX /app/packages/server/corum-cloud/drizzle /app/packages/server/corum-cloud/src/db

# MK‑3 上传门禁的**验收脚本**在运行期被 `src/gate/verify-plugin.ts` 直接 import：
#   `VERIFIER_SCRIPT_PATH = <pkg>/../../../scripts/verify-plugin-spec.mjs` ⇒ 仓库根 `/app/scripts/`
# 缺了就是 `GateVerifierMissingError`（**装配期** fail-loud，服务起不来 ——
# 2026-11-28 staging 首次部署实测撞到；`.dockerignore` 里有对应放行规则）。
# 它 `import { validRange } from 'semver'`，而 ESM 从 `/app/scripts/` 解析时只会看
# `/app/scripts/node_modules` 与 `/app/node_modules` —— 生产闭包里 semver 只存在于
# pnpm store（`/app/node_modules/.pnpm/semver@*`），所以这里就地补一条解析路径。
# 显式 `test -n`：哪天生产闭包里没有 semver 了，**构建期**就红，而不是运行期才炸。
COPY --from=build /app/scripts/verify-plugin-spec.mjs ./scripts/verify-plugin-spec.mjs
RUN set -eu; \
    semver_src="$(ls -d /app/node_modules/.pnpm/semver@*/node_modules/semver | head -1)"; \
    if [ -z "$semver_src" ]; then \
      echo "FATAL: 生产依赖闭包里没有 semver —— MK-3 门禁脚本（scripts/verify-plugin-spec.mjs）跑不起来"; \
      exit 1; \
    fi; \
    mkdir -p /app/scripts/node_modules; \
    ln -sfn "$semver_src" /app/scripts/node_modules/semver; \
    chmod -R a+rX /app/scripts

# local 驱动（STORAGE_DRIVER=local）要可写目录；生产用 s3 也不该因为缺目录而失败
RUN mkdir -p /app/var/storage && chown -R 10001:10001 /app/var

USER 10001:10001

EXPOSE 8787

# 进程存活探针（`/healthz` 是「进程活」，与 OPS-2 的 `/readyz`「依赖可达」分工不同）。
# 用 node 自带 fetch，不为了探针往镜像里装 curl。
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# 迁移是独立的一次性命令（root deploy 脚本里跑）：
#   docker compose ... run --rm --no-deps server node packages/server/corum-cloud/dist/src/db/migrate.js
CMD ["node", "packages/server/corum-cloud/dist/src/index.js"]