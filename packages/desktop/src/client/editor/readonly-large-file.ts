/**
 * 「只读大文件」挂件（`编辑器.pen` `r23edE` / `MYnDM` / `pfrRj`）的纯判定与文案格式化。
 *
 * 注意（稿面文案 vs 实际门禁，用户 2026-12-30 裁决按 8MB）：
 * - description 中的「5 MB」「20,000 行」是**稿面说明口径原文**（「5 MB」已按裁决改为 8 MB），当前**未**改动 host 门禁——
 *   host `corum-fs.ts` 的 `MAX_TEXT_PREVIEW_BYTES` 实际仍是 **8 MB**（`file too large to preview as text (>8MB)`）；
 * - 「以只读方式打开 + 前 20,000 行可滚动查看」的真实能力依赖 host「读前 N 行」端点（本轮未做）；
 *   本轮挂载条件是 `tab.error` 含 `file too large`（即 host 已拒开），让用户在「加载失败」时看到稿面说明与「在系统中打开」入口。
 */

/**
 * 稿面 `tGfcz` 说明原文为「超过 5 MB…」，但 host `corum-fs.ts` 的 `MAX_TEXT_PREVIEW_BYTES` 实际是 8MB。
 * 用户 2026-12-30 裁决：**按 8 MB**（不改 host，改文案口径）—— 与 host 门禁保持一致，
 * 避免用户看到 6MB 文件被拒却不知道阈值是多少。设计稿同步需求见
 * `doc/UXDesign/设计需求-2026-12-30-编辑器三处待裁决.md` 需求 2。
 */
export const READONLY_LARGE_FILE_DESCRIPTION = '超过 8 MB 的文件不启用语法高亮与编辑；前 20,000 行可滚动查看。'

/** `tab.error` 是否为 host 文本预览超限错误（`file too large to preview as text (>8MB): …`）。 */
export function isFileTooLargeError(error: string | null | undefined): boolean {
  return typeof error === 'string' && /file too large/i.test(error)
}

/** 真实字节数 → MB 一位小数字符串（如 `6.4 MB`）；拿不到合法大小时返回 `null`（绝不输出 NaN/undefined）。 */
export function formatReadonlySizeMb(sizeBytes: number | null | undefined): string | null {
  if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes < 0) return null
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * banner 标题 `wB5OI`：有真实文件大小 → `以只读方式打开（6.4 MB）`；拿不到大小 → `以只读方式打开`。
 * 注意 host 报错里的 `>8MB` 是门禁阈值而非文件大小，严禁把它当作文件大小填进括号。
 */
export function readonlyLargeFileBannerTitle(sizeBytes?: number | null): string {
  const size = formatReadonlySizeMb(sizeBytes)
  return size !== null ? `以只读方式打开（${size}）` : '以只读方式打开'
}

/** 面包屑只读段 `pfrRj`：有真实文件大小 → `只读 · 6.4 MB`；拿不到大小 → `只读`。 */
export function readonlyBreadcrumbLabel(sizeBytes?: number | null): string {
  const size = formatReadonlySizeMb(sizeBytes)
  return size !== null ? `只读 · ${size}` : '只读'
}
