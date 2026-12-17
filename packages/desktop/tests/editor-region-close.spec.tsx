// @vitest-environment jsdom
/**
 * 「编辑器区（corum.editor）有区域级关闭入口」的**真实渲染**判据。
 *
 * ## 钉住的是哪个缺陷
 *
 * 编辑器卡（编辑器 + 资源管理器合并卡）此前**没有任何区域级关闭入口**：注入面
 * `EditorColumnInjected.closeRegion` 已从 `client/index.ts` 接到
 * `layout.closeRegion('corum.editor')`，`ProjectEditorColumn` 的解构参数表却漏了它，
 * 按钮从未渲染 —— 用户只能重启应用。
 *
 * 两条路径都要有入口：
 *   ① **空态**（未打开项目 / workspace 未 ready）：`ProjectEditorColumn` 根本没挂载，
 *      关闭按钮必须由外层 `EditorColumn` 渲染；
 *   ② **项目已打开**（`ProjectEditorColumn` 分支）：按钮必须在 Editor Tabs 行尾的
 *      `editorActions` 里，点击即调 `closeRegion`。
 *
 * 用 jsdom + `createRoot` 真挂 `EditorColumn`（不挂 Monaco：不开任何文件 tab）。
 *
 * @module corum-desktop/tests/editor-region-close
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// Monaco 在 jsdom 里起不来（worker/测量 API 缺失）；本用例不开任何文件 tab，故这里只需保证导入链不炸。
vi.mock('monaco-editor', () => ({ editor: { create: () => ({ dispose() {}, onDidChangeCursorPosition() {}, getModel: () => null, layout() {}, addCommand() {}, onDidChangeModelContent() {}, setValue() {}, getValue: () => '', focus() {}, trigger() {} }), defineTheme() {}, setTheme() {} } }))
// `@corum/corum-ui-base/client`（ConfirmDialog）与 PreviewView（MarkdownText）静态 import 了
// dsh 官方 CSS Module，node 下无法解析 `.css`：本用例不关心样式/正文渲染，统一桩掉。
vi.mock('@corum/corum-ui-base/client', () => ({ ConfirmDialog: () => null }))
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({ MarkdownText: () => null }))

const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')
const { createWorkspaceSource } = await import('../src/client/editor/project-workspace.ts')

const CLOSE_SELECTOR = '[data-editor-action="close-editor-region"]'

/** 最小注入面（workspace 由用例传入；closeRegion 是记账 spy）。 */
function injected(workspace: ReturnType<typeof createWorkspaceSource>, closeRegion: () => void) {
  return {
    workspace,
    projectStates: new Map(),
    closeRegion,
    editorApi: { openFile: null, openContentDiff: null },
    showEditor: () => {},
    explorer: {
      listDir: async () => ({ ok: true, value: { entries: [] } }),
      generation: { getSnapshot: () => 0, subscribe: () => () => {} },
      workspaceRoot: workspace,
    },
    readFile: async () => ({ ok: false }),
    readBinary: async () => ({ ok: false }),
    writeFile: async () => ({ ok: true }),
    mkdirp: async () => ({ ok: true }),
    deletePath: async () => ({ ok: true }),
    renamePath: async () => ({ ok: true }),
    absolutePath: async () => ({ ok: false }),
    revealPath: async () => ({ ok: true }),
    addToConversation: () => ({ ok: true }),
    addSelectionToConversation: async () => ({ ok: true }),
    releaseExternalPreview: async () => {},
    startWatch: async () => ({ ok: true }),
    onFileChanged: () => () => {},
  } as never
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  localStorage.clear()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

/** 挂载编辑器卡。 */
async function mount(workspace: ReturnType<typeof createWorkspaceSource>, closeRegion: () => void): Promise<void> {
  await act(async () => {
    root.render(createElement(EditorColumn as never, injected(workspace, closeRegion)))
  })
}

describe('编辑器区区域级关闭入口（data-editor-action="close-editor-region"）', () => {
  it('空态（未打开项目）：关闭按钮存在，点击调 closeRegion 一次', async () => {
    const closeRegion = vi.fn()
    const workspace = createWorkspaceSource(async () => ({ ok: true }))
    await mount(workspace, closeRegion)

    const button = container.querySelector<HTMLButtonElement>(CLOSE_SELECTOR)
    expect(button).not.toBeNull()
    expect(button!.getAttribute('aria-label')).toBe('关闭编辑区')

    await act(async () => { button!.click() })
    expect(closeRegion).toHaveBeenCalledTimes(1)
  })

  it('项目已打开（ProjectEditorColumn 分支，无文件 tab）：关闭按钮存在，点击调 closeRegion 一次', async () => {
    const closeRegion = vi.fn()
    const workspace = createWorkspaceSource(async () => ({ ok: true }))
    workspace.select('/project-root')
    await workspace.whenReady()

    await mount(workspace, closeRegion)
    // 走的是 ProjectEditorColumn 分支（不是空态）。
    expect(container.querySelector('[data-editor-project]')).not.toBeNull()
    expect(container.querySelector('[data-editor-workspace-status]')).toBeNull()

    const button = container.querySelector<HTMLButtonElement>(CLOSE_SELECTOR)
    expect(button).not.toBeNull()
    expect(button!.getAttribute('aria-label')).toBe('关闭编辑区')

    await act(async () => { button!.click() })
    expect(closeRegion).toHaveBeenCalledTimes(1)
  })
})
