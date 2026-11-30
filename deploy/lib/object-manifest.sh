#!/usr/bin/env bash
# deploy/lib/object-manifest.sh —— 对象快照清单的**解析 + 逐对象内容校验**（只被 source）
#
# ## 为什么有这个文件
#
# 2026-11-29 的恢复演练暴露了一个真缺口：对象清单（`objects-<stamp>.json`）里每个对象
# 只有 `key` 与 `size`，而 restore 侧的判据是「字节总和相等」+「DB 的 tarball_key ⊆ 清单键」。
# 两条判据都**看不见内容** ⇒ 一个被破坏、但大小没变的 tarball（磁盘坏块、误覆盖、
# 半截镜像）在恢复演练里**静默通过**。恢复演练是最后的安全网，安全网自己瞎掉是真缺口。
#
# 所以清单从 `{key, size}` 升级成 `{key, size, sha256}`（**保留 size**：旧清单/旧脚本
# 都还在读它），并且把「解析 + 比对」抽成这里的**纯函数**，由
# `scripts/lib/deploy-scripts.spec.mjs` 直接驱动执行（spawn `bash -c`，单一事实源在 bash 里，
# 不在测试里重写一遍逻辑）。
#
# ## 兼容口径（**不许静默降级**）
#
# 旧清单没有 `sha256` 字段 ⇒ 只能按 `size` 校。这时 `manifest_verify_entries` 仍返回通过，
# 但会把 `legacy` 计数报出来，调用方（restore.sh ④b）据此**明确打印**
# 「旧清单无内容哈希，内容未校验」。把「没校」写成「通过」是这类脚本最贵的假绿。
#
# ## 条目格式（两种都认）
#
#   旧：`mc ls --recursive --json` 的原始行 —— `{"status":..,"size":1222,"key":"...","etag":".."}`
#   新：`{"key":"...","size":1222,"sha256":"<64 hex>"}`
#
# 解析一律用「该行里有没有这个字段」判断，不依赖字段顺序，也不依赖整行格式。
#
# shellcheck shell=bash
# ⚠️ 本文件**不** set -euo pipefail（它会被 `bash -c` 单独 source 进测试）：
#    由调用方（backup.sh / restore.sh 经 common.sh）负责。

# ── 基础：便携 sha256（Linux 用 sha256sum，macOS 用 shasum）──────────────────
# 不在容器里算：清单要描述的是**快照目录里的真实字节**（restore 读的就是它），
# 用宿主侧的同一种口令算两遍，才不会出现「备份机一种算法、恢复机另一种」。
sha256_of_file() {
  local f="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$f" | awk '{print $1}'
  else
    shasum -a 256 "$f" | awk '{print $1}'
  fi
}

# ── 解析：清单 → TSV（key \t size \t sha256）─────────────────────────────────
# 输出顺序 = 清单顺序；没有 sha256 的条目第三列是空串（调用方据此判「旧清单」）。
# 认不出的行（mc 的 error 行、空行）直接跳过 —— 它们没有 key，不该被当成对象。
manifest_entries() {
  local manifest="${1:?manifest_entries 需要清单路径}"
  local line key size sha
  [ -f "$manifest" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in *'"key"'*) : ;; *) continue ;; esac
    key="$(printf '%s' "$line" | sed -n 's/.*"key":"\([^"]*\)".*/\1/p')"
    [ -n "$key" ] || continue
    size="$(printf '%s' "$line" | sed -n 's/.*"size":\([0-9][0-9]*\).*/\1/p')"
    sha="$(printf '%s' "$line" | sed -n 's/.*"sha256":"\([0-9a-fA-F]\{64\}\)".*/\1/p')"
    printf '%s\t%s\t%s\n' "$key" "${size:-0}" "$sha"
  done <"$manifest"
}

# 清单里有几条有效对象（不含 key 的行不计）
manifest_count() {
  manifest_entries "${1:?manifest_count 需要清单路径}" | grep -c . || true
}

# 该键在清单里的 sha256（没有该键、或该键没有哈希 ⇒ 返回 1，不打印）
manifest_sha_of() {
  local entries="$1" key="$2" sha
  [ -f "$entries" ] || return 1
  sha="$(awk -F'\t' -v k="$key" '$1 == k { print $3; exit }' "$entries")"
  [ -n "$sha" ] || return 1
  printf '%s' "$sha"
}

# ── 逐对象校验（④b 的核心；纯函数，不碰网络、不碰 bucket）─────────────────────
#
# `manifest_verify_entries <entries_tsv> <snapshot_dir>`
#
# 对清单里的**每个**对象：
#   ① 快照里有没有这个文件          → 没有：`MISSING`
#   ② 字节数是否等于清单的 size      → 不等：`SIZE`
#   ③ 有 sha256 时内容是否一致       → 不一致：`HASH`（**同大小不同内容只有这条能抓**）
#
# stdout 每行一条问题 + 末行汇总 `SUMMARY \t 校过几个 \t 旧清单几个 \t 失败几个`；
# 返回 0 = 全部通过，1 = 有失败（调用方据此**判恢复失败**，不是 warn）。
manifest_verify_entries() {
  local entries="${1:?manifest_verify_entries 需要 entries 路径}"
  local dir="${2:?manifest_verify_entries 需要快照目录}"
  local key size sha f got_sz got_sha checked=0 legacy=0 failed=0
  while IFS=$'\t' read -r key size sha || [ -n "$key" ]; do
    [ -n "$key" ] || continue
    checked=$((checked + 1))
    f="$dir/$key"
    if [ ! -f "$f" ]; then
      printf 'MISSING\t%s\t快照里没有这个文件\n' "$key"
      failed=$((failed + 1))
      continue
    fi
    got_sz="$(wc -c <"$f" | tr -d ' ')"
    if [ "${size:-0}" != "$got_sz" ]; then
      printf 'SIZE\t%s\t清单=%s 实际=%s\n' "$key" "${size:-?}" "$got_sz"
      failed=$((failed + 1))
    fi
    if [ -z "${sha:-}" ]; then
      # 旧清单：没有内容哈希可校 —— 只按 size 过，但记住「这份没校内容」
      legacy=$((legacy + 1))
      continue
    fi
    got_sha="$(sha256_of_file "$f")"
    if [ "$got_sha" != "$sha" ]; then
      printf 'HASH\t%s\t清单=%s 实际=%s\n' "$key" "$sha" "$got_sha"
      failed=$((failed + 1))
    fi
  done <"$entries"
  printf 'SUMMARY\t%d\t%d\t%d\n' "$checked" "$legacy" "$failed"
  [ "$failed" -eq 0 ]
}

# ── 生成：原始列举 + 快照目录 → 带 sha256 的清单（backup.sh ②c）──────────────
#
# `manifest_build_hashed <raw_listing> <snapshot_dir> <out_file>`
#
# 逐对象把 sha256 就地算出来写进清单（**保留 size**）。同时核一次字节数：
# 清单的 size 与快照文件的实际大小不等 ⇒ 快照在 mirror 阶段就坏了（截断），
# 备份当场判失败比三周后在恢复现场发现要好。
# 任何一条不一致 ⇒ 打印问题行、**不写出半成品清单**、返回 1。
manifest_build_hashed() {
  local raw="${1:?manifest_build_hashed 需要原始列举}"
  local dir="${2:?manifest_build_hashed 需要快照目录}"
  local out="${3:?manifest_build_hashed 需要输出路径}"
  local tmp="$out.tmp.$$"
  local entries key size sha f got_sz bad=0 n=0
  entries="$tmp.entries"
  manifest_entries "$raw" >"$entries" || {
    printf 'BAD\t%s\t原始列举读不到\n' "$raw"
    return 1
  }
  : >"$tmp"
  while IFS=$'\t' read -r key size sha || [ -n "$key" ]; do
    [ -n "$key" ] || continue
    n=$((n + 1))
    f="$dir/$key"
    if [ ! -f "$f" ]; then
      printf 'MISSING\t%s\t快照里没有这个对象\n' "$key"
      bad=$((bad + 1))
      continue
    fi
    got_sz="$(wc -c <"$f" | tr -d ' ')"
    if [ "${size:-0}" != "$got_sz" ]; then
      printf 'SIZE\t%s\t清单=%s 快照=%s\n' "$key" "${size:-?}" "$got_sz"
      bad=$((bad + 1))
      continue
    fi
    printf '{"key":"%s","size":%s,"sha256":"%s"}\n' "$key" "$size" "$(sha256_of_file "$f")" >>"$tmp"
  done <"$entries"
  rm -f "$entries"
  if [ "$bad" -ne 0 ] || [ "$n" -eq 0 ]; then
    [ "$n" -ne 0 ] || printf 'EMPTY\t%s\t清单里没有任何对象\n' "$raw"
    rm -f "$tmp"
    return 1
  fi
  mv "$tmp" "$out"
  printf 'BUILT\t%s\t%s 个对象（含 sha256）\n' "$out" "$n"
}
