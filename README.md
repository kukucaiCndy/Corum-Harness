<p align="center">
  <img src="packages/desktop/assets/icon.png" alt="Corum Harness" width="160">
</p>

<h1 align="center">Corum Harness</h1>

<p align="center">
  基于 <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> 底座构建的
  <b>通用 Agent 软件</b>——把 agent loop、工具系统、多 Agent 编排、记忆、技能打包成开箱即用的产品，
  面向编程场景与通用 Agent 场景。
</p>

<p align="center">
  <img alt="Node" src="https://img.shields.io/badge/node-%5E22.19.0%20%7C%7C%20%3E%3D24.0.0-blue">
  <img alt="pnpm" src="https://img.shields.io/badge/pnpm-11.7.0-orange">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178c6">
  <img alt="Version" src="https://img.shields.io/badge/version-0.9.0-blue">
  <img alt="Platforms" src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey">
</p>

<p align="center">
  <b>下载</b>：<a href="https://github.com/kukucaiCndy/Corum-Harness/releases/latest">最新 Release</a>
  （macOS arm64 · Windows x64 · Linux x64）
</p>

<p align="center">
  <b>📣 进交流群</b>：微信扫码加入「Corum 交流群」，反馈问题、共建工作流<br>
  <img src="docs/assets/wechat-group-qrcode.webp" alt="Corum 交流群二维码" width="200">
  <br>个人微信：<b>hjkkclife</b>（备注 corum，欢迎交流共建）
</p>

---

## 这是什么

Corum Harness 把 DeepSeek Harness 从一个 **Agent 运行时**，扩展成一个**可直接使用的 Agent 产品**：
dsh 运行时内核 + Electron 桌面承载层 + 54 个自研插件 + 一套默认配置。

> **定位类比**：DeepSeek Harness 是「Linux 内核」（Cordis 插件框架 + agent loop + capability seam），
> 本项目是「发行版」（产品化的 Agent 能力 + 插件 + 默认配置）。**不改内核，只做用户空间。**

底座能力（context 管理、工具系统、LLM 适配、会话存储、subagent 机制）全部继承自 dsh；
本项目的价值集中在**把 Agent 能力做成可直接使用的产品**——编程助手是最先落地的场景。

---

## 核心能力

- **多 Agent 编排**：`orchestrate` 声明式 fan-out；子 Agent 在独立 git worktree 中工作并自动集成；
  子 Agent 卡片可见可控，编排进度一目了然。
- **指挥模式（Conductor Mode）**：「一个技术负责人带一支队伍」的基础模式
  （`baseMode: 'conductor'`，与 `standard` / `ptc` / `minimal` / `cordis` 并列）：
  - 指挥者是技术负责人，不是调度员——判断问题是什么、该怎么解、结果是否真的达标；
  - 恒只读：不给写工具、只给只读 shell，约束走机制层门禁，用户权限档位只对 worker 生效；
  - 三阶段调研：入门自己看（有界）→ 深入交给 research 子 Agent → 收尾只做点读验收；
  - 子 Agent 的报告是**主张**不是证据，验收必须亲自看 diff。
- **Agent 预设（persona）**：岗位、人格、职责、域边界、模型路由（主 / 子 / 调查三档独立配置）。
- **不用先建工作区**：新建对话页不要求先选工作区，直接发消息即可——会话目录由应用分配
  （`<CORUM_HOME>/workspaces/<sessionId>`，独立且持久）；需要时再在输入框上方选一个工作区。
- **内置浏览器 + 浏览器自动化**：编辑器区可打开内置浏览器面板；设置里「浏览器自动化」可把普通网页
  附加为自动化目标（视口按端点分档、目标可手动增删）；Agent 侧有对应工具面
  （拉起 / 查询状态 / 导航 / 关闭 / 列页）。
- **记忆底座**：事实级存储、存续期与衰减，设置中心可配；记忆写入方 A/B/C 与「取片台」交互层
  （窄屏按容器宽度切单列、覆盖式抽屉）。
- **MCP 集成**：MCP 服务管理与授权，工具自动装配进 Agent。
- **技能库**：可绑定的可复用技能（含项目自带开发规范技能）。
- **本地模型**：支持 Ollama 等本地 provider，云端 / 本地随配置切换。
- **文生图**：本地文生图能力（`corum-artgen`）。
- **编程工作台**（编程场景的落地形态）：Monaco 编辑器 + 文件树 + 终端 + 对话区，可拖拽重组；
  输入框工具栏带 Git 面板（切分支与手动提交在下一轮发消息时经 `agent/pre-step` 一次性注入）。
- **界面**：墨 `#0E0E1C` / 米白 `#F2EFE5` 两档主题，强调色收敛为靖蓝；应用图标与托盘标识为 v3 品牌标识。

### 工程化

- **插件化发行**：54 个插件包按 `ui` / `session` / `agent` 分组，能力与界面同包。
- **最小内核侵入**：官方包尽量从 npm registry 原样引用；必要的定制集中在 **50 个 fork 包**
  （修补底座在上层暴露的能力缺口），差异全部登记在 [`docs/fork-delta.md`](docs/fork-delta.md)
  并由 `scripts/verify-fork-drift.sh` 守卫字节级一致性——其余定制仍通过「写插件 + overlay 覆盖行」完成。
- **插件 SDK 已上 npm**：第三方写插件所需的公开层 7 个包（`@corum/plugin-sdk` /
  `plugin-ui-contract` / `plugin-build` / `plugin-spec-verifier` / `corum-ui-base` /
  `corum-rpc-client` / `corum-platform`）都已发布，脚手架 `npx corum-plugin-init` 可直接用。
- **可验证性优先**：CDP 实机验证技能 + 声明式断言跑器，界面改动必须跑真机三层验证
  （渲染 / 行为 / 零控制台错误）。

---

## 快速开始

**环境要求**：Node `^22.19.0 || >=24.0.0`，pnpm `11.7.0`。

```sh
pnpm install
pnpm shell:dev        # 开发态启动桌面应用
```

**打包**（三平台各自在本机打，交叉打包只当诊断、不可发版）：

```sh
node packages/desktop/scripts/pack.mjs darwin   # macOS（.app / .dmg）
node packages/desktop/scripts/pack.mjs linux    # Linux（AppImage / deb）
node packages/desktop/scripts/pack.mjs win32    # Windows（NSIS .exe）
pnpm assert:boot                                  # 产物启动断言（发布阻断级门禁）
```

> **平台支持**：macOS（arm64）、Windows（x64）、Linux（x64）三平台均已正式发布
> （见 [Releases](https://github.com/kukucaiCndy/Corum-Harness/releases)）。
> **每个平台的资产必须从它自己的机器 / runner 出**——原生依赖必须本机 install，交叉打包已被实测证伪。
> 应用无苹果开发者签名（ad-hoc），macOS 首次打开若报「已损坏」，执行 `xattr -cr /Applications/Corum.app`。

### 构建与检查

```sh
pnpm build          # 全量构建（packages/**）
pnpm typecheck      # 全量类型检查
pnpm shell:smoke    # 冒烟启动

# fork 与官方基线的漂移守卫（改 fork 包后必跑）
./scripts/verify-fork-drift.sh
```

### 打包的两条线：公开默认构建 / 正式构建

打包只有一个入口，**给不给参数的差别就是两条线**（跑的是同一份源码）：

```sh
# A 线：公开默认构建 —— 不含四个私有云插件（账户 / 集成中心插件页 / 插件中心）
node packages/desktop/scripts/pack.mjs darwin

# B 线：正式构建 —— 显式传入四个私有包的 .tgz 目录（绝对路径）
node packages/desktop/scripts/pack.mjs darwin --private-packages-dir=/abs/dir-with-four-tgz
```

B 线的目录里必须**恰好**是这四个 tarball（`npm pack` 产物，版本精确 `0.1.0`）：

| 包 | 作用 |
| --- | --- |
| `@corum/corum-account@0.1.0` | 云端账户 host 半（`account` 服务） |
| `@corum/corum-ui-account@0.1.0` | 云端账户 UI 半（渲染层 `accountState`） |
| `@corum/corum-ide-integrations-ui@0.1.0` | 集成中心「插件」内容页 |
| `@corum/corum-ide-plugin-manager-ui@0.1.0` | 插件中心面板 |

- **无参数 = A 线**：闭包里没有这四个包，`cordis.private.patch.yml` 不复制、不加载 ⇒
  不会出现「找不到包」的 console error（不是加载失败，是根本没有那四行）。
- **有参数 = B 线**：解包进 host 闭包、复制并加载 `cordis.private.patch.yml`、
  host manifest 合并精确 `0.1.0` 依赖。
- 安全性/身份/依赖闭包都在打包期校验：身份读包内 `package.json`（不凭文件名）、
  拒绝路径穿越与符号链接、缺运行依赖直接失败。
  完整说明（校验项、排练命令、失败处置）见
  [packages/desktop/PACKAGING-PRIVATE-PACKAGES.md](packages/desktop/PACKAGING-PRIVATE-PACKAGES.md)。

> 四个闭源包的源码不在本仓库（见下方「开源范围」）。正式发布所用的 tarball 由私有仓构建。
> 排练（只跑闭包与断言、不出 .app）：
> `node packages/desktop/scripts/pack-macos.mjs --platform=darwin --arch=arm64 --skip-app --private-packages-dir=/abs/dir`

---

## 仓库结构

```
packages/
├── desktop/                  # Electron 桌面承载层（壳 + 宿主桥 + 打包）
│   ├── src/host/              #   host 侧：桥接、IPC、打包闭包
│   ├── src/client/            #   renderer 侧：壳、编辑器、布局
│   └── assets/                #   品牌与图标资源
├── plugins/                  # 54 个插件包，按能力分组
│   ├── ui/        (15)        #   界面区域：面板、设置页、IDE 壳、主题基座
│   ├── session/   (15)        #   会话与交互：对话、审批、提问、模型选择
│   └── agent/     (24)        #   Agent 能力：编排、子 Agent、记忆、MCP、工具
├── sdk/                      # 第三方插件 SDK（plugin-sdk / ui-contract / spec-verifier）
└── tooling/                  # 插件构建契约（plugin-build）

profile/corum/                # 发行版 profile 清单
cordis.patch.yml              # 发行版 overlay（覆盖官方默认行 + 插入插件行）
docs/                         # fork 差异台账与开源资产
scripts/                      # 开发 / 验证 / 打包 / 审计脚本
skills/                       # 项目自带技能（开发规范、CDP 实机验证）
```

**插件是怎么被加载的**：每个插件包自带 `cordis.patch.yml` 声明挂载行，发行版
`cordis.patch.yml` 只放跨包覆盖；新增插件须同时登记进 `packages/desktop/package.json`
与 `packages/desktop/desktop-host/package.json`（打包闭包按后者补齐，遗漏会导致
**仅打包态**功能缺失）。

---

## 启动主题

桌面端在“设置 → 外观 → 启动”中管理启动主题，支持导入 ZIP、预览、切换和删除。主题可使用 HTML 动画或本地视频，播放结束且主界面就绪后进入，也可按 Esc 跳过。

主题包格式、HTML 示例、视频模板与打包工具见 [启动主题制作说明](packages/desktop/startup-theme-kit/README.md)。仓库提供内置 HTML 终端动画和源文件模板，视频素材由主题作者自行放入包内。

## 插件开发

Corum 支持不修改宿主源码的第三方插件：一个包可同时包含 **host 宿主半**与可选的
**client 客户端半**，提供 Cordis 服务、注册 Agent 工具、读取会话信息，或扩展指定 UI 区域。
插件使用 `dsh.bundle` 形态分发，由自带的 `cordis.patch.yml` 完成挂载。

- **完整开发指南**：[插件开发指南](packages/sdk/corum-plugin-sdk/GUIDE.md)（能力 API、安装、调试与故障排查）
- **最小示例**：[hello-plugin](examples/hello-plugin/README.md)
- **完整示例**：[region-replacement-plugin](examples/region-replacement-plugin/README.md)（UI 区域覆盖、设置页、工具注入与会话信息）

### 从脚手架开始

在独立目录中创建插件；`@you/my-plugin` 换成自己的包名，`my-plugin` 换成目标目录：

```sh
npx --yes --package @corum/plugin-sdk corum-plugin-init \
  --name @you/my-plugin --dir my-plugin
cd my-plugin
pnpm install
pnpm build
```

脚手架默认生成同时包含 host 与 client 的 K2 插件；只开发宿主能力时可加 `--kind k1`。
SDK、构建配置、挂载声明和兼容字段会一并生成，无需手写 bundle 闭包。
若镜像源尚未同步 `@corum` 包，请在项目的 `.npmrc` 中配置：

```ini
@corum:registry=https://registry.npmjs.org/
```

### 一个最小宿主插件

```ts
import { definePlugin, type Context } from '@corum/plugin-sdk'

export const name = 'hello-plugin'
export const inject: string[] = []

export function apply(ctx: Context): void {
  ctx.provide('helloPlugin', {
    greet: (who: string) => `hello, ${who}`,
  })
}

export default definePlugin({ name, inject, apply })
```

宿主半导出 `name`、依赖声明 `inject` 和装配函数 `apply`；副作用放进 `apply`，
不要放在模块顶层。客户端半可以注册 `corum.editor`、`corum.trajectory`、`corum.panel`
三个区域的覆盖组件，或添加「设置 → 扩展」页面；布局与内部槽位仍由宿主管理。

### 构建、安装与验证

UI 插件必须完整执行三步构建，脚手架已配置好，**不要只运行 `tsdown`**：

```sh
pnpm build       # tsc -b && tsdown && corum-inline-css
pnpm typecheck
pnpm test        # 若已添加测试
```

将插件安装到当前 Corum profile，然后重启应用使宿主半生效：

```sh
cd ~/.corum/profiles/web
pnpm add @you/my-plugin
```

开发者也可在「设置 → 高级」开启开发者模式，通过「集成中心 → 扩展包 → 导入本地扩展包」
导入目录或 ZIP。启动失败的插件会显示具体原因，并可从已装列表移除。

提交前至少通过类型检查、测试和构建；本仓插件还需运行：

```sh
pnpm verify:plugin-spec
pnpm verify:plugin-ui
pnpm verify:plugin-guide
```

### 开发红线

1. **跨 bundle 共享状态一律用 Cordis 服务**，不要挂 window 全局或模块级单例
   （bundle 各自内联 `@corum/*` 源码，模块级状态会被复制成多份且永不收敛）。
   服务通过 `inject` 声明后消费，不要对未装配的服务直接调用 `ctx.get`。
2. **不要随意 external 化 `@corum/*`**：底座的共享模块表有硬编码种子，
   自建共享模块走 `dsh.client` 路径会导致白屏——用 Cordis 服务绕开。
3. **依赖分层不能混**：`@corum/plugin-sdk` 放 `dependencies`；`@deepseek-ai/*` 和
   `react` 放 `peerDependencies`，并镜像到 `devDependencies`，避免加载两份基座实例。
4. **host 插件改动必须重启应用**（renderer 改动才走 HMR）；跨包状态 / 壳 / 调度器
   改动必须过 **CDP 实机三层验证**（UI 渲染 + 行为 + 零控制台错误）。
   **「编译通过」不等于「做完了」。**
5. **本仓内置插件**使用 `pnpm create:plugin --name @you/my-plugin --dir packages/plugins/<组>/my-plugin`
   生成，并登记到 `packages/desktop/package.json` 与 `packages/desktop/desktop-host/package.json`；
   修改 fork 包前先读 [fork 差异台账](docs/fork-delta.md)。第三方 `dsh.bundle` 插件不需要这些登记。

---

## 与 DeepSeek Harness 的关系

| | DeepSeek Harness | Corum Harness |
|---|---|---|
| 角色 | Agent 运行时内核 | Agent 产品发行版 |
| 提供 | Cordis 框架、agent loop、工具系统、capability seam | Agent 能力产品化、54 个插件、默认配置 |
| 依赖方式 | — | 大部分从 npm registry 引用官方包（`@deepseek-ai/dsh-*`）；另维护 **50 个 fork 包**修补能力缺口 |

本项目维护 50 个 **fork 包**（用于修补底座在上层暴露的能力缺口），差异全部登记在
[`docs/fork-delta.md`](docs/fork-delta.md)，并有 `scripts/verify-fork-drift.sh` 守卫字节级一致性。

---

## 开源范围

本项目采用 **open core** 模式：

- **开源（本仓库）**：**任务模式（Task Mode）**——单任务泳道 + 指挥模式 + 完整的 Agent
  能力面（编排、子 Agent、记忆、MCP、技能、编程工作台）。
- **闭源（独立维护）**：**项目模式（Project Mode）**——项目制工作区、多 Agent 团队协作、
  需求 / 任务 / BUG 管理与项目级知识治理。**开源发行版只呈现任务模式**，不提供项目模式入口。

> **两仓拆分（2026-12-04）**：项目模式与后端已迁至独立闭源仓
> [Corum-Harness-Project](https://github.com/kukucaiCndy/Corum-Harness-Project)，
> 本仓库为纯任务模式的开源形态（侧栏不出现「项目」tab，无相关依赖与挂载行）。
> 闭源侧还包含 4 个云插件包（账户 / 集成中心插件页 / 插件中心），由私有仓构建成 tarball、
> 经「打包两条线」的 B 线注入（见上文），**源码不在本仓库**。

## 项目状态

当前版本 **`0.9.0`**（2026-12-14），底座 DeepSeek Harness `0.2.1-rc.3`；
macOS / Windows / Linux 三平台均已正式发布，接口与配置仍在演进。

应用版本与底座版本是**两条独立的线**（界面只显示应用版本，底座版本只进「复制诊断信息」）；
每次发版的「应用版 ↔ 基座版」映射见 [`docs/VERSIONING.md`](docs/VERSIONING.md)。

欢迎通过 Issue 反馈问题与建议。

## 贡献（供应链基线，SEC‑8）

- **lockfile 必须进仓**：CI 用 `pnpm install --frozen-lockfile`（是判据不是提速），锁文件漂移即红。
- **依赖漏洞门禁**：CI 跑 `pnpm audit --audit-level=high` + `scripts/audit-server-deps.mjs`（按 server 包前缀判 high/critical），有高危漏洞即阻断合并。
- **新增依赖需在 PR 描述说明理由**：为什么需要、是否有更轻的替代、是否引入 lifecycle 脚本（第三方包脚本在客户端被 `--config.ignore-scripts=true` + `pnpm-workspace.yaml: ignoreScripts:true` 双层阻断，见 Step 7 SEC‑9）。
- **密钥不入库**：JWT 私钥 / DB / 对象存储 / SMTP / `IP_HASH_SALT` 全走 env 或 secret（`.env.example` 只给占位与生成方式）；JWT 轮换用 `scripts/rotate-jwt-key.mjs`（多 kid 并存，旧钥转仅验签）。

## 许可证

[Apache License 2.0](LICENSE)。

选择 Apache-2.0 而非 MIT 的原因：它**显式授予专利许可**（第 3 节），对商业使用与
企业贡献者更友好，同时保留商标条款（第 6 节）。上游 DeepSeek Harness 为 MIT，
与本许可证兼容。

## 致谢

本项目构建于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 与
[Cordis](https://github.com/deepseek-ai/cordis) 之上，感谢底座团队的工作。
