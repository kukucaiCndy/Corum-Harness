#!/usr/bin/env bash
# deploy/backup.sh —— 一条命令备份：`pg_dump` + 对象存储**清单** + 本地轮转（OPS-1⑤）
#
#   deploy/backup.sh                       # 默认目录 /var/backups/corum，7 日 + 4 周
#   deploy/backup.sh --dir /data/corum-bak # 换落点
#   deploy/backup.sh --dry-run             # 只算「会删哪些」，不动文件（演练/核对轮转用）
#   deploy/backup.sh --keep-daily 3 --keep-weekly 2   # 磁盘特别紧时的降档（见下）
#   deploy/backup.sh --staging             # 备**准生产**项目（corum-cloud-staging / .env.staging）
#
# cron（每日 **03:30 本地时间**，避开整点；RUNBOOK §5.2 同一行）：
#   30 3 * * *  cd /opt/corum && deploy/backup.sh >> /var/log/corum-backup.log 2>&1
#
# ⚠️ 时区口径（2026-11-28 修）：Debian 的 cron **按系统本地时区**解释这五个字段，
#   不是 UTC。这台机器是 +08:00 ⇒ `30 3` 实际是 **03:30 +0800 = 19:30 UTC（北京夜里）**。
#   原注释写「03:30 UTC」是错的：真按 UTC 排的话，换算成北京时间是 **11:30 中午** ——
#   恰恰是白天最不该备份的时候。**要保持夜里备份，就不要加 CRON_TZ，也不要改成 UTC 数字。**
#   要确认到底几点跑：`date` 看本地时区 + `grep CRON /var/log/syslog | grep backup.sh`。
#
# ## 保留份数为什么是 7 日 + 4 周（**磁盘只有约 25 G 可用**，X-10）
#
#   单份 `pg_dump -Fc` 实测远小于 50 MB；按 50 MB 估：11 份 ≈ 0.55 GB ≈ 25 G 的 2%
#   ⇒ 安全。OPS.md §5 的公式 N = clamp(25 G × 25% ÷ 单份, 3, 14) 给出上限 14，
#   默认取 11 份（7 日 + 4 周）**落在区间内且更省磁盘**。
#   首次备份后把实测大小填进 RUNBOOK §5.3 的表；**单份 >200 MB 就降到 3+2 并记录原因**。
#
# ## 备什么、不备什么
#
#   备：① 数据库 `pg_dump -Fc`（自定义格式，可 pg_restore 选择性还原）
#       ② 对象存储**清单**（key/size/**sha256** 的 JSON 行，极小）—— 对象本身不拷：
#          tarball 可重建（作者能重传、源码在），而「有哪些对象」丢了查不回来
#          ⚠️ sha256 是 2026-11-29 加的：此前清单只有 size，而 size 看不见内容 ⇒
#          「同大小不同内容」的损坏会在恢复演练里静默通过（见 lib/object-manifest.sh 文件头）。
#          清单里的 `size` **保留**：旧清单/旧脚本仍按它校，新脚本按 size+sha256 校。
#   不备：env / 证书（**单独加密渠道**，绝不进备份目录，RUNBOOK §5.4）
#
# ## 退出码（cron 里要能分辨）
#
#   0 = dump + 清单都成  1 = dump 失败（没有可用备份）  4 = **降级**：dump 成、清单失败
#
# ## 本机冒烟（dev 栈，不需要生产 env）
#
#   CORUM_COMPOSE_FILE=$PWD/packages/server/corum-cloud/docker-compose.yml \
#   CORUM_ENV_FILE=$PWD/packages/server/corum-cloud/.env.local \
#   CORUM_ENV_PROFILE=dev CORUM_PROJECT=corum-cloud-dev CORUM_BACKUP_DIR=/tmp/corum-bak \
#     deploy/backup.sh

set -euo pipefail

# shellcheck source=lib/common.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"
# shellcheck source=lib/object-manifest.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/object-manifest.sh"

DRY_RUN=0
NO_ROTATE=0
STAGING=0
# 「新鲜度」自检：夜间 cron 静默失败 = 又一种假绿（备份目录还在、看起来一切正常，
# 实际最新一份是几天前的）。本模式只看**最新 dump 的年龄**，不做备份，退出码即判据，
# 可以塞进任何监控/cron：非 0 就告警。
CHECK_FRESHNESS=0
MAX_AGE_HOURS=30
# 对象本体是否一起备份。**默认 1（备）**：只备 DB 的备份是**不完整**的 —— 恢复后
# `plugin_versions` 行都在、但 `plugins/<id>/<ver>/*.tgz` 全丢 ⇒ 市场里每个插件都 404，
# 而恢复演练（只判 15 张表）照样判绿。2026-11-28 实测对象总量 236K（内测规模），
# 备份成本可忽略；插件多了再考虑 `--no-objects`（那时要显式接受 RPO = ∞）。
WITH_OBJECTS=1
usage() {
  sed -n '2,45p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dir)
      BACKUP_DIR="${2:?--dir 需要一个路径}"
      CORUM_BACKUP_DIR="$BACKUP_DIR"   # 显式落点 ⇒ 按「整体覆盖」处理（derive_backup_dir 不再拼项目名）
      shift
      ;;
    --keep-daily)
      KEEP_DAILY="${2:?--keep-daily 需要一个数字}"
      shift
      ;;
    --keep-weekly)
      KEEP_WEEKLY="${2:?--keep-weekly 需要一个数字}"
      shift
      ;;
    --no-rotate) NO_ROTATE=1 ;;
    --staging) STAGING=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --with-objects) WITH_OBJECTS=1 ;;
    --no-objects) WITH_OBJECTS=0 ;;
    --check-freshness) CHECK_FRESHNESS=1 ;;
    --max-age-hours)
      MAX_AGE_HOURS="${2:?--max-age-hours 需要一个数字}"
      shift
      ;;
    -h | --help) usage 0 ;;
    *) die "不认识的参数：$1（--dir / --keep-daily / --keep-weekly / --no-rotate / --dry-run / --staging / --check-freshness / --max-age-hours）" ;;
  esac
  shift
done

case "$KEEP_DAILY$KEEP_WEEKLY" in
  *[!0-9]*) die "保留份数必须是整数（收到 daily=$KEEP_DAILY weekly=$KEEP_WEEKLY）" ;;
esac

[ "$STAGING" = 1 ] && apply_profile staging
warn_legacy_backup_layout

# ── 新鲜度自检（不备份，只判「最新一份有多旧」）─────────────────────────────
# 为什么需要它：夜间 cron 失败是**无声**的 —— 备份目录里旧文件还在，`ls` 看着正常，
# 直到要恢复那天才发现最新一份是三天前的。本模式把这件事变成可判定的退出码。
if [ "$CHECK_FRESHNESS" = 1 ]; then
  case "$MAX_AGE_HOURS" in
    *[!0-9]*) die "--max-age-hours 必须是整数（收到 $MAX_AGE_HOURS）" ;;
  esac
  [ -d "$BACKUP_DIR" ] || die "备份目录不存在：$BACKUP_DIR
  ⇒ 从没成功备份过（或路径不对）。先手动跑一次：deploy/backup.sh${STAGING:+ --staging}"
  newest="$(ls -t "$BACKUP_DIR"/pg-*.dump 2>/dev/null | head -1 || true)"
  [ -n "$newest" ] || die "备份目录里没有任何 pg-*.dump：$BACKUP_DIR
  ⇒ 从没成功备份过。先手动跑一次：deploy/backup.sh${STAGING:+ --staging}"
  # 用文件 mtime（= pg_dump 写完的时刻），不依赖文件名里的时间戳格式
  now_s="$(date +%s)"
  if mtime_s="$(stat -c %Y "$newest" 2>/dev/null || stat -f %m "$newest" 2>/dev/null)"; then :; else
    die "读不到 $(basename "$newest") 的 mtime"
  fi
  age_h=$(( (now_s - mtime_s) / 3600 ))
  if [ "$age_h" -gt "$MAX_AGE_HOURS" ]; then
    die "最新备份太旧：$(basename "$newest") 已 ${age_h}h（阈值 ${MAX_AGE_HOURS}h）⇒ 备份链路可能已经断了。
  看 cron 有没有跑：grep CRON /var/log/syslog | grep backup.sh
  看 cron 日志：/var/log/corum-backup.log
  手动补一次：deploy/backup.sh${STAGING:+ --staging}"
  fi
  log "备份新鲜度 OK：$(basename "$newest") 距今 ${age_h}h（阈值 ${MAX_AGE_HOURS}h）"
  exit 0
fi

require_docker

# 时间戳用 UTC：跨时区/夏令时不会撞名，也便于按字典序当时间序
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"

# ── 轮转所需的日期工具（宿主可能是 macOS 也可能是 Linux）──────────────────────
epoch_of_stamp() {
  local s="$1" ds ts
  ds="${s%%T*}"
  ts="${s#*T}"
  ts="${ts%Z}"
  if date -u -j -f '%Y%m%d %H%M%S' "$ds $ts" +%s 2>/dev/null; then
    return 0
  fi
  # GNU date（Linux 服务器）
  date -u -d "${ds:0:4}-${ds:4:2}-${ds:6:2} ${ts:0:2}:${ts:2:2}:${ts:4:2}" +%s 2>/dev/null
}

# 列出所有 dump（按时间升序），输出「路径 加戳」两列
list_dumps() {
  local f s
  for f in "$BACKUP_DIR"/pg-*.dump; do
    [ -f "$f" ] || continue
    s="$(basename "$f" .dump)"
    s="${s#pg-}"
    printf '%s %s\n' "$f" "$s"
  done | sort -k2
}

rotate() {
  local lines total i start idx stamp path newest_epoch epoch bucket
  local -a paths=() stamps=() keep=() buckets=()
  lines="$(list_dumps || true)"
  [ -n "$lines" ] || {
    log "没有 dump 可轮转"
    return 0
  }

  while IFS=' ' read -r path stamp; do
    paths+=("$path")
    stamps+=("$stamp")
  done <<<"$lines"
  total=${#paths[@]}

  # ① 日份：最新 KEEP_DAILY 份
  start=$((total - KEEP_DAILY))
  [ "$start" -lt 0 ] && start=0
  for ((i = start; i < total; i++)); do keep[i]=1; done
  log "轮转：保留最新 $KEEP_DAILY 份（日份）"

  # ② 周份：从次新往更老走，每跨一个 7 天桶只留**该桶里最新的一份**，共 KEEP_WEEKLY 个桶
  newest_epoch="$(epoch_of_stamp "${stamps[$((total - 1))]}")"
  if [ -n "$newest_epoch" ] && [ "$KEEP_WEEKLY" -gt 0 ]; then
    local weeks_kept=0 seen=' '
    for ((i = start - 1; i >= 0; i--)); do
      epoch="$(epoch_of_stamp "${stamps[$i]}")"
      [ -n "$epoch" ] || continue
      bucket=$(((newest_epoch - epoch) / 604800))
      [ "$bucket" -gt "$KEEP_WEEKLY" ] && break # 更老的桶不再保留
      # 每个桶只留**第一份遇到的**（即该桶内最新的一份）；seen 用空格串匹配，兼容 bash 3.2
      case "$seen" in *" $bucket "*) continue ;; esac
      keep[i]=1
      seen="$seen$bucket "
      weeks_kept=$((weeks_kept + 1))
      log "轮转：保留周份 ${stamps[$i]}（第 $bucket 个 7 天桶）"
    done
    log "轮转：周份保留 ${weeks_kept} 个（目标 ≤$KEEP_WEEKLY）"
  fi

  # ③ 其余删除（清单按同一 STAMP 一起删；孤儿清单也清掉）
  local deleted=0
  for ((i = 0; i < total; i++)); do
    if [ "${keep[i]:-0}" = 1 ]; then continue; fi
    stamp="${stamps[$i]}"
    if [ "$DRY_RUN" = 1 ]; then
      log "轮转(dry-run)：会删 $(basename "${paths[$i]}") + objects-$stamp.json"
    else
      rm -f "${paths[$i]}" "$BACKUP_DIR/objects-$stamp.json" "$BACKUP_DIR/pg-$stamp.dump.sha256"
      # 对象本体目录（--with-objects 的产物）必须与 dump 同生共死：漏掉它就会只删 DB、
      # 留下无主的对象快照把磁盘吃光。
      rm -rf "${BACKUP_DIR:?}/objects-$stamp"
      log "轮转：删除 $(basename "${paths[$i]}")"
    fi
    deleted=$((deleted + 1))
  done

  # 孤儿清单（对应 dump 已不在）
  local manifest mstamp
  for manifest in "$BACKUP_DIR"/objects-*.json; do
    [ -f "$manifest" ] || continue
    mstamp="$(basename "$manifest" .json)"
    mstamp="${mstamp#objects-}"
    [ -f "$BACKUP_DIR/pg-$mstamp.dump" ] && continue
    if [ "$DRY_RUN" = 1 ]; then
      log "轮转(dry-run)：会删孤儿清单 $(basename "$manifest")"
    else
      rm -f "$manifest" "$BACKUP_DIR/pg-$mstamp.dump.sha256"
      rm -rf "${BACKUP_DIR:?}/objects-$mstamp"
      log "轮转：删除孤儿清单 $(basename "$manifest")"
    fi
    deleted=$((deleted + 1))
  done

  log "轮转完成：删 $deleted 份，留 $((total - deleted)) 份（上限 日 $KEEP_DAILY + 周 $KEEP_WEEKLY）"
}

# ── 主流程 ──────────────────────────────────────────────────────────────────
preflight
log "备份开始（项目 $COMPOSE_PROJECT_NAME，目录 $BACKUP_DIR，STAMP $STAMP）"
if [ "$DRY_RUN" = 1 ]; then
  log "dry-run：只算轮转，不做 dump"
  rotate
  exit 0
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR" 2>/dev/null || true

PG_USER="$(env_value POSTGRES_USER)" || die "env 文件里读不到 POSTGRES_USER"
PG_DB="$(env_value POSTGRES_DB)" || die "env 文件里读不到 POSTGRES_DB"

DUMP="$BACKUP_DIR/pg-$STAMP.dump"
STARTED=$SECONDS

wait_healthy postgres 120

log "① pg_dump -Fc（容器内 pg_dump 直连本地 socket，不经过网络）"
if ! compose_cmd exec -T postgres pg_dump -U "$PG_USER" -d "$PG_DB" -Fc >"$DUMP" 2>"$BACKUP_DIR/.pg-$STAMP.err"; then
  sed -n '1,20p' "$BACKUP_DIR/.pg-$STAMP.err" >&2 || true
  rm -f "$DUMP" "$BACKUP_DIR/.pg-$STAMP.err"
  die "pg_dump 失败（没有产出备份文件）—— 检查 postgres 容器与 DATABASE_URL 的库名是否一致"
fi
rm -f "$BACKUP_DIR/.pg-$STAMP.err"
SIZE=$(wc -c <"$DUMP" | tr -d ' ')
[ "$SIZE" -gt 1024 ] || die "dump 只有 ${SIZE}B（空库或参数错），不当成一次成功备份"

# ①b **可还原性验证**（不是可选步骤）：`pg_dump` 退出 0 + 文件够大 + 算了 sha256，
#     这三件事都**不证明**这份 dump 能还原 —— 截断、写到一半磁盘满、流里混了错误输出，
#     都可能是「一个体积正常的坏文件」。而 sha256 只证明「文件此后没变过」，
#     不证明它当初就是合法归档。
#     所以这里让 postgres 自己读一遍归档目录（`pg_restore --list` 只读 TOC，几毫秒，
#     不落任何数据）：解析失败 ⇒ 当场判失败，别让它躺在备份目录里冒充安全网。
#     2026-11-28：同一「只验表面、把没验的东西记成 ok」的假绿模式在部署件里已是第五处。
log "①b 验证 dump 可被解析（pg_restore --list，只读 TOC）"
toc="$(compose_cmd exec -T postgres pg_restore --list <"$DUMP" 2>&1)" || {
  printf '%s\n' "$toc" | sed -n '1,10p' >&2
  rm -f "$DUMP"
  die "dump 无法被 pg_restore 解析（备份文件是坏的）—— 这不是一次成功备份，已删除该文件。
  常见原因：pg_dump 中途失败/磁盘写满/输出被混入错误信息。"
}
toc_entries="$(printf '%s\n' "$toc" | grep -c '^[0-9]' || true)"
[ "${toc_entries:-0}" -ge 15 ] ||
  die "dump 的目录项只有 ${toc_entries:-0} 条（少于 15 张表的最小规模）—— 不像一次有效备份"
# 再点两个核心表名：证明这不是「某个空库的合法归档」
missing_core=''
for core in users plugins plugin_versions; do
  printf '%s\n' "$toc" | grep -q "TABLE DATA.* $core\b" || missing_core="$missing_core $core"
done
[ -z "$missing_core" ] ||
  die "dump 里找不到核心表：$missing_core（备份了错误的库？）"
log "dump 可解析：目录项 $toc_entries 条，核心表 users/plugins/plugin_versions 均在"

# 校验和：恢复前用来确认「这份文件没被截断/改动」
sha_of_dump() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    sha256sum "$1" | awk '{print $1}'
  fi
}
SHA="$(sha_of_dump "$DUMP")"
printf '%s  %s\n' "$SHA" "pg-$STAMP.dump" >"$DUMP.sha256"
log "dump 就绪：$(basename "$DUMP")（$((SIZE / 1024)) KiB，sha256 ${SHA:0:12}…）"

# ② 对象存储清单（只列，不拷）。起一次性 minio/mc 容器挂进 compose 网络：
#    密钥走 --env-file（与备份栈同一份 env 文件）⇒ 不出现在宿主命令行 / inspect 之外的地方。
#    这里先落**原始列举**（mc ls 的 JSON 行），最终清单在 ②c 补上逐对象 sha256 后写出。
MANIFEST="$BACKUP_DIR/objects-$STAMP.json"
MANIFEST_RAW="$BACKUP_DIR/.objects-$STAMP.raw.jsonl"
MANIFEST_OK=1
MANIFEST_HASHED=0 # 1 = 清单带逐对象 sha256（restore 能校内容）
OBJECTS=0
NET="$(compose_network minio || true)"
if [ -z "$NET" ]; then
  warn "② 拿不到 minio 所在网络 ⇒ 跳过对象清单"
  MANIFEST_OK=0
else
  log "② 对象存储清单（mc ls --recursive，网络 $NET，bucket 由 env 的 S3_BUCKET 决定）"
  # 容器内的 S3_ENDPOINT 若写成 127.0.0.1/localhost（dev 口径），在网络内换成服务名 minio
  # `--entrypoint sh`：minio/mc 镜像的 ENTRYPOINT 就是 `mc`，不覆盖的话 `sh -c ...`
  # 会被当成 mc 的子命令（`mc: <ERROR> 'sh' is not a recognized command`）。
  if ! docker run --rm --network "$NET" --env-file "$ENV_FILE" --entrypoint sh "$CORUM_MC_IMAGE" -c '
        ep="${S3_ENDPOINT:-http://minio:9000}"
        case "$ep" in *127.0.0.1*|*localhost*) ep="http://minio:9000" ;; esac
        mc alias set local "$ep" "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null 2>&1 || exit 3
        mc ls --recursive --json "local/$S3_BUCKET" 2>/dev/null || true
      ' >"$MANIFEST_RAW" 2>"$BACKUP_DIR/.mc-$STAMP.err"; then
    : # `|| true` 包住了 ls，只有 alias 失败才会到这里；按失败处理
    sed -n '1,10p' "$BACKUP_DIR/.mc-$STAMP.err" >&2 || true
    rm -f "$MANIFEST_RAW"
    MANIFEST_OK=0
  fi
  rm -f "$BACKUP_DIR/.mc-$STAMP.err"
  if [ "$MANIFEST_OK" = 1 ]; then
    OBJECTS=$(manifest_count "$MANIFEST_RAW" || true)
    log "原始列举就绪：$OBJECTS 个对象（$MANIFEST_RAW）"
  else
    warn "对象清单失败（dump 仍然有效；退出码 4 = 降级）"
  fi

  # ②b **对象本体**（默认拷）。只备 DB 的备份不完整：恢复后行都在、tarball 全丢，
  #     市场每个插件都 404，而恢复演练只判 15 张表照样判绿（2026-11-28 修的假绿）。
  OBJECT_DIR="$BACKUP_DIR/objects-$STAMP"
  if [ "$WITH_OBJECTS" = 1 ] && [ "$MANIFEST_OK" = 1 ] && [ "$DRY_RUN" = 0 ]; then
    log "②b 拷贝对象本体（mc mirror → $(basename "$OBJECT_DIR")）"
    mkdir -p "$OBJECT_DIR"
    if docker run --rm --network "$NET" --env-file "$ENV_FILE" --entrypoint sh \
      -v "$OBJECT_DIR":/out "$CORUM_MC_IMAGE" -c '
        ep="${S3_ENDPOINT:-http://minio:9000}"
        case "$ep" in *127.0.0.1*|*localhost*) ep="http://minio:9000" ;; esac
        mc alias set local "$ep" "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null 2>&1 || exit 3
        mc mirror --overwrite --quiet "local/$S3_BUCKET" /out || exit 4
      ' >/dev/null 2>"$BACKUP_DIR/.mc-mirror-$STAMP.err"; then
      copied="$(find "$OBJECT_DIR" -type f 2>/dev/null | wc -l | tr -d ' ')"
      copied_kb="$(du -sk "$OBJECT_DIR" 2>/dev/null | awk "{print \$1}")"
      log "对象本体就绪：$copied 个文件 / ${copied_kb:-?} KiB（与清单 $OBJECTS 条对照）"
      [ "${copied:-0}" -ge "$OBJECTS" ] ||
        die "对象本体只拷到 $copied 个文件，少于清单的 $OBJECTS 条 —— 备份不完整，不当成成功备份"
    else
      sed -n "1,10p" "$BACKUP_DIR/.mc-mirror-$STAMP.err" >&2 || true
      rm -rf "$OBJECT_DIR"
      die "对象本体拷贝失败（mc mirror）—— 只有 DB 的备份不完整（恢复后 tarball 全丢）。
  修网络/凭据后重跑；若确实只想要 DB，显式加 --no-objects（等于接受「对象不可恢复」）。"
    fi
    rm -f "$BACKUP_DIR/.mc-mirror-$STAMP.err"
  elif [ "$WITH_OBJECTS" = 0 ]; then
    log "②b 跳过对象本体（--no-objects）⇒ 本次备份**不含对象**，恢复后 tarball 会丢"
  fi

  # ②c **逐对象内容哈希**（2026-11-29 补的真缺口）。清单原来只有 `key`/`size`，而 restore 侧
  #     的判据也是「字节总和」+「DB 的 tarball_key ⊆ 清单键集合」⇒ **内容被破坏但大小不变时
  #     两条判据都过**，恢复演练照样判绿。这里对快照里的真实字节就地算 sha256 写进清单：
  #     备份机与恢复机看到的是同一份文件，不需要连线上 MinIO（演练不该动生产桶，
  #     也不需要 mc 支持内容哈希）。同时核「清单 size == 快照字节数」：
  #     mirror 截断会在备份当场暴露，而不是三周后在恢复现场。
  if [ "$MANIFEST_OK" = 1 ]; then
    if [ "$WITH_OBJECTS" = 1 ]; then
      log "②c 逐对象内容哈希（sha256，就地算快照里的真实字节）"
      if ! hash_log="$(manifest_build_hashed "$MANIFEST_RAW" "$OBJECT_DIR" "$MANIFEST")"; then
        printf '%s\n' "$hash_log" >&2
        rm -f "$MANIFEST" "$MANIFEST_RAW"
        die "对象清单内容哈希失败（上面列出的对象在快照里缺失或大小不符）—— 备份不完整，不当成成功备份"
      fi
      MANIFEST_HASHED=1
      log "对象清单就绪：$(basename "$MANIFEST")（$OBJECTS 个对象，每条含 size + sha256）"
    else
      # --no-objects：没有本地快照可算哈希 ⇒ 清单只能是旧口径。**不许静默**：明确写清楚
      # 「这份备份的对象内容不会被校验」，并保留原始列举（restore 侧会据此打印同一句警告）。
      cp "$MANIFEST_RAW" "$MANIFEST"
      warn "②c 清单**不含内容哈希**（--no-objects：没有本地快照可算 sha256）⇒
  恢复时只能按字节数校，**对象内容不会被校验**（restore 会显式打出这句）。"
    fi
    rm -f "$MANIFEST_RAW"
  fi
fi

# ③ 轮转
if [ "$NO_ROTATE" = 1 ]; then
  log "③ 跳过轮转（--no-rotate）"
else
  log "③ 轮转（日 $KEEP_DAILY / 周 $KEEP_WEEKLY）"
  rotate
fi

ELAPSED=$((SECONDS - STARTED))
cat <<EOF

────────────────────────────────────────────────────────────
 备份完成（耗时 ${ELAPSED}s，退出码 $([ "$MANIFEST_OK" = 1 ] && echo 0 || echo 4)）
   目录    $BACKUP_DIR
   dump    pg-$STAMP.dump（$((SIZE / 1024)) KiB，sha256 见同名 .sha256）
   清单    $([ "$MANIFEST_OK" = 1 ] && echo "objects-$STAMP.json（$OBJECTS 个对象$([ "$MANIFEST_HASHED" = 1 ] && echo '，逐对象 size + sha256' || echo '，**无内容哈希**')）" || echo '**失败（降级）**')
   保留    日 $KEEP_DAILY 份 + 周 $KEEP_WEEKLY 份（磁盘约 25 G 可用，见本脚本文件头）
   恢复    deploy/restore.sh --latest          （空库还原 + 15 表 + 抽查 3 表行数）
────────────────────────────────────────────────────────────
EOF

[ "$MANIFEST_OK" = 1 ] || exit 4
