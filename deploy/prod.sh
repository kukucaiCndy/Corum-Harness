#!/usr/bin/env bash
# deploy/prod.sh —— **生产**一条命令从零到 healthz 绿（OPS-1③）
#
#   deploy/prod.sh                        # 构建（tag = git short sha）并发布
#   deploy/prod.sh --no-build --tag <t>   # 用已构建好的镜像发布（升级/首次部署的常规路径）
#   CORUM_IMAGE=corum-cloud:<t> deploy/prod.sh   # 显式换版（RUNBOOK §7 的回退口径）
#   deploy/prod.sh --help
#
# 固定的档位（apply_profile prod）：项目名 corum-cloud-prod / env .env.production /
# 端口 127.0.0.1:8787。
#
# 顺序（每一步失败即停，不会「半上线」）：
#   ① preflight   —— docker + compose 形态、env 文件存在且 600、必需键齐全、生产档驱动合法
#   ② build       —— 仓库根上下文多阶段构建 + 非 root 断言（--no-build 时跳过）
#   ③ 记回滚点    —— 正在跑的那版钉成 corum-cloud:previous
#   ④ deps        —— 起 postgres / minio 并等 healthy（**没有邮件容器**）
#   ⑤ migrate     —— 一次性容器跑 drizzle 迁移（幂等）
#   ⑥ up          —— 起 server（只暴露 127.0.0.1:8787）
#   ⑦ healthz     —— 探到绿为止；绿了才写「部署完成」，耗时写进 $STATE_DIR/deploy.log
#
# 幂等：重复执行 = 升级（容器重建、数据卷不动）。

set -euo pipefail

case "${1:-}" in
  -h | --help)
    sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
esac

# shellcheck source=lib/common.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

apply_profile prod

deploy_release "$@"
