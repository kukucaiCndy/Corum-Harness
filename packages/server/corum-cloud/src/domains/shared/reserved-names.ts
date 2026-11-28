/**
 * 名字保留规则（F‑5 / MK‑1，`docs/user-management/reference/data-model.md` §6.4）。
 *
 * §6.4 逐条：
 *  1. **`@corum/*` scope 整体保留** —— 任何非官方主体不可注册；
 *  2. **`scripts/publish.mjs` 的 `NEVER_PUBLISH` 集合内包名不可注册**（顶替官方名的 fork 包）；
 *  3. `publisher_name` 同受 1/2 约束（避免「用户名冒充包名」）；
 *  4. 违规在 M‑a/M‑b 与 B‑b 均返回 `422 name_reserved`，**附命中的规则 id**。
 *
 * ## ⚠️ 这四条只约束**写面**：注册 / 上传（M‑a、M‑b、B‑b）
 *
 * 保留名的语义在**两个方向上是不同的**，本文件把这件事显式分开（2026-11 的 P0 教训）：
 *
 *  · **写面（注册/上传）**：规则 1 + 规则 2 全禁 ⇒ {@link checkReservedName}
 *    （`@corum/*` 一律 `422 name_reserved`：官方 scope 归官方，第三方不得抢注）。
 *  · **读面（npm 上游透传，`http/registry-upstream.ts`）**：只有**规则 2**
 *    （{@link NEVER_PUBLISH}）仍然拦 ⇒ {@link checkUpstreamReadName}。
 *    `@corum/*` 里**不属于** NEVER_PUBLISH 的名字**允许读透传**。
 *
 * 为什么读面必须放行 `@corum/*`：`@corum/plugin-sdk` 是**真实发布在 npm 上的第三方
 * 运行时依赖** —— `examples/hello-plugin`、`examples/region-replacement-plugin` 都把
 * 它写在 `dependencies` 里，任何遵循模板的第三方插件都会带一个 `@corum/plugin-sdk@^x`
 * 的版本范围。若读面继续整段拦 `@corum` scope，第三方插件在「装它自己」这一步就会
 * `ERR_PNPM_FETCH_404`（实测：`GET /api/v1/registry/@corum%2Fplugin-sdk → 404`）——
 * **产品级的「第三方插件根本装不上」**。读透传只是把 npm 上那个公开包代理给他，不赋予
 * 任何写权限，所以写面的禁并没有被削弱。
 *
 * 反之 `NEVER_PUBLISH` 那 6 个包**读面也必须拦**：它们是本 fork 顶替官方 `@deepseek-ai/dsh-*`
 * 名字的包，上游若有同名包，穿透进来就会让「官方 scope 归官方」这条规则在读面失效
 * （安装面被交给第三方），而且内容是不可信的抢注件。所以：**写面禁 / 读面放行 `@corum`
 * scope（NEVER_PUBLISH 除外），NEVER_PUBLISH 两面都禁**。
 *
 * ## 为什么这份名单住在这里（而不是 `import { NEVER_PUBLISH } from scripts/publish.mjs`）
 *
 * §6.4 的原文给了两条落地路径：直接 import，或「把该常量提到一个两边共用的模块」。
 * 直接 import **不成立**（实测 2026‑11‑27 读 `scripts/publish.mjs`）：
 *  · `NEVER_PUBLISH` 是模块内 `const`，**没有 export**；
 *  · 该脚本是**顶层立即执行的发布流水线**（第 229 行起就 `console.log` + 跑
 *    `verify-plugin-spec.mjs`，末尾 `appendLedger()` / `process.exit()`）⇒ import 它
 *    等于**执行一次发布流程**（干跑也会打日志、跑子进程）。生产请求路径上绝不能这样。
 *
 * 于是按「抽最小安全只读常量模块」的裁决走本文件：**纯常量 + 纯函数，零副作用**。
 * 两份名单禁止漂移（§6.4 的根因），所以漂移由**测试**兜住：
 * `test/domains/profile.spec.ts` 里读 `scripts/publish.mjs` 原文解析 `NEVER_PUBLISH`
 * 集合，与本文件的 `NEVER_PUBLISH` 逐项比对，**不一致即红** —— 名单要改时，改两处或
 * 改 publish.mjs 去 import 一份共享常量（那条更彻底，但 publish.mjs 不在本单元的文件面内）。
 *
 * @module src/domains/shared/reserved-names
 */

/**
 * 永不发布的 fork 包名（逐字对齐 `scripts/publish.mjs:88-95`）。
 *
 * 语义：这 6 个包顶替官方 `@deepseek-ai/dsh-*` 包名，发到 npm 会让第三方装到两个包
 * （方案 §F.1 已否决）⇒ 它们既不可被发布，也**不可被别人注册**为插件名 / 发布者名。
 */
export const NEVER_PUBLISH: ReadonlySet<string> = new Set<string>([
  '@corum/corum-tools',
  '@corum/corum-fs-local',
  '@corum/corum-ui-renderer',
  '@corum/corum-ide-test-conversation-ui',
  '@corum/corum-ide-test-sidebar-ui',
  '@corum/corum-ide-test-statusbar-ui',
])

/** 官方 scope（§6.4 规则 1）。 */
export const OFFICIAL_SCOPE = '@corum'

/**
 * 保留规则 id（对外发在 `error.details.rule` 上，便于作者理解为什么被拒）。
 *
 * 用**稳定的字符串**（不是序号）：文案会改、序号会被插队，判据面不该跟着漂。
 */
export type ReservedNameRuleId = 'official-scope' | 'never-publish'

export interface ReservedNameVerdict {
  /** 是否命中保留规则。 */
  reserved: boolean
  /** 命中的规则 id；未命中为 `null`。 */
  ruleId: ReservedNameRuleId | null
}

/** 归一化比较口径：`citext` 列大小写不敏感 ⇒ 判定也必须大小写不敏感（并去首尾空白）。 */
function normalize(name: string): string {
  return name.trim().toLowerCase()
}

/**
 * 判定一个名字是否命中保留规则（**写面的唯一实现**，M‑a/M‑b 的插件名与 B‑b 的
 * `publisherName` 都调它 —— §6.4 规则 3 要求两者同受约束）。
 *
 * 判定顺序 = §6.4 的编号顺序（先 scope、后包名单）：两条都命中时，规则 1 是更强的口径
 * （整个 scope 归官方），因此先返回它。
 *
 * ⚠️ **只用于写面**（注册 / 上传）。读面（npm 上游透传）要的是
 * {@link checkUpstreamReadName} —— 两者对 `@corum/*` 的结论**故意不同**（见文件头）。
 */
export function checkReservedName(name: string): ReservedNameVerdict {
  const normalized = normalize(name)
  if (normalized === OFFICIAL_SCOPE || normalized.startsWith(`${OFFICIAL_SCOPE}/`)) {
    return { reserved: true, ruleId: 'official-scope' }
  }
  if (NEVER_PUBLISH.has(normalized)) {
    return { reserved: true, ruleId: 'never-publish' }
  }
  return { reserved: false, ruleId: null }
}

/**
 * 判定一个名字在读面（npm 上游透传）是否**仍然保留**：只有 {@link NEVER_PUBLISH} 拦。
 *
 * `@corum/*` 中非 NEVER_PUBLISH 的名字**放行** —— 它们是 npm 上的公开包
 * （第三方插件的运行时依赖 `@corum/plugin-sdk` 就在其中），读透传不赋予写权限。
 *
 * 与 {@link checkReservedName} 的关系：本函数是它的**子集**（读面 ⊂ 写面）。
 * 两份名单不另抄 —— 都从这里导出的常量取，漂移由测试兜住。
 */
export function checkUpstreamReadName(name: string): ReservedNameVerdict {
  const normalized = normalize(name)
  if (NEVER_PUBLISH.has(normalized)) {
    return { reserved: true, ruleId: 'never-publish' }
  }
  return { reserved: false, ruleId: null }
}

/** B‑b `publisherName` 的保留名判定（与插件名同一判据，独立导出让调用点可读）。 */
export const checkPublisherName = checkReservedName

/** M‑a/M‑b 插件名的保留名判定（同上）。 */
export const checkPluginName = checkReservedName