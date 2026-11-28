#!/usr/bin/env bash
# deploy/lib/common.sh —— 部署脚本的公共部分（**只被 source**，不要单独执行）
#
# 覆盖的三件事：
#   ① compose 命令的**两种形态**：服务器上是 `docker compose`（插件），开发机 / 老机器上
#      是独立的 `docker-compose` 可执行文件 —— 一律经 `detect_compose` 判定，脚本里不硬编码；
#   ② **密钥文件的准入判定**（存在、600、必需键齐全、不出现 dev 专有驱动）；
#   ③ 发布动作的**同一条路径**：镜像构建 → 记上一版 → 起依赖 → 迁移 → 起 server → healthz 绿，
#      由 `deploy_release` 一人做完，`staging.sh` / `prod.sh` 只是把档位（项目名 / env 文件）钉住。
#
# 纪律：本文件**不打印任何 env 值**（只报键名与判定结果），也绝不把 env 文件内容 echo 到终端。
#
# shellcheck shell=bash

set -euo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$DEPLOY_DIR/.." && pwd)"
PKG_DIR="$REPO_ROOT/packages/server/corum-cloud"
# compose 文件默认是**生产栈**；允许用 CORUM_COMPOSE_FILE 指向别处 ——
# 本机冒烟（备份/恢复演练）就是拿 dev 栈 `docker-compose.yml` 跑同一批脚本：
#   CORUM_COMPOSE_FILE=$PKG_DIR/docker-compose.yml CORUM_ENV_FILE=$PKG_DIR/.env.local \
#   CORUM_ENV_PROFILE=dev CORUM_PROJECT=corum-cloud-dev deploy/restore.sh --latest
COMPOSE_FILE="${CORUM_COMPOSE_FILE:-$PKG_DIR/docker-compose.prod.yml}"

# 档位默认值（staging.sh / prod.sh 在 source 之后再覆盖前两项）
COMPOSE_PROJECT_NAME="${CORUM_PROJECT:-${COMPOSE_PROJECT_NAME:-corum-cloud-prod}}"
DEFAULT_ENV_FILE="${DEFAULT_ENV_FILE:-.env.production}"

# env 档位：prod = 生产准入（拒绝 mailhog / HOST=127.0.0.1）；dev = 只给本机冒烟用，
# 放宽这两条断言（dev 栈本来就有 Mailhog、且走 local 驱动），其余检查一字不松。
ENV_PROFILE="${CORUM_ENV_PROFILE:-prod}"

# 部署状态（上一版镜像 tag 等）落在仓库**外**：换工作树 / 重新 clone 不该丢回滚点
STATE_DIR="${CORUM_STATE_DIR:-$HOME/.corum-cloud}"

# 宿主侧端口：**由档位决定**（prod 8787 / staging 8788，见 `apply_profile`）。
# 这里先记下「调用者是否显式给过」，再落默认值 —— 否则档位函数分不清
# 「用户写了 CORUM_SERVER_PORT=9999」与「本文件刚填的 8787」。
CORUM_SERVER_PORT_GIVEN="${CORUM_SERVER_PORT:-}"
CORUM_SERVER_PORT="${CORUM_SERVER_PORT:-8787}"
CORUM_PG_IMAGE="${CORUM_PG_IMAGE:-postgres:16-alpine}"
CORUM_MC_IMAGE="${CORUM_MC_IMAGE:-minio/mc:latest}"

# 备份保留（RUNBOOK §5.3 是这组默认值的**唯一事实源**，这里只做镜像）：
#   7 日 + 4 周 = 11 份；按单份 ≤50 MB 估 ≈0.55 GB，占 25 G 可用盘的 <3%。
# 宿主磁盘只有约 25 G（X-10）⇒ **不要**把它改成「全留」，见 deploy/backup.sh 文件头。
KEEP_DAILY="${KEEP_DAILY:-${BACKUP_KEEP:-7}}"
KEEP_WEEKLY="${KEEP_WEEKLY:-4}"
BACKUP_KEEP="$KEEP_DAILY" # 旧名兼容（只被外部调用者读）
# 备份落点：宿主本地目录（不放进仓库；也不要把 env / 证书塞进来，RUNBOOK §5.4）
#
# ⚠️ **按项目分目录**（2026-11-28 修）：原来 prod 与 staging 共用 `/var/backups/corum`，
#    而 dump 文件名 `pg-<stamp>.dump` 里**没有项目标识**。后果是两条真实的危险：
#      ① 轮转按目录计数（保 7 日 + 4 周）⇒ staging 的备份会把 **prod 的备份挤掉**；
#      ② `restore.sh --latest` 不分项目 ⇒ 拿「最新一份」可能拿到**另一个项目**的库
#         ⇒ staging 数据被恢复进 prod（或反之），这是数据安全级的错。
#    所以默认落点改成 `<父目录>/<compose 项目名>`，轮转与 `--latest` 自然按项目隔离。
#    兼容：`CORUM_BACKUP_DIR` 仍可整体覆盖（显式指定时以调用者为准，不再拼项目名）。
#
# 注意：必须在 `apply_profile` **之后**算 —— `--staging` 会把 COMPOSE_PROJECT_NAME 改掉，
# 早算就会把 staging 的备份写进 prod 的目录（正是本修复要防的那件事）。
# 所以这里导出一个函数，`apply_profile` 末尾调一次，脚本入口也调一次（兜底）。
_backup_root="${CORUM_BACKUP_DIR:-/var/backups/corum}"
derive_backup_dir() {
  if [ -n "${CORUM_BACKUP_DIR:-}" ]; then
    # 显式落点以调用者为准 ⇒ 读**当前**的 CORUM_BACKUP_DIR，不要读 `_backup_root`：
    # 后者是本文件 source 那一刻拍下的快照。`restore.sh --dir <path>` 是**参数解析之后**才
    # 填这个变量的，读 `_backup_root` 就会把 `--dir` 静默丢掉（2026-11-29 坐实：带 --staging
    # 时 `--dir` 被 apply_profile → derive_backup_dir 覆盖，调用者以为指定了目录）。
    BACKUP_DIR="$CORUM_BACKUP_DIR"
  else
    BACKUP_DIR="$_backup_root/$COMPOSE_PROJECT_NAME"
  fi
  # 老布局（两项目混放）只有存在于父目录时才需要提示迁移；由 backup/restore 的启动检查打印。
  BACKUP_LEGACY_DIR="$_backup_root"
}
derive_backup_dir

# 老布局迁移提示（只提示、不自动搬）：2026-11-28 之前 prod 与 staging 共用
# `/var/backups/corum`，dump 里**没有项目标识**。自动搬会把「属于哪个项目」这件事
# 交给猜（文件名看不出），所以只打印可执行的判断方法，由运维按库名归位。
warn_legacy_backup_layout() {
  [ -d "${BACKUP_LEGACY_DIR:-}" ] || return 0
  [ -n "${CORUM_BACKUP_DIR:-}" ] && return 0   # 显式指定了落点 ⇒ 不按新布局判
  local legacy
  legacy="$(find "$BACKUP_LEGACY_DIR" -maxdepth 1 -name 'pg-*.dump' 2>/dev/null | head -1)"
  [ -n "$legacy" ] || return 0
  warn "备份目录还是**老布局**（多项目混放在 $BACKUP_LEGACY_DIR）：
  从现在起本项目的备份写到 $BACKUP_DIR（按项目分目录，轮转与 --latest 也按项目隔离）。
  老文件请按库名手工归位（脚本不替你猜「这份属于哪个项目」）：
    docker compose -p <项目> exec -T postgres pg_restore --list < <dump> | grep dbname
    mkdir -p $BACKUP_LEGACY_DIR/<项目名> && mv <dump>* $BACKUP_LEGACY_DIR/<项目名>/
  为什么必须分：混放时 staging 备份会挤掉 prod 备份，而 restore --latest 可能拿错项目。"
}

log() { printf '[deploy] %s\n' "$*"; }
warn() { printf '[deploy] WARN: %s\n' "$*" >&2; }
die() {
  printf '[deploy] ERROR: %s\n' "$*" >&2
  exit 1
}

# ── compose 形态判定（插件优先，回退独立可执行文件）──────────────────────────
detect_compose() {
  command -v docker >/dev/null 2>&1 || die "找不到 docker（先装 docker engine）"
  if docker compose version >/dev/null 2>&1; then
    COMPOSE=(docker compose)
  elif command -v docker-compose >/dev/null 2>&1; then
    COMPOSE=(docker-compose)
  else
    die "找不到 compose：装 docker compose 插件（服务器口径）或独立 docker-compose 可执行文件"
  fi
  local version
  version="$("${COMPOSE[@]}" version 2>/dev/null | head -1 || true)"
  log "compose = ${COMPOSE[*]}（$version）"
}

compose_cmd() {
  # `--env-file` 必须带：生产 compose 靠 `env_file:` 读服务环境，而 **dev** compose
  # 靠 `${POSTGRES_USER:?...}` 之类的**插值**（不给 --env-file 就渲染失败，ps/exec 一起哑掉）。
  # 顺序无所谓（都是顶层选项），但 env 文件必须在解析前就绪 ⇒ 只有 preflight 之后才可用。
  if [ -n "${ENV_FILE:-}" ]; then
    "${COMPOSE[@]}" -p "$COMPOSE_PROJECT_NAME" -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"
  else
    "${COMPOSE[@]}" -p "$COMPOSE_PROJECT_NAME" -f "$COMPOSE_FILE" "$@"
  fi
}

# ── 档位（prod / staging）───────────────────────────────────────────────────
# 两个档位的**全部**差异：项目名（卷/容器/网络互不覆盖）、env 文件、宿主端口。
# 必须在 `preflight` **之前**调用（env 文件是 preflight 才解析的）。
# 显式给过 `CORUM_SERVER_PORT` 的调用者仍然赢（`CORUM_SERVER_PORT=9999 deploy/staging.sh`）。
apply_profile() {
  # **档位常量**（唯一真相）：本项目是 prod 还是 staging。
  # 为什么不能靠「比较 `$COMPOSE_PROJECT_NAME` 与 `${CORUM_PROJECT:-<默认>}`」来判断：
  # 那个表达式在调用方给了 `CORUM_PROJECT` 时**两侧恒等**，于是判定恒落进某一支 ——
  # 2026-11-29 彩排实测到两处由此产生的缺陷（都用自定义项目名 `corum-rehearsal` 触发）：
  #   ① `deploy_release` 的发布验收会以 `--staging` 调用 verify-release.sh（探错端口，
  #      可能把 staging 的绿当成自己的绿 —— **假绿**）；
  #   ② `remember_current_image` 会把 `corum-cloud:previous`（prod 的人读回滚别名）
  #      重指到自定义项目的镜像（跨项目污染，与本工作线早前修过的同类）。
  # 真 prod/staging 命令不带 `CORUM_PROJECT`，所以当时不影响线上；但这是**随时会踩的雷**。
  DEPLOY_PROFILE="$1"
  export DEPLOY_PROFILE
  case "$1" in
    prod)
      COMPOSE_PROJECT_NAME="${CORUM_PROJECT:-corum-cloud-prod}"
      DEFAULT_ENV_FILE='.env.production'
      CORUM_SERVER_PORT="${CORUM_SERVER_PORT_GIVEN:-8787}"
      ;;
    staging)
      COMPOSE_PROJECT_NAME="${CORUM_PROJECT:-corum-cloud-staging}"
      DEFAULT_ENV_FILE='.env.staging'
      CORUM_SERVER_PORT="${CORUM_SERVER_PORT_GIVEN:-8788}"
      ;;
    *) die "apply_profile 只认 prod / staging（收到：$1）" ;;
  esac
  export COMPOSE_PROJECT_NAME CORUM_SERVER_PORT
  # 项目名可能刚被改（--staging）⇒ 备份落点必须跟着重算（见 derive_backup_dir 的注释）
  derive_backup_dir
}

# ── 密钥文件准入 ────────────────────────────────────────────────────────────
# 只判「键在不在、值非空」，**不读值、不打印值**（`grep -q '^KEY=.\+'`）。
REQUIRED_ENV_KEYS='
POSTGRES_USER POSTGRES_PASSWORD POSTGRES_DB
DATABASE_URL DATABASE_APP_PASSWORD DATABASE_URL_APP
MINIO_ROOT_USER MINIO_ROOT_PASSWORD
S3_ENDPOINT S3_BUCKET S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY
JWT_KEY_ID JWT_PRIVATE_KEY JWT_PUBLIC_KEY
IP_HASH_SALT
'

resolve_env_file() {
  local candidate="${CORUM_ENV_FILE:-}"
  if [ -z "$candidate" ]; then
    candidate="$PKG_DIR/$DEFAULT_ENV_FILE"
  elif [ "${candidate#/}" = "$candidate" ]; then
    # 相对路径按**包目录**解析（env 文件与 compose 同目录，compose 的 env_file 也这么解析）
    candidate="$PKG_DIR/$candidate"
  fi
  [ -f "$candidate" ] || die "缺少 env 文件：$candidate
  一条命令生成（随机口令 + Ed25519 密钥对 + 600 权限）：deploy/config.sh --gen
  生成后再按需改域名/端口等**非密钥**项（模板见 $PKG_DIR/.env.example 文件头）。"
  ENV_FILE="$candidate"
  export CORUM_ENV_FILE="$ENV_FILE" # compose 的 env_file 用它插值

  local perms
  perms=$(stat -c %a "$ENV_FILE" 2>/dev/null || stat -f %Lp "$ENV_FILE" 2>/dev/null || echo '?')
  case "$perms" in
    600 | 400) log "env 文件：$ENV_FILE（权限 $perms）" ;;
    '?') warn "读不到 $ENV_FILE 的权限位（stat 不可用），请自行确认是 600" ;;
    *) die "env 文件权限是 $perms，必须是 600：chmod 600 $ENV_FILE（里面全是口令与私钥）" ;;
  esac
}

# 读一个键的值（**只在需要真值的脚本内部用**：备份/恢复取 POSTGRES_USER/DB，
# 拼容器内连接串）。**绝不 log 出来**；调用方拿到值也不能打印。
# 解析规则与 dotenv 对齐到「够用」：跳过注释/空行，去掉一层成对引号。
env_value() {
  local key="$1" line
  line=$(grep -E "^[[:space:]]*${key}=" "$ENV_FILE" | tail -1) || return 1
  line="${line#*=}"
  line="${line%$'\r'}"
  case "$line" in
    \"*\") line="${line#\"}" && line="${line%\"}" ;;
    \'*\') line="${line#\'}" && line="${line%\'}" ;;
  esac
  printf '%s' "$line"
}

assert_env_keys() {
  local missing='' key
  for key in $REQUIRED_ENV_KEYS; do
    grep -Eq "^[[:space:]]*${key}=.+" "$ENV_FILE" || missing="$missing $key"
  done
  [ -z "$missing" ] || die "env 文件缺少（或值为空）必需键：$missing"

  # 驱动档位的两条硬判定（生产栈里没有这两个容器，配错就是静默坏掉）
  if grep -Eq '^[[:space:]]*MAIL_DRIVER=mailhog' "$ENV_FILE"; then
    if [ "$ENV_PROFILE" = dev ]; then
      log "MAIL_DRIVER=mailhog（dev 档：dev 栈本来就有 Mailhog，放行）"
    else
      die "MAIL_DRIVER=mailhog 不能用于生产栈（E-8a：生产 compose **不含**邮件容器）。
  生产档改为 MAIL_DRIVER=log（服务照常启动，只把邮件写进日志；Q-2 重裁后再接 smtp）。"
    fi
  fi
  if grep -Eq '^[[:space:]]*STORAGE_DRIVER=local' "$ENV_FILE"; then
    if [ "$ENV_PROFILE" = dev ]; then
      log "STORAGE_DRIVER=local（dev 档：dev 栈走本地盘，放行）"
    else
      warn "STORAGE_DRIVER=local：生产栈没有给本地盘挂卷，容器重建即丢。生产档应为 s3（MinIO 同机）。"
    fi
  fi
  if grep -Eq '^[[:space:]]*HOST=127\.0\.0\.1' "$ENV_FILE"; then
    if [ "$ENV_PROFILE" = dev ]; then
      log "HOST=127.0.0.1（dev 档：本机 dev 栈只绑回环，放行）"
    else
      die "HOST=127.0.0.1 会让 server 只在容器自己的回环上监听（反代与同网络容器都连不上）。生产档用 HOST=0.0.0.0。"
    fi
  fi

  # 对外基址：NODE_ENV=production 时**必需**且必须 https://
  # —— `resolveDeviceVerificationBaseUrl()` 在**装配期**判死（user_code 会出现在
  # `verificationUri` 上），漏配的后果是容器反复重启、healthz 永远不绿。值不打印。
  local public_base
  public_base="$(env_value PUBLIC_BASE_URL || true)"
  if [ "$ENV_PROFILE" != dev ]; then
    [ -n "$public_base" ] || die "env 缺少 PUBLIC_BASE_URL（生产必需）。
  原因：device-code 的 verificationUri 里带 user_code ⇒ 生产环境拒绝明文 http，装配期直接
  判死（进程起不来、healthz 不会绿）。例：PUBLIC_BASE_URL=https://www.corum-harness.com
  一条命令生成：deploy/config.sh --gen${STAGE_FLAG:-}"
    case "$public_base" in
      https://?*) log "对外基址：PUBLIC_BASE_URL 已配（https）" ;;
      *) die "PUBLIC_BASE_URL 必须是 https:// 开头（当前值不是；值不打印）" ;;
    esac
  fi
}

preflight() {
  detect_compose
  resolve_env_file
  assert_env_keys
  mkdir -p "$STATE_DIR"
  chmod 700 "$STATE_DIR" 2>/dev/null || true
}

# ── 镜像 tag ────────────────────────────────────────────────────────────────
default_image_tag() {
  if [ -n "${CORUM_IMAGE_TAG:-}" ]; then
    printf '%s' "$CORUM_IMAGE_TAG"
    return
  fi
  local sha
  sha=$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || echo nogit)
  if [ -n "$(git -C "$REPO_ROOT" status --porcelain 2>/dev/null | head -1)" ]; then
    sha="$sha-dirty"
  fi
  printf '%s' "$sha"
}

build_image() {
  local tag="$1"
  log "构建 corum-cloud:$tag（上下文=仓库根，多阶段；首次约 2-4 分钟）"
  docker build \
    -f "$PKG_DIR/Dockerfile" \
    --build-arg "NODE_IMAGE=${CORUM_NODE_IMAGE:-node:22-bookworm-slim}" \
    --build-arg "NPM_REGISTRY=${CORUM_NPM_REGISTRY:-https://registry.npmjs.org}" \
    -t "corum-cloud:$tag" \
    -t corum-cloud:latest \
    "$REPO_ROOT"
  log "镜像就绪：corum-cloud:$tag（并已指向 :latest）"
  # 非 root 是 OPS-1① 的硬判据，构建完就地验一次（uid 必须是 10001，不是 0）
  local uid
  uid=$(docker run --rm --entrypoint id "corum-cloud:$tag" -u)
  log "运行时 uid = $uid"
  [ "$uid" != '0' ] || die "镜像以 root 运行（uid=0）—— 与 OPS-1① 不符"
}

# ── 回滚点 ──────────────────────────────────────────────────────────────────
state_file() { printf '%s/%s.state' "$STATE_DIR" "$COMPOSE_PROJECT_NAME"; }

remember_current_image() {
  # 把「正在跑的那一版」钉成 corum-cloud:previous，供 rollback.sh 回退
  PREVIOUS_TAG=''
  local cid image_ref
  cid=$(compose_cmd ps -q server 2>/dev/null | head -1 || true)
  if [ -n "$cid" ]; then
    image_ref=$(docker inspect --format '{{.Config.Image}}' "$cid" 2>/dev/null || true)
    case "$image_ref" in
      corum-cloud:*)
        PREVIOUS_TAG="${image_ref#corum-cloud:}"
        # **别名必须按项目隔离**（2026-11-29 修）：原先无条件打 `corum-cloud:previous`，
        # 而这是个**全局 tag**，prod 与 staging 共用 ⇒ **部署 staging 会把 prod 的回滚指针改掉**。
        # 实测后果：我在 staging 上做负控（先部 step9 再部 step11c）之后，`corum-cloud:previous`
        # 变成了 step9 的镜像 —— 如果当时 prod 出事、有人照文档「回退到 previous」，就会把
        # staging 的镜像拉上生产。这与早前修过的「prod/staging 备份混同目录」是同一类跨项目污染。
        #
        # `rollback.sh` 本身**不读** 这个 tag（它用 state 里**按项目存**的 PREVIOUS_TAG），
        # 所以这个别名是给人看的 ⇒ 改它不影响自动回滚，只防止人被骗。
        local prev_alias='corum-cloud:previous'
        # 这一条与 ⑧ 的判据**不一样**，别把两者当成同一件事：
        #  · ⑧ 问的是「这次部署走的是哪个**档位**」⇒ `DEPLOY_PROFILE` 常量就够；
        #  · 这里问的是「这个项目是不是**真的 prod 那个项目**」⇒ 常量不够，必须**同时**看真实项目名。
        #    反例（2026-11-29 彩排实测）：`deploy/prod.sh` + `CORUM_PROJECT=corum-rehearsal2`
        #    ⇒ `DEPLOY_PROFILE=prod`，但项目名不是 `corum-cloud-prod` —— 只看常量就会把这
        #    项目的当前镜像打成 `corum-cloud:previous`，**改掉 prod 的人读回滚别名**。
        #    （我的第一版修复正是只看了常量 ⇒ 实测 run2 把 previous 从 step9 改指到了 step11c，
        #      由验收方发现并复原。）
        if [ "${DEPLOY_PROFILE:-prod}" != prod ] || [ "$COMPOSE_PROJECT_NAME" != corum-cloud-prod ]; then
          prev_alias="corum-cloud:previous-${COMPOSE_PROJECT_NAME#corum-cloud-}"
        fi
        docker tag "$image_ref" "$prev_alias"
        [ "$prev_alias" = 'corum-cloud:previous' ] || log "回滚别名（本项目）：$prev_alias（**不动 corum-cloud:previous**，那是 prod 的）"
        # 这一行必须报**真正被打的那个别名**：非 prod 项目打的是 per-project 别名，
        # 全局 `corum-cloud:previous` 根本没动 —— 写死成它就是在骗读日志的人
        # （2026-11-29 彩排实测：run2 日志里这行与上一行的「回滚别名（本项目）」自相矛盾）。
        log "回滚点：${prev_alias} = $PREVIOUS_TAG"
        ;;
      *) warn "当前 server 容器不是本脚本构建的镜像（$image_ref），不记回滚点" ;;
    esac
  else
    log "当前没有 running 的 server 容器（首次部署），无回滚点"
  fi
}

record_state() {
  local tag="$1"
  {
    printf 'TAG=%s\n' "$tag"
    printf 'PREVIOUS_TAG=%s\n' "${PREVIOUS_TAG:-}"
    printf 'DEPLOYED_AT=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf 'PROJECT=%s\n' "$COMPOSE_PROJECT_NAME"
    printf 'SERVER_PORT=%s\n' "$CORUM_SERVER_PORT"
    # 回滚要用**同一份** env 与 compose 文件：状态文件是唯一的传递通道
    printf 'ENV_FILE=%s\n' "$ENV_FILE"
    printf 'COMPOSE_FILE=%s\n' "$COMPOSE_FILE"
  } >"$(state_file)"
  log "部署状态：$(state_file)"
}

# 每次发布/回滚往同一个 TSV 追加一行 —— RUNBOOK 的「耗时记录」表就填这里的数据。
# 列：UTC 时间 / 动作 / 项目 / 镜像 tag / 耗时秒 / healthz 结果
deploy_log_write() {
  local action="$1" tag="$2" elapsed="$3" healthz="$4" file
  file="$STATE_DIR/deploy.log"
  [ -f "$file" ] ||
    printf '# ts\taction\tproject\ttag\telapsed_s\thealthz\n' >"$file"
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$action" "$COMPOSE_PROJECT_NAME" "$tag" "$elapsed" "$healthz" \
    >>"$file"
  log "耗时记录：$file（${action} ${elapsed}s，healthz=${healthz}）"
}

# 只判「docker 在且能连上守护进程」（build/备份这类**不需要** env 准入的动作）
require_docker() {
  command -v docker >/dev/null 2>&1 || die "找不到 docker（先装 docker engine 并启动）"
  docker info >/dev/null 2>&1 || die "docker 守护进程连不上：本机启动 Colima/Docker Desktop，服务器 systemctl start docker"
}

# compose 项目的网络名（备份清单要起一次性 mc 容器挂进同一网络）。
# 不写死 `<project>_default`：从**在跑的容器**反查，compose 版本/命名差异都不会猜错。
compose_network() {
  local svc="${1:-minio}" cid net
  cid=$(compose_cmd ps -q "$svc" 2>/dev/null | head -1 || true)
  [ -n "$cid" ] || return 1
  net=$(docker inspect --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$cid" 2>/dev/null | tr -d ' ' | awk '{print $1}')
  [ -n "$net" ] || return 1
  printf '%s' "$net"
}

read_state() {
  local file
  file="$(state_file)"
  [ -f "$file" ] || return 1
  # shellcheck disable=SC1090
  . "$file"
}

# ── 健康判定 ────────────────────────────────────────────────────────────────
wait_healthy() {
  local svc="$1" timeout="${2:-120}" waited=0 cid status
  while :; do
    cid=$(compose_cmd ps -q "$svc" 2>/dev/null | head -1 || true)
    if [ -n "$cid" ]; then
      status=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$cid" 2>/dev/null || echo unknown)
      if [ "$status" = healthy ] || [ "$status" = none ]; then
        log "$svc = $status"
        return 0
      fi
    fi
    waited=$((waited + 1))
    [ "$waited" -lt "$timeout" ] || die "$svc 在 ${timeout}s 内未 healthy（看：docker compose -p $COMPOSE_PROJECT_NAME -f $COMPOSE_FILE ps / logs $svc）"
    sleep 1
  done
}

http_ok() {
  local url="$1"
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --max-time 3 "$url" >/dev/null 2>&1
  else
    # 服务器上没有 curl 时的等价判据：在 server 容器内用 node 自带 fetch 探自己
    compose_cmd exec -T server node -e \
      "fetch('http://127.0.0.1:8787/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" \
      >/dev/null 2>&1
  fi
}

# 探活到绿为止；**超时返回 1（不 die）** —— 调用方要记下「没绿」这件事再决定（发布失败 /
# 回滚失败的区别对待），在函数内部直接退出会把那一步记录一起吞掉。
wait_healthz() {
  local timeout="${1:-120}" waited=0 url
  url="http://127.0.0.1:${CORUM_SERVER_PORT}/healthz"
  while :; do
    if http_ok "$url"; then
      log "healthz 绿：$url"
      return 0
    fi
    waited=$((waited + 1))
    if [ "$waited" -ge "$timeout" ]; then
      warn "${timeout}s 内 $url 仍未绿（看：docker compose -p $COMPOSE_PROJECT_NAME -f $COMPOSE_FILE logs --tail=80 server）"
      return 1
    fi
    sleep 1
  done
}

# 等 `readyz` 绿（依赖探针：DB + 对象存储）。
#
# 为什么回滚/发布要额外等它：`healthz` 只证明**进程活着**，`readyz` 才证明**依赖可用**
# （`/readyz` 在 DB 或存储挂掉时是 503，而 healthz 仍 200）。只等 healthz 会出现
# 「回滚报绿、但服务实际不可用」——那正是回滚预案最不该有的假绿。
# 2026-11-28 staging 跨版本回滚演练发现的轻微缺陷（rollback.sh 只探 healthz）。
wait_readyz() {
  local timeout="${1:-120}" waited=0 url
  url="http://127.0.0.1:${CORUM_SERVER_PORT}/readyz"
  while :; do
    if http_ok "$url"; then
      log "readyz 绿：$url"
      return 0
    fi
    waited=$((waited + 1))
    if [ "$waited" -ge "$timeout" ]; then
      warn "${timeout}s 内 $url 仍未绿（依赖未就绪：看 docker compose -p $COMPOSE_PROJECT_NAME -f $COMPOSE_FILE logs --tail=80 server 与 postgres/minio 健康）"
      return 1
    fi
    sleep 1
  done
}

run_migrations() {
  log "执行数据库迁移（空库即建表；已跑过的跳过 ⇒ 幂等）"
  compose_cmd run --rm --no-deps -T server \
    node packages/server/corum-cloud/dist/src/db/migrate.js
}

# ── 发布主路径（两条脚本共用）───────────────────────────────────────────────
# 参数：
#   --no-build           沿用本地已有的 corum-cloud:<tag>（升级时镜像已由 build-image.sh 产出）
#   --tag <tag>          指定 tag（默认 = git short sha，脏工作树加 -dirty）
#   （无参数）            构建 + 发布
# 也接受**预先设好的** `CORUM_IMAGE=corum-cloud:<tag>`（RUNBOOK §7 的回滚/换版口径）：
# 那时不再构建，直接用该 tag 起容器。
deploy_release() {
  local started=$SECONDS tag healthz=ok
  preflight
  tag="$(default_image_tag)"

  while [ $# -gt 0 ]; do
    case "$1" in
      --no-build)
        CORUM_SKIP_BUILD=1
        shift
        ;;
      --tag)
        tag="${2:?--tag 需要一个值}"
        shift 2
        ;;
      *) die "不认识的参数：$1（支持 --no-build / --tag <tag>）" ;;
    esac
  done

  # `CORUM_IMAGE=corum-cloud:<tag> deploy/prod.sh`：显式换版（回滚脚本也走这条）
  if [ -n "${CORUM_IMAGE:-}" ]; then
    case "$CORUM_IMAGE" in
      corum-cloud:*) tag="${CORUM_IMAGE#corum-cloud:}" ;;
      *) die "CORUM_IMAGE 必须是 corum-cloud:<tag>（收到的是 $CORUM_IMAGE）" ;;
    esac
    [ "$tag" != latest ] || die "CORUM_IMAGE=corum-cloud:latest 不是回滚/换版用法：请给明确的 tag"
    CORUM_SKIP_BUILD=1
    log "按 CORUM_IMAGE 指定版本：corum-cloud:$tag（跳过构建）"
  fi

  if [ "${CORUM_SKIP_BUILD:-0}" = 1 ]; then
    log "跳过构建，沿用镜像 corum-cloud:$tag"
    docker image inspect "corum-cloud:$tag" >/dev/null 2>&1 ||
      die "本地没有 corum-cloud:$tag —— 去掉 --no-build，或先 deploy/build-image.sh $tag"
  else
    build_image "$tag"
  fi

  remember_current_image
  # 重复部署**同一个 tag** 时回滚点就是它自己（回滚等于什么都没做）⇒ 早期识别、不记假回滚点。
  # 这种情况回滚只能靠 `--to <更早的那个 tag>`（`rollback.sh --list` 能列出来）。
  if [ -n "${PREVIOUS_TAG:-}" ] && [ "$PREVIOUS_TAG" = "$tag" ]; then
    warn "回滚点与本次镜像相同（corum-cloud:$tag）—— 这是**重复部署同一 tag**，没有有效的上一版。
  真要能回退，发布新版本时用不同的 tag（deploy/build-image.sh <新 tag> → deploy/${DEPLOY_SCRIPT_NAME:-prod.sh}）。"
    PREVIOUS_TAG=''
  fi
  export CORUM_IMAGE="corum-cloud:$tag"
  record_state "$tag"

  log "启动依赖容器（postgres / minio；**不含邮件容器**）"
  compose_cmd up -d postgres minio
  wait_healthy postgres 120
  wait_healthy minio 120

  run_migrations

  log "启动 server（镜像 corum-cloud:$tag，暴露 127.0.0.1:${CORUM_SERVER_PORT}）"
  compose_cmd up -d --no-deps server
  if ! wait_healthz "${CORUM_HEALTHZ_TIMEOUT:-120}"; then
    healthz=failed
  fi
  # healthz 只证明进程活着；依赖（DB/对象存储）挂掉时它仍是 200 而 readyz 是 503。
  # 不等 readyz 就会「部署报完成、服务实际不可用」（2026-11-28 演练发现的假绿，回滚路径已修，
  # 这里补上同一条）。台账里用 readyz-failed 区分「进程没起来」与「起来了但依赖不可用」。
  if [ "$healthz" = ok ] && ! wait_readyz "${CORUM_HEALTHZ_TIMEOUT:-120}"; then
    healthz=readyz-failed
  fi

  local elapsed=$((SECONDS - started))
  deploy_log_write deploy "$tag" "$elapsed" "$healthz"
  [ "$healthz" = ok ] ||
    die "server 起来了但 ${healthz} —— 不要继续后续步骤，先看日志再决定是否回滚（deploy/rollback.sh）。
  healthz=failed        ⇒ 进程没起来，看 docker compose logs --tail=120 server
  healthz=readyz-failed ⇒ 进程活着但依赖不可用（DB/存储），看 postgres/minio 健康与 /readyz"

  cat <<EOF

────────────────────────────────────────────────────────────
 部署完成（耗时 ${elapsed}s）
   项目      $COMPOSE_PROJECT_NAME
   env       $ENV_FILE
   镜像      corum-cloud:$tag（回滚点：${PREVIOUS_TAG:-无}）
   server    127.0.0.1:${CORUM_SERVER_PORT} → 容器内 :8787（对外只经反代 443）
   探活      http://127.0.0.1:${CORUM_SERVER_PORT}/healthz ✔
             http://127.0.0.1:${CORUM_SERVER_PORT}/readyz ✔（依赖就绪）
   下一步    nginx vhost 指向 127.0.0.1:${CORUM_SERVER_PORT}（见 reference/cert-deploy.md）
────────────────────────────────────────────────────────────
EOF

  # ⑧ 发布验收 —— healthz+readyz 只证明「进程活着且依赖可用」，**不证明镜像内容对不对**。
  # 2026-11-28 真踩过：staging 跑着旧镜像（供应链越权规则 0 处），包照样被接受，而部署脚本
  # 一路报成功。所以部署收尾必须核对镜像内容。
  # 跳过开关：CORUM_SKIP_VERIFY=1（仅用于「先上再验」的特殊场合，默认**不开**）。
  if [ "${CORUM_SKIP_VERIFY:-0}" = 1 ]; then
    warn "CORUM_SKIP_VERIFY=1 ⇒ 跳过发布验收（镜像内容未核对，这次「部署完成」不代表判据全绿）"
    return 0
  fi
  log "发布验收（十条判据；跳过请设 CORUM_SKIP_VERIFY=1）"
  local verify_arg=""
  # 用档位常量判（不要比项目名 —— 见 apply_profile 处 DEPLOY_PROFILE 的注释）
  [ "${DEPLOY_PROFILE:-prod}" = staging ] && verify_arg="--staging"
  if ! "$DEPLOY_DIR/verify-release.sh" $verify_arg; then
    die "部署已经切到 corum-cloud:$tag 且 healthz+readyz 都绿，但**发布验收有 FAIL**（见上面的表）。
  这通常意味着镜像内容与预期不符（拿错 tag / 某个修复没进镜像）。
  处置：看上面 FAIL 的具体条目；要回退：deploy/rollback.sh$([ -n "$verify_arg" ] && echo ' --staging') --to ${PREVIOUS_TAG:-<上一个 tag>}"
  fi
}