#!/usr/bin/env bash
# deploy/install-cron.sh —— 把「每日备份 + 备份链路自检」两条 cron 幂等装进 root 的 crontab
#
#   deploy/install-cron.sh            # 装上（已存在则不重复，只补缺的）
#   deploy/install-cron.sh --check    # 只看现状，不改任何东西
#   deploy/install-cron.sh --remove   # 只移除本脚本管理的那两条（其它 cron 行一律不动）
#
# 为什么需要这个脚本：这两行原先**只存在于服务器的 root crontab 里**，仓里只有 RUNBOOK 的
# 文字说明 ⇒ 换机器/重装系统就丢，而且丢了**没有任何提示**（夜间备份静默不跑，备份目录里
# 旧文件还在、`ls` 看着一切正常 —— 这正是 2026-11-28 记录过的第六处假绿形态）。
#
# ## 时区口径（**必须知道**，2026-11-28 实测更正）
#
# Debian 的 cron **按系统本地时区**解释这五个字段，不是 UTC。这台机是 `+08:00` ⇒ `30 3`
# 实际是 **03:30 +0800 = 19:30 UTC（北京夜里）**。原文档写「03:30 UTC」是错的：真按 UTC 排，
# 换算成北京时间是 **11:30 中午** —— 白天最不该备份的时刻。
# **要保持夜里备份就不要加 `CRON_TZ`、也不要把数字改成 UTC 时刻。**
#
# ## 只动自己那两行
#
# crontab 里可能还有别的任务（本机就有腾讯云的 stargate 每 5 分钟一条）。本脚本按
# **注释标记**识别自己的行（`# corum-managed:backup` / `# corum-managed:freshness`），
# 增删都只碰带标记的行；没有标记的既有行原样保留（顺序也不动）。

set -euo pipefail

# shellcheck source=lib/common.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

MODE=install
case "${1:-}" in
  -h | --help) sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  --check) MODE=check ;;
  --remove) MODE=remove ;;
  '') MODE=install ;;
  *) die "不认识的参数：$1（--check / --remove / 无参数=安装）" ;;
esac

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# 两条受管行（**注意**：`30 3` 是本地时间，见文件头）
BACKUP_MARK='# corum-managed:backup'
FRESH_MARK='# corum-managed:freshness'
# **staging 也要备**（2026-11-29 补）：它正是内测者注册账号、上传插件的地方，
# 原来只有 prod 有夜间备份 ⇒ staging 数据丢了等于毁掉内测（且 `backup.sh` 早就按项目分目录，
# 本来就为「两个项目各备各的」设计）。staging 体量很小（库 ~9MB、对象 ~21KB），代价可忽略。
BACKUP_STAGING_MARK='# corum-managed:backup-staging'
FRESH_STAGING_MARK='# corum-managed:freshness-staging'
BACKUP_LINE="30 3 * * * cd $REPO_ROOT && deploy/backup.sh >> /var/log/corum-backup.log 2>&1  $BACKUP_MARK"
BACKUP_STAGING_LINE="45 3 * * * cd $REPO_ROOT && deploy/backup.sh --staging >> /var/log/corum-backup.log 2>&1  $BACKUP_STAGING_MARK"
FRESH_LINE="0 9 * * * cd $REPO_ROOT && deploy/backup.sh --check-freshness 2>&1 | logger -t corum-backup-freshness  $FRESH_MARK"
FRESH_STAGING_LINE="15 9 * * * cd $REPO_ROOT && deploy/backup.sh --staging --check-freshness 2>&1 | logger -t corum-backup-freshness-staging  $FRESH_STAGING_MARK"

current() { crontab -l 2>/dev/null || true; }

case "$MODE" in
  check)
    cur="$(current)"
    log "当前 root crontab 里本脚本管理的行（应共 4 条：prod 备份/自检 + staging 备份/自检）："
    printf '%s\n' "$cur" | grep -F "$BACKUP_MARK" || warn "  （缺备份行：$BACKUP_MARK）"
    printf '%s\n' "$cur" | grep -F "$FRESH_MARK" || warn "  （缺自检行：$FRESH_MARK）"
    printf '%s\n' "$cur" | grep -F "$BACKUP_STAGING_MARK" || warn "  （缺 staging 备份行：$BACKUP_STAGING_MARK）"
    printf '%s\n' "$cur" | grep -F "$FRESH_STAGING_MARK" || warn "  （缺 staging 自检行：$FRESH_STAGING_MARK）"
    echo
    log "cron 服务：$(systemctl is-active cron 2>/dev/null || systemctl is-active crond 2>/dev/null || echo '未知（非 systemd？）')"
    log "系统时区：$(date +%Z%z)（cron 按此解释 30 3 —— 本地时间，不是 UTC）"
    log "最近一次备份：$(ls -t "${BACKUP_DIR}"/pg-*.dump 2>/dev/null | head -1 || echo '（无）')"
    exit 0
    ;;
  remove)
    cur="$(current)"
    next="$(printf '%s\n' "$cur" | grep -vF -e "$BACKUP_MARK" -e "$FRESH_MARK" \
      -e "$BACKUP_STAGING_MARK" -e "$FRESH_STAGING_MARK" || true)"
    if [ "$next" = "$cur" ]; then
      log "没有本脚本管理的行，无需移除"
      exit 0
    fi
    printf '%s\n' "$next" | crontab -
    log "已移除本脚本管理的 2 条（其它 cron 行不动）"
    exit 0
    ;;
esac

require_docker

# ── 安装（幂等：只补缺的，不重复）────────────────────────────────────────────
cur="$(current)"

# 安全检查：备份脚本必须存在且可执行（cron 用不到 PATH 里的 `pnpm`，所以这里只查能跑）
[ -x "$REPO_ROOT/deploy/backup.sh" ] || die "找不到可执行的 $REPO_ROOT/deploy/backup.sh —— crontab 装上了也跑不了"
[ -d "$BACKUP_DIR" ] || warn "备份目录还不存在（$BACKUP_DIR）：第一次备份会自动创建，但**先手动跑一次**能提前暴露权限问题：cd $REPO_ROOT && deploy/backup.sh"

added=0
adopted=0
next="$cur"

# **认领已有的无标记行**（关键：服务器上原先就有一条手写的备份行，没有标记。
# 直接「没有标记就新增」会让备份一天跑两次，而且两次并发写同一个 dump 目录。）
# 判据：既是 `deploy/backup.sh` 的调度行、又**不是**自检行（不含 --check-freshness）。
if printf '%s\n' "$cur" | grep -qF "$BACKUP_MARK"; then
  log "备份行已在（$BACKUP_MARK），跳过"
else
  # ⚠️ 必须排除 `--staging`：否则会把 staging 的备份行当成 prod 的「旧无标记行」认领走
  legacy="$(printf '%s\n' "$cur" | grep -F 'deploy/backup.sh' | grep -vF -- '--check-freshness' | grep -vF -- '--staging' | grep -vE '^[[:space:]]*#' | head -1 || true)"
  if [ -n "$legacy" ]; then
    # 原地替换成带标记的等价行（保留原调度字段，只补标记与统一路径）
    next="$(printf '%s\n' "$cur" | awk -v old="$legacy" -v new="$BACKUP_LINE" '$0 == old { print new; next } { print }')"
    log "认领已存在的备份行（无标记）：改为受管行（**不新增，避免一天跑两次**）"
    adopted=$((adopted + 1))
  else
    next="$(printf '%s\n%s' "$next" "$BACKUP_LINE")"
    added=$((added + 1))
  fi
fi

if printf '%s\n' "$cur" | grep -qF "$FRESH_MARK"; then
  log "自检行已在（$FRESH_MARK），跳过"
else
  next="$(printf '%s\n%s' "$next" "$FRESH_LINE")"
  added=$((added + 1))
fi
for pair in "$BACKUP_STAGING_MARK|$BACKUP_STAGING_LINE" "$FRESH_STAGING_MARK|$FRESH_STAGING_LINE"; do
  mark="${pair%%|*}"
  line="${pair#*|}"
  if printf '%s\n' "$cur" | grep -qF "$mark"; then
    log "staging 行已在（$mark），跳过"
  else
    next="$(printf '%s\n%s' "$next" "$line")"
    added=$((added + 1))
  fi
done

if [ "$added" = 0 ] && [ "$adopted" = 0 ]; then
  # 别写死条数：本脚本管 4 条（prod 备份/自检 + staging 备份/自检）。
  # 写死「两条」会在加了 staging 之后**说谎**（2026-11-29 实测：提示「两条都在」而实际有 4 条）。
  log "受管的 4 条都已在，未做改动（幂等）"
else
  printf '%s\n' "$next" | crontab -
  log "已安装 $added 条、认领 $adopted 条（受管共 4 条；其它 cron 行原样保留）"
fi

cat <<EOF

────────────────────────────────────────────────────────────
 cron 安装完成
   备份       每日 03:30 **本地时间**（= $(date +%Z%z)）→ deploy/backup.sh → /var/log/corum-backup.log
   自检       每日 09:00 → deploy/backup.sh --check-freshness（失败进 syslog，tag=corum-backup-freshness）
   受管标记   $BACKUP_MARK / $FRESH_MARK（--remove 只删这两条）
   覆盖脚本   REPO_ROOT=$REPO_ROOT（**换了位置要重跑本脚本**）
   下一步     立刻手动跑一次验证链路：cd $REPO_ROOT && deploy/backup.sh
              过一天再核：deploy/install-cron.sh --check
────────────────────────────────────────────────────────────
EOF
