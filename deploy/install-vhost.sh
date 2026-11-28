#!/usr/bin/env bash
# deploy/install-vhost.sh —— 把 `deploy/nginx/corum-harness.conf` 装进**外部** nginx 容器
#
#   deploy/install-vhost.sh                       # 装进默认的 name-helper-nginx
#   deploy/install-vhost.sh --check               # 只比对仓内与容器内的差异，不改
#   CORUM_NGINX_CONTAINER=其他容器名 deploy/install-vhost.sh
#
# ## 为什么需要这个脚本（一个真实的脆弱点）
#
# corum 的 vhost 住在**别人的** nginx 容器里（`name-helper-nginx`）。那个容器的 bind-mount
# 只有 `ssl/` 目录与 `name-helper.conf` **两个**，`conf.d/` 其余文件都在容器可写层 ⇒
# **容器一旦重建，corum 的 vhost 就没了**，整条对外入口直接断（且没有任何提示）。
#
# 所以：**配置的源在仓里**（`deploy/nginx/corum-harness.conf`），容器里那份是运行期副本；
# 重建容器后跑一次本脚本即可恢复。这与 `deploy/{staging,prod}-tls/` 是同一类处置。
#
# ## 为什么不直接 bind-mount 进 name-helper
#
# 那要改 name-helper 的 compose 并重建它 —— 它服务**别的线上项目**。本仓的纪律是
# 「corum 的反代是**加法**外挂，绝不改 name-helper 的既有配置」。所以走 `docker cp` + reload，
# 把「可复现的源」放在仓里，而不是把别人的容器变成我们的配置载体。
#
# ## 前置：网络连通
#
# vhost 用 `resolver + 变量` 形式按**请求时**解析 `corum-cloud-prod-server`，这要求
# name-helper 容器**接入** corum 的 compose 网络：
#   docker network connect corum-cloud-prod_default name-helper-nginx
# 该动作幂等（已连接会报 already exists，脚本按成功处理）。网络名可用
# `docker inspect <corum 容器>` 查，或用 `--network` 显式给。

set -euo pipefail

# shellcheck source=lib/common.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

NGINX_CONTAINER="${CORUM_NGINX_CONTAINER:-name-helper-nginx}"
VHOST_NAME='corum-harness.conf'
NETWORK="${CORUM_NGINX_NETWORK:-corum-cloud-prod_default}"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/nginx/$VHOST_NAME"
DEST="/etc/nginx/conf.d/$VHOST_NAME"

MODE=install
case "${1:-}" in
  -h | --help) sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  --check) MODE=check ;;
  '') MODE=install ;;
  *) die "不认识的参数：$1（--check / 无参数=安装）" ;;
esac

command -v docker >/dev/null 2>&1 || die "找不到 docker"
[ -f "$SRC" ] || die "仓里没有 $SRC —— 这是配置的**源**，不该缺失"
docker inspect "$NGINX_CONTAINER" >/dev/null 2>&1 ||
  die "容器 $NGINX_CONTAINER 不存在。这是**外部** nginx（默认 name-helper-nginx）；
  如果你换了反代容器，用 CORUM_NGINX_CONTAINER=<名字> 指定。"

# 跨平台 md5（macOS 是 md5，Linux 是 md5sum）——本机跑 --check 也要能用
file_md5() {
  if command -v md5sum >/dev/null 2>&1; then md5sum "$1" | cut -d" " -f1
  else md5 -q "$1"; fi
}
src_sum="$(file_md5 "$SRC")"
container_sum="$(docker exec "$NGINX_CONTAINER" sh -c "test -f $DEST && md5sum $DEST | cut -d' ' -f1 || echo MISSING" 2>/dev/null | tr -d '\r')"

case "$MODE" in
  check)
    log "容器 $NGINX_CONTAINER 里的 $DEST："
    log "  仓内（源）  $src_sum"
    log "  容器内      $container_sum"
    if [ "$src_sum" = "$container_sum" ]; then
      log "一致 ✅（容器重建后按需重跑本脚本即可恢复）"
    else
      warn "不一致 —— 可能是被手改过，或容器刚重建（配置丢了）。按需执行：deploy/install-vhost.sh"
    fi
    exit 0
    ;;
esac

# ① 网络（幂等）
if docker network inspect "$NETWORK" >/dev/null 2>&1; then
  if docker inspect "$NGINX_CONTAINER" --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{"\n"}}{{end}}' |
    grep -qx "$NETWORK"; then
    log "网络已连接：$NGINX_CONTAINER → $NETWORK"
  else
    if docker network connect "$NETWORK" "$NGINX_CONTAINER" 2>/dev/null; then
      log "已把 $NGINX_CONTAINER 接入网络 $NETWORK（vhost 用 resolver 按请求解析上游，靠它）"
    else
      warn "接入网络 $NETWORK 失败（可能已连接或权限不足）：vhost 仍会装上，但上游可能解析不到。
  手工核：docker inspect $NGINX_CONTAINER --format '{{range \$k,\$v := .NetworkSettings.Networks}}{{\$k}} {{end}}'"
    fi
  fi
else
  warn "网络 $NETWORK 不存在 —— 若你用的是别的项目名，给 CORUM_NGINX_NETWORK=<网络名>。"
fi

# ② 拷配置（**先写临时名再 mv**：避免 nginx 在写入过程中被 reload 读到半个文件）
docker cp "$SRC" "$NGINX_CONTAINER:/tmp/$VHOST_NAME.corum-tmp" >/dev/null
docker exec "$NGINX_CONTAINER" sh -c "cp /tmp/$VHOST_NAME.corum-tmp $DEST && rm -f /tmp/$VHOST_NAME.corum-tmp"
log "已拷入 $DEST（$src_sum）"

# ③ 语法检查 + reload（语法不过就**不 reload**，保住还在服务的旧配置语义）
if ! docker exec "$NGINX_CONTAINER" nginx -t 2>&1 | tail -2; then
  die "nginx -t 失败 —— 已拷入但**未 reload**。修好 $SRC 后重跑，或先把容器内 $DEST 恢复（备份在容器外没有，见 RUNBOOK §9.7）"
fi
docker exec "$NGINX_CONTAINER" nginx -s reload
log "已 reload"

cat <<EOF

────────────────────────────────────────────────────────────
 vhost 安装完成
   容器      $NGINX_CONTAINER（**外部**容器，corum 的配置是加法外挂）
   源        deploy/nginx/$VHOST_NAME（md5 $src_sum）
   容器内    $DEST
   网络      $NETWORK（vhost 靠 resolver 按请求解析 $VHOST_NAME 的上游）
   验证      curl -sS -o /dev/null -w '%{http_code}\\n' --resolve \\
               www.corum-harness.com:443:127.0.0.1 https://www.corum-harness.com/healthz
   提醒      **容器重建后要重跑本脚本**；--check 可随时比对仓内与容器内是否一致
────────────────────────────────────────────────────────────
EOF
