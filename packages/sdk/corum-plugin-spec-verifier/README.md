# @corum/plugin-spec-verifier

**corum 插件包规范的验收器 / 发布门禁**：一个独立可分发的 Node 工具包（零 corum 运行时依赖），
同时是可 `import` 的库和 CLI（`corum-plugin-spec`）。

它判的是「这个包**发出去 / 装进宿主**会不会炸」，而不是风格：`exports` 形状、构建链路
（缺 `inline-css` ⇒ 实机裸 UI）、包生命周期脚本（装插件 = 跑任意代码）、`corum.plugin`
兼容声明（`host` range 不覆盖当前宿主 ⇒ 装了永不加载且零诊断）、`dsh.bundle.patch` 的行形态
（只有 id 定向覆盖行 ⇒ 幽灵安装 / 供应链越权）、client 半的装载形态
（不是 `window.__ModuleLoader__.load(...)` ⇒ renderer SyntaxError，整个应用打不开）。

规范正文见 corum 仓库的 `docs/PLUGIN-SPEC.md`；规则码与判据理由全部写在
[`index.mjs`](./index.mjs) 的文件头注释里（**文档与判据必须同时改**）。

## 独立安装

```bash
npm install -D @corum/plugin-spec-verifier      # 或 pnpm add -D / bun add -d
npx corum-plugin-spec --dir=. --profile=third-party
```

只有两个平台要求：Node `^22.19.0 || >=24.0.0`（与 corum 根仓库一致），依赖仅 `semver`
（精确钉版 `7.8.5`）。**没有生命周期脚本、没有构建步骤**：`index.mjs` 就是可运行的源码。

## CLI

```bash
corum-plugin-spec                          # 人读报告：验 cwd 这棵仓库的 packages/plugins（repo 档）
corum-plugin-spec --strict                 # warn 也判失败（发布门禁用）
corum-plugin-spec --json                   # 机器可读（CI）；键固定为 errors/warns/summary/strict
corum-plugin-spec --dir=<path>             # 只验一个包目录
corum-plugin-spec --profile=third-party --dir=<path>   # 按第三方档验收（不受本仓命名/发布约定约束）
```

`--profile=` / `--dir=` 与 `--profile <值>` / `--dir <路径>` 两种写法都收。

退出码：`0` = 无 error（`--strict` 时无 warn）；`1` = 有失败项；`2` = 工具自身出错
（参数非法、目录里没有 `package.json`、JSON 解析失败）。**`2` 与 `1` 必须分开**：
把「工具用错了」混进「包不合规」会让 CI 分不清是包坏了还是门禁没跑起来。

## Node API

```js
import {
  verifyPackage, verifyDir, verifyRepo, summarize, report, parseArgs, main,
  hostVersion, packageDirs, isModuleLoaderClient,
  PROFILES, LIFECYCLE_SCRIPTS, NOT_PUBLISHED, NEVER_PUBLISH,
  MODULE_LOADER_CALL, SUBPATH_DICTIONARY, K3_CLIENT_LIBS,
  bundlePatchPaths, bundlePatchShape,
} from '@corum/plugin-spec-verifier'

// 验一个包目录（发布前的 dist / 解开的 tarball 根同样适用）
const result = verifyPackage('./my-plugin', { profile: 'third-party' })
result.errors  // [{ pkg, rule: 'C.1-HOST-UNSATISFIED', message }]
result.warns   // [{ pkg, rule: 'A.3-NO-FILES', message }]

// 验一整棵仓库（扫描 <repoRoot>/packages/plugins/<group>/<name>）
const results = verifyRepo({ repoRoot: '/path/to/corum-checkout' })
const { errors, warns, summary, strict } = summarize(results)
```

`verifyPackage` **只读**被验目录的 `package.json` 与产物存在性：不 `require` / 不 `import` /
不起子进程 —— 拿它判不可信的包是安全的。`errors` / `warns` 是每次调用的局部数组，
可并发、可连续调用。

### 包根 ≠ 仓库根（`repoRoot`）

判据需要两件**仓级**事实，而本包装进 `node_modules` 之后自己的位置与被验项目无关：

| 判据 | 事实 | 缺省来源 |
|---|---|---|
| `A.6-VERSION-LINE` | 根版本 | `<repoRoot>/package.json` 的 `version` |
| `C.1-HOST-UNSATISFIED` | 宿主版本 | `<repoRoot>/packages/desktop/package.json` 的 `version` |

**`repoRoot` 缺省 = `process.cwd()`**（调用时取，不是包安装位置）：

```js
verifyRepo({ repoRoot: '/path/to/project' })          // 验别人的仓库
verifyPackage('./pkg', { repoRoot: '/path/to/project' })
```

显式覆盖仍然可用，语义与原行为一致：

```js
verifyPackage('./pkg', { profile: 'repo',  rootVersion: '0.8.4' })   // 按目标根版本验收
verifyPackage('./pkg', { profile: 'third-party', hostVersion: '0.9.0' })  // 按目标宿主验收
verifyPackage('./pkg', { hostVersion: null })        // 宿主版本未知 ⇒ 跳过 C.1-HOST-UNSATISFIED
```

`hostVersion(repoRoot)` 返回该根下的宿主版本（`MAJOR.MINOR.PATCH`），读不到 / 非法 ⇒ `null`
（**只跳过这一条判据，不崩、不误判**：那种环境下「当前宿主版本」是未知量，判它等于瞎判）。

## 两档 profile

同一张规则表，只按「谁在验」分档：`repo`（本仓发布门禁）额外判包名=目录名、`@corum/*` 形态、
版本跟随根版本、`publishConfig`（含 npmjs registry）；`third-party` 不判这些仓内约定（外部包名、
版本独立演进、registry 由作者决定），但**照样判**包结构 / exports / 构建链路 / 生命周期脚本 /
兼容声明 / patch 行形态 / client 装载形态。完整对照表在 `index.mjs` 文件头。

## 许可

Apache-2.0。
