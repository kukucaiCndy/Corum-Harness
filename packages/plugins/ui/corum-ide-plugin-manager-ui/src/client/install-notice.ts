/**
 * `corum-ide-plugin-manager-ui` 的安装结果文案（**纯函数**，因此可测）
 *
 * ## 为什么抽出来
 *
 * 这段判断原先内联在 `PluginManagerPanel.tsx` 的 `onSubmitAdd` 里，而这个包**没有任何测试**
 * （2026‑11‑29 审计：65 个 workspace 包里 18 个无 test 脚本，它是其中之一，恰好在本次改动里
 * 被改过）。内联在 hook 里的分支只能靠真机点一遍才知道对不对，抽成纯函数就能钉住。
 *
 * ## 为什么要分两种情况（不是措辞讲究，是行为不同）
 *
 * - **registry 包**（`pnpm add <name>`）：装完约 2.2 s 内 host 半与 client 半**自动热生效**
 *   （2026‑11‑28 实测，见 `docs/user-management/desktop/EVIDENCE/install-effect-timing.md`），
 *   只有 `__DSH_BOOT__.entries` 这张**静态启动表**要重启才更新。
 * - **`file:` 本地目录**：走 `linkInstallLocalPlugin`，**只建符号链接、不碰 loader**
 *   ⇒ 确实要重启才生效。
 *
 * 两种情况给同一句话就是对其中一种撒谎。所以文案必须分叉，而分叉判据必须被测到。
 */

/** 判断一个 npm spec 是否指向本地目录（`file:` 协议，大小写敏感 —— pnpm 也认小写）。 */
export function isFileSpec(spec: string): boolean {
  return spec.trim().startsWith('file:')
}

/**
 * 安装成功后的提示文案。
 *
 * @param spec 用户填的 / 从目录选择器组装的 spec
 */
export function installSuccessNotice(spec: string): string {
  const trimmed = spec.trim()
  return isFileSpec(trimmed)
    ? `已安装 ${trimmed}（本地目录），重启后生效`
    : `已安装 ${trimmed}。重启后出现在启动列表。`
}
