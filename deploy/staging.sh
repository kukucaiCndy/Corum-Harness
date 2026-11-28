#!/usr/bin/env bash
# deploy/staging.sh —— **准生产**一条命令从零到 healthz 绿（OPS-1③ 的耗时判据就指这条）
#
#   deploy/staging.sh                       # 构建并发布
#   deploy/staging.sh --no-build --tag <t>  # 用已构建好的镜像发布
#   deploy/staging.sh --help                # 本段说明
#
# 与 prod.sh 的区别**只有三个档位值**（由 lib/common.sh 的 apply_profile staging 一次定完）：
#   项目名  corum-cloud-staging   （compose 项目名不同 ⇒ 容器/网络/卷与生产互不覆盖）
#   env     .env.staging
#   端口    127.0.0.1:8788        （生产 8787 不抢）
#
# 用途：上线前最后一次真链路演练（**别在生产上试迁移**），以及恢复演练（RUNBOOK §6）。
# 显式给端口仍然赢：CORUM_SERVER_PORT=9999 deploy/staging.sh

set -euo pipefail

case "${1:-}" in
  -h | --help)
    sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
esac

# shellcheck source=lib/common.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

apply_profile staging

deploy_release "$@"
