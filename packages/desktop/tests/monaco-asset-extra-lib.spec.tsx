// @vitest-environment jsdom
/**
 * CSS module 声明注入的幂等与兜底测试（vitest jsdom，Monaco API 用可控桩）：
 * 1. 多个编辑器实例同时挂载 + 卸载重挂，`addExtraLib` 对同一 filePath 只调用一次；
 * 2. `getExtraLibs()` 已含同路径同内容声明时不重复调用；
 * 3. `addExtraLib` 抛错 / `typescriptDefaults` 缺席时静默兜底，编辑器照常创建。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const shared = vi.hoisted(() => {
  const extraLibs: Record<string, { content: string; version: number }> = {}
  const addExtraLibCalls: Array<{ content: string; filePath?: string }> = []
  const diagnosticsOptionsCalls: Array<Record<string, unknown>> = []
  const eagerModelSyncCalls: boolean[] = []
  const compilerOptionsCalls: Array<Record<string, unknown>> = []
  const instances: any[] = []
  let seq = 0
  return {
    extraLibs,
    addExtraLibCalls,
    diagnosticsOptionsCalls,
    eagerModelSyncCalls,
    compilerOptionsCalls,
    instances,
    throwAddExtraLib: false,
    throwSetDiagnosticsOptions: false,
    omitTsDefaults: false,
    nextId: () => ++seq,
  }
})

vi.mock('monaco-editor', () => {
  const makeModel = (value: string, language: string, uri: { toString(): string } | undefined) => {
    let current = value
    const key = uri ? uri.toString() : `inmemory://model/${shared.nextId()}`
    const listeners = new Set<() => void>()
    return {
      uri: uri ?? { toString: () => key, scheme: 'inmemory' },
      isDisposed: () => false,
      dispose: () => { listeners.forEach(fn => fn()) },
      getLanguageId: () => language,
      getValue: () => current,
      setValue: (v: string) => { current = v; listeners.forEach(fn => fn()) },
      pushEditOperations: (_sel: unknown, edits: Array<{ text: string }>) => { current = edits[0]?.text ?? ''; listeners.forEach(fn => fn()) },
      getEOL: () => '\n',
      getValueInRange: () => '',
      getLineCount: () => current.split('\n').length,
      getLineContent: (n: number) => current.split('\n')[n - 1] ?? '',
      getFullModelRange: () => ({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }),
      getWordAtPosition: () => null,
      findMatches: () => [],
      onDidChangeContent: (fn: () => void) => { listeners.add(fn); return { dispose: () => listeners.delete(fn) } },
    }
  }
  const editorApi = {
    createModel: (value: string, language: string, uri: { toString(): string } | undefined) => makeModel(value, language, uri),
    getModels: () => [],
    getModelMarkers: () => [],
    onDidChangeMarkers: () => ({ dispose: () => {} }),
    onDidCreateModel: () => ({ dispose: () => {} }),
    onWillDisposeModel: () => ({ dispose: () => {} }),
    defineTheme: () => {},
    setTheme: () => {},
    create: (host: HTMLElement) => {
      const noopSub = () => ({ dispose: () => {} })
      let model = makeModel('', 'plaintext', undefined)
      const inst: any = {
        getModel: () => model,
        setModel: (m: unknown) => { model = m as typeof model },
        getPosition: () => ({ lineNumber: 1, column: 1 }),
        setPosition: () => {},
        setScrollTop: () => {},
        getScrollTop: () => 0,
        saveViewState: () => ({ position: { lineNumber: 1, column: 1 }, scrollTop: 0 }),
        restoreViewState: () => {},
        hasTextFocus: () => false,
        getSelection: () => null,
        getScrolledVisiblePosition: () => ({ top: 0, left: 0 }),
        revealLineInCenter: () => {},
        revealPositionInCenter: () => {},
        onDidLayoutChange: noopSub,
        focus: () => {},
        trigger: () => {},
        updateOptions: () => {},
        addAction: () => ({ dispose: () => {} }),
        addCommand: () => '',
        createDecorationsCollection: () => ({ set: () => {}, clear: () => {} }),
        onDidChangeCursorSelection: noopSub,
        onDidScrollChange: noopSub,
        onDidChangeModel: noopSub,
        onDidChangeModelContent: noopSub,
        onDidChangeCursorPosition: noopSub,
        onDidFocusEditorText: noopSub,
        getDomNode: () => host,
        dispose: () => {},
      }
      shared.instances.push(inst)
      return inst
    },
  }
  const tsDefaults = {
    setEagerModelSync: (enabled: boolean) => { shared.eagerModelSyncCalls.push(enabled) },
    getCompilerOptions: () => ({ allowNonTsExtensions: true, ...(shared.compilerOptionsCalls.at(-1) ?? {}) }),
    setCompilerOptions: (opts: Record<string, unknown>) => { shared.compilerOptionsCalls.push(opts) },
    setDiagnosticsOptions: (opts: Record<string, unknown>) => {
      shared.diagnosticsOptionsCalls.push(opts)
      if (shared.throwSetDiagnosticsOptions) throw new Error('simulated setDiagnosticsOptions failure')
    },
    getExtraLibs: () => shared.extraLibs,
    addExtraLib: (content: string, filePath?: string) => {
      shared.addExtraLibCalls.push({ content, filePath })
      if (shared.throwAddExtraLib) throw new Error('simulated addExtraLib failure')
      const key = filePath ?? `ts:extralib-${shared.nextId()}`
      shared.extraLibs[key] = { content, version: (shared.extraLibs[key]?.version ?? 0) + 1 }
      return { dispose: () => {} }
    },
  }
  return {
    editor: editorApi,
    Uri: { file: (p: string) => ({ toString: () => `file://${p}`, scheme: 'file' }) },
    MarkerSeverity: { Error: 8 },
    KeyCode: { F8: 69 },
    typescript: {
      get typescriptDefaults() { return shared.omitTsDefaults ? undefined : tsDefaults },
      ModuleResolutionKind: { Classic: 1, NodeJs: 2 },
    },
  }
})

vi.mock('../src/client/editor/worker.ts', () => ({ installMonacoWorkerEnvironment: () => {} }))
vi.mock('../src/client/editor/minimap-viewport.ts', () => ({ installMinimapViewport: () => () => {} }))

const { MonacoEditor } = await import('../src/client/editor/MonacoEditor.tsx')

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  for (const k of Object.keys(shared.extraLibs)) delete shared.extraLibs[k]
  shared.addExtraLibCalls.length = 0
  shared.diagnosticsOptionsCalls.length = 0
  shared.eagerModelSyncCalls.length = 0
  shared.compilerOptionsCalls.length = 0
  shared.instances.length = 0
  shared.throwAddExtraLib = false
  shared.throwSetDiagnosticsOptions = false
  shared.omitTsDefaults = false
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
})

describe('MonacoEditor CSS module extraLib 注入', () => {
  it('多个编辑器实例挂载/重挂只注入一次 extraLib，声明覆盖 *.module.css 与 *.css 且 filePath 固定', () => {
    const renderTwo = () => root.render(createElement('div', null, [
      createElement(MonacoEditor, { key: 'a', file: { path: '/src/a.ts', value: 'export const a = 1', language: 'typescript' } }),
      createElement(MonacoEditor, { key: 'b', file: { path: '/src/b.ts', value: 'export const b = 1', language: 'typescript' } }),
    ]))
    act(() => { renderTwo() })
    act(() => { root.unmount() })
    root = createRoot(container)
    act(() => { renderTwo() })
    expect(shared.instances.length).toBe(4)
    expect(shared.addExtraLibCalls.length).toBe(1)
    expect(shared.addExtraLibCalls[0]!.filePath).toBe('ts:corum-asset-modules.d.ts')
    expect(shared.addExtraLibCalls[0]!.content).toContain("declare module '*.module.css'")
    expect(shared.addExtraLibCalls[0]!.content).toContain('export default classes')
    expect(shared.addExtraLibCalls[0]!.content).toContain("declare module '*.css'")
  })

  it('getExtraLibs() 已有相同内容的固定路径声明时不再调用 addExtraLib', () => {
    act(() => { root.render(createElement(MonacoEditor, { file: { path: '/src/a.ts', value: 'x', language: 'typescript' } })) })
    const firstContent = shared.addExtraLibCalls[0]!.content
    shared.addExtraLibCalls.length = 0
    act(() => { root.unmount() })
    root = createRoot(container)
    // 预置同内容（模拟其它编辑器实例已注入）
    shared.extraLibs['ts:corum-asset-modules.d.ts'] = { content: firstContent, version: 1 }
    act(() => { root.render(createElement(MonacoEditor, { file: { path: '/src/b.ts', value: 'y', language: 'typescript' } })) })
    expect(shared.addExtraLibCalls).toEqual([])
  })

  it('addExtraLib 抛错或 typescriptDefaults 缺席时不抛错，编辑器照常创建', () => {
    shared.throwAddExtraLib = true
    expect(() => {
      act(() => { root.render(createElement(MonacoEditor, { file: { path: '/src/a.ts', value: 'x', language: 'typescript' } })) })
    }).not.toThrow()
    expect(shared.addExtraLibCalls.length).toBe(1)
    expect(shared.instances.length).toBe(1)

    act(() => { root.unmount() })
    shared.instances.length = 0
    shared.addExtraLibCalls.length = 0
    shared.throwAddExtraLib = false
    shared.omitTsDefaults = true
    root = createRoot(container)
    expect(() => {
      act(() => { root.render(createElement(MonacoEditor, { file: { path: '/src/b.ts', value: 'y', language: 'typescript' } })) })
    }).not.toThrow()
    expect(shared.instances.length).toBe(1)
    expect(shared.addExtraLibCalls).toEqual([])
  })
})

describe('MonacoEditor TS 语义诊断关闭（2026-12-30 用户裁决）', () => {
  it('调用 setDiagnosticsOptions({ noSemanticValidation: true }) 且不含 noSyntaxValidation，同时保留 eager sync / NodeJs / CSS 声明注入', () => {
    act(() => { root.render(createElement(MonacoEditor, { file: { path: '/src/a.ts', value: 'export const a = 1', language: 'typescript' } })) })
    expect(shared.diagnosticsOptionsCalls.length).toBe(1)
    const opts = shared.diagnosticsOptionsCalls[0]!
    expect(opts.noSemanticValidation).toBe(true)
    expect('noSyntaxValidation' in opts).toBe(false)
    // 回归守卫：跨文件引用基础设施不能被回退
    expect(shared.eagerModelSyncCalls).toEqual([true])
    expect(shared.compilerOptionsCalls.at(-1)?.moduleResolution).toBe(2) // ModuleResolutionKind.NodeJs
    expect(shared.addExtraLibCalls.length).toBe(1)
    expect(shared.addExtraLibCalls[0]!.filePath).toBe('ts:corum-asset-modules.d.ts')
    expect(shared.addExtraLibCalls[0]!.content).toContain("declare module '*.module.css'")
  })

  it('setDiagnosticsOptions 抛错或 typescriptDefaults 缺席时不抛错，编辑器照常创建', () => {
    shared.throwSetDiagnosticsOptions = true
    expect(() => {
      act(() => { root.render(createElement(MonacoEditor, { file: { path: '/src/a.ts', value: 'x', language: 'typescript' } })) })
    }).not.toThrow()
    expect(shared.diagnosticsOptionsCalls.length).toBe(1)
    expect(shared.instances.length).toBe(1)

    act(() => { root.unmount() })
    shared.instances.length = 0
    shared.diagnosticsOptionsCalls.length = 0
    shared.throwSetDiagnosticsOptions = false
    shared.omitTsDefaults = true
    root = createRoot(container)
    expect(() => {
      act(() => { root.render(createElement(MonacoEditor, { file: { path: '/src/b.ts', value: 'y', language: 'typescript' } })) })
    }).not.toThrow()
    expect(shared.instances.length).toBe(1)
    expect(shared.diagnosticsOptionsCalls).toEqual([])
  })

  it('多实例重复调用不累积：setDiagnosticsOptions 覆盖式每次写同一对象，extraLib 仍只注入一次', () => {
    const renderThree = () => root.render(createElement('div', null, [
      createElement(MonacoEditor, { key: 'a', file: { path: '/src/a.ts', value: 'export const a = 1', language: 'typescript' } }),
      createElement(MonacoEditor, { key: 'b', file: { path: '/src/b.ts', value: 'export const b = 1', language: 'typescript' } }),
      createElement(MonacoEditor, { key: 'c', file: { path: '/src/c.ts', value: 'export const c = 1', language: 'typescript' } }),
    ]))
    act(() => { renderThree() })
    expect(shared.instances.length).toBe(3)
    expect(shared.diagnosticsOptionsCalls.length).toBe(3)
    for (const opts of shared.diagnosticsOptionsCalls) {
      expect(opts).toEqual({ noSemanticValidation: true })
    }
    expect(shared.eagerModelSyncCalls).toEqual([true, true, true])
    expect(shared.addExtraLibCalls.length).toBe(1)
    expect(Object.keys(shared.extraLibs)).toEqual(['ts:corum-asset-modules.d.ts'])
  })
})
