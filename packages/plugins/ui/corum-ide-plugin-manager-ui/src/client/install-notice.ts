/**
 * `corum-ide-plugin-manager-ui` 的安装结果文案（**纯函数**，因此可测）
 *
 * ## 为什么抽出来
 *
 * 这段判断原先内联在 `PluginManagerPanel.tsx` 的三个安装入口里，而这个包**没有任何测试**
 * （2026‑11‑29 审计：65 个 workspace 包里 18 个无 test 脚本，它是其中之一，恰好在本次改动里
 * 被改过）。内联在 hook 里的分支只能靠真机点一遍才知道对不对，抽成纯函数就能钉住。
 *
 * ## 为什么只有一句话（2026‑11‑29 定论，**曾经分过两支、已被实测推翻**）
 *
 * 早期版本按 spec 分叉：registry 包说「重启后出现在启动列表」、`file:` 本地目录说
 * 「（本地目录），重启后生效」。当时的理由是「`file:` 走 `linkInstallLocalPlugin`，
 * 只建符号链接、不碰 loader ⇒ 必须重启」。**那个理由是错的**，两件事各自否证了它：
 *
 * 1. `754a116f` 修好了 `file:` 路径（补 `reconcilePlugins`）—— 它现在会写
 *    `dsh.profile.bundles`，与 registry 包走同一条装载通道；
 * 2. `docs/user-management/desktop/EVIDENCE/file-vs-registry-timing.md` 用**两条路径并列实测**
 *    量到了时序：host 半 **≈2.10 s**（`file:`）/ **≈2.25 s**（registry）变 `active`；
 *    client 半同样在这两个时刻热生效（client bundle `fetch` 200 + marker 落值）；
 *    而 `__DSH_BOOT__.entries` **两条路径都恒不变、只在重启后 +1**。
 *
 * ⇒ 两条路径**行为同构**，差别只在安装耗时（3–6 ms vs 308 ms，属 pnpm 的活）。
 * 所以文案必须统一，任何「重启后才生效」的说法对 host/client 两半都是假话。
 *
 * ⚠️ 一个容易再犯的坑：**别用 `__DSH_BOOT__.entries` 推断 client 半**。它是**渲染层静态启动表**，
 * 装完恒不变。本工作线在这个坑里栽过两次（`install-effect-timing.md` §0.1 已点名），
 * 第二次就是拿它推出「`file:` 的 client 半要重启」——被 marker + 200 实测推翻。
 */

/**
 * 安装成功后的提示文案。
 *
 * 统一一句，**不分 spec 形态**：host 半与 client 半都会在约 2 秒内自动热生效，
 * 只有静态启动表需要重启（届时的重启是「让启动列表也更新」，不是「让它生效」）。
 *
 * @param spec 用户填的 / 从目录选择器组装的 spec（会去前后空白）
 */
export function installSuccessNotice(spec: string): string {
  return `已安装 ${spec.trim()}。重启后出现在启动列表。`
}
