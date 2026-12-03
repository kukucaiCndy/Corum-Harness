# 打包：tarball 驱动的正式构建（私有云插件）

> 状态：**2026-12 起生效**。取代「四个闭源包放在工作区里、靠 `desktop-host` 的
> `workspace:*` 补进闭包」的旧做法。

本文只讲**四个私有云插件怎么进（或不进）安装包**。闭包补齐/去重/断言的主流程见
同目录的 `scripts/pack-macos.mjs` 头注释；实现与判据在 `scripts/lib/private-packages.mjs`
（单测 `tests/private-packages.test.mjs`）。

---

## 1. 两条线，一个入口

打包入口始终是 `packages/desktop/scripts/pack.mjs`（npm scripts `pack` / `pack:linux` /
`pack:win` 是它的薄别名）。**有没有显式给私有包目录就是两条线**，跑的是同一份源码：

| | A 线：公开默认构建 | B 线：正式构建 |
| --- | --- | --- |
| 命令 | `node scripts/pack.mjs darwin` | `node scripts/pack.mjs darwin --private-packages-dir=/abs/dir` |
| 闭包里的四个包 | **没有** | 有（来自本次 tarball） |
| `cordis.private.patch.yml` | 不复制、不加载 | 复制进 `host/`，`boot.ts` 加载 |
| host manifest 依赖 | 不含这四个包 | 精确 `0.1.0` 四条 |
| 用户可见效果 | 无账户/插件市场入口，**无缺包报错** | 四个插件正常挂载 |

**A 线不是「降级运行」**：这四个插件的装载行只存在于 `cordis.private.patch.yml` 里，
A 线不加载那份文件 ⇒ 那四行根本不存在 ⇒ 不会出现「包找不到」的 console error。
（旧做法把它们写死在 `cordis.patch.yml` / `cordis.ide.patch.yml` 里，A 线必然报缺包。）

B 线**不需要**在运行期改任何 yml：差别只落在打包期「复制不复制那一份文件」。

---

## 2. tarball 集（目录里必须恰好这四个）

在 `--private-packages-dir` 指向的目录里放四个 `.tgz`（`npm pack` 产物）：

| 包 | 版本 | 内容 |
| --- | --- | --- |
| `@corum/corum-account` | `0.1.0` | 云端账户 **host 半**（`provide` cordis 服务 `account`） |
| `@corum/corum-ui-account` | `0.1.0` | 云端账户 **UI 半**（渲染层 `accountState` 服务） |
| `@corum/corum-ide-integrations-ui` | `0.1.0` | 集成中心「插件」内容页 |
| `@corum/corum-ide-plugin-manager-ui` | `0.1.0` | 插件中心面板 |

规则（全部 fail loud，没有「差不多就行」）：

- **恰好四个** `.tgz`。多一个、少一个、同名两份都直接失败（不猜要装哪个）。
- **身份读包内 `package.json`**，不凭文件名：文件名随便叫，`name` + `version` 必须精确
  等于上表（版本不符说明不是这一批产物）。
- **不要注入 `corum-cloud` / `cloud-contract`**：后端独立部署，契约包当前只被
  `import type` 引用（编译期就消失），闭包里不需要它。
- tarball 里**不许有** `preinstall` / `install` / `postinstall` / `prepare` 脚本
  （安装期执行任意代码 = 供应链风险，正式构建只接受纯产物包）。

演练（真实发布前）：

```sh
# 1) 拿到四个 tarball（私有仓的构建产物），放进一个绝对路径目录
ls /abs/dir-with-four-tgz        # → 四个 .tgz，别的文件会被忽略

# 2) 只跑闭包 + 断言、不出 .app —— 最短的排练路径
node packages/desktop/scripts/pack-macos.mjs --platform=darwin --arch=arm64 --skip-app \
  --private-packages-dir=/abs/dir-with-four-tgz

# 3) 完整出包
node packages/desktop/scripts/pack.mjs darwin --private-packages-dir=/abs/dir-with-four-tgz
```

`--skip-app` 仍然完整走「解包 → 产物断言 → 依赖闭包 → 落盘 → 出包前布局断言」，
适合排练与 CI 快跑。

---

## 3. 打包期到底校验了什么

实现在 `packages/desktop/scripts/lib/private-packages.mjs`（纯函数、有单测
`packages/desktop/tests/private-packages.test.mjs`）：

1. **参数**：`--private-packages-dir=<abs>` / `--private-packages-dir <abs>` /
   `CORUM_PRIVATE_PACKAGES_DIR` 三条来源，两通道冲突即失败；必须**绝对路径**
   （相对路径取决于 cwd，跨平台会指到别处）、目录必须存在。
2. **安全解包**：自带最小只读 tar 解析（Node 内置 `zlib`，不用系统 `tar`——Windows 上
   `C:\…` 会被当远程主机，本项目已付过学费）。拒绝：绝对路径、`..`、反斜杠、
   符号链接/硬链接/设备节点/FIFO、setuid/setgid 位、非 `package/` 根、畸形头；
   限制文件数与总字节数。任何失败清理 staging，不留半成品。
3. **产物**：宿主入口（`lib/index.js`）必须在；client 包必须有 `dsh.client` 声明、
   `exports["./client"]` 指向的 bundle 在且含 `ModuleLoader` 调用（否则装进闭包也不会被装载）。
4. **依赖闭包**：
   - 四个包**之间**的依赖边按 `0.1.0` 校验；
   - 其他 `dependencies` 必须在 `host/node_modules` 里已存在且满足 semver 范围；
   - 宿主半**运行期真正 import** 的裸包（含 peer）必须能解析到闭包
     （`react` / `react-dom` / `@deepseek-ai/dsh-client-*` 由**渲染宿主**提供，不判）；
   - 缺任何一个 ⇒ 失败并指名 **「必须扩展 staging install」**，绝不静默漏包。
5. **落盘**：写进 `host/node_modules/@corum/<name>`，**同名已存在一律拒绝（同版也拒绝）**
   —— 同版也可能是工作区副本或上次残留，混源之后就说不清装进去的是哪批 tarball。
   落盘后复核 name/version 与**目录摘要（sha256）**，并写台账
   `host/private-packages.json`（只有 name/version/sha256，不含私有目录路径）。
6. **出包前布局断言**（`copyDesktopArtifacts` 末尾，判的是**最终产物**）：
   - A 线：四个包 / 台账 / patch 文件**一个都不许存在**；
   - B 线：台账在场、四个 manifest 的 name/version/入口/`dsh.client` 形态复核、
     产物摘要等于台账那份、patch 里四行齐全。

另外：闭包减重（`pruneClosureDeadWeight`）对这四个包目录**保留 `.d.ts`**
（`exports.types` 指向它们），其他包的逻辑不变。

---

## 4. 运行期怎么接上

- `packages/desktop/src/host/boot.ts`：
  ```ts
  ...(existsSync(PRIVATE_PATCH) ? [PRIVATE_PATCH] : []),   // layers.patchFiles
  ```
  只有文件在场才追加这一层。**不按 `disabled` / mode 过滤任何补丁行**（红线 5：
  过滤 `disabled` 会让官方包与 fork 同时注册同一个 cordis 服务名）。
- `cordis.private.patch.yml` 是这四个 `insert` 行的**唯一**定义处。覆盖行（`disabled` /
  `config`）仍在 `cordis.patch.yml` / `cordis.ide.patch.yml` 的 overlay 层。
- `writeHostManifest` 在 B 线合并精确 `0.1.0` 四条依赖 ⇒ boot 的
  `healProfilesModuleFallbackRegistry` 会把它们链进 `profiles/node_modules`。

---

## 5. 红线

1. **不要把四行加回 `cordis.patch.yml` / `cordis.ide.patch.yml`**。那会让公开默认构建
   要求闭源包 ⇒ host 启动时模块解析一路失败到 exit 1。
2. **不要在 A 线复制 `cordis.private.patch.yml`**。行会在、包不在 ⇒ 启动即报缺包。
3. **不要改 `desktop-host/package.json` 之外的东西来「绕过」补包跳过**：四个私有包刻意
   不参与工作区补包（A 线不进闭包，B 线只认 tarball）。
4. **不要信任文件名**：身份一律读包内 `package.json`。
5. 正式构建的产物与公开构建**版本号相同**，不要靠版本号分辨有没有带私有包 ——
   看 `host/private-packages.json` 是否在场，或看 `build-channel` / 日志里的 A/B 行。

---

## 6. 常见失败与处置

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| `必须有**恰好 4 个** .tgz` | 目录里文件数不对（含多了一份 `/tmp` 拷贝） | 只留四个 |
| `版本是 0.8.4，要求精确 0.1.0` | 拿的是工作区源码版本，不是正式 tarball | 用私有仓发布产出的 `0.1.0` |
| `不在允许清单里` | 夹带了别的包（如 `corum-cloud`） | 只放四个 |
| `缺运行依赖：必须扩展 staging install` | 某个依赖不在 host 闭包里 | 把它补进 `desktop-host/package.json`（闭包来源），或让私有包自带该依赖 |
| `host 闭包里已经存在 X（目标版本 …）` | 工作区副本 / 上次残留混进来了 | 清掉 `build/host` 重跑；若仍出现，检查补包跳过逻辑 |
| `公开默认构建的闭包里出现了 X` | A 线混进了闭源包 | 检查 `topUpCorumPackagesFromWorkspace` 的私有包跳过 |
| `摘要与台账不符` | prune/dedupe 误伤或产物被改动 | 查减重规则（四个包的 `.d.ts` 必须保留） |
