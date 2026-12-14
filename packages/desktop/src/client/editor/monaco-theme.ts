/**
 * corum 的 monaco 主题（浅/深双份）+ 注册与切换的唯一入口。
 *
 * 为什么单独成模块：**主题注册（defineTheme）是全局的，而 setTheme 也是全局的**。
 * 早期只有 MonacoEditor 在自己挂载时才 defineCorumThemes()，于是「没打开过任何文件
 * 就直接看 diff」时，DiffViewer 的 setTheme('corum-dark') 遇到的是**未注册的主题**
 * ——monaco 回落到默认的 vs（浅色），编辑区就变成白底（用户实测反馈）。
 * 把注册收进这里、任何要设置主题的地方都先调 applyCorumTheme()，就不会再有时序洞。
 *
 * 另外**必须显式定义 diffEditor.* 颜色**：monaco 的 diff 默认底色是按浅色主题配的
 * （尤其 diffEditor.diagonalFill 那条浅灰斜纹），叠在 corum 深色玻璃上会被读成
 * 「浅色背景」。
 *
 * 配色（2026-12-13 全量换盘）：墨 #0E0E1C / 米白 #F2EFE5 + 唯一彩色靖蓝 accent
 * （浅 #3A3EA8 / 深 #A9ACFF）；diff 用 state-success / state-error 一族。
 *
 * @module corum-desktop/client/editor/monaco-theme
 */

import { editor } from 'monaco-editor'
import type { editor as MonacoEditorApi } from 'monaco-editor'

const CORUM_THEMES: Record<'corum-light' | 'corum-dark', MonacoEditorApi.IStandaloneThemeData> = {
  'corum-light': {
    base: 'vs',
    inherit: true,
    rules: [],
    colors: {
      'editor.background': '#00000000',
      'editorGutter.background': '#00000000',
      // 小地图开启时概览标记区会回退到 tokenization 背景；透明编辑器必须显式覆盖。
      'editorOverviewRuler.background': '#00000000',
      'editorOverviewRuler.border': '#00000000',
      'editor.lineHighlightBackground': '#0E0E1C08',
      'editor.lineHighlightBorder': '#00000000',
      'editorLineNumber.foreground': '#676257',
      'editorLineNumber.activeForeground': '#0E0E1C',
      'editorCursor.foreground': '#3A3EA8',
      'editor.foreground': '#0E0E1C',
      'editorWidget.background': '#FFFFFF95',
      'editorWidget.border': '#0E0E1C1A',
      'scrollbarSlider.background': '#67625733',
      'scrollbarSlider.hoverBackground': '#67625755',
      'scrollbarSlider.activeBackground': '#67625777',
      'minimap.background': '#00000000',
      'minimapSlider.background': '#67625722',
      'minimapSlider.hoverBackground': '#67625733',
      'minimapSlider.activeBackground': '#67625744',
      'editorIndentGuide.background1': '#67625726',
      'editorIndentGuide.activeBackground1': '#67625755',
      'editorBracketMatch.background': '#3A3EA822',
      'editorBracketMatch.border': '#3A3EA866',
      'editor.foldBackground': '#0E0E1C06',
      'editorGutter.foldingControlForeground': '#676257',
      'editor.findMatchBackground': '#3A3EA844',
      'editor.findMatchHighlightBackground': '#3A3EA822',
      'editor.findMatchBorder': '#3A3EA8',
      'editor.selectionBackground': '#3A3EA833',
      'editor.selectionHighlightBackground': '#3A3EA822',
      'editorGhostText.foreground': '#67625788',
      // ── diff（影子仓库的改动对比）────────────────────────────────────────
      'diffEditor.insertedLineBackground': '#1F6B4F1F',
      'diffEditor.removedLineBackground': '#B3261E1F',
      'diffEditor.insertedTextBackground': '#1F6B4F33',
      'diffEditor.removedTextBackground': '#B3261E33',
      'diffEditor.diagonalFill': '#0E0E1C0A',
      'diffEditor.border': '#0E0E1C1A',
      'diffEditorGutter.insertedLineBackground': '#1F6B4F14',
      'diffEditorGutter.removedLineBackground': '#B3261E14',
      'diffEditorOverview.insertedForeground': '#1F6B4F66',
      'diffEditorOverview.removedForeground': '#B3261E66',
    },
  },
  'corum-dark': {
    base: 'vs-dark',
    inherit: true,
    rules: [],
    colors: {
      'editor.background': '#00000000',
      'editorGutter.background': '#00000000',
      'editorOverviewRuler.background': '#00000000',
      'editorOverviewRuler.border': '#00000000',
      'editor.lineHighlightBackground': '#F2EFE50A',
      'editor.lineHighlightBorder': '#00000000',
      'editorLineNumber.foreground': '#969188',
      'editorLineNumber.activeForeground': '#F2EFE5',
      'editorCursor.foreground': '#A9ACFF',
      'editor.foreground': '#F2EFE5',
      'editorWidget.background': '#212131D9',
      'editorWidget.border': '#F2EFE52E',
      'scrollbarSlider.background': '#96918833',
      'scrollbarSlider.hoverBackground': '#96918855',
      'scrollbarSlider.activeBackground': '#96918877',
      'minimap.background': '#00000000',
      'minimapSlider.background': '#96918822',
      'minimapSlider.hoverBackground': '#96918833',
      'minimapSlider.activeBackground': '#96918844',
      'editorIndentGuide.background1': '#96918826',
      'editorIndentGuide.activeBackground1': '#96918855',
      'editorBracketMatch.background': '#A9ACFF22',
      'editorBracketMatch.border': '#A9ACFF66',
      'editorBracketHighlight.foreground1': '#A9ACFF',
      'editorBracketHighlight.foreground2': '#A7A299',
      'editorBracketHighlight.foreground3': '#5FD3A6',
      'editorBracketHighlight.unexpectedBracket.foreground': '#FF7B6E',
      'editor.foldBackground': '#F2EFE508',
      'editorGutter.foldingControlForeground': '#969188',
      // 查找高亮。
      'editor.findMatchBackground': '#A9ACFF44',
      'editor.findMatchHighlightBackground': '#A9ACFF22',
      'editor.findMatchBorder': '#A9ACFF',
      // 选区。
      'editor.selectionBackground': '#A9ACFF33',
      'editor.selectionHighlightBackground': '#A9ACFF22',
      // 幽灵文本（补全）。
      'editorGhostText.foreground': '#96918888',
      // ── diff（影子仓库的改动对比）────────────────────────────────────────
      // 必须显式给：monaco 默认的 diff 底色（尤其 diagonalFill 的浅灰斜纹）是按
      // 浅色主题设计的，落在 corum 的深色玻璃上会读成「浅色背景」。
      'diffEditor.insertedLineBackground': '#5FD3A61F',
      'diffEditor.removedLineBackground': '#FF7B6E1F',
      'diffEditor.insertedTextBackground': '#5FD3A633',
      'diffEditor.removedTextBackground': '#FF7B6E33',
      'diffEditor.diagonalFill': '#F2EFE50A',
      'diffEditor.border': '#F2EFE52E',
      'diffEditorGutter.insertedLineBackground': '#5FD3A614',
      'diffEditorGutter.removedLineBackground': '#FF7B6E14',
      'diffEditorOverview.insertedForeground': '#5FD3A666',
      'diffEditorOverview.removedForeground': '#FF7B6E66',
    },
  },
}

/** Registered-once flag (defineTheme is global, not per-editor). */
let corumThemesDefined = false

/**
 * 注册（幂等）corum 主题。**必须在任何 editor.create / createDiffEditor 之前调用**：
 * 传一个未注册的主题名进去，monaco 会静默回落到默认的 vs（浅色）。
 */
export function defineCorumThemes(): void {
  if (corumThemesDefined) return
  corumThemesDefined = true
  editor.defineTheme('corum-light', CORUM_THEMES['corum-light'])
  editor.defineTheme('corum-dark', CORUM_THEMES['corum-dark'])
}

/** 主题名（与 CORUM_THEMES 的键一致）。 */
export type CorumThemeName = 'corum-light' | 'corum-dark'

/** 按深浅取主题名。 */
export function corumThemeName(dark: boolean): CorumThemeName {
  return dark ? 'corum-dark' : 'corum-light'
}

/**
 * 注册（幂等）corum 主题并把它设为当前主题。**任何** monaco 编辑器（主编辑器与
 * diff 视图）在创建/切换主题时都应调这个，而不是直接 editor.setTheme。
 */
export function applyCorumTheme(dark: boolean): void {
  defineCorumThemes()
  editor.setTheme(corumThemeName(dark))
}
