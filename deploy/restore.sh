#!/usr/bin/env bash
# deploy/restore.sh —— **空库还原**演练 / 真恢复（OPS-1⑥）
#
#   deploy/restore.sh --latest                  # 用最新一份 dump，还原到 <库名>_restore
#   deploy/restore.sh --file /var/backups/corum/pg-20261201T033000Z.dump
#   deploy/restore.sh --latest --target-db corum_prod_drill --keep
#   deploy/restore.sh --staging --latest        # 对**准生产**项目演练（推荐：别在生产上练）
#
# 判据（RUNBOOK §6.1，冻结，不要自己放宽）：
#   ① 在**空库**上还原成功；
#   ② `\dt` 出 **15 张表**，一张不少（清单写死在 EXPECTED_TABLES 里，缺/多都算失败）；
#   ③ 抽查 3 张表（users / plugins / plugin_versions）行数**可读**，且源库还在时**逐表相等**；
#   ④ 记录时间 / 命令 / 结果 ⇒ 追加到 `$BACKUP_DIR/restore-drills.log`（演练表就填这里的数据）。
#
# ④b/④c 的对象判据（2026-11-29 补）：同批次清单里每个对象都带 sha256 ⇒ 逐对象校**内容**，
# 不一致**判失败**（此前只校字节总和，同大小不同内容会静默通过）；旧清单没有 sha256 ⇒
# 只按 size 校，并**明确打印**「旧清单无内容哈希，内容未校验」（不许静默降级）。
# ④c（--restore-objects）放回 bucket 之后会**再读回来核一次** sha256 —— 放回过程也会坏。
#
# 为什么还原到**独立库**而不是覆盖原库：演练是证明「备份可用」，不是把线上弄坏。
# 真出事时把 `DATABASE_URL` 指向还原出来的库，比覆盖更安全（原库留着取证）。
#
# ## 两种用法
#
#   **演练（默认）**：`--target-db <源库名>_restore`，结束后**保留**临时库（`--drop` 才删），
#                    谁都能复查；源库**一动不动**（这一步只 CREATE/DROP 临时库）。
#   **真恢复**：`--target-db <源库名>` + `--stop-server`（先停 server，再还原，再起）。
#                ⚠️ 这会覆盖线上库，必须显式写 `--force`。
#
# ## 本机冒烟（dev 栈，不需要生产 env）
#
#   CORUM_COMPOSE_FILE=$PWD/packages/server/corum-cloud/docker-compose.yml \
#   CORUM_ENV_FILE=$PWD/packages/server/corum-cloud/.env.local \
#   CORUM_ENV_PROFILE=dev CORUM_PROJECT=corum-cloud-dev CORUM_BACKUP_DIR=/tmp/corum-bak \
#     deploy/restore.sh --latest --keep

set -euo pipefail

# shellcheck source=lib/common.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"
# shellcheck source=lib/object-manifest.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/object-manifest.sh"

# 15 张表（RUNBOOK §6.1；与 drizzle/ 的迁移产物对齐）
EXPECTED_TABLES='audit_logs categories device_codes devices download_events email_verifications oauth_states password_resets plugin_reviews plugin_versions plugins refresh_tokens user_identities users web_sessions'
EXPECTED_COUNT=15
SAMPLE_TABLES='users plugins plugin_versions'

DUMP_FILE=''
TARGET_DB=''
FORCE=0
# 对象本体是否**放回** bucket。默认 0（只对账、不写）—— 演练不该动生产桶，且对象
# 一旦被旧版本覆盖就回不去（对象存储没有事务）。真灾难恢复时显式 --restore-objects。
# 与 `--force` 同族纪律：**破坏性动作必须显式要求**。
# ⚠️ 必须在 while 解析**之前**初始化 —— 放后面会把解析结果覆盖掉（本项目踩过）。
RESTORE_OBJECTS=0
KEEP=0
DROP_AFTER=0
STOP_SERVER=0
SKIP_CHECKSUM=0
STAGING=0

usage() {
  sed -n '2,36p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --file)
      DUMP_FILE="${2:?--file 需要一个路径}"
      shift
      ;;
    --latest) DUMP_FILE='' ;;
    --target-db)
      TARGET_DB="${2:?--target-db 需要一个库名}"
      shift
      ;;
    --dir)
      BACKUP_DIR="${2:?--dir 需要一个路径}"
      shift
      ;;
    --force) FORCE=1 ;;
    --restore-objects) RESTORE_OBJECTS=1 ;;
    --keep) KEEP=1 ;;
    --drop) DROP_AFTER=1 ;;
    --stop-server) STOP_SERVER=1 ;;
    --staging) STAGING=1 ;;
    --skip-checksum) SKIP_CHECKSUM=1 ;;
    -h | --help) usage 0 ;;
    *) die "不认识的参数：$1（见 --help）" ;;
  esac
  shift
done

[ "$STAGING" = 1 ] && apply_profile staging
warn_legacy_backup_layout

require_docker
preflight
wait_healthy postgres 120

PG_USER="$(env_value POSTGRES_USER)" || die "env 文件里读不到 POSTGRES_USER"
PG_DB="$(env_value POSTGRES_DB)" || die "env 文件里读不到 POSTGRES_DB"
TARGET_DB="${TARGET_DB:-${PG_DB}_restore}"

psql_in() { # psql_in <db> <args...>
  local db="$1"
  shift
  compose_cmd exec -T postgres psql -U "$PG_USER" -d "$db" -v ON_ERROR_STOP=1 -t -A "$@"
}

# ── ① 选 dump ───────────────────────────────────────────────────────────────
if [ -z "$DUMP_FILE" ]; then
  [ -d "$BACKUP_DIR" ] || die "备份目录不存在：$BACKUP_DIR（先 deploy/backup.sh，或用 --file 指定）"
  DUMP_FILE="$(ls -1t "$BACKUP_DIR"/pg-*.dump 2>/dev/null | head -1 || true)"
  [ -n "$DUMP_FILE" ] || die "$BACKUP_DIR 里没有 pg-*.dump（先 deploy/backup.sh）"
fi
[ -f "$DUMP_FILE" ] || die "找不到备份文件：$DUMP_FILE"
STAMP="$(basename "$DUMP_FILE" .dump)"
STAMP="${STAMP#pg-}"
SIZE=$(wc -c <"$DUMP_FILE" | tr -d ' ')
[ "$SIZE" -gt 1024 ] || die "$DUMP_FILE 只有 ${SIZE}B，不像有效 dump"

log "备份文件：$DUMP_FILE（$((SIZE / 1024)) KiB，STAMP $STAMP）"

# 校验和（有同名 .sha256 就必查；缺了只提示）
if [ "$SKIP_CHECKSUM" = 0 ] && [ -f "$DUMP_FILE.sha256" ]; then
  want="$(awk '{print $1}' "$DUMP_FILE.sha256")"
  if command -v shasum >/dev/null 2>&1; then
    got="$(shasum -a 256 "$DUMP_FILE" | awk '{print $1}')"
  else
    got="$(sha256sum "$DUMP_FILE" | awk '{print $1}')"
  fi
  [ "$want" = "$got" ] || die "sha256 不匹配（备份文件可能被截断/改动）：
  期望 $want
  实际 $got
  确认文件来源可信时用 --skip-checksum 跳过。"
  log "sha256 校验通过（${got:0:12}…）"
elif [ ! -f "$DUMP_FILE.sha256" ]; then
  warn "同目录没有 $(basename "$DUMP_FILE").sha256 —— 跳过完整性校验"
fi

# 真恢复（覆盖源库）必须先停应用：DROP DATABASE ... WITH (FORCE) 会强杀连接，
# 但先停 server 才能保证「不再有新连接进来、也不会在还原中途重新连上」。
RESTORING_LIVE=0
if [ "$STOP_SERVER" = 1 ] && [ "$TARGET_DB" = "$PG_DB" ]; then
  RESTORING_LIVE=1
  log "真恢复路径：先停 server（PG 不动）"
  compose_cmd stop server >/dev/null 2>&1 || true
fi

# ── ② 目标库：存在就判空，非空必须 --force ──────────────────────────────────
exists="$(psql_in postgres -c "SELECT 1 FROM pg_database WHERE datname = '$TARGET_DB'")"
if [ "$exists" = 1 ]; then
  tables_now="$(psql_in "$TARGET_DB" -c "SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'")"
  if [ "${tables_now:-0}" != 0 ] && [ "$FORCE" != 1 ]; then
    die "目标库 $TARGET_DB 已存在且非空（$tables_now 张表）。
  演练：换个空的库名  deploy/restore.sh --latest --target-db ${PG_DB}_restore2
  覆盖：显式加 --force（**会丢掉这个库里现有的全部数据**）"
  fi
  log "目标库 $TARGET_DB 存在（$tables_now 张表），按 --force 重建"
  psql_in postgres -c "DROP DATABASE IF EXISTS \"$TARGET_DB\" WITH (FORCE)" >/dev/null
else
  log "目标库 $TARGET_DB 不存在（干净起点）"
fi

STARTED=$SECONDS

# ── ③ 空库 + 还原 ──────────────────────────────────────────────────────────
log "① 建空库 $TARGET_DB（OWNER $PG_USER）"
psql_in postgres -c "CREATE DATABASE \"$TARGET_DB\" OWNER \"$PG_USER\"" >/dev/null

log "② pg_restore --no-owner → $TARGET_DB（自定义格式，全过程在同一容器内）"
if ! compose_cmd exec -T postgres pg_restore -U "$PG_USER" -d "$TARGET_DB" --no-owner <"$DUMP_FILE"; then
  die "pg_restore 失败（见上面的报错行）。库 $TARGET_DB 保留原样供排查。"
fi

# ── ④ 判据 ②③ ─────────────────────────────────────────────────────────────
actual_tables="$(psql_in "$TARGET_DB" -c "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name" | tr '\n' ' ')"
actual_count="$(printf '%s\n' $actual_tables | grep -c . || true)"

missing=''
for t in $EXPECTED_TABLES; do
  case " $actual_tables " in *" $t "*) : ;; *) missing="$missing $t" ;; esac
done
extra=''
for t in $actual_tables; do
  case " $EXPECTED_TABLES " in *" $t "*) : ;; *) extra="$extra $t" ;; esac
done

[ -z "$missing" ] || die "判据②失败：还原后的库缺少表：$missing（实际 $actual_count 张）"
[ -z "$extra" ] || warn "还原后的库多出未在清单里的表：$extra（迁移新增？确认后补进 EXPECTED_TABLES）"
[ "$actual_count" = "$EXPECTED_COUNT" ] ||
  die "判据②失败：表数是 $actual_count，要求 $EXPECTED_COUNT（RUNBOOK §6.1 冻结判据）"
log "② \\dt = $actual_count 张表，与清单一致"

# 源库还在时逐表对行数（这是「与备份时一致」的**可执行**判据）
src_ok=0
src_tables="$(psql_in "$PG_DB" -c "SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'" 2>/dev/null || true)"
[ "${src_tables:-0}" = "$EXPECTED_COUNT" ] && src_ok=1

record_lines=''
for t in $SAMPLE_TABLES; do
  got="$(psql_in "$TARGET_DB" -c "SELECT count(*) FROM \"$t\"")"
  if [ "$src_ok" = 1 ]; then
    want_n="$(psql_in "$PG_DB" -c "SELECT count(*) FROM \"$t\"")"
    if [ "$got" = "$want_n" ]; then
      log "③ 抽查 $t：$got 行（= 源库 $want_n，一致）"
    else
      # 两种截然不同的原因，别混成一句话：
      #   ① 还原后**更少** ⇒ 这个 dump 比源库旧（源库在备份之后又写入了数据）——
      #      演练口径要求「与**当前**源库逐表相等」，所以演练必须用**刚生成的备份**；
      #   ② 还原后**更多** ⇒ 真异常（备份内容比源库还新，或还原把数据弄多了）。
      if [ "$got" -lt "$want_n" ]; then
        die "判据③失败：$t 还原后 $got 行，源库 $want_n 行 —— **这个 dump 比源库旧**。
  dump 时间 $STAMP，源库在那之后又写入了数据；而判据③要求「与**当前**源库逐表相等」。
  演练用法：先 deploy/backup.sh 立刻生成一份，再用 --latest 还原它（两者同一时刻才有可比性）。
  真想用旧 dump 验证「备份可还原」，只看判据①②（表数）即可，判据③本就不可比。"
      fi
      die "判据③失败：$t 还原后 $got 行，比源库 $want_n 行**还多** —— 真异常（备份内容异常或还原重复写入）。
  dump 时间 $STAMP；查 pg_restore 日志与目标库 $TARGET_DB 是否有重复数据。"
    fi
  else
    log "③ 抽查 $t：$got 行（源库不可比较：库 $PG_DB 表数 = ${src_tables:-?}）"
    want_n='n/a'
  fi
  record_lines="$record_lines\t$t=$got(src=$want_n)"
done

# ── ④b 对象快照：恢复 DB 不会恢复对象存储 ────────────────────────────────
# 这是恢复链上最容易漏的一环：`pg_restore` 让 `plugin_versions` 行都回来了，
# 但 `plugins/<id>/<ver>/*.tgz` 在 MinIO 里 ——**备份若不含对象本体，恢复后市场每个插件都 404**，
# 而演练只判 15 张表，照样判绿（2026-11-28 修的假绿）。
#
# 2026-11-29 补的第二个假绿（**本次要抓的那一格**）：原来这里只校「字节总和」，
# 而 ④d 只校「DB 的 tarball_key ⊆ 清单键集合」⇒ **内容被破坏、但大小没变**的 tarball
# 两条判据都过。现在清单每条带 sha256 ⇒ 逐对象比对，不一致**判失败**（不是 warn）。
# 旧清单没有 sha256 ⇒ 只能按 size 校，并**明确打印**「旧清单无内容哈希，内容未校验」。
OBJ_SNAPSHOT="$BACKUP_DIR/objects-$STAMP"
OBJ_MANIFEST="$BACKUP_DIR/objects-$STAMP.json"
# 解析后的清单条目（key/size/sha256），④b 与 ④c 共用；临时文件跟备份同目录（脚本对它有写权）
OBJ_ENTRIES="$BACKUP_DIR/.objects-$STAMP.entries.tsv"
STAGE_FLAG=''
[ "$STAGING" = 1 ] && STAGE_FLAG=' --staging'
if [ -d "$OBJ_SNAPSHOT" ]; then
  obj_files="$(find "$OBJ_SNAPSHOT" -type f 2>/dev/null | wc -l | tr -d ' ')"
  obj_kb="$(du -sk "$OBJ_SNAPSHOT" 2>/dev/null | awk '{print $1}')"
  log "④b 同批次对象快照存在：objects-$STAMP（$obj_files 个文件 / ${obj_kb:-?} KiB）"

  if [ -f "$OBJ_MANIFEST" ]; then
    manifest_entries "$OBJ_MANIFEST" >"$OBJ_ENTRIES"
    # 逐对象校验：① 文件在不在 ② 字节数 ③ sha256（清单有才校）
    if obj_verdict="$(manifest_verify_entries "$OBJ_ENTRIES" "$OBJ_SNAPSHOT")"; then
      obj_checked="$(printf '%s\n' "$obj_verdict" | awk -F'\t' '$1 == "SUMMARY" {print $2}')"
      obj_legacy="$(printf '%s\n' "$obj_verdict" | awk -F'\t' '$1 == "SUMMARY" {print $3}')"
      if [ "${obj_legacy:-0}" != 0 ]; then
        # **不许静默降级**：这份清单是加 sha256 之前产的 ⇒ 内容根本没法校。
        # 把「没校」说成「通过」正是这次要堵的假绿形态。
        warn "④b **旧清单无内容哈希，内容未校验**（$obj_legacy/${obj_checked:-?} 个对象只有 size，没有 sha256）：
  这份清单 objects-$STAMP.json 是加 sha256 之前产的 ⇒ 它只能证明「字节数对得上」，
  **同大小但内容被破坏的对象查不出来**。要真正校内容，用新版 deploy/backup.sh${STAGE_FLAG} 重做一份备份再演练。"
      else
        if [ "${obj_checked:-0}" = 0 ]; then
          # 清单解析出 0 条 = **没有东西可校**，不是「校验通过」。空桶备份时这是正常的，
          # 但快照目录里明明有 $obj_files 个文件 ⇒ 那是清单损坏（解析不出 key），
          # 而旧口径（字节总和）在这种情况下同样会「相等」——又一处静默通过，所以单独说。
          warn "④b 清单里**解析出 0 个对象**（objects-$STAMP.json 可能为空/损坏）：
  快照目录里有 $obj_files 个文件 ⇒ 两者对不上说明清单解析不出对象键。
  这不是「对象校验通过」，是**没有对象可校** —— 请重做备份或手工核清单。"
        else
          log "④b 对象快照逐对象校验通过：${obj_checked:-0} 个对象（size + sha256 全中）"
        fi
      fi
    else
      obj_bad="$(printf '%s\n' "$obj_verdict" | grep -v '^SUMMARY' | head -20 || true)"
      obj_bad_n="$(printf '%s\n' "$obj_verdict" | awk -F'\t' '$1 == "SUMMARY" {print $4}')"
      die "④b 对象快照与清单**不一致 —— 判失败**（$obj_bad_n 个对象对不上）：
$obj_bad
  清单 $OBJ_MANIFEST
  快照 $OBJ_SNAPSHOT
  （MISSING = 快照缺这个文件；SIZE = 字节数不符；HASH = **字节数对但内容不同**）
  ⇒ 快照内容已损坏/被替换。这类损坏「字节总和」判据看不出来，只有 sha256 能抓。
  处置：① 用新版 deploy/backup.sh${STAGE_FLAG} 重做一份备份再演练；或
        ② 从可信副本恢复 $OBJ_SNAPSHOT 下对应文件后重跑（并重新核 sha256）。"
    fi
  else
    log "④b 清单 objects-$STAMP.json 不在 ⇒ 无法逐对象对账（只报告快照体积）
  ⇒ 请注意：没有清单就**没有任何内容校验**，恢复对象前先 ls -R 人工核一遍。"
  fi
else
  warn "④b 同批次**没有**对象快照（objects-$STAMP 不存在）：
  本次只恢复了数据库 ⇒ 恢复后 plugin_versions 行都在、但 tarball/图标全丢，市场每个插件都会 404。
  要么用带 --with-objects 的备份重来，要么手工把对象放回 MinIO 的对应 bucket。"
fi

# ── ④d **引用完整性**：库里的 tarball_key 必须都能在对象快照里找到 ──────────────
# 这是「两边都恢复了」之后仍可能坏掉的那一格：`plugin_versions` 行回来了、对象也回来了，
# 但**某个行引用的键在快照里没有** ⇒ 该插件 tarball 永久 404，而表数/行数判据全绿。
# 2026-11-28 在 staging 实测到真实案例：`drill-plugin@1.0.0`（draft）引用
# `drill/drill-plugin-1.0.0.tgz`，桶里 stat 报「Object does not exist」。
# 对比对象是**同批次快照**（不是线上桶）：演练只该回答「这份备份内部自洽吗」。
if [ -d "$OBJ_SNAPSHOT" ]; then
  db_keys="$(psql_in "$TARGET_DB" -c "select tarball_key from plugin_versions where tarball_key is not null" 2>/dev/null | sed 's/^ *//;s/ *$//' | grep -v '^$' || true)"
  key_total="$(printf '%s' "$db_keys" | grep -c . || true)"
  missing_keys=''
  missing_n=0
  while IFS= read -r k; do
    [ -n "$k" ] || continue
    if [ ! -f "$OBJ_SNAPSHOT/$k" ]; then
      missing_n=$((missing_n + 1))
      [ "$missing_n" -le 3 ] && missing_keys="$missing_keys $k"
    fi
  done <<EOF_KEYS
$db_keys
EOF_KEYS
  if [ "${missing_n:-0}" = 0 ]; then
    log "④d 引用完整性 OK：库内 $key_total 个 tarball_key 全部能在快照里找到"
  else
    warn "④d 引用完整性**不通过**：库内 $key_total 个 tarball_key 里有 $missing_n 个在快照里找不到
  例：$missing_keys
  ⇒ 这些版本恢复后 tarball 会 404（市场里点下载/安装都失败），但表数与行数判据仍会全绿。
  成因通常是「当时上传没写完对象就落了行」或「对象被清理过」。核：
    psql -c \"select p.name,v.version,v.audit_status,v.tarball_key from plugin_versions v
                join plugins p on p.id=v.plugin_id where v.tarball_key like 'drill/%'\"
  处置：把对应版本 yank/删除，或补回缺失对象，再重跑本演练。"
  fi
else
  log "④d 跳过引用完整性（没有同批次对象快照）"
fi

# ── ④c 对象本体**放回** bucket（显式 --restore-objects 才做）─────────────────
# 为什么默认不做：对象存储没有事务，旧版本被覆盖就回不去；演练不该动线上桶。
# 真灾难恢复时才需要它 —— 那时「DB 回来了但 tarball 没有」等于市场全 404。
if [ "$RESTORE_OBJECTS" = 1 ]; then
  [ -d "$OBJ_SNAPSHOT" ] ||
    die "--restore-objects 要求同批次对象快照 objects-$STAMP（不存在 ⇒ 这份备份不含对象）"
  net="$(compose_network minio || true)"
  [ -n "$net" ] || die "拿不到 minio 网络 ⇒ 无法放回对象"
  log "④c 把对象快照放回 bucket（mc mirror → local/\$S3_BUCKET）"
  if docker run --rm --network "$net" --env-file "$ENV_FILE" --entrypoint sh \
    -v "$OBJ_SNAPSHOT":/in:ro "$CORUM_MC_IMAGE" -c '
      ep="${S3_ENDPOINT:-http://minio:9000}"
      case "$ep" in *127.0.0.1*|*localhost*) ep="http://minio:9000" ;; esac
      mc alias set local "$ep" "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null 2>&1 || exit 3
      mc mirror --overwrite --quiet /in "local/$S3_BUCKET" || exit 4
    ' >/dev/null 2>&1; then
    log "④c 对象已放回 bucket（$obj_files 个文件）"
    # ④c-验：**放回过程本身也可能坏**（mc 版本差异、网络半截、对象被并发覆盖）。
    # 所以放回不是终点 —— 从 bucket 把每个对象**再读一遍**，用清单里的 sha256 逐条核对。
    # 读回在容器里做（容器有 sha256sum，宿主可能只有 shasum，且读回本身要走 mc 的网络）。
    # 只核「清单里有 sha256」的那些键：旧清单没有哈希可核，会在下面如实报数（不静默）。
    obj_hash_n=0
    if [ -f "$OBJ_ENTRIES" ]; then
      obj_hash_n="$(awk -F'\t' '$3 != "" {c++} END{print c+0}' "$OBJ_ENTRIES")"
    fi
    if [ "${obj_hash_n:-0}" -gt 0 ]; then
      obj_keys="$BACKUP_DIR/.objects-$STAMP.hashed-keys.txt"
      awk -F'\t' '$3 != "" {print $1}' "$OBJ_ENTRIES" >"$obj_keys"
      log "④c 读回校验：从 bucket 取回 $obj_hash_n 个对象，逐个核 sha256（放回过程也会坏）"
      # ⚠️ 容器里**只能靠 sh 内建 + sha256sum**：minio/mc 镜像有 sha256sum，但**没有 awk**
      #    （2026-11-29 实测 `awk: command not found`）。第一版这里写成
      #    `sha256sum | awk '{print $1}'` ⇒ 每个对象都算成空串（读回=-），被当成全量失败。
      #    方向是 fail-closed（它没敢报绿），但仍是假失败 ⇒ 哈希值只用**参数展开**截取，
      #    不依赖任何外部过滤工具。
      if ! obj_readback="$(docker run -i --rm --network "$net" --env-file "$ENV_FILE" --entrypoint sh "$CORUM_MC_IMAGE" -c '
          ep="${S3_ENDPOINT:-http://minio:9000}"
          case "$ep" in *127.0.0.1*|*localhost*) ep="http://minio:9000" ;; esac
          mc alias set local "$ep" "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null 2>&1 || exit 3
          while IFS= read -r k; do
            [ -n "$k" ] || continue
            h="$(mc cat "local/$S3_BUCKET/$k" 2>/dev/null | sha256sum)" || h=""
            h="${h%% *}"
            printf "%s\t%s\n" "${h:--}" "$k"
          done
        ' <"$obj_keys" 2>/dev/null)"; then
        rm -f "$obj_keys"
        die "④c 读回校验**没能执行**（mc 容器起不来/取对象出错）⇒ 无法证明对象正确放回。
  已放回的对象可能不完整：手工核 mc stat 或重跑 --restore-objects。"
      fi
      rb_bad=''
      rb_bad_n=0
      rb_n=0
      while IFS=$'\t' read -r got k || [ -n "${k:-}" ]; do
        [ -n "${k:-}" ] || continue
        want="$(manifest_sha_of "$OBJ_ENTRIES" "$k" || true)"
        [ -n "$want" ] || continue
        rb_n=$((rb_n + 1))
        if [ "$got" != "$want" ]; then
          rb_bad_n=$((rb_bad_n + 1))
          [ "$rb_bad_n" -le 5 ] && rb_bad="$rb_bad
    $k：清单=$want 读回=${got}"
        fi
      done <<EOF_READBACK
$obj_readback
EOF_READBACK
      rm -f "$obj_keys"
      if [ "${rb_bad_n:-0}" -eq 0 ]; then
        log "④c 读回校验通过：$rb_n/$obj_hash_n 个对象的 sha256 与清单一致（放回过程无损）"
      else
        die "④c 读回校验**失败**（判失败）：$rb_bad_n/${rb_n:-?} 个对象放回后内容与清单不一致：$rb_bad
  ⇒ DB 已恢复、快照本身也对，但**放进 bucket 的字节是坏的** —— 市场里这些插件必然装不上。
  处置：重跑 --restore-objects；仍失败就用 mc cp 单个对象手工补，并再核 sha256。"
      fi
    else
      warn "④c 对象已放回，但**清单里没有 sha256**（旧清单）⇒ 放回后无法校验内容。
  这份备份的对象正确性只能靠人工核实；要自动判据请用新版 deploy/backup.sh${STAGE_FLAG} 重做备份。"
    fi
  else
    die "对象放回失败（mc mirror）—— DB 已恢复但对象没回去：市场插件会 404。
  手工补：mc mirror <快照目录> local/<bucket>（用同样的 endpoint / 凭据）"
  fi
else
  [ -d "$OBJ_SNAPSHOT" ] && log "④c 未放回对象（默认只对账；真灾难恢复加 --restore-objects）"
fi

# ④b/④c 用过的临时对照表（清单解析结果 + 待读回键表）：恢复结束即删。
# 留在备份目录里的话轮转不认识它们（rotate 只清 objects-<stamp>.json/.dump/快照目录），
# 会一直堆在那儿；失败路径（die）留下也无妨 —— 那是有人在看现场的场合。
rm -f "$OBJ_ENTRIES"

# ── ⑤ 收尾 / 记录 ──────────────────────────────────────────────────────────
RESTORE_HEALTH=skipped
if [ "$RESTORING_LIVE" = 1 ]; then
  log "起 server（真恢复路径收尾）"
  compose_cmd up -d --no-deps server >/dev/null 2>&1 || true
  # healthz 只证明进程活着；**恢复演练恰恰最容易让依赖失配**（DATABASE_URL 指错库、
  # 还原后 corum_app 角色/授权没跟着回来）——那时 healthz 仍是 200、readyz 才是 503。
  # 只等 healthz 会把「恢复演练判绿」变成假绿，而恢复演练本身是最后的安全网。
  if ! wait_healthz 120; then
    warn "server 起来了但 healthz 未绿 —— 检查 DATABASE_URL 是否指向 $TARGET_DB"
    RESTORE_HEALTH=healthz-failed
  elif ! wait_readyz 120; then
    warn "healthz 绿但 readyz 未绿 —— 进程活着、依赖不可用：查 DATABASE_URL 指向（$TARGET_DB）与 corum_app 角色授权"
    RESTORE_HEALTH=readyz-failed
  else
    RESTORE_HEALTH=ok
  fi
fi

if [ "$DROP_AFTER" = 1 ] && [ "$TARGET_DB" != "$PG_DB" ]; then
  log "删除演练库 $TARGET_DB（--drop）"
  psql_in postgres -c "DROP DATABASE IF EXISTS \"$TARGET_DB\" WITH (FORCE)" >/dev/null
fi

ELAPSED=$((SECONDS - STARTED))
if [ "$TARGET_DB" = "$PG_DB" ]; then
  CLOSING="真恢复完成（DATABASE_URL 已指向 $TARGET_DB）"
elif [ "$DROP_AFTER" = 1 ]; then
  CLOSING='演练库已删（--drop）'
else
  CLOSING="演练库保留，复查后手动删：docker compose ... exec postgres psql -U $PG_USER -c 'DROP DATABASE \"$TARGET_DB\"'"
fi
# 数据判据（表数/抽查）全绿 ≠ 服务可用：真恢复路径若健康检查没过，标题必须点出来，
# 否则「恢复完成 —— 判据全绿」会盖住「恢复后服务连不上库」这件事。
if [ "$RESTORE_HEALTH" = ok ] || [ "$RESTORE_HEALTH" = skipped ]; then
  RESTORE_HEALTH_HINT=''
else
  RESTORE_HEALTH_HINT="　⚠️ 但服务探活失败（${RESTORE_HEALTH}）：数据回来了、服务不可用 —— 别把这当成恢复成功"
fi

mkdir -p "$BACKUP_DIR" 2>/dev/null || true
DRILL_LOG="$BACKUP_DIR/restore-drills.log"
[ -f "$DRILL_LOG" ] ||
  printf '# ts_utc\tproject\tdump_stamp\ttarget_db\ttables\tsample_counts\telapsed_s\tresult\n' >"$DRILL_LOG" 2>/dev/null || true
printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
  "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$COMPOSE_PROJECT_NAME" "$STAMP" "$TARGET_DB" \
  "$actual_count" "$(printf '%b' "$record_lines" | tr '\t\n' ' ;')" "$ELAPSED" "$RESTORE_HEALTH" \
  >>"$DRILL_LOG" 2>/dev/null || warn "写不进 $DRILL_LOG（目录只读？）"

cat <<EOF

────────────────────────────────────────────────────────────
 恢复完成（耗时 ${ELAPSED}s）—— 数据判据全绿${RESTORE_HEALTH_HINT:-}
   备份     $(basename "$DUMP_FILE")（STAMP $STAMP）
   还原到   $TARGET_DB（项目 $COMPOSE_PROJECT_NAME）
   表数     $actual_count / $EXPECTED_COUNT（15 张齐）
   抽查     $(printf '%b' "$record_lines" | tr '\t' ' ' | sed 's/^ //')
   服务     ${RESTORE_HEALTH}（真恢复路径才探；skipped = 未起 server 的演练库路径）
   记录     $DRILL_LOG
   收尾     $CLOSING
────────────────────────────────────────────────────────────
EOF
