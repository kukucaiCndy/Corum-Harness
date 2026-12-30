# corum Agent OS — Development Conventions (auto-injected into every session)

> This file is auto-injected into every new session by dsh agent-instructions
> (project-root `AGENTS.md`; mechanism walks up from cwd to the `.git` marker
> to locate this root).
> It lists **red lines + entry points only**; the full conventions live in
> `docs/dev-conventions.md` (read it in full before touching cross-bundle state
> or adding a plugin).

> `.dbg/` was moved out of the working tree in commit `5d21688`: the `.dbg/...` paths in this document are historical evidence anchors — retrieval instructions and the per-file index are in [docs/DBG-ARCHIVE-INDEX.md](docs/DBG-ARCHIVE-INDEX.md).

## Red Lines (know these first)

1. **Cross-bundle shared state: always a cordis service, never a window global
   or module-level singleton.**
   dsh inlines `@corum/*` sources into every consumer bundle, so module-level /
   window-mounted state is split per bundle and never reconciled (the
   `__corumSidebarMode` case: it degraded into dead writes and broke the sidebar
   linkage). A cordis service instance's uniqueness is guaranteed by the root
   context `reflect.store` — **naturally singleton across bundles** (proven in
   `.dbg/cordis-singleton-probe.md`). Model shared state as a cordis service
   (provide + inject); no externalization needed.
   - Exceptions (legal window mounts — all "written once, read-only", not shared
     mutable state): `window.corumDesktop` (IPC bridge), `__corumNotify`,
     `__DSH_BOOT__` (the only client-side read path), `__corumSlotRegistry`
     (the cordis-free `ui-base/grid.ts` handoff — deleting it breaks the
     slotRegistry singleton).
2. **Don't casually externalize `@corum/*`**: the dsh module table has
   hardcoded seeds (9 as of 0.1.5-rc.3); a custom shared module via the
   `dsh.client` plugin path white-screens the app (proof in
   `.dbg/b1-boot-graph-findings.md`). Route around it with the cordis service
   from rule 1.
3. **Cross-bundle type-face mismatch → narrow with a local capability
   interface**: the service type a consumer injects may be the official
   baseline's narrow interface (the corum runtime is a superset). Don't couple
   to the implementation package — narrow with a capability interface + helper
   (e.g. conversation's `SidebarModeCapableLayout`, recorded in
   `.dbg/c3a-sidebar-mode-service.md`).
4. **Consume cordis services via `inject` declarations, never `ctx.get` on an
   unassembled service** (the `ctx.remote` pitfall).
5. **Host-plugin changes require an app restart**; only renderer changes hot-
   reload via HMR. Any cross-package state / shell / scheduler change must pass
   the three-layer on-device CDP verification (UI renders + behavior + zero
   console errors). "It compiles" is not "done".
   - **Do not filter `disabled` patches out of the boot() layer stack.**
     `disabled` patch rows carry a dual duty: (a) index marker for "this plugin
     is off" AND (b) the config that suppresses the **official** package so the
     **fork** can monopolize the cordis service name. A `.filter(p => p.disabled !== true)`
     on the composed overlays (#54) made the official `dsh-subagent` /
     `dsh-sandbox` / `dsh-credentials-local` reactivate alongside their fork
     counterparts → `service "…" has been registered` → host bridge exit 1.
     If you want to skip disabled config I/O, do it inside cordis (don't resolve
     the config), never by dropping the row from the caller. Evidence:
     `docs/LESSONS.md` §1.17 (2026-10-15); PR #55 reverted #54's filter.
   - **Before calling electron-builder, `dependencies` is emptied on purpose**
     (`pack-macos.mjs`'s `buildApp()` does it and restores it afterwards; PR #57).
     The app shell only imports Electron APIs — the host runtime lives in
     `build/host/` as extraResources — so `dependencies` is not needed to stage
     the app. Leaving it non-empty makes electron-builder walk the `node_modules`
     symlink of every dependency; a pnpm `link:` override pointing at workspace
     source (`dsh-tools`, `dsh-fs-local`) then fails with "must be under
     `.pnpm/`". `electron` sits in `devDependencies`, so electron detection is
     unaffected. Evidence: `docs/LESSONS.md` §1.18 (2026-10-15).
6. **UI-plugin builds are three steps, all required** — `tsc -b && tsdown &&
   node scripts/inline-css.mjs`. Running `tsdown` alone extracts CSS to an
   external `lib/style.css` that the dev runtime cannot load (404), so all
   styles vanish (bare UI, `--corum-glass-1` empty). inline-css is the ONLY
   channel that makes a UI package's styles take effect. Evidence:
   `docs/LESSONS.md` §1.1c (2026-10-06).
7. **Three platforms, every change (core principle).** After any edit ask:
   *does this differ on darwin / linux / win32 — and did I cover all three?*
   "It compiles" and "it works on my machine" both mean **not done** here: the
   expensive failures are the **implicit** assumptions (hardcoded `/bin/zsh`,
   `~/.corum-desktop`, `/`-only path joins, macOS traffic-light pixel insets,
   POSIX-only command allowlists) — they **do not error on a third platform,
   they silently behave differently**. Full rules + both legitimate file-layout
   styles (corum's own `platform/` dir vs the official sibling-file convention
   kept inside fork packages): `docs/dev-conventions.md` **§16**; current
   inventory ≈35 sites: `docs/PLATFORM-SPLIT.md` §4.2.
8. **升级迁移走 `migrations.ts` 注册表，不内联进 boot.ts。**
   任何需要在 `loadProfile` 之前对 `$DSH_HOME` 做一次性状态修正的升级逻辑
   （清理残留目录 / 修 profile manifest / 迁文件格式……），**必须**在
   `packages/desktop/src/host/migrations.ts` 的 `MIGRATIONS` 数组末尾追加一条
   `{ id, description, run }`，由 `runMigrations()` 统一执行。**禁止**在
   `bootDesktop()` 里手写一次性迁移调用。框架保证：幂等（`~/.corum/migrations.json`
   记录已执行 id、跳过）、不阻塞启动（每条独立 try/catch）、顺序执行。新增迁移的
   id 全局唯一且永不复用（`migrate-<简述>`）；已发布的迁移条目**不要删**（已升级
   的用户跳过、没升级的仍需要）。**反复出现的残留状态不能只靠一次性迁移兜底**
   （条件随时可能重现——如扩展包插件「实体副本 → 符号链接」的 `migrateToLinks`）：
   这类修复走 boot 里每次启动直调、幂等自保证（#193 的教训）。
   证据：2026-11-02 main 侧的 `duplicate loader entry id: storage-sqlite` 事故——
   `29d3133c` 引入的运行期 bundle 机制（main 侧后续移除）残留目录无人清理，升级后
   与打包产物 overlay 重复 → host exit 1。（⚠️ 本 fork 的 0.2.1-rc3 线运行期
   bundle 是**在用核心机制**，main 那条清理迁移刻意不移植，见 migrations.ts
   注册表处的说明。）

## Key Documents (read as needed)

- `docs/user-management/README.md` — **用户管理系统 + 插件市场后端执行地图**（`steps/` 13 个执行单元 + `reference/` 参考单元；**新会话续做这条工作线从这里进**；状态/资源/待补见地图 §6；算术自检 `docs/user-management/tools/check-plan.py`）。
- **`corum-dev-conventions` 技能** — 本文件与 `docs/dev-conventions.md` 的**可执行投影**
  （红线 / 改动工作流 / 已付学费的坑 / 证据标准 / 协作纪律），编写源已迁至独立扩展包仓
  `corum-dev-preset/skills/corum-dev-conventions/SKILL.md`，随 `corum-dev` 扩展包安装。
  改规则时**先改本仓 docs，再同步该扩展包技能**（docs 是规则的唯一家）。
- `docs/dev-conventions.md` — **the single home for rules** (must/never, decision
  trees, code do/don't, evidence index; §4a = subagent dual-instance discipline,
  §8 = event bus, §9 = mounting, §10 = agent/LLM mechanism, §11 = documentation
  discipline, §12 = team scheduler log, §13 = UI interaction red lines).
- `docs/VERSIONING.md` — **版本号规则与发布台账**（2026-10-03 定）：应用版本与 dsh
  基座版本**分两条线**（界面只显示应用版本，基座版本只进「复制诊断信息」）；取值一律从
  安装产物读、不许手填；**每次发版在台账追一行**（应用版 ↔ 基座版映射的唯一事实源）。
- `docs/LESSONS.md` — **the single home for experience**: phenomenon → root cause
  → practice, with source anchors (build/bundling, cordis, cross-bundle state,
  UI/CSS, sessions, subagents/orchestration, event bus, models, debugging
  recipes, collaboration). Rules do **not** go here; they graduate into
  `dev-conventions.md`.
- `docs/HANDOFF-2026-12-28-celer-conversation-seal-fold-and-plus-menu.md` — **最新交接（本文件是起点）**
  （2026-12-26 深夜 → 2026-12-28 下午场：celer 会话区按 `AI 会话.pen` 1:1 对账收官 + Codex 同款「边跑边收」
  实时折叠 + 空态 `vqdIs` 直接落地 + 角封 `uqkB6` 布局不变/卡 1 卡 2 同高 + `+` 菜单 `Oymmw` 四组两级 +
  润色按钮默认模型兜底与字形流光 + 主进程 `CMD+R` 视口黑区自校准（含禁用 `disableDeviceEmulation` 红线）。
  **全部未 commit/push**：改动在 **106 个 tracked 修改 + 21 个新业务/测试文件**里；验证全在隔离 `:9333`，
  **用户主实例 `:9222` 从未重启/验证**。**下一场第一件事：保护未提交工作树（严禁 checkout/reset/clean）
  + 查 `AI 会话.pen` mtime 是否再更新；§2 = 用户拍板覆盖 .pen 字面的裁决清单（切勿改回旧稿）。**）
- `docs/HANDOFF-2026-12-24-celer-sidebar-sort-context-menu-pin.md` — 上一份交接
  （2026-12-23 夜 → 2026-12-24 场：用户边用边报障，7 轮改动 **全部实机验穿**、**未提交**。
  按用户澄清定型：①**排序两份独立**（`SortTarget = 'loose'|'workspaces'`，任务 ⋯ 只切散会话、
  工作区 ⋯ 只切**工作区列表本身**——手动排序=工作区行可拖拽重排，工作区内会话固定 recency 无手柄）
  ②**工作区置顶**（⋯ 菜单置顶/取消置顶、可多置顶、最新置顶最上；落盘 `workspaceListPrefs`）
  ③**会话行右键菜单**（`SessionMenu`：重命名/归档/分叉/提炼，能力缺席不渲染；设计稿没有 → 需求单
  `doc/UXDesign/设计需求-2026-12-23-…md`）④**菜单定位**：`onContextMenu` 传行顶 + `createPortal`
  到 body（`.sidebar` 的 `backdrop-filter` 是 fixed 的包含块 ⇒ 菜单偏低 40px）⑤任务头 chevron 常显 +
  只点 chevron 切换、⋯ 悬停才显；**三处箭头统一**（展开 `chevron-up` / 收起 `chevron-down`）；
  **删「手动排序」chip** ⑥拖拽健壮性：`setPointerCapture` 抛 `NotFoundError` 要 try/catch + window 级
  pointermove/pointerup 兜底 + 用事件坐标重算落点。
  **§3 = 下个 session 第一件事（删 4 处 `[drag-probe]` 探针 → 提交 → 重启 :9222 → 真鼠标验）；
  §5 = 三个坑；§6 = 不变量；§9 = 遗留。下个 session 从这里开始。**）
- `docs/HANDOFF-2026-12-23-celer-sidebar-full-fidelity.md` — 上一份交接
  （2026-12-23 场：celer 左侧栏 + 用户菜单 + 用量统计弹窗按 `design.lib.pen` 全量复刻，CDP 验穿。
  关键：① 工作区恒 0 根因 = `workspaces` 不在 `inject` 声明里；② `getSnapshot` 必须返回稳定引用
  （uSES / React error #185）；③ 两个槽声明不能删（`conversation` + `corum.titlebar.session`）。）
- `docs/HANDOFF-2026-12-22-celer-mvp-sidebar-and-conversation.md` — 上一份交接
  （2026-12-22 场：**celer 壳 MVP** —— 对话视图 ACTIVE、会话列表、切会话；
  §5 = 设计稿纪律。**已被 2026-12-24 交接超越，留档。**）
- `docs/HANDOFF-2026-12-20-celer-settings-center.md` — 上一份交接
  （2026-12-20 场起：**celer 设置中心按 `设置中心.pen` v4 全量实现** —— 面板 826×960 =
  nav 176 + content 650，6 组 19 项导航，23 页；新建 12 个文件约 4900 行；
  `remote.settings` 的 cordis inject 名门禁 / `bash-sandbox` ns / shortcuts revision 是 UUID
  / celer combo `plugins: []` ⇒ corumAgent 不可达 / 设置导航 19 项不是 20。
  **2026-12-21 追加 14 轮**（被用户走查 + Windows 真机报障驱动）：MCP 全叶子对账 → 外观
  四控件真生效（四个断链）→ localStorage 迁 `desktop-settings.json` → Windows 真机 10 轮
  （侧栏 200 footer 溢出 / 收起态 hover 预览 + 两按钮 / 向右推动画=系统动画开关 / C 图标
  20 对齐 / 浮层两套 chrome / C 圆心 (22,20) / C 点不动 z-index / 按钮 196·226 稳定 /
  收起按钮延迟淡入 / **收起常显品牌头 Celer 0.2.0**）。**§6 有 Windows 真机全流程 +
  关键不变量清单**；§5 是下个 session 的待办。设备：mac 验证实例 :9333 + Windows `win11-89`
  （`~/.corum-win/winx.sh`）。**下个 session 从这里开始。**）
  前一份：`docs/HANDOFF-2026-12-20-celer-ui-polish-and-walkthrough.md`（celer UI 打磨场）。
- `docs/HANDOFF-2026-12-20-celer-ui-polish-and-walkthrough.md` — 上一份交接
  （2026-12-19 晚 ~ 2026-12-20 凌晨：`celer` combo 界面打磨 + 全面 UI 走查 + 用户菜单。
  6 轮用户报障修复（收起态按钮 / 分隔线→像素对账→整窗背景换成设计稿 bg·渐变 4 段 /
  corum-pencil-to-ide 技能升级加「像素对账」§⑦ + `png-probe.mjs`）；设计稿 00:44 更新后
  补「右侧面板全部关闭」空态 + 设置面板 + slot-hint 文案；补用户菜单 overlay。
  mac + Windows 真机验证；136 单测 / 56:56 类型 / 4 份规格全绿。**下个 session 从这里开始。**）
  前一份：`docs/HANDOFF-2026-12-19-celer-combo-skeleton.md`（celer 骨架开工场）。
- `docs/HANDOFF-2026-11-26-git-panel-complete.md` — 上一份交接
  （2026-11-26 场**收官**：Git 面板已实现并提交 —— 输入框工具栏 git 按钮 +
  `conversation.input.dock` 玻璃面板；三态（空闲可操作 / 提交后结果+注入预览 /
  Agent 工作中全置灰）；切分支与手动提交在**下一轮用户发消息时**经 `agent/pre-step`
  一次性注入；提交信息规则拼接不调 LLM。**plan 卡片打不开的 BUG 同场修复**（根因 =
  corum 壳替换了官方 ui-layout 却没声明 `rightbar` 槽 ⇒ `sidebarRight.openResource`
  无处显示；改为 PlanCard 内联展开，不依赖 sidebar-right）。
  ⚠️ 已知遗留：`rightbar` 槽真机报 `usePanelInfo is not a function`——官方
  `RightbarRoot` 需要的 prop corum 壳没传，故「补槽」单独并不成立（见交接 §3.3）。
  实现细节、验证证据与后续 P2 收尾项见该文件。**下个 session 从这里开始。**）
  - 前序设计稿与需求裁决：`docs/HANDOFF-2026-11-26-git-panel.md`（设计与调研，
    含三屏设计稿 frame `J17` / `PRSFD` 与四条需求裁决）。
- `docs/plan/HANDOFF-2026-10-21c-plugin-framework-complete.md` — 上一份交接
  （2026-10-21 收官场：**插件 framework 方案 P0–P6 全部落地，四道门禁一次全绿**——
  `verify-plugin-spec.mjs` 0 错 0 警（48 包）/ 全仓强制 typecheck 0 错 / 插件单测 1467 通过 /
  实机冲烟 4 通过 0 console 错误；`main` 上 13 笔提交未推送。
  规范正文 = `docs/PLUGIN-SPEC.md`（13 节），第三方入口 = `docs/plugin-template.md` + `examples/hello-plugin/`。
  **§4 = 未做/需决策**：① 首次真发布 `publish.mjs --publish` 待 npm org + 2FA/provenance 决策；
  ② 插件中心「停用被跳过插件」按钮 UI 未接（`removeBundle` RPC 已验穿）；③ 启动页诊断视觉未打磨；
  ④ `hello-plugin` 的 `kind: bundle` 未加 `corum.plugin` 字段。**§5 = 下一步**：verify-plugin-spec 接 CI /
  插件中心接 removeBundle / hello-plugin 走真实安装。**下个 session 从这里开始。**）
- `docs/HANDOFF-2026-10-08-multiplatform-0.2.1-and-context-ceiling.md` — 上一份交接
  （2026-10-06~08 场：① 台账清理（「未关闭 361 条」是口径假象 ⇒ 真实待办 78；11 组假冲突 → 0；
  57 条终态归一 `done`，888 行未删一行）；② Linux 适配 + 实机打通（**原生依赖必须在 Linux 上 install，
  交叉打包不通**）+ 冲烟 `scripts/corum-smoke.mjs`（X 层真实像素判据）+ 技能 `corum-dev-preset/skills/corum-linux-verify`；
  ③ 平台三层分析定稿（运行期约 65 处分叉、其中**约 35 处隐式假设**）+ **三平台覆盖立为核心原则**
  （规范 §16 / AGENTS 红线 7 / 技能红线 6 三处落位）；④ **v0.2.1 发布 = 首个 Linux 发布**
  （macOS + Linux，4 资产 1.36 GB）；⑤ Windows 纳入（`a2ed70e` + `832991c`），安装包已打出
  **未发布**，在 `/tmp/corum-win-test/`。**§3.1 = 可直接开工的作业单**：平台特化改造
  （**用户 2026-10-08 已决定开工，交由 corum-dev**；方案已定稿 = `docs/PLAN-2026-10-07-platform-specialization.md`
  的 P0→P2，含 `platform/` 目录 + host 侧 platform 侦测插件 + 跨平台硬断言 + 约 35 处隐式假设；
  开工时 `@corum/corum-platform` 已存在（`packages/plugins/agent/corum-platform`，2026-10-12 创建），`platform/` 目录尚不存在）+ Windows 真机未验
  （唯一前置 = 那台闲置笔记本）。
  **§5 = 本场事故**：`deepseek-v4.1-flash` 撞上下文天花板 ⇒ 会话卡死且应用内无法自愈。实测规则
  **`输入 + max_tokens ≤ context_window`**（本网关两者相加检查）；dsh 的压缩阈值从不扣预留输出、
  估算器（`CHARS_PER_TOKEN=4`）低估 **1.33×** ⇒ 触发线 80 万比撞墙线（≈65.5 万）还高，
  且压缩「重放整段 prefix」必然复现同一个 400。缓解：该模型 `maxTokens` 128000 → 32768。
  **下个 session 从这里开始。**）
- `docs/HANDOFF-2026-10-06-presets-two-columns-and-marketplace-wip.md` — 上一份交接
  （2026-10-06 场：① 子 Agent 模型设置回弹修复（settings object 字段成对写入陷阱）；
  ② 经验系统性沉淀（记忆/skill/AGENTS 红线 6 = UI 包构建三步缺一不可）；
  ③ Agent 预设分「通用/专用」两栏 + 32 张日系立绘头像 + 退役 Task 助理
  （机制兜底改 `general-assistant`，104 老会话已迁移）+ 收编 corum-dev 进 spec；
  ④ 集成中心三市场（插件/技能/MCP）全部占位「建设中」（自添加入口保留）。
  **§4 = 下个阶段大头：在线市场对接**——插件（原 npm registry 检索，代码保留未删）、
  技能（需新 RPC 面）、MCP（需服务器目录源），统一分叉点已就位；源形态待拍板。
  主实例 :9222 未重启（host + 3 UI 包改动待生效）。**下个 session 从这里开始。**）
- `docs/HANDOFF-2026-09-25-model-ask-key-and-memory-mechanism.md` — 上一份交接
  （2026-09-22/25 场：① **J+K 决策面板卡死真因修复**；② 记忆机制方案定稿；③ 台账大清账；
  已推送 `origin/main`）。
  **§2 = 本场最值钱的部分**：同一缺陷**两次归因都错**（旧交接判「等待链过长」；用户测试
  后判「可能已消失」——实测完整复现）→ 真因是**面板缺 React `key` ⇒ 组件实例被复用**
  （上一轮的 `applying=true` 被带进新面板，故与重跑长度无关，**K 不需要做**）。
  **定位靠对照实验而非推理**：手动调一次 `answer()` 面板立刻消失 ⇒ 同时排除结算链与
  摘除管线两条假设。**§3 = 记忆机制**（入口 `docs/PLAN-memory-mechanism-design.md`，
  只定方案未实施）；**§6 = 本场核实的技术事实**（RPC 调用形态已变、verify 实例沙箱限制、
  **fork-drift 有 24 项既存失败与本事无关**）。
  **下个 session 从这里开始。**
- `docs/HANDOFF-2026-09-21-memory-settings-and-starfield.md` — 上一份交接
  （2026-09-21 记忆场：设置中心三页 + WebGL 球壳星云 + 列表视图；测试 64 → 137）。
  **§2 = 用户四次修正的轨迹**（我三次方向性判断错：「未实现」误判为「该删除」/
  信息架构层级猜错 / 「三维·粒子」的几何与渲染选型没先确认 —— CSS 3D 层板 →
  平面环星空 → 球壳星云，走了两段弯路）；**§3 = 六个实测缺陷**（三个连环「全黑」
  同症状不同根因：实例化属性越界 / `premultipliedAlpha` 合成异常 / 世界半径量级算错
  —— GL 状态全绿且拾取命中 557 次却整片黑，**唯一可信判据是「同一帧内 readPixels」**）；
  **§6 = 两条验证环境假象**（窗口未聚焦 ⇒ `document.hidden` ⇒ 「两帧像素一致」假绿；
  合成 pointer 事件缺 `pointermove` ⇒ 点击测不出）+ **断言不带 `expect` 等于没断言**；
  **§7 = 下个 session 起点**（最关键缺口 = 记忆来源尚未接入，`compile.ts:425` 的
  `TODO(memory)`；那也是「注入策略」整组标未上线的唯一原因）。
  功能事实源是同名的 `docs/PLAN-memory-settings-product-design.md`（六轮演进 + 缺陷清单）。
- `docs/audit/NEXT-PHASE-DEFERRED.md` — deferred/closed architecture items
  (sidebarMode service done, slot-registry service done). Note
  `docs/audit/ARCHITECTURE-REMEDIATION-TODO.md` §C1 was corrected in place
  (2026-09), but its **§C3a still carries an uncorrected superseded
  "precondition not met" conclusion** — `NEXT-PHASE-DEFERRED.md` wins.
  (Tracked: ledger `docs.audit.c3a-contradiction`.)
- `docs/HANDOFF-2026-09-29-official-0.1.5-upgrade.md` — 上一份交接
  （2026-09-29 官方基座升级场：**0.1.3-alpha.1 → 0.1.5-rc.3 全量升级已完成** ✓
  三项守卫全绿：全仓 `--force` typecheck **0 错** / 测试 **1932 通过 0 失败** / fork-drift **通过** ✓。
  **§2 = 三条必读方法论**：① `tsc -b` 是增量编译会藏住破坏点（**必须 `--force`** ✗ 否则 31 处报错看不见）；
  ② 官方 npm 包有**系统性打包缺陷**（运行时依赖被放进 `devDependencies` ✓ 本场遇 2 处 ✓
  **判定必须直接验证能否解析** ✗ 别信扫描脚本 ✓）；③ **实机验证不可替代**（本场抓出 2 个编译期发现不了的真 bug：
  侧栏插件 `require("anser") missed the module table` + 历史会话 `lacks "senderSessionId"` ✓）。
  **§3 = 交付**（基座切换 137 条 override ✓ / `corum-subagent` **1929→697** 贴官方四文件结构
  且三块旗舰增量保留 ✓ / 一个真 bug 修复：`childPersonaOf` 兜底与 deny 不一致 ✓ / UI fork 4 包适配 ✓）。
  **§4 = 未完成与注意**（一处可见性变化**已裁决收口** ✓ / 14 个无法迁移的 v2 会话**已按裁决清除并备份**在
  `~/.corum/sessions-removed-20260929/` ✓ / `standardRows` 对账**已完成无需改动** ✓ / `pwsh-persistent` 记账未动 ✓）。
  **§5 = 我本场犯的 5 个错**（增量编译被骗 / 夹具改错两次 / 扫描脚本误报两次 / 措辞夸大 / 造场景未验证生效就先解释 ✓）。
  逐步实录在 `docs/UPGRADE-0.1.5-rc3.md`（**35 个步骤**）。**下个 session 从这里开始。**）
- **`corum-official-upgrade` 技能** — 官方基座升级的可执行投影（编写源：独立扩展包仓 `corum-dev-preset/skills/corum-official-upgrade/SKILL.md`）：
  目标版本**整套装齐**的判据（0.1.7-rc.2 实测缺 5 个包 ⇒ 不可用；0.1.5 系列 189/189 ✓）、
  逐包循环（包声明 + 根 override **必须同时改**）、fork 合并手法（官方为底 + 贴回 corum 增量）、
  fork 顶替名的 override 分档规则、命令级/环境级陷阱（`--filter` 裁剪、macOS 无 `timeout`、
  **本机 `diff` 是 HarmonyOS SDK 的会静默漏报**、`DSH_BASELINE_TAG`）。
  本次升级的逐步实录在 `docs/UPGRADE-0.1.5-rc3.md`。
- `docs/fork-delta.md` — diff ledger of the fork packages + official-upgrade
  runbook (required reading before touching fork packages). See the file itself
  for the current fork count.
- `docs/HANDOFF-2026-09-10-orchestration-unification.md` — 编排统一化交接（官方四模式 +
  指挥模式 + orchestrate 双模式 + 隔离下沉 provider 层 + 提示词英文 + 非 git 降级核查）。
- `docs/PENDING-conductor-readonly-bash-and-progressive-research.md` — **指挥模式待办登记册
  （开工前必读）**（2026-09-20 起）。**本文件是「指挥模式相关待办」的单一事实源**，起因是用户指出
  「我在上一轮的报告中看到你**已经忘了**要优化指挥者的系统提示词了」——核实属实：我把指挥者提示词的
  三条评估结论只在对话里说了、没落盘，上下文压缩后彻底丢失。**纪律：凡在对话里说过「要做/该修」的事，
  必须落进这里**，否则视为没说过。
  当前登记表（**截至 2026-09-25**：A 只读 bash ✅ / B 渐进式调研 ✅（**L 实测未生效，待测试**）/
  C 集成者报告 ✅ / D1-D2 机制段能力感知 ✅ / **D3 指挥者可操作 MCP ✅ 已拍板关闭** /
  E AGENTS.md 瘦身 🔴 **改挂「项目文档治理场」** / E′ fork 注入分档 ❌ 已放弃 /
  F worker 风格 ✅ / **G master-key 🔴 待评估正式打包版** /
  **J+K 决定面板卡死 ✅ 已修复（真因=缺 React key，K 不需要做）**）。
- `docs/PLAN-2026-09-21-agent-service-architecture.md` — **上一场（2026-09-21 架构拆分场）
  的方案与进度记账**（已收口；见下方「最新交接」为当前入口）。方案 + 执行进度 + 未完成项记账。
  本轮：用户先审方案、拍板四条（Q1 先建安全网 / Q2 `createAgentForTask` 不动 /
  **Q3 只到文件层面、不插件化** / Q4 D3+G 不混入），然后 P0→P3 执行。
  **交付**：`packages/plugins/agent/corum-agent/tests/harness.ts`（造服务的唯一入口，状态搬家时 fail-loud 而不是静默失真）+
  37 条特征化测试 + `packages/plugins/agent/corum-agent/tests/fold-equivalence.spec.ts`（拿历史版本原文跑等价判据）+
  `scripts/verify-refactor-guard.sh`（25 项：RPC 面冻结 / 已知地雷 / 状态表直访预算只许降 /
  不得反向依赖）。抽出 `subagent-progress` / `change-summary` / `agent-registry` / `task-lane`
  四个模块；`agent-service.ts` 2877 → **2521** 行；测试 278 → **330**；**14 张可变表现在
  每一张都有唯一所有者，服务里直访次数全部为 0**。
  **三条本场学费**：① 测试台按状态表名字硬编码 ⇒ 搬家即静默失真（已收成契约点）；
  ②「未知」是三态不是两态（harness 把 `ctx.get` 与属性合并 ⇒ 断言测错分支）；
  ③ 判据会随代码布局失效，但**红≠该降标准**（两处文本守卫各变红一次，修法一律是扩大
  取样面/按文件逐处断言，没有降阈值）。
  **未完成**：`createAgentForTask`（Q2 裁定不动）、`conductor` 注册点仍 5 处（收敛需重排它）。
- `docs/HANDOFF-2026-09-20-conductor-permission-and-refactor.md` — 指挥模式权限护栏 + 架构拆分场
  （**已被下方「最新交接」超越；其 §3 架构拆分也已在 PLAN-2026-09-21 执行完毕**。
  留档价值：**§1 一个实测坐实的安全漏洞已修复**（用户口径见下），**§6 三条最贵认知**仍适用。
  2026-09-20 日场。**§1 = 一个实测坐实的安全漏洞已修复**：指挥模式「只读」原先用「钉会话沙箱」
  实现，而沙箱是 **last-write-wins 状态** ⇒ 用户切「完全权限」5 秒内即覆盖（实测会话
  `corum-task-e72b1a8f`；全会话普查 read-only 存活 **0** 次）。根因是 `agent-service.ts` 里
  「权限档位」与「指挥模式」两个方法**各自写同一份沙箱、互不知情**。修法 = 把约束改到
  **正交且不可覆盖**的轴（agent-scoped `tools.guard`）⇒ 主 Agent 与 research 恒只读、
  worker 仍拿到用户档位。附 **70 条回归网**（9 组合全覆盖）。
  **§3 = 🚧 正在进行的架构拆分（4/8 簇已抽，`agent-service.ts` 3209→2877）** —— 用户最终目标
  「将架构调整到合理为止」；剩 `agent-lifecycle` / `child-progress` / `change-summary` 三簇
  （深耦合类内状态，需单独一轮）。
  **§6 = 三条最贵认知**：「状态」与「策略」必须分开（补 if 无用，收成单一写入者才行）；
  机械重构**不能以「编译过+测试绿」收口**（实测 `return undefined` 被删后两者都发现不了，
  只有 `git diff` 对照 HEAD 能拦下）；凡说过「要做/该修」的事**必须落进登记册**。）
- `docs/HANDOFF-2026-09-19-model-ask-panel-and-restart-gate.md` — 上一份交接
  （2026-09-19 夜场，用户换会话执行重启。**§1 = 重启前必须先重打包**：主实例跑的是打包态
  （`run/pack-9222.pid`），打包快照 13:41:37，而本场改动 21:31~22:02 ⇒ **直接重启看不到任何效果**
  （新插件 `@corum/corum-ui-model-ask` 根本不在闭包里、打包 patch 也没有它的注册行）；
  §2 = 本场 9 个提交（方案C 决定面板新插件 + 四个真 bug + 视觉 1:1 + 三类交互缺陷）；
  §3 = 环境状态与复位判据（preset 已全部复位、无残留）；§5 = **未验证项如实标注**（主实例从未验过、
  `npm run pack` 未实际跑过）+ 重启后 8 条验收清单。
  **本场最贵的一课**：报障「多了个不该有的元素」应先**枚举该区域全部渲染者 + 逐个读 render gate**，
  别重放用户时序（重放 6 轮没复现，枚举一轮定位）——已记入 `LESSONS.md` §4.28 与规范 §13.8。**下个 session 从这里开始。**）
- `docs/HANDOFF-2026-09-18-preset-collision.md` — 上一份交接（打包态「两个 preset 相撞」待打通）
  （2026-09-18 夜场，用户换会话继续排查：**首要任务 = 打通「打包态同一进程挂两个不同 preset 必挂」**
  —— 切换自定义模型/resume 会话时报 `command "goal" is already registered`（全局层分支），而官方给每个
  preset 各自 standing scope；判据矩阵：dev 态同序列两 preset 都 OK（打包特有）、全新进程单独挂任一 preset
  都 OK（需两个 preset 共存）、闭包内相关包各只 1 份同版本（已排除「两份模块实例」）。文件内含**复现探针、
  复位命令、守卫清单、纪律禁区（验证类操作会改变被验证对象，验完必须复位）**，以及本场 15 个提交的分主题索引。
  打包链路的原理与修法细节见同日的 `docs/HANDOFF-2026-09-18-packaging-pipeline-and-perf.md`。**下个 session 从这里开始。**）
- `docs/HANDOFF-2026-09-18-packaging-pipeline-and-perf.md` — 同日上一份交接（打包链路：闭包缺官方包的真凶、
  闭包补齐/去重/断言、两个审计脚本；编排归因修复与跳转按钮亦在其中汇总）
  （2026-09-18 打包链路场：用户定调「一定要把打包做好，不然开发了不能发布没有意义」。
  **打包版起不了 agent 的真凶** = `pnpm deploy --legacy` 物化的闭包**系统性缺官方包**
  （工作区 208 个官方包里缺 35 个，因为它们在官方侧多为 peer/devDependency，而打包用
  `--prod --auto-install-peers=false`）；而 `.app` 在仓库里让 Node 从**工作区**补上缺包 ⇒ 能跑但
  **两棵树模块实例混用** ⇒ `dsh-scope` 的 `kScope` symbol 被切成两份 ⇒ `agent-presets: refusing to
  compose an unscoped context` ⇒ agent 挂载失败 ⇒ **整套 MCP 每秒重启**（CPU 高、下拉卡死的因）。
  修法 = 闭包按「工作区实际装了什么」补齐 + 去重 + 两个审计脚本 + 打包期断言。同一份交接还含
  **编排归因修复**（guest 轮次禁用 mtime 并集兜底）与 **agent 重建风暴护栏**。**下个 session 从这里开始。**）
- `docs/HANDOFF-2026-09-16-verify-gate-enforcement.md` — 上一份交接（verify 门禁场，已收口）
  （2026-09-16 verify 门禁场：接续上一份的 §2 遗留项并**收口**。根因 = 声明式 verify **从未进机制
  门禁**——`corumIntegrationTruth` 只判「分支是否进 HEAD」，而集成者用普通 `git merge` 时
  **合并提交自己就进了 HEAD**，故 verify 的 exit 1 被完全忽略；对照会话只因集成者恰好用了
  `--no-commit` 才被拦住 ⇒ 成败取决于子 Agent 偶然选的 git 命令。修法：机制自己跑声明并取退出码 +
  总判定收成「git 实况 ∧ verify exit 0」一个函数 + 拒绝形态类型化 + 通知不得说谎 + 被拒后解卡。
  **三条教训尤其值得先读**：加 orchestrate 结果字段**必须同步输出 schema**（漏了会被
  `INVALID_TOOL_OUTPUT` 整块吞掉 results，Bug B 的反向形态）、报告里**不许写与现场不符的承诺**
  （「PRESERVED」实测已被回收）、改 persona 前先想它会不会制造**新的卡死形态**
  （`--no-commit` 留下 `MERGE_HEAD` 毒化后续每一轮）。**下个 session 从这里开始。**）
- `docs/analysis/HANDOFF-2026-09-16-day-cards-empty-state-and-design-cleanup.md` — 同日日场交接
  （卡片 8 条缺陷收口 + 代码片段卡重设计（**照抄官方 token 级流式增量高亮**）+ **空态与会话宽度
  解耦重构**（文件独立、两条不变式）+ 设计稿同步与过时件清理。
  **六条教训**：画布态≠磁盘态（附磁盘侧判据）、`turn/end` 的 `reason.kind` 判成败、
  **CSS 自定义属性在声明它的元素上求值**（改上游 token 无效）、字体简写 token 不能当字族列表、
  删掉的节点不能在同一次 `execute` 里再引用、`.md` 在编辑器里是预览故没有 `.monaco-editor`）。
- `scripts/audit-dsw-tokens.py` — 设计 token 对账器（按官方 `design-platform.css` + corum
  `theme-layer.ts` 建权威表，列出「不存在的 token」与「多余 fallback」）。改 CSS token 前后各跑一次。
- `docs/analysis/HANDOFF-2026-09-16-card-batch-closeout-and-token-audit.md` — 同日凌晨场交接
  （卡片批次收口 + 纠正上一份交接的事实错误（pen 画布态 ≠ 磁盘态）+ 子任务被限流打断的判据
  + 全库设计 token 对账（12 个不存在的名字 / 硬编码 fallback 归零）+ 两份可复跑声明式规格进仓）。
- `docs/analysis/HANDOFF-2026-09-15-night-card-fidelity-isolation-and-settings.md` — 上一份交接
  （2026-09-15 夜场：卡片整改与设计稿对照 + 隔离漏洞补漏（父树未提交致静默失真 / 收口强制提交）
  + `llm-pi-ai` 段注册失败的根因（settings.yaml 里 `off` 被写成布尔 `false`）与两道防线
  + corum-dev 档案修复（conductor→standard）与技能绑定 + 派发了会话 `corum-task-7be7c4b2`）。
- `docs/analysis/HANDOFF-2026-09-15-unified-project-model-implementation.md` — 上一份交接
  （2026-09-15 统一存储/项目模型**实施**场：`type` 字段贯通 + 三条不变式与判定表 + 统一会话索引
  （`sessionId` 作键 —— 修正了原计划会静默丢 82.9% 的复合键形态）+ 泳道复用修复 + 存量迁移）。
- `docs/analysis/HANDOFF-2026-09-14-night-agent-capability-and-project-model.md` — 上一份交接
  （2026-09-14 深夜场：六条工作方式纪律 + Agent 能力核查 + **存储/项目组织模型定稿**）。
- `docs/analysis/HANDOFF-2026-09-14-supervised-rounds.md` — 上一份交接
  （2026-09-14 监督式委派轮：八条硬纪律 + 本场交付 + 待办队列）。
- `docs/HANDOFF-2026-09-12-session-orchestration.md` — 上一份交接（2026-09-12：
  第四轮交付真机验穿 + BUG-26/27/30~35、编排卡状态机（队列中/集成中/已集成/待集成/集成失败）、
  隔离台账 durable 判据与「并行工作区」栏分档、通知栏列表与浮窗解耦、浮窗可关、
  ui-verify 装置升级）。
- `docs/HANDOFF-2026-09-10-tray-and-notification-ownership.md` — 通知归属分档（全局只进主窗 /
  浮窗留直接反馈 toast + macOS 托盘常驻：菜单栏未读数字、关窗隐藏、单实例锁）。
- `docs/HANDOFF-2026-09-10-session-bar-and-notifications.md` — 上一份交接（会话条
  Agent 胶囊 + 通知 5s 收起 + P8 卡片按次锚点 + P1/P2/P4/P10 修复）。
- `docs/PLUGIN-SPEC.md` — **插件规范 v1 定稿**（判据 + 白名单 + `scripts/verify-plugin-spec.mjs`，
  2026-10-21；第三方插件走 `dsh.bundle` 形态）；`docs/plugin-template.md` 已退化为指针页，
  正文随 SDK 发布于 `packages/sdk/corum-plugin-sdk/GUIDE.md`（PLUGIN-SPEC 已整体取代 plugin-template）。
- `.dbg/cordis-singleton-probe.md`, `.dbg/c3a-sidebar-mode-service.md` — the
  cordis cross-bundle singleton proof + the sidebarMode service implementation
  record (the slot-registry service reuses the same pattern: provide + inject +
  uSES source + InjectFace).

## Repo Quick Reference

- Plugins live in `packages/plugins/<group>/<name>` (groups: ui/session/agent);
  the desktop shell is `packages/desktop`. A new plugin must be added to
  `packages/desktop/package.json` deps + linked via `pnpm install`.
- Build: `pnpm --filter <name> run build` (build dependency packages such as
  ui-base first). Typecheck uses the same package filter.
- **Two checkouts — never confuse them**: this repo is the corum fork
  (the working tree you edit — resolve its root from `cwd` /
  `git rev-parse --show-toplevel`; never assume a hardcoded path, the same
  repo may be checked out in multiple locations); the official
  upstream checkout kept for comparison is pointed at by `$DSH_CHECKOUT`
  (current baseline: `dsh-v0.1.5-rc.3`). Official package sources
  (`packages/core`, `packages/api/*`, `packages/client/*`, `packages/subagent/*`)
  exist **only** in the dsh checkout: under this repo such a path resolves to
  nothing, so a repo-relative lookup like `packages/core` is a **path error, not
  an empty result**. Fork sources live here under `packages/plugins/**`
  (mapping ledger: `docs/fork-delta.md`). Set `DSH_CHECKOUT` and
  `DSH_BASELINE_TAG` env vars when running `verify-fork-drift.sh`.
- Fork drift guard: `./scripts/verify-fork-drift.sh` (byte-identity of fork core
  files vs the dsh checkout, corum event declaration↔allowlist both ways,
  domain-event name alignment, host emit presence). Run it after any fork or
  event change.
- On-device verification / CDP: see the `corum-cdp-verify` skill
  (`./scripts/corum-instance.sh start|status|stop --home=dev`；验证实例加 `--home=verify`。
  2026-09-25 由 cdp.sh / verify-instance.sh / dev-ide.sh / combo.sh / pack-instance.sh 五个脚本合并而来).

## 待决事项：真实 TypeScript 语言服务（TS language service）

**登记日期**：2026-12-30
**背景**：S9「参考引用与定义预览」屏需要跨文件符号引用（稿面画了 4 个文件组 / 「5 处 · 4 文件」/ 定义·导入·调用 标签）。已实现客户端侧方案：

- `createModel` 传真实 `file://` URI（`model-uri.ts`，用 `modelScope` 同步拼绝对路径，零异步）
- `setEagerModelSync(true)` + `moduleResolution: NodeJs`
- 未打开文件用 `addExtraLib` 注入（`ts-extra-libs.ts`，上限 2000 文件 / 单文件 1 MiB / 总量 32 MiB / 10s 墙钟；忽略 `node_modules`/`dist`/`build`/`lib`/点开头；fs watch 同步；与已打开 tab 去重）
- 跨文件读取 `cross-file-references.ts`：`getReferencesAtPosition` + `getDefinitionAtPosition` 比对 textSpan 判「定义」、`contextSpan` 前导判「导入」、标识符后跟 `(` 判「调用」，判不出标 `unknown`；**降级路径保留**（worker 不可用 → 回落单文件整词匹配）

**已知的架构限制**（这就是为什么关了语义诊断）：Monaco 的 TS worker 跑在浏览器、**读不到宿主机磁盘**（`tsWorker.js` 的 `fileExists` 只查 `_extraLibs` 与已同步模型，不查磁盘）⇒ 开语义诊断后所有外部依赖报假错误（实机 `EditorColumn.tsx` 报 **237 个问题**：`react` / `react-dom` / `lucide-react` / `@deepseek-ai/*` / `@corum/*` 全报 TS2307，`.tsx` 后缀报 TS5097，缺 `jsx` 报 TS6142）。

**当前处置（2026-12-30 用户裁决「先关闭，保证交互」）**：`setDiagnosticsOptions({ noSemanticValidation: true })` —— 消掉 237 个假错误；**跨文件引用不受影响**（`getReferencesAtPosition` / `getDefinitionAtPosition` / `getNavigationTree` 都直接调 language service、不依赖 diagnostics，见 `tsWorker.js:233-241`）。代价：**没有真实类型错误提示**（但改动前 `inmemory://` 时也没有，不算功能倒退）。

**待决**：是否做 **host 侧真实 TS language service / LSP**（跑在 Node 侧，能读磁盘 `node_modules` 与项目 `tsconfig`）？
- **做**：可同时拿到「真实类型诊断」+「全项目跨文件引用（含未打开文件）」+「准确的定义/导入/调用语义分类」，无需 `addExtraLib` 注入与上限妥协
- **不做**：维持客户端侧方案；真实类型诊断永久缺失（或需另找方案）
- **注意**：这**不是**纯 UI 整改能完成的，属独立工程线；`addExtraLib` 路线在依赖升级后可能再次失效（`node_modules` 结构变化、peer 依赖变化）

**相关文件**：`packages/desktop/src/client/editor/{MonacoEditor.tsx, model-uri.ts, ts-extra-libs.ts, cross-file-references.ts, breadcrumb-nav.ts}`；设计需求单 `doc/UXDesign/设计需求-2026-12-30-编辑器三处待裁决.md`
