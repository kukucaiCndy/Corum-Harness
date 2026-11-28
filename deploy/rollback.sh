#!/usr/bin/env bash
# deploy/rollback.sh —— 回退到**上一个镜像 tag** 并探活到绿（OPS-1⑦）
#
#   deploy/rollback.sh                 # 回到上一次发布前的那一版（回滚点来自 state 文件）
#   deploy/rollback.sh --to <tag>      # 指定要回退到的 tag
#   deploy/rollback.sh --list          # 只列出本地有哪些 tag 与当前/回滚点
#   deploy/rollback.sh --dry-run       # 打印会做什么，不动容器
#   deploy/rollback.sh --staging       # 对 staging 项目操作（默认 prod）
#
# 回滚**只换镜像**（数据卷、迁移都不动）：这是 RUNBOOK §7 冻结的口径。
# 如果新版本带了**改写数据**的迁移，回退镜像会得到「代码旧、结构新」的库 ——
# 那种情况走 `deploy/restore.sh`（备份恢复），并先停服留证，见 RUNBOOK §7 末尾。
#
# 回滚点是怎么来的：`deploy/prod.sh` / `staging.sh` 在**替换容器之前**把正在跑的那版
# 钉成 `corum-cloud:previous`，并把 TAG / PREVIOUS_TAG 写进
# `$STATE_DIR/<project>.state`（默认 `~/.corum-cloud/`，在仓库外 ⇒ 换工作树不丢）。

set -euo pipefail

# shellcheck source=lib/common.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

TARGET=''
LIST_ONLY=0
DRY_RUN=0
STAGING=0
# 没有记录的「回滚点」时，是否允许按镜像列表**猜**一个目标。
# 默认 **不允许**（fail-closed）：`docker images` 的 tag 顺序不保证是创建顺序，同镜像双别名
# 更会让顺序任意 ⇒ 事故中静默选错版本，比直接报错危险得多。
ASSUME_PREVIOUS=0

usage() {
  sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --to)
      TARGET="${2:?--to 需要一个 tag}"
      shift
      ;;
    --list) LIST_ONLY=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --staging) STAGING=1 ;;
    --assume-previous) ASSUME_PREVIOUS=1 ;;
    -h | --help) usage 0 ;;
    *) die "不认识的参数：$1（--to <tag> / --list / --dry-run / --staging / --assume-previous）" ;;
  esac
  shift
done

apply_profile "$([ "$STAGING" = 1 ] && echo staging || echo prod)"

require_docker

# state 文件是回滚点的唯一来源；里面有 ENV_FILE / COMPOSE_FILE ⇒ 回滚用**同一份**配置
STATE_TAG=''
STATE_PREV=''
if read_state; then
  STATE_TAG="${TAG:-}"
  STATE_PREV="${PREVIOUS_TAG:-}"
  if [ -n "${ENV_FILE:-}" ]; then export CORUM_ENV_FILE="$ENV_FILE"; fi
  if [ -n "${SERVER_PORT:-}" ]; then CORUM_SERVER_PORT="$SERVER_PORT"; export CORUM_SERVER_PORT; fi
  log "部署状态：$(state_file)（当前 $STATE_TAG，回滚点 ${STATE_PREV:-无}）"
else
  warn "没有部署状态文件 $(state_file) —— 回滚点未知，只能靠 --to 指定（或看 --list）"
fi

# 当前在跑的镜像（state 缺失/过期时的兜底事实源）
RUNNING_TAG=''
cid="$(compose_cmd ps -q server 2>/dev/null | head -1 || true)"
if [ -n "$cid" ]; then
  ref="$(docker inspect --format '{{.Config.Image}}' "$cid" 2>/dev/null || true)"
  case "$ref" in corum-cloud:*) RUNNING_TAG="${ref#corum-cloud:}" ;; esac
fi
CURRENT_TAG="${RUNNING_TAG:-$STATE_TAG}"

# 可回退的候选：本地 corum-cloud:* 镜像（排除 latest / previous 这类别名）
CANDIDATES="$(docker images --format '{{.Tag}}' corum-cloud 2>/dev/null |
  grep -v -E '^(latest|previous.*|failed-.*)$' | grep -v '^<none>$' || true)"

if [ "$LIST_ONLY" = 1 ]; then
  log "本地 corum-cloud 镜像（tag / 创建时间）："
  docker images corum-cloud --format '  {{.Tag}}\t{{.CreatedAt}}' 2>/dev/null | sort -k2 || true
  cat <<EOF

 当前在跑        ${CURRENT_TAG:-（没有 server 容器）}
 回滚点(previous) ${STATE_PREV:-（无）}
 候选（非别名）   $(printf '%s' "$CANDIDATES" | tr '\n' ' ')
EOF
  exit 0
fi

preflight

# ── 决定目标 tag ────────────────────────────────────────────────────────────
if [ -z "$TARGET" ]; then
  TARGET="$STATE_PREV"
  if [ -z "$TARGET" ]; then
    # 没有记录的上一版：**默认 fail-closed**（见 ASSUME_PREVIOUS 的注释）。
    # 唯一例外是「候选恰好只有一个」——那不含猜测成分，允许并说清。
    cand_lines="$(printf '%s\n' "$CANDIDATES" | grep -v -x "${CURRENT_TAG:-__none__}" | grep -v '^$' || true)"
    cand_count="$(printf '%s' "$cand_lines" | grep -c . || true)"
    if [ "$cand_count" = 1 ]; then
      TARGET="$cand_lines"
      log "没有记录的回滚点，但候选只有一个 ⇒ 回退到 corum-cloud:$TARGET（无歧义）"
    elif [ "$ASSUME_PREVIOUS" = 1 ] && [ "$cand_count" -gt 1 ]; then
      TARGET="$(printf '%s' "$cand_lines" | head -1)"
      warn "没有记录的回滚点，按 --assume-previous 从镜像列表选了 corum-cloud:$TARGET —— **这是猜测**：
  docker images 的 tag 顺序不保证是创建顺序，同镜像双别名时顺序任意。
  回滚后请立刻核对版本：corum-cloud:$TARGET 是否就是你要的那个（deploy/rollback.sh --list）。"
    else
      die "没有记录的「回滚点」，且候选${cand_count:+有 $cand_count 个}⇒ 拒绝猜测（fail-closed）。
  为什么拒绝：docker images 的 tag 顺序不保证是创建顺序，双别名时更任意 ——
  事故中静默选错版本比报错更危险。
  怎么办：
    ① 先看有哪些版本与创建时间：deploy/rollback.sh --list
    ② 明确指定目标：            deploy/rollback.sh --to <tag>
    ③ 确实要按列表猜（知道自己在做什么）：deploy/rollback.sh --assume-previous"
    fi
  fi
fi

TARGET="${TARGET#corum-cloud:}"
[ "$TARGET" != latest ] || die "--to latest 不是回滚用法：给明确的 tag"
[ "$TARGET" != "$CURRENT_TAG" ] ||
  die "目标 tag 与当前在跑的版本相同（corum-cloud:$TARGET），不需要回滚"

docker image inspect "corum-cloud:$TARGET" >/dev/null 2>&1 ||
  die "本地没有 corum-cloud:$TARGET —— 先确认 tag：deploy/rollback.sh --list
  （旧 tag 必须留着才有得回；删掉就只能重新部署旧版本代码）"

log "回滚：corum-cloud:${CURRENT_TAG:-<无>} → corum-cloud:$TARGET（项目 $COMPOSE_PROJECT_NAME，端口 127.0.0.1:$CORUM_SERVER_PORT）"

if [ "$DRY_RUN" = 1 ]; then
  cat <<EOF

────────────────────────────────────────────────────────────
 dry-run（什么都没动）
   会做的事   CORUM_IMAGE=corum-cloud:$TARGET docker compose up -d --no-deps server
   然后       探 http://127.0.0.1:$CORUM_SERVER_PORT/healthz 到绿
   不会做     迁移（回滚只换镜像）/ 数据卷 / 备份
────────────────────────────────────────────────────────────
EOF
  exit 0
fi

# ── 执行 ────────────────────────────────────────────────────────────────────
STARTED=$SECONDS

# 留一份坏掉的版本（排查用），失败也不挡回滚
if [ -n "$CURRENT_TAG" ]; then
  docker tag "corum-cloud:$CURRENT_TAG" "corum-cloud:failed-$(date -u +%Y%m%dT%H%M%SZ)" 2>/dev/null ||
    warn "没能给当前版本打 failed-* 标记（不影响回滚）"
fi

log "① 换镜像并重建 server（数据卷不动、不跑迁移）"
export CORUM_IMAGE="corum-cloud:$TARGET" # compose 用它插值 services.server.image
compose_cmd up -d --no-deps server

log "② 等 healthz 绿"
if ! wait_healthz "${CORUM_HEALTHZ_TIMEOUT:-120}"; then
  ELAPSED=$((SECONDS - STARTED))
  deploy_log_write rollback-failed "$TARGET" "$ELAPSED" failed
  die "回滚后 healthz 仍未绿（耗时 ${ELAPSED}s）。
  看日志：docker compose -p $COMPOSE_PROJECT_NAME -f $COMPOSE_FILE logs --tail=120 server
  还想回到坏掉的那版：deploy/rollback.sh --to ${CURRENT_TAG:?（当前版本未知）}"
fi

# ③ readyz 才算「真的可用」：healthz 只看进程活着，依赖（DB/存储）挂掉时它仍是 200。
#    这种「回滚报绿但服务不可用」正是回滚预案最不该有的假绿（2026-11-28 跨版本演练发现）。
log "③ 等 readyz 绿（依赖就绪）"
if ! wait_readyz "${CORUM_HEALTHZ_TIMEOUT:-120}"; then
  ELAPSED=$((SECONDS - STARTED))
  deploy_log_write rollback-failed "$TARGET" "$ELAPSED" failed
  die "回滚后 readyz 仍未绿（耗时 ${ELAPSED}s）：进程活着但依赖不可用，**不能算回滚成功**。
  看日志：docker compose -p $COMPOSE_PROJECT_NAME -f $COMPOSE_FILE logs --tail=120 server
  查依赖：deploy/config.sh --check + curl -sS 127.0.0.1:$CORUM_SERVER_PORT/readyz"
fi

ELAPSED=$((SECONDS - STARTED))
PREVIOUS_TAG="${CURRENT_TAG:-}"
record_state "$TARGET"
deploy_log_write rollback "$TARGET" "$ELAPSED" ok

cat <<EOF

────────────────────────────────────────────────────────────
 回滚完成（耗时 ${ELAPSED}s，healthz + readyz 均绿）
   项目    $COMPOSE_PROJECT_NAME
   从       corum-cloud:${CURRENT_TAG:-<无>}
   回到     corum-cloud:$TARGET（现在也记成了回滚点：可以再 rollback 回去）
   探活     http://127.0.0.1:$CORUM_SERVER_PORT/healthz ✔
            http://127.0.0.1:$CORUM_SERVER_PORT/readyz ✔（依赖就绪）
   注意     迁移没回退。先 diff 新版与回滚目标的迁移集：只加表/列通常可直接回滚；
            改写/删除数据必须停服留证后 deploy/restore.sh --file <dump> --stop-server --force
            （2026-11-28 step9↔step11 实测两者迁移集相同，无需 restore）
────────────────────────────────────────────────────────────
EOF
