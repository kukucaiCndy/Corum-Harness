#!/usr/bin/env bash
# deploy/config.sh —— 生产 env 的**生成**与**校验**（OPS-1②；一条命令，600 权限）
#
#   # ① 生成（首次部署第 1 步）：随机口令 + Ed25519 密钥对 + chmod 600
#   deploy/config.sh --gen                 # → packages/server/corum-cloud/.env.production
#   deploy/config.sh --gen --staging       # → packages/server/corum-cloud/.env.staging
#   deploy/config.sh --gen --force         # 覆盖已存在的文件（会轮换掉口令与密钥对！）
#
#   # ② 校验（部署前必跑；只读，不改任何文件，失败即非 0）
#   deploy/config.sh                       # 生产档
#   deploy/config.sh --staging             # 准生产档
#
# 校验会判这些（任一不满足即 die）：
#   · env 文件存在且权限是 600（里面全是口令与私钥）
#   · 必需键齐全且非空（POSTGRES_* / DATABASE_URL* / MINIO_* / S3_* / JWT_* / IP_HASH_SALT）
#   · 生产档**不含** `MAIL_DRIVER=mailhog`（E-8a：生产 compose 没有邮件容器）
#   · `HOST` 不是 127.0.0.1（否则服务只在容器回环上监听，反代连不上）
#   · `compose config` 能渲染（语法 + 变量插值都成立）
#   · 渲染结果里**没有 mailhog**（服务名 / 镜像名都不许出现）
#   · 三个服务的 `mem_limit` 就是内存预算（server 512m / postgres 768m / minio 512m，X-10）
#   · server 端口只绑 127.0.0.1
#   · 渲染结果里**不含任何口令值**（密钥只走 env 文件，不进 config 输出 / inspect）
#
# 纪律：本脚本**不打印任何 env 值**，只报键名与判定结果。
#
# 生成的 env 只是**可用的起点**：域名/邮件/告警 webhook 这类非密钥项按需再改
# （键的含义见包内 .env.example 与 server/API.md §7 的 [prod] 列）。

set -euo pipefail

# shellcheck source=lib/common.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

GEN=0
FORCE=0
STAGING=0
CHECK_ONLY=0
ENV_TARGET=''

usage() {
  sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --gen) GEN=1 ;;
    --force) FORCE=1 ;;
    --staging) STAGING=1 ;;
    --env)
      ENV_TARGET="${2:?--env 需要一个路径}"
      shift
      ;;
    --check) CHECK_ONLY=1 ;;
    -h | --help) usage 0 ;;
    *) die "不认识的参数：$1（--gen / --force / --staging / --env <path> / --check）" ;;
  esac
  shift
done

if [ "$STAGING" = 1 ]; then
  apply_profile staging
  STAGE_FLAG=' --staging'
  DEPLOY_SCRIPT='staging.sh'
else
  apply_profile prod
  STAGE_FLAG=''
  DEPLOY_SCRIPT='prod.sh'
fi

# ── 生成 ────────────────────────────────────────────────────────────────────
# 用 awk 的 ENVIRON 而不是 `-v`：值里有反斜杠（JWT PEM 折行后是字面量 `\n`），
# `awk -v` 会把 `\n` 解释成真换行，ENVIRON 原样保留。
set_kv() {
  local file="$1" key="$2" value="$3"
  KEY="$key" VALUE="$value" awk '
    BEGIN { k = ENVIRON["KEY"]; v = ENVIRON["VALUE"] }
    !done && index($0, k "=") == 1 { print k "=" v; done = 1; next }
    { print }
    END { if (!done) print k "=" v }
  ' "$file" >"$file.tmp" && mv "$file.tmp" "$file"
}

hex32() { openssl rand -hex 24; }

# PEM 折成单行（字面量 \n），dotenv 会还原成真换行；env 值要过 dotenv/shell 两道
fold_pem() { awk '{ printf "%s\\n", $0 }'; }

# 门禁的宿主版本基准（`PLUGIN_HOST_VERSION` ⇒ C.1-HOST-UNSATISFIED 的比对基准）。
# 取值 = 本仓 `packages/desktop/package.json` 的 version —— 与门禁脚本 `hostVersion()`
# **同一个事实源**（手填必然漂移，而漂移的方向刚好是假绿：值落后于真实宿主 ⇒ 新宿主装不了的
# 旧 range 包会被放行）。读不到 ⇒ 输出空串，由调用方留空并 warn（= 该判据降级跳过，不假红）。
repo_desktop_version() {
  local manifest="$REPO_ROOT/packages/desktop/package.json"
  [ -f "$manifest" ] || return 0
  sed -n 's/^  "version": "\([^"]*\)".*$/\1/p' "$manifest" | head -n1
}

generate_env() {
  command -v openssl >/dev/null 2>&1 || die "找不到 openssl（生成口令/密钥对必须用它）"

  local target="${ENV_TARGET:-$PKG_DIR/$DEFAULT_ENV_FILE}"
  case "$target" in
    /*) : ;;
    *) target="$PKG_DIR/$target" ;;
  esac

  if [ -f "$target" ] && [ "$FORCE" != 1 ]; then
    die "$target 已存在（不覆盖：--force 会轮换口令与 JWT 密钥对，正在跑的服务会失配）。
  只想校验它：deploy/config.sh                    （生产档）
  确认要重建：deploy/config.sh --gen --force"
  fi

  local template="$PKG_DIR/.env.example"
  [ -f "$template" ] || die "缺少模板：$template"

  local profile_label='生产' db_name='corum_prod' bucket='corum-plugins-prod' issuer='corum-harness'
  local public_base_url='https://www.corum-harness.com'
  if [ "$STAGING" = 1 ]; then
    profile_label='准生产（staging）'
    db_name='corum_staging'
    bucket='corum-plugins-staging'
    issuer='corum-harness-staging'
    public_base_url='https://staging.corum-harness.com'
  fi

  local pg_pw app_pw minio_pw salt keyid tmpdir
  pg_pw="$(hex32)"
  app_pw="$(hex32)"
  minio_pw="$(hex32)"
  salt="$(openssl rand -hex 32)"
  keyid="${ISSUER_HINT:-corum}-$(openssl rand -hex 4)"

  tmpdir="$(mktemp -d)"
  # shellcheck disable=SC2064
  trap "rm -rf '$tmpdir'" EXIT
  openssl genpkey -algorithm ED25519 -out "$tmpdir/priv.pem" 2>/dev/null ||
    die "openssl genpkey ED25519 失败（openssl 版本过旧？需要 ≥1.1.1）"
  openssl pkey -in "$tmpdir/priv.pem" -pubout -out "$tmpdir/pub.pem" 2>/dev/null ||
    die "openssl pkey -pubout 失败"

  # 先落一个**只有属主可读**的临时文件，最后 mv 到位：避免半成品出现「世界可读」窗口
  local staging_file="$target.tmp.$$"
  (umask 077 && cp "$template" "$staging_file")

  # ── 运行档位 ──
  set_kv "$staging_file" NODE_ENV production
  set_kv "$staging_file" HOST 0.0.0.0 # 反代/同网络容器要连得进来（127.0.0.1 是容器自己的回环）
  set_kv "$staging_file" PORT 8787
  set_kv "$staging_file" LOG_LEVEL info
  # 生产**必需**且必须 https（device-code 的 verificationUri 里带 user_code ⇒ 明文即判死，
  # 漏配的后果是进程起不来）。域名按本实例口径给默认值，换域名后手工改这一行。
  set_kv "$staging_file" PUBLIC_BASE_URL "$public_base_url"

  # ── 数据库（容器名 = compose 服务名 postgres；口令用 hex，免 URL 转义）──
  set_kv "$staging_file" POSTGRES_USER corum
  set_kv "$staging_file" POSTGRES_PASSWORD "$pg_pw"
  set_kv "$staging_file" POSTGRES_DB "$db_name"
  set_kv "$staging_file" DATABASE_URL "postgresql://corum:${pg_pw}@postgres:5432/${db_name}"
  set_kv "$staging_file" DATABASE_APP_PASSWORD "$app_pw"
  set_kv "$staging_file" DATABASE_URL_APP "postgresql://corum_app:${app_pw}@postgres:5432/${db_name}"

  # ── JWT（EdDSA / Ed25519）──
  set_kv "$staging_file" JWT_KEY_ID "$keyid"
  set_kv "$staging_file" JWT_PRIVATE_KEY "\"$(fold_pem <"$tmpdir/priv.pem")\""
  set_kv "$staging_file" JWT_PUBLIC_KEY "\"$(fold_pem <"$tmpdir/pub.pem")\""
  set_kv "$staging_file" JWT_ISSUER "$issuer"
  set_kv "$staging_file" JWT_AUDIENCE corum-desktop
  set_kv "$staging_file" JWT_VERIFY_KEYS "'{}'"

  # ── 隐私盐 ──
  set_kv "$staging_file" IP_HASH_SALT "$salt"

  # ── 对象存储：生产栈用**同机 MinIO**（S3 驱动，端点走 compose 服务名）──
  set_kv "$staging_file" STORAGE_DRIVER s3
  set_kv "$staging_file" STORAGE_LOCAL_ROOT /app/var/storage
  set_kv "$staging_file" MINIO_ROOT_USER corum_minio
  set_kv "$staging_file" MINIO_ROOT_PASSWORD "$minio_pw"
  set_kv "$staging_file" S3_ENDPOINT http://minio:9000
  set_kv "$staging_file" S3_REGION us-east-1
  set_kv "$staging_file" S3_BUCKET "$bucket"
  set_kv "$staging_file" S3_ACCESS_KEY_ID corum_minio
  set_kv "$staging_file" S3_SECRET_ACCESS_KEY "$minio_pw"
  set_kv "$staging_file" S3_FORCE_PATH_STYLE true

  # ── 邮件：生产栈**没有**邮件容器（E-8a）⇒ 只能 log ──
  set_kv "$staging_file" MAIL_DRIVER log
  set_kv "$staging_file" MAILHOG_UI_URL ''

  # ── 门禁档位（市场收外部作者包）──
  set_kv "$staging_file" GATE_PROFILE third-party

  # ── 门禁的宿主版本基准（C.1-HOST-UNSATISFIED）──
  # **每次发版抬这个值**：它落后于真实宿主时，新宿主装不了的旧 range 包会在市场侧被放行
  # （服务端容器里没有 packages/desktop，门禁脚本自己读不到宿主版本 ⇒ 该判据恒跳过）。
  # 取值不手填：从 packages/desktop/package.json 读（与脚本 hostVersion() 同一事实源）。
  local host_version
  host_version="$(repo_desktop_version)"
  if [ -z "$host_version" ]; then
    warn "读不到 packages/desktop/package.json 的 version ⇒ PLUGIN_HOST_VERSION 留空：
  C.1-HOST-UNSATISFIED 在服务端会**降级跳过**（不覆盖当前宿主的包将被放行）。
  若这就是目标宿主版本未知的状态，可接受；否则手工把它填成当前应用版本（形如 0.8.3）。"
  fi
  set_kv "$staging_file" PLUGIN_HOST_VERSION "$host_version"

  # ── TLS 由反代强制（OPS-1⑩：nginx 侧 301/308 + X-Forwarded-Proto） ──
  set_kv "$staging_file" SECURITY_ENFORCE_HTTPS true

  chmod 600 "$staging_file"
  mv "$staging_file" "$target"
  chmod 600 "$target"

  # 生成完立刻自校一次（同一套断言，避免「生成了个起不来的 env」）
  ENV_FILE="$target"
  export CORUM_ENV_FILE="$target"
  assert_env_keys

  cat <<EOF

────────────────────────────────────────────────────────────
 已生成 ${profile_label} env：$target（权限 600）
   项目名     $COMPOSE_PROJECT_NAME
   数据库     $db_name（容器内 postgres:5432；宿主不映射端口）
   对象存储   s3 → http://minio:9000 / bucket $bucket
   邮件驱动   log（生产栈没有邮件容器）
   密钥       PostgreSQL / corum_app / MinIO 口令 + Ed25519 密钥对 + IP_HASH_SALT 均为现场随机
   下一步     deploy/config.sh$STAGE_FLAG     # 校验（含「没有 mailhog」断言）
              deploy/build-image.sh <tag>  &&  deploy/$DEPLOY_SCRIPT --no-build --tag <tag>
────────────────────────────────────────────────────────────
EOF

  # 已有数据卷时**必须**提醒：PG 的 initdb 只在空卷上跑 ⇒ 新口令不会改掉卷里已有的
  # `corum` 角色口令，而 DATABASE_URL 已经换了新口令 ⇒ 迁移/启动全部认证失败。
  if command -v docker >/dev/null 2>&1 &&
    docker volume inspect "${COMPOSE_PROJECT_NAME}_pgdata" >/dev/null 2>&1; then
    warn "项目 $COMPOSE_PROJECT_NAME 已有数据卷 ${COMPOSE_PROJECT_NAME}_pgdata：
  这份 env 里的数据库口令是**新生成**的，而卷里 PG 的角色口令仍是旧的（initdb 只在空卷上跑）
  ⇒ 迁移与 healthz 会认证失败。二选一：
    · 保留旧口令：把 $target 的 POSTGRES_PASSWORD / DATABASE_URL* / DATABASE_APP_PASSWORD 改回旧值；
    · 从零开始：docker compose -p $COMPOSE_PROJECT_NAME ... down -v（**会删数据**，先备份）。"
  fi

  # 生成的 env 含私钥 ⇒ 提醒它不进备份包（RUNBOOK §5.4）
  warn "请不要把 $target 放进备份目录、文档或工单（单独加密保管，见 RUNBOOK §5.4）"
}

# ── 校验 ────────────────────────────────────────────────────────────────────
# `compose config` 会把 `mem_limit: 768m` 归一成字节数（805306368）⇒ 两边都换算成字节再比。
mem_to_bytes() {
  local v="$1"
  case "$v" in
    *[mM]) echo "$((${v%[mM]} * 1048576))" ;;
    *[gG]) echo "$((${v%[gG]} * 1073741824))" ;;
    *[kK]) echo "$((${v%[kK]} * 1024))" ;;
    *) echo "$v" ;;
  esac
}

# 从 `compose config` 的 YAML 里切出某个服务的块（缩进 2 空格的服务名）
service_block() {
  awk -v want="$1" '
    /^services:/ { in_services = 1; next }
    in_services && /^[a-zA-Z_]/ { in_services = 0 }
    in_services && $0 ~ "^  " want ":$" { in_block = 1; print; next }
    in_block && /^  [a-zA-Z_.-]+:$/ { in_block = 0 }
    in_block { print }
  '
}

check_config() {
  preflight
  require_docker

  log "渲染 compose 配置（-p $COMPOSE_PROJECT_NAME -f ${COMPOSE_FILE#"$REPO_ROOT"/}）"
  local cfg
  cfg="$(compose_cmd config 2>&1)" || {
    printf '%s\n' "$cfg" >&2
    die "compose config 失败：语法或变量插值有问题（见上面输出）"
  }

  # 服务名清单（渲染结果里 `services:` 下缩进 2 空格的键）
  local svc_names='' svc missing='' extra=''
  svc_names="$(printf '%s\n' "$cfg" | awk '
    /^services:/ { in_services = 1; next }
    in_services && /^[a-zA-Z_]/ { in_services = 0 }
    in_services && /^  [a-zA-Z_.-]+:$/ { gsub(/[ :]/, ""); printf "%s ", $0 }
  ')"

  # ① 没有邮件容器（E-8a）—— 判**服务名与镜像**，不是判整份 YAML 里有没有 "mailhog" 字样：
  #    env_file 会被 compose 解析进 environment（`MAILHOG_UI_URL` 这类键名必然出现），
  #    按字符串判会把一个正确的 env 判死。
  case " $svc_names " in
    *mailhog*) die "生产 compose 出现了 mailhog 服务（E-8a：生产栈**不含**邮件容器；mailhog 只在 dev 栈 docker-compose.yml）" ;;
  esac
  if printf '%s\n' "$cfg" | grep -E '^[[:space:]]*image:' | grep -qi 'mailhog'; then
    die "生产 compose 用了 mailhog 镜像（E-8a：生产栈不含邮件容器）"
  fi
  log "断言通过：服务里没有 mailhog（E-8a）"

  # ② 三个服务齐、且只有这三个
  for svc in postgres minio server; do
    case " $svc_names " in *" $svc "*) : ;; *) missing="$missing $svc" ;; esac
  done
  [ -z "$missing" ] || die "compose 渲染结果缺少服务：$missing（实际：$svc_names）"
  for svc in $svc_names; do
    case "$svc" in
      postgres | minio | server) : ;;
      *) extra="$extra $svc" ;;
    esac
  done
  [ -z "$extra" ] || die "生产 compose 只该有 postgres / minio / server，多出：$extra"

  # ③ 内存限额（X-10 硬要求；不设限会 OOM）
  local expect svc_block limit
  for spec in 'postgres:768m' 'minio:512m' 'server:512m'; do
    svc="${spec%%:*}"
    expect="${spec#*:}"
    svc_block="$(printf '%s\n' "$cfg" | service_block "$svc")"
    limit="$(printf '%s\n' "$svc_block" | awk '/^[[:space:]]*mem_limit:/ {print $2; exit}')"
    [ -n "$limit" ] || die "$svc 没有 mem_limit（X-10：宿主 3.6 GiB / 可用约 2.3 GiB，不设限会 OOM）"
    # 渲染结果可能是字节数（768m → "805306368"），也可能保留原样（"768m"）⇒ 归一后比
    limit_n="$(printf '%s' "$limit" | tr -d '\"')"
    [ "$(mem_to_bytes "$limit_n")" = "$(mem_to_bytes "$expect")" ] ||
      die "$svc 的 mem_limit 是 $limit_n，预算要求 $expect（X-10）"
    log "内存限额 $svc = $expect（渲染值 $limit_n）"
  done

  # ④ server 端口只绑 127.0.0.1（对外只有反代 443）
  #    渲染结果是长格式：mode / host_ip / target / published / protocol
  local host_ip published
  host_ip="$(printf '%s\n' "$cfg" | service_block server | awk '/^[[:space:]]*host_ip:/ {print $2; exit}')"
  published="$(printf '%s\n' "$cfg" | service_block server | awk '/^[[:space:]]*published:/ {gsub(/"/, "", $2); print $2; exit}')"
  [ -n "$published" ] || die "server 没有 published 端口（反代连不上容器内的 8787）"
  [ "$host_ip" = '127.0.0.1' ] ||
    die "server 端口 host_ip = '${host_ip:-（未设，= 0.0.0.0）}'：对外入口只能是反代的 443，容器端口只绑回环"
  log "端口绑定 127.0.0.1:${published}（不暴露公网）"

  # ⑤ 三个服务都要有 healthcheck（compose 的依赖等待靠它）
  for svc in postgres minio server; do
    printf '%s\n' "$cfg" | service_block "$svc" | grep -q 'healthcheck:' ||
      die "$svc 没有 healthcheck"
  done
  log "三服务 healthcheck 齐"

  # ⑥ 密钥的**唯一来源是 env 文件**：compose 文件（源文件）里既不许有口令明文，
  #    也不许用 `${KEY}` 插值密钥 —— 插值会让值出现在 `docker compose config` 的顶层
  #    变量解析里，而 env_file 只在该服务块内出现，泄漏面小得多（且源文件本身可入库）。
  #    注：`compose config` 会把 env_file 解析进 environment（这是 compose 的行为，
  #    所以渲染结果里**有**口令值）⇒ 本断言查的是**源文件**，不是渲染结果。
  local key value leaks=''
  for key in POSTGRES_PASSWORD DATABASE_APP_PASSWORD MINIO_ROOT_PASSWORD S3_SECRET_ACCESS_KEY JWT_PRIVATE_KEY IP_HASH_SALT; do
    if grep -Fq -- "\${${key}}" "$COMPOSE_FILE" || grep -Fq -- "\${${key}:" "$COMPOSE_FILE"; then
      leaks="$leaks \${${key}}"
    fi
    value="$(env_value "$key" || true)"
    # 太短的值不判（避免误判）；口令都是 ≥32 字符的随机串
    if [ -n "$value" ] && [ "${#value}" -ge 16 ] && grep -Fq -- "$value" "$COMPOSE_FILE"; then
      leaks="$leaks ${key}=<明文>"
    fi
  done
  [ -z "$leaks" ] || die "compose 源文件里找到密钥：$leaks
  ⇒ 密钥只走 env_file（`env_file: [${CORUM_ENV_FILE:+$}...]`），不要在 compose 里插值或写明文"
  log "断言通过：compose 源文件不含任何口令/私钥（只引用 env 文件）"

  # ⑦ C.1 的宿主版本基准（**可选键**，未设不算失败，但必须说出来）：没配 ⇒ 服务端门禁的
  #    `C.1-HOST-UNSATISFIED` 降级跳过（服务端容器里没有 packages/desktop，脚本自己读不到
  #    宿主版本）⇒ 不覆盖当前宿主的包会被放行、approve 后永不加载。这是**沉默的假绿**，
  #    所以宁可每次校验都打一行，而不是等用户报「插件装了不生效」才去查。
  local gate_host
  gate_host="$(env_value PLUGIN_HOST_VERSION || true)"
  if [ -z "$gate_host" ]; then
    warn "PLUGIN_HOST_VERSION 未设 ⇒ 服务端门禁 C.1-HOST-UNSATISFIED **降级跳过**：
  不覆盖当前宿主版本的包会被放行、approve 后永不加载（宿主 checkCompat() 判 incompatible）。
  没有「目标宿主版本」时这是可接受的；有就填成当前应用版本（形如 0.8.3，每次发版跟着抬）。"
  else
    log "门禁宿主版本基准 PLUGIN_HOST_VERSION = $gate_host（C.1-HOST-UNSATISFIED 生效）"
  fi

  # ⑧ PUBLIC_BASE_URL 的主机名必须**能解析**（否则客户端装不上任何插件）。
  #    为什么重要：packument 的 `dist.tarball` 是服务端用 PUBLIC_BASE_URL 拼的**绝对 URL**
  #    （`domains/market/registry.ts` 明确「不读请求头」）。基址主机名解析不到 ⇒ `pnpm add`
  #    直接 ENOTFOUND ⇒ 市场「点安装」必然失败，而报错出现在客户端、看起来像插件坏了。
  #    实测代价（2026-11-28 staging）：`PUBLIC_BASE_URL=https://staging.corum-harness.com`
  #    是 NXDOMAIN、nginx 也无该 vhost ⇒ 完整闭环必须临时改基址 + 本机 TLS 终止才跑通。
  #    判 warn 不判 die：备案/域名没到位时它**本来就解析不到**（已知状态，非配置错误），
  #    但每次校验都要说出来，别等用户报「装不上」才查。
  local base_url base_host
  base_url="$(env_value PUBLIC_BASE_URL || true)"
  if [ -z "$base_url" ]; then
    warn "PUBLIC_BASE_URL 未设 ⇒ device-code 回环地址与 dist.tarball 基址拼不出来：
  生产档必须设成「客户端实际会用的那个入口」（HTTPS 绝对地址）。"
  else
    base_host="$(printf '%s' "$base_url" | sed -E 's#^[a-zA-Z]+://##; s#/.*$##; s#:[0-9]+$##')"
    if printf '%s' "$base_host" | grep -Eq '^(127\.|localhost$|\[?::1\]?)'; then
      log "PUBLIC_BASE_URL 指向回环（$base_host）——只适用于本机/隧道自测；分发给他人时客户端装不上"
    elif { command -v getent >/dev/null 2>&1 && getent hosts "$base_host" >/dev/null 2>&1; } ||
      { command -v python3 >/dev/null 2>&1 && python3 -c 'import socket,sys; socket.getaddrinfo(sys.argv[1], None)' "$base_host" >/dev/null 2>&1; }; then
      log "PUBLIC_BASE_URL 主机名可解析：$base_host"
    else
      warn "PUBLIC_BASE_URL 的主机名解析不到：$base_host
  ⇒ packument 的 dist.tarball 会指向这个解析不到的主机，客户端 pnpm add 直接 ENOTFOUND、
    市场「点安装」必然失败（报错在客户端，容易被当成插件坏了）。
  ⇒ 两条出路：① 给该域名配解析 + 443 证书反代到 127.0.0.1:${published}（推荐，客户端零改动）；
     ② 内测期把 PUBLIC_BASE_URL 改成测试者实际会用的入口（隧道/LAN 地址）。"
    fi
  fi

  # ⑨ 告警投递通道（OPS-2）：`ALERT_WEBHOOK_URL` 未设 ⇒ 5xx 告警**只写结构化日志**
  #    （level:50 ALERT）⇒ 等于「只有会去看容器日志的人知道」。这是与 ⑦⑧ 同族的假绿：
  #    门禁/演练都写着「告警真响过一次」，而线上根本没有投递通道。
  #    2026-11-28 实测：staging 与 production 两个 env 里都没有这个键。
  #    判 warn 不判 die：内测期接受「告警不出机器」是合理选择；但每次校验必须说出来。
  local alert_hook
  alert_hook="$(env_value ALERT_WEBHOOK_URL || true)"
  if [ -z "$alert_hook" ]; then
    warn "ALERT_WEBHOOK_URL 未设 ⇒ 5xx 窗口告警**只写结构化日志**，外部无人收到：
  容器里的 ALERT 行没人看 ⇒ 实际等于「没有告警」。
  若这是有意为之（内测期不出机器）可忽略；否则填一个入站 webhook（Slack / 钉钉 / 自建 receiver）。
  自检：看容器日志里有没有 ALERT 行（docker compose -p $COMPOSE_PROJECT_NAME logs --tail=200 server | grep ALERT）"
  else
    log "告警投递通道已配（ALERT_WEBHOOK_URL，值不打印：URL 里常带频道密钥）"
  fi

  # 汇总（只报结构，不报值）
  local total
  total="$(printf '%s\n' "$cfg" | awk '/^services:/{f=1;next} f && /^[a-zA-Z_]/{f=0} f && /^  [a-zA-Z_.-]+:$/ {c++} END{print c+0}')"
  cat <<EOF

────────────────────────────────────────────────────────────
 compose 配置校验通过
   项目      $COMPOSE_PROJECT_NAME
   env       $ENV_FILE（权限 600）
   文件      ${COMPOSE_FILE#"$REPO_ROOT"/}
   服务      $(printf '%s\n' "$cfg" | awk '/^services:/{f=1;next} f && /^[a-zA-Z_]/{f=0} f && /^  [a-zA-Z_.-]+:$/ {gsub(/[ :]/,""); printf "%s ", $0}')（共 $total 个）
   mailhog   **不存在**（E-8a）
   内存限额  postgres 768m / minio 512m / server 512m（X-10）
   下一步    deploy/build-image.sh <tag>  →  deploy/$DEPLOY_SCRIPT --no-build --tag <tag>
────────────────────────────────────────────────────────────
EOF
}

if [ "$GEN" = 1 ]; then
  generate_env
else
  check_config
fi
