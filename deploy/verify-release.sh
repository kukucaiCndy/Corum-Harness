#!/usr/bin/env bash
# deploy/verify-release.sh —— 一次跑完「这次发布到底成不成」的全部判据
#
#   deploy/verify-release.sh                # 验 prod
#   deploy/verify-release.sh --staging      # 验 staging
#   deploy/verify-release.sh --prod         # 显式（等价于不带参数）
#
# 退出码：0 = 无 FAIL（可能有 WARN）；1 = 有 FAIL（逐条打印，**不跳过任何一条**）
#
# PASS = 产物判据通过；FAIL = 产物判据不通过（会挡住发布）；WARN = 运维状态提示，
# **不挡发布**（例如备份新鲜度 —— 那是每日自检 cron 的职责，不该拿它拦一次正确的发布）。
#
# ## 为什么需要它
#
# 发布/回滚脚本已经会等 `healthz + readyz`（2026-11-28 收口），但**镜像内容对不对**、
# **新门禁规则在不在**、**备份链路还活着吗**，这三类问题只有当班的人手工逐条查 ——
# 而漏查的后果是「部署报成功、运行时才发现某个修复没上线」（本工作线真踩过：
# staging 跑着旧镜像，供应链越权规则 0 处，包照样被接受）。
#
# 本脚本把这些判据固定成一套，**发布后跑一次就是证据**：每条给 PASS/FAIL + 实测值。
#
# ## 判据从哪来（都对应一条已登记的修复）
#
# | 判据 | 凭什么 |
# |---|---|
# | healthz / readyz | 进程活着 + 依赖可用（healthz 单独不算成功） |
# | readyz 的 storage 部分 | 必须是**写探针**（`storage.put`），只 `head` 是旧的假绿形态 |
# | registry 读面 `@corum/plugin-sdk` | 新代码 200、旧代码 404 —— 最省事的「新旧镜像」指纹 |
# | 门禁三条规则在镜像里 | 越权/幽灵安装/host range；缺则说明镜像过期 |
# | 启动日志 `gateHostVersion` | 门禁的宿主版本基准真的读到了（不是降级跳过） |
# | 备份新鲜度 | 备份链路还活着（`--check-freshness`） |

set -uo pipefail

# shellcheck source=lib/common.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

# common.sh 带 `set -euo pipefail`。本脚本是**验证器**：每条判据的失败都要被记录成 FAIL
# 并继续跑下一条，而不是让脚本在第一个非零退出的命令上静默死掉（那会把「某条判据 fail」
# 伪装成「脚本没输出」——第一版就踩了这个坑：`grep -c` 无命中返回 1 ⇒ 静默退出、零输出）。
# 所以这里显式关掉 errexit；`set -u` 保留（未定义变量还是要炸，那是真 bug）。
set +e +o pipefail

STAGING=0
for arg in "$@"; do
  case "$arg" in
    -h | --help) sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    --staging) STAGING=1 ;;
    --prod) STAGING=0 ;;
    *) die "不认识的参数：$arg（--staging / --prod / 无参数=prod）" ;;
  esac
done

apply_profile "$([ "$STAGING" = 1 ] && echo staging || echo prod)"
# **必须用 preflight 而不是 require_docker**：`COMPOSE` 数组（`docker compose` vs 独立
# `docker-compose`）是在 `detect_compose()` 里建立的，而 `require_docker` 只查 docker 可用性
# ⇒ 只调后者会让 `compose_cmd` 展开成 `-p ...` 直接报 `-p: command not found`，且我原先
# 用 `2>/dev/null` 把这条错误吞了，表现成「所有镜像内判据凭空 FAIL」。
# preflight 一并做 detect_compose + resolve_env_file + assert_env_keys，正是本脚本需要的。
preflight

BASE="http://127.0.0.1:${CORUM_SERVER_PORT}"
PASS=0
FAIL=0
WARN=0
declare -a ROWS=()

row() { # row <判定> <项> <实测>
  if [ "$1" = PASS ]; then PASS=$((PASS + 1)); else FAIL=$((FAIL + 1)); fi
  ROWS+=("$(printf '%-4s | %-46s | %s' "$1" "$2" "$3")")
}

# 告警行：**不计入 FAIL、不影响退出码**。用于「属于运维状态而非本次发布产物」的判据。
# 为什么分开：部署门禁判的是**镜像/配置这个产物对不对**。把「备份链路是否新鲜」算成 FAIL，
# 会让一次本来正确的发布因为无关的 ops 状态被拦住（例如全新机器还没跑过第一次备份、
# 或备份阈值 30h 刚好过期）—— 那种拦截会逼值班的人用 CORUM_SKIP_VERIFY 一把全跳，
# 连真正的产物判据也一起丢掉。所以这一条只提示，改由每日自检 cron 负责报警。
warn_row() { # warn_row <项> <实测>
  WARN=$((WARN + 1))
  ROWS+=("$(printf '%-4s | %-46s | %s' WARN "$1" "$2")")
}

code_of() { curl -s -m 8 -o /dev/null -w '%{http_code}' "$1" 2>/dev/null || echo 000; }

# ① healthz（**不算成功**，只是前提）
h="$(code_of "$BASE/healthz")"
[ "$h" = 200 ] && row PASS 'healthz 200（进程活着）' "$h" || row FAIL 'healthz 200（进程活着）' "$h"

# ② readyz + storage 部分必须是写探针
r_body="$(curl -s -m 8 "$BASE/readyz" 2>/dev/null || true)"
r_code="$(printf '%s' "$r_body" | grep -q '"ok":true' && echo 200 || echo "$(code_of "$BASE/readyz")")"
[ "$r_code" = 200 ] && row PASS 'readyz 200（依赖可用）' 200 || row FAIL 'readyz 200（依赖可用）' "$r_code"

# 镜像里 ready.js 用的是 put/delete 还是只有 head —— 直接看产物（比看响应可靠）
READY_JS='/app/packages/server/corum-cloud/dist/src/http/ready.js'
if compose_cmd exec -T server sh -c "test -f $READY_JS" >/dev/null 2>&1; then
  n_put="$(compose_cmd exec -T server sh -c "grep -c 'storage.put' $READY_JS" 2>/dev/null | tr -d '\r')"
  n_del="$(compose_cmd exec -T server sh -c "grep -c 'storage.delete' $READY_JS" 2>/dev/null | tr -d '\r')"
  if [ "${n_put:-0}" -ge 1 ] && [ "${n_del:-0}" -ge 1 ]; then
    row PASS 'readyz 存储探针是**写删**（非只读 head）' "put=${n_put} delete=${n_del}"
  else
    row FAIL 'readyz 存储探针是**写删**（非只读 head）' "put=${n_put:-0} delete=${n_del:-0}（旧形态，写满/只读时假绿）"
  fi
else
  row FAIL "镜像内 ready.js 可读（$READY_JS）" '找不到文件'
fi

# ③ 新旧镜像指纹：registry 读面
fp="$(code_of "$BASE/api/v1/registry/@corum%2Fplugin-sdk")"
[ "$fp" = 200 ] && row PASS 'registry 读面 @corum/plugin-sdk = 200（新代码）' "$fp" ||
  row FAIL 'registry 读面 @corum/plugin-sdk = 200（新代码）' "$fp（404 = 旧镜像，第三方插件装不上）"

# ④ 门禁三条规则在镜像里
SPEC='/app/scripts/verify-plugin-spec.mjs'
for rule in C.1-BUNDLE-PATCH-OVERRIDE-DENIED C.1-BUNDLE-PATCH-NO-INSERT C.1-HOST-UNSATISFIED; do
  n="$(compose_cmd exec -T server sh -c "grep -c '$rule' $SPEC" 2>/dev/null | tr -d '\r')"
  [ "${n:-0}" -ge 1 ] && row PASS "门禁规则在镜像里：$rule" "${n} 处" ||
    row FAIL "门禁规则在镜像里：$rule" "0 处（镜像过期）"
done

# ⑤ 启动日志里的 gateHostVersion（门禁宿主版本基准真读到了）
#
# **必须从日志开头找，不能扫 tail**：这行只在进程启动时打印一次。扫 `--tail=400` 的话，
# 跑一阵子业务日志就把它挤出窗口 ⇒ 判据**自己会抖**（2026-11-29 实测：容器重启 27 分钟后
# 同一条命令从 PASS 变 FAIL，而镜像和 env 一个字节都没变）。
# `docker logs <id>` 从流开头输出、`grep -m1` 命中即退出 ⇒ 启动行在开头，读得又快又准；
# 拿不到 cid 时退回 tail（至少不至于把「查不了」判成「没有」）。
cid="$(compose_cmd ps -q server 2>/dev/null | head -1)"
if [ -n "$cid" ]; then
  gv_line="$(docker logs "$cid" 2>&1 | grep -m1 -o '"gateHostVersion":"[^"]*"' || true)"
else
  gv_line="$(compose_cmd logs --tail=2000 server 2>/dev/null | grep -m1 -o '"gateHostVersion":"[^"]*"' || true)"
fi
if [ -n "$gv_line" ]; then
  row PASS '启动日志 gateHostVersion 已生效' "$gv_line"
else
  row FAIL '启动日志 gateHostVersion 已生效' \
    '启动日志里没有（PLUGIN_HOST_VERSION 未设 ⇒ 门禁的宿主版本判据被降级跳过）'
fi

# ⑥ runtime uid（非 root 镜像）
uid="$(compose_cmd exec -T server sh -c 'id -u' 2>/dev/null | tr -d '\r')"
[ -n "$uid" ] && [ "$uid" != 0 ] && row PASS '运行期 uid ≠ 0' "uid=$uid" ||
  row FAIL '运行期 uid ≠ 0' "uid=${uid:-?}"

# ⑦ 备份新鲜度（同一 profile 的备份目录）
# ⑥b TLS 入口证书到期 —— 2026-11-29 加。理由：这台机的证书**没有自动续期**，
# 而且我们**没有巡检** —— 顺带发现同机另一个项目的证书已经过期约 6 周都没人发现
# （`server/EVIDENCE/cross-project-expired-cert-observed.md`）。这类失效只有靠判据盯。
# 分级：>90 天 PASS；30–90 天 WARN（该续了）；<=30 天 FAIL（快断）；握手不通 ⇒ WARN（入口未必处处启用，不误挡发布）。
TLS_PORT=8443; [ "$STAGING" = 1 ] || TLS_PORT=8444
cert_end="$(echo | timeout 8 openssl s_client -connect "127.0.0.1:${TLS_PORT}" \
  -servername www.corum-harness.com 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)"
if [ -z "$cert_end" ]; then
  warn_row "TLS 入口(:$TLS_PORT) 证书可读" '握手不通或入口未跑（内测/正式入口未必处处启用）'
else
  days_left=$(( ( $(date -d "$cert_end" +%s 2>/dev/null || echo 0) - $(date +%s) ) / 86400 ))
  if [ "$days_left" -le 30 ]; then
    row FAIL "TLS 证书剩余天数(:$TLS_PORT)" "${days_left} 天（notAfter=$cert_end）—— 立刻续期，且只能用 DNS-01（HTTP-01 被 SNI 拦截挡住）"
  elif [ "$days_left" -le 90 ]; then
    warn_row "TLS 证书剩余天数(:$TLS_PORT)· 该续了" "${days_left} 天（notAfter=$cert_end）"
  else
    row PASS "TLS 证书剩余天数(:$TLS_PORT)" "${days_left} 天（notAfter=$cert_end）"
  fi
fi

# ⑦ 备份新鲜度 —— **只告警，不阻塞发布**（理由见 warn_row 的注释）
if deploy/backup.sh $([ "$STAGING" = 1 ] && echo --staging) --check-freshness >/dev/null 2>&1; then
  row PASS '备份新鲜度（--check-freshness）' '在阈值内'
else
  warn_row '备份新鲜度（--check-freshness）· 不阻塞发布' "$(deploy/backup.sh $([ "$STAGING" = 1 ] && echo --staging) --check-freshness 2>&1 | tail -1 | cut -c1-80)"
fi

cat <<EOF

════════════════════════════════════════════════════════════
 发布验证 · 项目 $COMPOSE_PROJECT_NAME · 镜像 $(compose_cmd ps -q server 2>/dev/null | head -1 | xargs -r docker inspect --format '{{.Config.Image}}' 2>/dev/null || echo '?')
════════════════════════════════════════════════════════════
 结果 | 判据（WARN 不影响退出码）                       | 实测
------+------------------------------------------------+------
$(printf '%s\n' "${ROWS[@]}")
════════════════════════════════════════════════════════════
 PASS $PASS / FAIL $FAIL / WARN $WARN
════════════════════════════════════════════════════════════
EOF

[ "$FAIL" = 0 ] || exit 1
