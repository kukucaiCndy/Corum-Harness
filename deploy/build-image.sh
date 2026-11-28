#!/usr/bin/env bash
# deploy/build-image.sh —— 构建 corum-cloud 生产镜像（OPS-1①，tag 化 + 非 root 判据）
#
#   deploy/build-image.sh                 # tag = git short sha（脏工作树追加 -dirty）
#   deploy/build-image.sh 0.6.0-20261201  # 显式 tag（RUNBOOK §4.1 ③ 的用法）
#   CORUM_IMAGE_TAG=0.6.0 deploy/build-image.sh
#
# 做的事只有两件，**不做**任何 env 准入（构建不需要密钥，纯代码 + 依赖）：
#   ① 在**仓库根**构建（上下文=仓库根：corum-cloud 依赖工作区包 corum-cloud-contract，
#      pnpm 的锁文件与工作区声明都在根上；镜像内多阶段，见包内 Dockerfile）；
#   ② 就地验「运行期 uid ≠ 0」（OPS-1① 的硬判据，出口门 1）。
#
# 网络受限时可换源（不影响产物语义，只是从哪下载）：
#   CORUM_NPM_REGISTRY=https://registry.npmmirror.com CORUM_NODE_IMAGE=<镜像仓库>/library/node:22-bookworm-slim deploy/build-image.sh
#
# 旧 tag **必须留着**：回滚就是「把镜像指回上一版」（deploy/rollback.sh），删了就回不去。

set -euo pipefail

# shellcheck source=lib/common.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

usage() {
  sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

case "${1:-}" in
  -h | --help) usage 0 ;;
esac

require_docker

TAG="${1:-$(default_image_tag)}"
[ -n "$TAG" ] || die "拿不到 tag（工作树不是 git 仓库？）—— 显式传一个：deploy/build-image.sh <tag>"

STARTED=$SECONDS
build_image "$TAG"
ELAPSED=$((SECONDS - STARTED))

cat <<EOF

────────────────────────────────────────────────────────────
 镜像就绪：corum-cloud:$TAG 并已指向 corum-cloud:latest（耗时 ${ELAPSED}s）
   非 root 判据  docker run --rm corum-cloud:$TAG id          ⇒ uid≠0（上面已验）
   下一步        deploy/prod.sh --no-build --tag $TAG
────────────────────────────────────────────────────────────
EOF
