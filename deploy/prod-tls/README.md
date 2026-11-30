# corum-cloud prod —— HTTPS 内测入口（Step 11 prod 侧 ①）

**用途**：给 prod 栈一个**可用的 HTTPS 入口**（不依赖外网 443、不需要客户端装 CA），
用于 prod 侧 device-code 全链验证与内测。
**形态**：独立 nginx 容器 `corum-prod-tls`，TLS 终止在**宿主回环** `127.0.0.1:8444`，反代到
prod 服务 `corum-cloud-prod-server:8787`。与 staging 的 `corum-staging-tls`（8443）同构。

**边界（铁律）**：
- 不碰 `name-helper-nginx`（它服务其它线上项目，宿主 80/443 归它）；
- **不动 prod 三容器**（`corum-cloud-prod-server` / `-postgres` / `-minio`）：不 restart、
  不改 env、不 down/up —— 本目录只新增一个**旁挂**容器；
- 不改 prod 的 `PUBLIC_BASE_URL`（仍是 `https://www.corum-harness.com`，**不带端口**）；
- 不删镜像、不重启 `:9222`。

## 为什么是独立容器 + 回环端口

1. `name-helper-nginx` 的 `/etc/nginx/conf.d` 只有**单文件** bind-mount，新增 vhost 只能
   `docker cp` 进可写层，且必须 `network connect` 才能解析 compose 服务名 —— 那是动它，不做。
2. 宿主 80/443 已被 name-helper 占用，而且**外部 443 被 ICP/SNI 级 RST**（任何域名都 reset），
   外网直连本来就不通。内测走 SSH 隧道，因此入口**只绑 127.0.0.1:8444**。
3. 证书复用现有的 `/etc/corum/certs/corum-harness.com_bundle.crt`（SAN 覆盖
   `www.corum-harness.com`）⇒ 客户端用 `--resolve` 就走到正常校验，**零客户端配置**。
4. 用 8444 而不是 8443：8443 已由 staging 的 `corum-staging-tls` 占用。

## 内容

| 文件 | 说明 |
|---|---|
| `nginx.conf` | 容器内 `/etc/nginx/conf.d/default.conf`（覆盖镜像自带的）。vhost 口径抄 prod 的 `corum-harness.conf`：`client_max_body_size 24m`、`resolver 127.0.0.11` + 变量上游、`Host` / `X-Real-IP` / `X-Forwarded-For` / `X-Forwarded-Proto $scheme`、`proxy_read_timeout 75s` |
| `docker-compose.fragment.yml` | 独立 project（`corum-prod-tls`），`restart: unless-stopped`，`ports: 127.0.0.1:8444:8444`，挂 `/etc/corum/certs` 只读，external network `corum-cloud-prod_default` |

## 启动 / 停止 / 排障

```bash
cd /opt/corum/deploy/prod-tls
docker compose -f docker-compose.fragment.yml up -d      # 起/重建（主机重启后由 unless-stopped 自动起）
docker compose -f docker-compose.fragment.yml down       # 停（不影响 prod 主栈）
docker logs --tail 50 corum-prod-tls                     # 访问/错误日志在 stdout
docker exec corum-prod-tls nginx -t                      # 改配置后自检
docker exec corum-prod-tls nginx -s reload               # 改配置后热加载
```

改 `nginx.conf` 后必须 `nginx -s reload`。

## 服务器本机自测

```bash
curl --resolve www.corum-harness.com:8444:127.0.0.1 https://www.corum-harness.com:8444/healthz   # 200
curl --resolve www.corum-harness.com:8444:127.0.0.1 https://www.corum-harness.com:8444/readyz    # 200
curl --resolve ... -o /dev/null -w '%{ssl_verify_result}\n' ...                                  # 0（不需要 -k）
ss -ltnp | grep 8444   # 必须是 127.0.0.1:8444，不是 0.0.0.0:8444
```

## 内测者怎么用（三步）

```bash
# 1) 建隧道（本地 8444 -> 服务器回环 8444）
ssh -L 8444:127.0.0.1:8444 root@1.15.103.47

# 2) 另开一个终端，验证入口（-k 不需要；证书正常校验）
curl --resolve www.corum-harness.com:8444:127.0.0.1 https://www.corum-harness.com:8444/healthz

# 3) hosts 加一行，然后照常用浏览器/客户端打开 https://www.corum-harness.com:8444
#    127.0.0.1 www.corum-harness.com corum-harness.com
```

## 已知限制

prod 的 `PUBLIC_BASE_URL` 是 `https://www.corum-harness.com`（**不带端口**），因此本入口响应里
的绝对 URL（如 device-code 的 `verificationUri`、registry packument 的 `dist.tarball`）指向
**外网 443**（该端口被 ICP/SNI 级 RST）。也就是说：

- `/healthz`、`/readyz`、`/api/v1/**` 等**相对路径调用全部可用**（本轮 device-code 全链即走这条路）；
- 但「服务端回给你的绝对 URL」在本入口上**无法直接点击/下载**（插件安装属此类）。

刻意**不**把 prod 的 `PUBLIC_BASE_URL` 改成 `https://www.corum-harness.com:8444`：
那会改变 prod 的对外口径，且 prod 是线上栈（本轮只做加法）。
