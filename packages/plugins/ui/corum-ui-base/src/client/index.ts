/**
 * @corum/corum-ui-base client half — 通用壳基座。
 *
 * 只导出通用机制，不含任何业务槽位与主题装饰：
 *   - GridView / RegionCard：自由二维网格渲染与区域卡片基座
 *   - grid.ts：布局树类型 + 全部树操作 + 槽位注册机制 + 构造 helper
 *     （leafNode/rowBranch/columnBranch）+ key 可配的持久化
 *   - ThemePresenter：主题快照 → DOM 投影
 *   - base-theme.css：极简默认主题（字体栈 + 动效降级），构建期内联
 *
 * 子壳（如 ide-shell）在其上 registerSlot() 自己的槽位、用构造 helper
 * 写默认布局、叠自己的主题层。
 *
 * （B1-main：区域显隐/关闭/重置/新建任务表单的 window CustomEvent 事件桥
 * 已全部退役——ctx.layout 服务方法经 attachGrid 直连网格所有者，原
 * region-events 常量随之删除。）
 */
export { GridView } from './GridView.tsx'
export type { GridViewProps } from './GridView.tsx'
export { RegionCard, INTERACTIVE_SELECTOR, CARD_SELECTOR } from './RegionCard.tsx'
export type { RegionCardProps } from './RegionCard.tsx'
export { FloatingLayer, useFloatingLayer, floatingLayerHost } from './FloatingLayer.tsx'
export type { FloatingItem, FloatingLayerApi } from './FloatingLayer.tsx'
export { ConfirmDialog } from './ConfirmDialog.tsx'
export type { ConfirmDialogProps } from './ConfirmDialog.tsx'
export { ThemePresenter, DARK_ATTRIBUTE } from './theme-presenter.ts'
// 设计盘（`design.lib.pen` A 段）：`--dsw-alias-*` 覆盖层 + `--corum-*` 变量的
// 唯一权威源。ide-shell 与 celer 壳都从这一份投影（两份手维护必然漂移）。
export { GLASS_TOKENS, CORUM_VAR_VALUES, applyCorumVars } from './corum-tokens.ts'
export type { CorumVarPair } from './corum-tokens.ts'
// 品牌标识 v3（矢量；界面里不再用位图标识）。
export { BrandMark } from './BrandMark.tsx'
export type { BrandMarkProps } from './BrandMark.tsx'
export * from './grid.ts'
// 集成中心磁贴墙：排布算法（mosaic.ts）+ 组件与共享样式（MosaicWall.tsx）。
// 三个内容页（插件 / MCP / 技能）共用这一份——收敛前它们各持副本且已分叉。
export { buildMosaic, buildColSkeleton, buildColSkeleton128, flattenMosaic, pickMosaicColumns, MOSAIC_SEED, MIN_UNIT_FOR_6COL } from './mosaic.ts'
export type { MosaicSize, MosaicBlock, MosaicCol, MosaicSlot, MosaicBlockKind, MosaicColumns, MosaicItemHint, MosaicOptions } from './mosaic.ts'
export { MosaicWall, MosaicTileBody, useMosaicColumns, mosaicStyles, mosaicTileClass, mosaicTileAttrs, MOSAIC_TINTS, tintForName } from './MosaicWall.tsx'
export type { MosaicWallProps, MosaicTileBodyProps, MosaicTileProps, MosaicTint, MosaicStyleSheet } from './MosaicWall.tsx'
// 平台相关路径工具（P2：渲染层路径拼接的唯一共享面；经 preload
// window.corumDesktop.getPlatform() 取实际运行平台的分隔符，绝不硬编码 `/`）。
export { pathSep, joinPath, basenameOf, shortenPath, isHostAllocatedSessionDir } from './platform-paths.ts'
// web 搜索 provider 的凭据引用规则（唯一家；两个 surface 共用，见文件头注释）。
export { webSearchCredentialRef, DEFAULT_WEB_SEARCH_API_KEY_REF } from './web-search-credential.ts'
export type { WebSearchCredentialSection } from './web-search-credential.ts'
// 版本号比较（插件「更新」入口的判定）：市场页与插件页是两个独立 bundle，
// 跨包 value-import 会让判定各内联一份 ⇒ 唯一家放在共享层。
export { compareSemver, isNewerVersion } from './version.ts'
import './base-theme.css'
