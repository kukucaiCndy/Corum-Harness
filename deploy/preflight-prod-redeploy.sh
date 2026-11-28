#!/usr/bin/env bash
# deploy/preflight-prod-redeploy.sh —— **只读**：现在能不能安全地把 prod 换到新镜像？
#
#   deploy/preflight-prod-redeploy.sh --tag step11c-20261128
#   deploy/preflight-prod-redeploy.sh --tag step11c-20261128 --staging-validated
#
# 退出码：0 = 可以部署；1 = 有 BLOCKER（别部署）；2 = 参数错
#
# ## 它是干什么的（以及不是什么）
#
# **不部署、不重启、不写任何东西** —— 只回答「按执行单上生产之前，前置齐了没」。
# 把这些条件从执行单的文字变成一条可执行命令，是因为它们是**只能靠人记得**的那类东西：
# 目标镜像在不在、回滚点还在不在、env 里那三个键有没有、当前 prod 是绿的还是已经带病。
#
# ## 判据分三档
#
# - **BLOCKER**：缺了就**不能**部署（目标镜像不存在 / 回滚点不存在 / env 缺键 / prod 当前不健康）
# - **WARN**：不挡部署，但要在部署记录里写一句（备份偏旧、磁盘紧张、没在 staging 验过）
# - **INFO**：现状快照（当前镜像、当前 verify 基线、镜像创建时间）
#
# ## 为什么「没在 staging 验过」是 WARN 而不是 BLOCKER
#
# 生产部署的正确判据是「这个镜像本身对不对」，而 `deploy/verify-release.sh` 在**切换之后**会核
# 镜像内容（门禁规则 / 写探针 / registry 读面）。所以「staging 验过」是**降低风险**而不是**必要条件**：
# 把它设成 BLOCKER 会让紧急热修没法走。但它值得 WARN —— 同一镜像先在 staging 跑通，
# 出问题的概率明显更低。

set -uo pipefail

# shellcheck source=lib/common.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

# common.sh 带 `set -euo pipefail`。本脚本是**预检器**：每条判据的失败要记成 BLOCKER/WARN 并继续，
# 而不是在第一个非零退出的命令上静默死掉。
# **这里真踩过**（2026-11-29 第一版）：最后一段 `baseline=$(verify-release.sh | grep ...)` ——
# verify-release.sh 对 prod（有 6 条 FAIL）返回 **1** ⇒ 命令替换失败 ⇒ set -e 把整个脚本带走，
# 表格一行都没打印、退出码 1、**没有任何错误信息**。看图的人只会以为「脚本没输出」。
# 同类坑此前也踩过：`grep -c` 无命中返回 1。所以这里显式关掉 errexit，判据由 BLOCKER 计数负责。
set +e +o pipefail

TAG=""
STAGING_VALIDATED=0
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help) sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    --tag) TAG="${2:?--tag 需要一个镜像 tag，如 step11c-20261128}"; shift 2 ;;
    --staging-validated) STAGING_VALIDATED=1; shift ;;
    *) echo "[preflight] 不认识的参数：$1" >&2; exit 2 ;;
  esac
done
[ -n "$TAG" ] || { echo "[preflight] 必须给 --tag <镜像 tag>（要部署哪个）" >&2; exit 2; }

apply_profile prod
# 注意：**不调 preflight()** —— 它会 mkdir STATE_DIR。"只读"就得真的只读。
detect_compose
ENV_FILE="$PKG_DIR/$DEFAULT_ENV_FILE"
[ -f "$ENV_FILE" ] || { echo "[preflight] BLOCKER 缺 env 文件：$ENV_FILE" >&2; exit 1; }

BLOCK=0
WARNS=0
ROWS=()

row() { ROWS+=("$(printf '%-8s | %-44s | %s' "$1" "$2" "$3")"); }
blocker() { BLOCK=$((BLOCK + 1)); row BLOCKER "$1" "$2"; }
warn() { WARNS=$((WARNS + 1)); row WARN "$1" "$2"; }
ok() { row PASS "$1" "$2"; }
info() { row INFO "$1" "$2"; }

# ── ① 目标镜像存在？ ────────────────────────────────────────────────────────
if docker image inspect "corum-cloud:$TAG" >/dev/null 2>&1; then
  created="$(docker image inspect "corum-cloud:$TAG" --format '{{.Created}}' 2>/dev/null | cut -c1-19)"
  ok "目标镜像存在 corum-cloud:$TAG" "created $created"
  uid_of="$(docker run --rm --entrypoint sh "corum-cloud:$TAG" -c 'id -u' 2>/dev/null | tr -d '\r')"
  if [ -n "$uid_of" ] && [ "$uid_of" != 0 ]; then
    ok "目标镜像运行期 uid ≠ 0" "uid=$uid_of"
  else
    blocker "目标镜像运行期 uid ≠ 0" "uid=${uid_of:-?}（镜像有问题或起不来）"
  fi
else
  blocker "目标镜像存在 corum-cloud:$TAG" "本地没有 —— 先在服务器 build（build-image.sh）或 save/load"
fi

# ── ② 回滚点存在？（fail-closed：没有就明确说，别指望 rollback.sh 能猜）────────
CID="$(compose_cmd ps -q server 2>/dev/null | head -1)"
CURRENT_IMAGE=""
[ -n "$CID" ] && CURRENT_IMAGE="$(docker inspect "$CID" --format '{{.Config.Image}}' 2>/dev/null)"
CURRENT_TAG="${CURRENT_IMAGE##*:}"
info "prod 当前镜像" "${CURRENT_IMAGE:-<无容器>}"

if [ -n "$CURRENT_TAG" ]; then
  if docker image inspect "$CURRENT_IMAGE" >/dev/null 2>&1; then
    ok "回滚点（当前镜像仍在本地）" "corum-cloud:$CURRENT_TAG"
  else
    blocker "回滚点（当前镜像仍在本地）" "corum-cloud:$CURRENT_TAG 不在本地 ⇒ 换过去就回不来了"
  fi
  if [ "$CURRENT_TAG" = "$TAG" ]; then
    warn "本次要部署的 tag 与当前相同" "$TAG（幂等重跑；verify 会核内容是否真对）"
  fi
else
  blocker "能读到 prod 当前镜像" "找不到 server 容器 —— 先确认栈在（compose ps）"
fi

# ── ③ env 里三个键（**不打印值**）────────────────────────────────────────────
env_has() { grep -qE "^$1=.+" "$ENV_FILE" 2>/dev/null; }
# 键名必须与 src/config.ts 一致（**第一版写的是 JWT_ED25519_PRIVATE_KEY —— 那个键不存在**，
# 于是明明 env 齐全却报 BLOCKER。假 BLOCKER 比漏检查更糟：它会让人去改一个不需要改的东西）。
for key in DATABASE_URL_APP JWT_PRIVATE_KEY JWT_PUBLIC_KEY PUBLIC_BASE_URL; do
  if env_has "$key"; then ok "env 有 $key" "（非空，不回显）"; else blocker "env 有 $key" "缺失或为空"; fi
done
# 这两个影响门禁与告警判据：缺了不挡部署，但要记账
for key in PLUGIN_HOST_VERSION ALERT_WEBHOOK_URL; do
  if env_has "$key"; then ok "env 有 $key" "（非空）"; else warn "env 有 $key" "空 ⇒ 对应判据会降级（见 RUNBOOK §9.8）"; fi
done
perms="$(stat -c %a "$ENV_FILE" 2>/dev/null || stat -f %Lp "$ENV_FILE" 2>/dev/null)"
case "$perms" in 600 | 400) ok "env 文件权限" "$perms" ;; *) warn "env 文件权限" "${perms:-?}（应为 600）" ;; esac

# ── ④ prod 当前健康？ ──────────────────────────────────────────────────────
BASE="http://127.0.0.1:${CORUM_SERVER_PORT}"
for path in healthz readyz; do
  code="$(curl -s -m 8 -o /dev/null -w '%{http_code}' "$BASE/$path" 2>/dev/null || echo 000)"
  if [ "$code" = 200 ]; then ok "prod /$path" "$code"; else blocker "prod /$path" "$code（**当前就不健康**，先处置再谈升级）"; fi
done

# ── ⑤ 备份新鲜度（**WARN**：属运维状态，不挡发布，理由见 verify-release.sh 的 warn_row）──
if deploy/backup.sh --check-freshness >/dev/null 2>&1; then
  ok "备份新鲜度" "在阈值内"
else
  warn "备份新鲜度" "偏旧或从未成功 —— **部署前手动跑一次** deploy/backup.sh"
fi

# ── ⑥ 磁盘余量（新镜像要落盘）──────────────────────────────────────────────
avail_pct="$(df -P /var/lib/docker 2>/dev/null | awk 'NR==2 {gsub("%","",$5); print $5}' || echo '')"
if [ -n "$avail_pct" ] && [ "$avail_pct" -lt 85 ]; then
  ok "docker 分区使用率" "${avail_pct}%"
else
  warn "docker 分区使用率" "${avail_pct:-?}%（≥85% 时新镜像可能落不下）"
fi

# ── ⑦ 这个镜像在 staging 验过吗（WARN，理由见文件头）────────────────────────
if [ "$STAGING_VALIDATED" = 1 ]; then
  ok "同镜像已在 staging 验过" "（由 --staging-validated 声明）"
else
  warn "同镜像已在 staging 验过" "未声明 —— 加 --staging-validated；不加也能部署，但切换后全靠 verify-release 兜"
fi

# ── ⑧ 现状基线快照（不判 PASS/FAIL，只是记录）───────────────────────────────
if [ -x "$DEPLOY_DIR/verify-release.sh" ]; then
  baseline="$("$DEPLOY_DIR/verify-release.sh" 2>/dev/null | grep -E '^ PASS [0-9]+ / FAIL' | tail -1 || true)"
  info "切换前 prod verify 基线" "${baseline:-（读不到）}"
fi

# ── 输出 ────────────────────────────────────────────────────────────────────
echo
echo "════════════════════════════════════════════════════════════════════════════"
echo " prod 重部署预检（**只读**，未部署/未重启/未写入）　目标：corum-cloud:$TAG"
echo "════════════════════════════════════════════════════════════════════════════"
printf '%s\n' "${ROWS[@]}"
echo "────────────────────────────────────────────────────────────────────────────"
if [ "$BLOCK" = 0 ]; then
  echo " 结论：**可以部署**（BLOCKER 0 / WARN $WARNS）"
  echo
  echo " 部署命令："
  # **必须带 --no-build**（2026-11-29 修正）：不带它时 `prod.sh` 会走 build 步骤，
  # 用**同一个 tag 重新构建** ⇒ 覆盖掉 staging 刚验过的那个镜像（新 image ID，
  # 「已在 staging 验过」的保证随之作废），而命令行看起来完全正常。
  # 本脚本此前打印的是不带 --no-build 的版本 —— 那是个会在关键时刻咬人的错误建议。
  echo "   cd /opt/corum && ./deploy/prod.sh --no-build --tag $TAG"
  echo "   （**别去掉 --no-build**：去掉会用同一 tag 重新构建，覆盖已在 staging 验过的镜像）"
  echo " 它会：切镜像 → 等 healthz+readyz → **自动跑 verify-release.sh**（镜像内容不对就判失败）"
  echo " 回滚命令（若中途反悔）："
  echo "   cd /opt/corum && ./deploy/rollback.sh --to ${CURRENT_TAG:-<上一个 tag>}"
else
  echo " 结论：**不要部署**（BLOCKER $BLOCK / WARN $WARNS）—— 先解决上面的 BLOCKER"
fi
echo "════════════════════════════════════════════════════════════════════════════"

[ "$BLOCK" = 0 ] || exit 1
