#!/usr/bin/env bash
# deploy/lib/restore-guards.sh —— restore.sh 的**可注入 / 可测**守卫（只被 source）
#
# ## 为什么把这几段单独抽出来（2026-11-29，真机演练暴露「先毁后验」之后）
#
# 恢复链上最贵的三条判据 ——「快照自洽」「--stop-server 的前提」「恢复前后一致」——
# 原先都写死在 `restore.sh` 的主流程里：**只有真跑 docker 才能验**。于是它们
#   ① 没有回归网（改错了只有下一次灾难恢复才知道）；
#   ② 也无法证明「失败到底发生在 DROP 之前还是之后」（本次安全级缺陷就是这么漏的）。
#
# 抽成纯函数之后分工明确：
#   · `restore.sh` 只负责**顺序**（快照自洽 ⇒ 停 server ⇒ 基線 ⇒ DROP ⇒ 还原 ⇒ 比对）；
#   · `scripts/lib/deploy-scripts.spec.mjs` 用 `bash -c` source 本文件、**注入假的 psql**
#     直接驱动这些函数 ⇒ 逻辑只有一份（在 bash 里，被真脚本用），测试不另写一遍实现。
#
# 纪律：本文件**不** set -euo pipefail（会被 `bash -c` 单独 source 进测试），
#       也**不**做任何实际动作（不碰 docker、不碰 psql、不写业务库）。
#
# shellcheck shell=bash

# ── 守卫 ①：--stop-server 的前提 ────────────────────────────────────────────
#
# `--stop-server` 只在**真恢复**（目标库 == 源库）时有意义：目标库不是源库时，整个过程
# 只是「在另一个库上演练」，停 server 不但没用，还会让调用者误以为「我做的是真恢复」。
# 此前这里是**静默降级**（2026-11-29 真机坐实）：`--staging --latest --stop-server --force`
# 字面上像真恢复，实际只再演练一次、业务库一动不动，而退出码是 0。
#
# `restore_stop_server_conflict <stop_server> <target_db> <pg_db>`
#   返回 0 = 没有冲突（不打印）；1 = 有冲突，**stdout 打印可执行的解释**（调用方转成 die）。
restore_stop_server_conflict() {
  local stop="${1:-0}" target="${2:-}" src="${3:-}"
  [ "$stop" = 1 ] || return 0
  [ -n "$target" ] && [ "$target" = "$src" ] && return 0
  printf '%s\n' \
    "--stop-server 只能配合**真恢复**（--target-db 必须等于源库 $src）；你现在给的是 $target，会是演练而不是真恢复。" \
    "  本次若照旧执行：还原进 $target（临时库）⇒ 业务库 $src 一动不动、server 也不会停，" \
    "  而退出码仍是 0 —— 调用者会把「又演练了一次」当成「已经真恢复」。" \
    "  · 真恢复（覆盖业务库，破坏性，必须显式 --force）：" \
    "      deploy/restore.sh --target-db $src --stop-server --force" \
    "  · 只想演练（源库一动不动）：去掉 --stop-server"
  return 1
}

# ── 守卫 ②：快照自洽（**与业务库无关**，所以必须能在任何 DROP 之前跑完）────────
#
# `restore_snapshot_gate <snapshot_dir> <manifest_json> <entries_out>`
#
# 判的是「这份备份自己自不自洽」，三条：
#   ① 清单能解析出对象条目（有 key 的行）；每条逐对象核 文件在不在 / 字节数 / sha256
#      （sha256 只有新清单才有：旧清单在这条上只能报「没校内容」，不静默降级）；
#   ② 清单条目数 == 快照目录里实际的**文件**数（清单漏列 = 有对象没被任何判据覆盖）；
#   ③ 上面两条都过才算自洽。
#
# stdout 是给人看的报告，每行第一列是标签：
#   `NOSNAP <dir>`            没有同批次对象快照（调用方按「只恢复了 DB」处理，不判死）
#   `NOMANIFEST <manifest> <files>` 有快照没有清单（同样不判死，但内容完全没校）
#   `OBJFAIL` + 明细行        逐对象对不上（MISSING / SIZE / HASH）
#   `COUNT <manifest> <files>` 清单条目数与快照文件数不符
#   `SUMMARY <checked> <legacy> <files>` 校过的对象数 / 无内容哈希的旧清单条目数 / 快照文件数
# 返回 0 = 自洽（或「没有东西可校」，由调用方如实打印），1 = 不自洽（调用方必须判失败）。
restore_snapshot_gate() {
  local snap="${1:?restore_snapshot_gate 需要快照目录}"
  local manifest="${2:?restore_snapshot_gate 需要清单路径}"
  local entries="${3:?restore_snapshot_gate 需要条目输出路径}"
  local files n_entries verdict summary checked legacy failed

  if [ ! -d "$snap" ]; then
    printf 'NOSNAP\t%s\n' "$snap"
    return 0
  fi
  files="$(find "$snap" -type f 2>/dev/null | wc -l | tr -d ' ')"
  files="${files:-0}"
  if [ ! -f "$manifest" ]; then
    printf 'NOMANIFEST\t%s\t%s\n' "$manifest" "$files"
    return 0
  fi
  : >"$entries" 2>/dev/null || {
    printf 'COUNT\t写不进条目文件 %s\n' "$entries"
    return 1
  }
  manifest_entries "$manifest" >"$entries" || {
    printf 'COUNT\t清单解析失败（读不到 %s）\n' "$manifest"
    return 1
  }
  n_entries="$(grep -c . "$entries" 2>/dev/null || true)"
  n_entries="${n_entries:-0}"

  if ! verdict="$(manifest_verify_entries "$entries" "$snap")"; then
    printf 'OBJFAIL\n'
    printf '%s\n' "$verdict" | grep -v '^SUMMARY' | head -20 || true
    summary="$(printf '%s\n' "$verdict" | awk -F'\t' '$1 == "SUMMARY" {print $2"\t"$3"\t"$4}')"
    checked="$(printf '%s' "$summary" | cut -f1)"
    legacy="$(printf '%s' "$summary" | cut -f2)"
    printf 'SUMMARY\t%s\t%s\t%s\n' "${checked:-0}" "${legacy:-0}" "$files"
    return 1
  fi

  summary="$(printf '%s\n' "$verdict" | awk -F'\t' '$1 == "SUMMARY" {print $2"\t"$3"\t"$4}')"
  checked="$(printf '%s' "$summary" | cut -f1)"
  legacy="$(printf '%s' "$summary" | cut -f2)"
  printf 'SUMMARY\t%s\t%s\t%s\n' "${checked:-0}" "${legacy:-0}" "$files"
  # ② 清单条目数（= 逐对象校验过的条目数）== 快照文件数：
  #    **清单漏列**是静默假绿的一种 —— 那些文件没有任何判据看它（谁都能改，没人会发现）。
  if [ "${n_entries:-0}" != "$files" ]; then
    printf 'COUNT\t%s\t%s\n' "${n_entries:-0}" "$files"
    return 1
  fi
  return 0
}

# ── 守卫 ③：恢复前后一致（真恢复里「源库」就是目标库，跟源库比是恒真式）────────
#
# 真恢复（`--target-db <源库>`）时，恢复后的库和「源库」是**同一个库** ——
# 老判据 ③「= 源库 N」比的是同一份数据，什么也证明不了（恒真式，2026-11-29 坐实）。
# 真正要比的是**恢复前**那一刻的基線：先把它记成文件，恢复后逐表比。
#
# `restore_baseline_capture <psql_fn> <db> <out_file>`
#   第一行 `__tables__\t<表数>`，其后每表一行 `<表名>\t<行数>`。
#   任一次查询失败 ⇒ 返回 1（**调用方必须因此中止，且不能已经 DROP 过库**）。
#   依赖注入的 `psql_fn <db> -c <sql>`（restore.sh 传 psql_in；测试传假的）。
restore_baseline_capture() {
  local psql_fn="${1:?restore_baseline_capture 需要 psql 函数名}"
  local db="${2:?restore_baseline_capture 需要库名}"
  local out="${3:?restore_baseline_capture 需要输出文件}"
  local tables t n tmp cnt
  tables="$("$psql_fn" "$db" -c "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name")" || {
    printf 'QUERYFAIL\t%s\t读不到表清单（库不存在/没有权限/psql 报错）\n' "$db"
    return 1
  }
  tmp="$out.tmp.$$"
  : >"$tmp" || {
    printf 'NOFILE\t%s\t写不进基線文件\n' "$out"
    return 1
  }
  n=0
  for t in $tables; do
    if ! cnt="$("$psql_fn" "$db" -c "SELECT count(*) FROM \"$t\"")"; then
      rm -f "$tmp"
      printf 'QUERYFAIL\t%s\t读不到 $t 的行数\n' "$db"
      return 1
    fi
    printf '%s\t%s\n' "$t" "$cnt" >>"$tmp"
    n=$((n + 1))
  done
  # 表数行必须写在最前面（比对时先看它，能最快说清「整体形状变了」）
  {
    printf '__tables__\t%s\n' "$n"
    cat "$tmp"
  } >"$out" || {
    rm -f "$tmp"
    printf 'NOFILE\t%s\t写不进基線文件\n' "$out"
    return 1
  }
  rm -f "$tmp"
  return 0
}

# `restore_baseline_compare <psql_fn> <db> <baseline_file>`
#   逐表比「恢复前基線」与「现在」：表数、表清单、每表行数，任何一项不同都返回 1。
#   stdout：`OK <表数> …` 或差异行（`TABLES` / `TABLESET` / `ROW <表> 恢复后=.. 恢复前=..`）。
#   注意方向：**恢复后 vs 恢复前**，与老判据「目标 vs 源库」的语义不同（真恢复里两者同一）。
restore_baseline_compare() {
  local psql_fn="${1:?restore_baseline_compare 需要 psql 函数名}"
  local db="${2:?restore_baseline_compare 需要库名}"
  local base="${3:?restore_baseline_compare 需要基線文件}"
  local want_tables cur_tables base_list cur_list t want got bad=0

  [ -f "$base" ] || {
    printf 'NOBASE\t%s\n' "$base"
    return 1
  }
  want_tables="$(awk -F'\t' '$1 == "__tables__" {print $2; exit}' "$base")"
  base_list="$(awk -F'\t' '$1 != "__tables__" && NF >= 2 {print $1}' "$base" | sort)"
  cur_tables="$("$psql_fn" "$db" -c "SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'")" || {
    printf 'QUERYFAIL\t%s\t读不到恢复后的表数\n' "$db"
    return 1
  }
  cur_list="$("$psql_fn" "$db" -c "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name" | sort)" || {
    printf 'QUERYFAIL\t%s\t读不到恢复后的表清单\n' "$db"
    return 1
  }
  if [ "${want_tables:-?}" != "$cur_tables" ]; then
    printf 'TABLES\t恢复前=%s 恢复后=%s\n' "${want_tables:-?}" "$cur_tables"
    bad=1
  fi
  if [ "$base_list" != "$cur_list" ]; then
    printf 'TABLESET\t恢复前与恢复后的表清单不同\n'
    bad=1
  fi
  while IFS=$'\t' read -r t want; do
    [ -n "$t" ] || continue
    [ "$t" != '__tables__' ] || continue
    if ! got="$("$psql_fn" "$db" -c "SELECT count(*) FROM \"$t\"")"; then
      printf 'QUERYFAIL\t读不到恢复后 %s 的行数\n' "$t"
      bad=1
      continue
    fi
    if [ "$got" != "$want" ]; then
      printf 'ROW\t%s\t恢复后=%s 恢复前=%s\n' "$t" "$got" "$want"
      bad=1
    fi
  done <"$base"
  [ "$bad" -eq 0 ] || return 1
  printf 'OK\t%s\t张表逐表行数一致（恢复前 = 恢复后）\n' "${cur_tables:-?}"
  return 0
}
