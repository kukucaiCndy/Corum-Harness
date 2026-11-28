# `deploy/staging-tls` · staging 的 HTTPS 内测入口

只绑回环的 TLS 终止容器，把 `https://www.corum-harness.com:8443` 反代到 staging server（容器内 `:8787`）。

**为什么存在**：外部 443 被 ICP / SNI 级 RST（任何域名都 reset），所以内测走 SSH 隧道；
而客户端要**零配置**（不 `-k`、不装 CA），就得复用一张公网信任的证书。现有证书的 SAN 只覆盖
`corum-harness.com` + `www.corum-harness.com` ⇒ 在 `www` 上另开一个**高端口**是最省事的形态：
不用新 DNS、不用新证书。

## 用起来（三步）

```bash
# 1) 服务器上起容器（项目名固定，repeat-safe）
cd /opt/corum && docker compose -p corum-tls -f deploy/staging-tls/docker-compose.fragment.yml up -d

# 2) 测试者本机建隧道（保持终端不关）
ssh -N -L 8443:127.0.0.1:8443 root@<server>

# 3) 验一下（客户端零配置，注意不要加 -k）
curl --resolve www.corum-harness.com:8443:127.0.0.1 \
     https://www.corum-harness.com:8443/healthz
```

桌面端：`CORUM_CLOUD_BASE_URL=https://www.corum-harness.com:8443`，并配 `CORUM_HOST_MAP`
（host 半是独立 Node 子进程，见 `docs/user-management/desktop/EVIDENCE/host-resolver-override.md`）；
渲染层另需 `--host-resolver-rules` + `--no-proxy-server`（本机有系统代理时必须关，否则假失败）。

## 硬约束（改之前先读）

| 项 | 值 / 原因 |
|---|---|
| 监听地址 | **只能 `127.0.0.1`**。绑 `0.0.0.0` 等于把内测入口暴露到公网，且那个端口没有 WAF/限流。 |
| 端口 | `8443`（staging）。prod 用 `8444`，见 `../prod-tls/`。两者不能撞。 |
| 证书 | 挂宿主 `/etc/corum/certs`（**只读**），复用同一张；不要把私钥拷进镜像或仓。 |
| 上游 | `corum-cloud-staging-server:8787`（容器网络 `corum-cloud-staging_default` 内）。 |
| 重启策略 | `restart: unless-stopped`（宿主重启后自动起来）。 |
| name-helper | **绝不碰** `name-helper-nginx`：它服务其它线上项目，corum 的反代是「加法」外挂。 |

## 边界（会随公网域名恢复而失效）

`PUBLIC_BASE_URL` 现在设成 `https://www.corum-harness.com:8443`（见 `.env.staging`），
**这只在「隧道 + hosts/解析覆盖」的内测姿势下成立**。ICP 备案完成、公网真域名可用之后必须改回
正式域名（否则会把公网客户端指向一个对外关闭的端口）。回滚命令见
`docs/user-management/server/EVIDENCE/staging-public-baseurl.md` §6。

## 排障

| 现象 | 先查 |
|---|---|
| `curl` 报 `no alternative certificate subject name matches` | 你访问的名字不在证书 SAN 里（只支持 `corum-harness.com` / `www.corum-harness.com`） |
| 连不上 / `ERR_CONNECTION_CLOSED` | 隧道没建、或本机系统代理劫持了（Chromium 加 `--no-proxy-server`） |
| 502 | staging server 没起；`docker compose -p corum-cloud-staging ps` |
| 容器起来但端口不通 | `ss -ltnp \| grep 8443` 应显示 `127.0.0.1:8443`（不是 `0.0.0.0`） |

配置变更后：`docker exec corum-staging-tls nginx -t && docker exec corum-staging-tls nginx -s reload`。
