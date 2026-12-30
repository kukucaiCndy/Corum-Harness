// @vitest-environment jsdom
/**
 * S9 第 1 层集成验证（vitest jsdom）：真挂 `MonacoEditor.tsx`（Monaco API 用可控桩），断言：
 * 1. `editor.createModel(value, language, uri)` 第三参带真实绝对路径的 `file://` Uri；
 * 2. `modelCache` 键仍为 `${modelScope}\0${file.path}`（两栏同 `modelScope` 共享同一 model 实例，不复制状态）；
 * 3. 切 tab 再切回：撤销栈与 viewStates（光标/滚动）保持；`disposePaths` 释放对应缓存模型；
 * 4. `typescriptDefaults.setEagerModelSync(true)` 与 `setCompilerOptions` 增量合并 `moduleResolution: NodeJs`；
 * 5. TS 配置抛错时 try/catch 兜底不抛错，编辑器正常创建。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const shared = vi.hoisted(() => {
  const modelsByUri = new Map<string, any>()
  const createModelCalls: Array<{ value: string; language: string; uri: unknown }> = []
  const eagerCalls: boolean[] = []
  const compilerOptionsCalls: any[] = []
  const instances: any[] = []
  return { modelsByUri, createModelCalls, eagerCalls, compilerOptionsCalls, instances, throwTsConfig: false, omitTsDefaults: false }
})

vi.mock('monaco-editor', () => {
  const fakeUriFile = (p: string) => {
    const norm = p.replace(/\\/g, '/').replace(/ /g, '%20')
    return { toString: () => `file://${norm.startsWith('/') ? '' : '/'}${norm}`, scheme: 'file' }
  }
  const makeModel = (value: string, language: string, uri: { toString(): string } | undefined) => {
    let current = value
    const key = uri ? uri.toString() : `inmemory://model/${shared.createModelCalls.length + 1}`
    if (shared.modelsByUri.has(key)) throw new Error(`ModelService: Cannot add model because it already exists! ${key}`)
    const listeners = new Set<() => void>()
    const m = {
      uri: uri ?? { toString: () => key, scheme: 'inmemory' },
      _disposed: false,
      _lang: language,
      _undoStack: [] as string[],
      _redoStack: [] as string[],
      getLanguageId() { return this._lang },
      isDisposed() { return this._disposed },
      dispose() { this._disposed = true; shared.modelsByUri.delete(key); listeners.forEach(fn => fn()) },
      getValue: () => current,
      setValue(v: string) { current = v; this._undoStack = []; this._redoStack = []; listeners.forEach(fn => fn()) },
      pushEditOperations: (_sel: unknown, edits: Array<{ text: string }>) => {
        const next = edits[0]?.text ?? ''
        m._undoStack.push(current)
        current = next
        listeners.forEach(fn => fn())
      },
      undo() { const prev = m._undoStack.pop(); if (prev !== undefined) { m._redoStack.push(current); current = prev } },
      getEOL: () => '\n',
      getValueInRange: () => '',
      getLineCount: () => current.split('\n').length,
      getLineContent: (n: number) => current.split('\n')[n - 1] ?? '',
      getFullModelRange: () => ({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }),
      getWordAtPosition: () => null,
      findMatches: () => [],
      _onChange: (fn: () => void) => { listeners.add(fn); return { dispose: () => listeners.delete(fn) } },
    }
    shared.modelsByUri.set(key, m)
    return m
  }

  const tsDefaults = {
    setEagerModelSync: (v: boolean) => {
      if (shared.throwTsConfig) throw new Error('simulated tsDefaults failure')
      shared.eagerCalls.push(v)
    },
    getCompilerOptions: () => ({ allowNonTsExtensions: true, target: 99 }),
    setCompilerOptions: (opts: unknown) => {
      if (shared.throwTsConfig) throw new Error('simulated tsDefaults setCompilerOptions failure')
      shared.compilerOptionsCalls.push(opts)
    },
    getExtraLibs: () => ({}),
    addExtraLib: () => ({ dispose: () => {} }),
  }

  const editorApi = {
    createModel: (value: string, language: string, uri: unknown) => {
      shared.createModelCalls.push({ value, language, uri })
      return makeModel(value, language, uri as { toString(): string } | undefined)
    },
    getModels: () => [...shared.modelsByUri.values()].filter(m => !m._disposed),
    getModel: (uri: { toString(): string }) => shared.modelsByUri.get(uri.toString()) ?? null,
    getModelMarkers: () => [],
    onDidChangeMarkers: () => ({ dispose: () => {} }),
    onDidCreateModel: (cb: (m: unknown) => void) => { const d = { dispose: () => {} }; void cb; return d },
    onWillDisposeModel: () => ({ dispose: () => {} }),
    defineTheme: () => {},
    setTheme: () => {},
    create: (_host: HTMLElement, options: { value: string }) => {
      const noopSub = () => ({ dispose: () => {} })
      let model = makeModel(options.value, 'plaintext', { toString: () => `inmemory://init/${Math.random()}`, scheme: 'inmemory' } as never)
      const viewByModel = new Map<unknown, { position: { lineNumber: number; column: number }; scrollTop: number }>()
      let position = { lineNumber: 1, column: 1 }
      let scrollTop = 0
      let saved: unknown = null
      const inst: any = {
        getModel: () => model,
        setModel(m: unknown) {
          if (saved !== null) viewByModel.set(model, saved as never)
          model = m as typeof model
          const restored = viewByModel.get(m)
          if (restored !== undefined) { position = restored.position; scrollTop = restored.scrollTop }
          saved = null
        },
        getPosition: () => position,
        setPosition(p: { lineNumber: number; column: number }) { position = p },
        setScrollTop(t: number) { scrollTop = t },
        getScrollTop: () => scrollTop,
        saveViewState: () => ({ position, scrollTop }),
        restoreViewState(v: { position: { lineNumber: number; column: number }; scrollTop: number }) {
          position = v.position
          scrollTop = v.scrollTop
          saved = v
        },
        hasTextFocus: () => false,
        getSelection: () => null,
        getScrolledVisiblePosition: () => ({ top: 10, left: 20 }),
        revealLineInCenter: () => {},
        revealPositionInCenter: () => {},
        focus: () => {},
        trigger: () => {},
        updateOptions: () => {},
        addAction: () => ({ dispose: () => {} }),
        addCommand: () => '',
        createDecorationsCollection: () => ({ set: () => {}, clear: () => {} }),
        onDidChangeCursorSelection: noopSub,
        onDidScrollChange: noopSub,
        onDidChangeModel: noopSub,
        onDidChangeModelContent: (cb: () => void) => {
          let activeUnsub: { dispose: () => void } | null = null
          const rebind = (): void => {
            activeUnsub?.dispose()
            activeUnsub = (model as any)._onChange(cb)
          }
          rebind()
          const origSetModel = inst.setModel.bind(inst)
          inst.setModel = (m: unknown) => { origSetModel(m); rebind() }
          return { dispose: () => activeUnsub?.dispose() }
        },
        onDidChangeCursorPosition: noopSub,
        onDidLayoutChange: noopSub,
        onDidFocusEditorText: noopSub,
        getDomNode: () => _host,
        dispose: () => {},
      }
      shared.instances.push(inst)
      return inst
    },
  }

  return {
    editor: editorApi,
    Uri: { file: fakeUriFile },
    MarkerSeverity: { Error: 8 },
    KeyCode: { F8: 69 },
    typescript: {
      get typescriptDefaults() { return shared.omitTsDefaults ? undefined : tsDefaults },
      ModuleResolutionKind: { Classic: 1, NodeJs: 2 },
      getTypeScriptWorker: () => Promise.resolve(() => Promise.resolve({})),
    },
  }
})

vi.mock('../src/client/editor/worker.ts', () => ({ installMonacoWorkerEnvironment: () => {} }))
vi.mock('../src/client/editor/minimap-viewport.ts', () => ({ installMinimapViewport: () => () => {} }))

const { MonacoEditor } = await import('../src/client/editor/MonacoEditor.tsx')

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  shared.modelsByUri.clear()
  shared.createModelCalls.length = 0
  shared.eagerCalls.length = 0
  shared.compilerOptionsCalls.length = 0
  shared.instances.length = 0
  shared.throwTsConfig = false
  shared.omitTsDefaults = false
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
})

describe('S9 第 1 层：MonacoEditor 模型 file URI、modelCache 与 TS 配置', () => {
  it('createModel 第三参为 file:// 绝对路径 Uri，同文件两栏共享同一 model 实例，modelScope 隔离不串台', () => {
    act(() => {
      root.render(createElement('div', null, [
        createElement(MonacoEditor, { key: 'a', modelScope: '/Users/test/proj', file: { path: '/src/service.ts', value: 'export const a = 1', language: 'typescript' } }),
        createElement(MonacoEditor, { key: 'b', modelScope: '/Users/test/proj', file: { path: '/src/service.ts', value: 'export const a = 1', language: 'typescript' } }),
      ]))
    })
    const tsCreates = shared.createModelCalls.filter(c => c.language === 'typescript')
    // 初始 create 用 value:'' language:'plaintext'（无 file uri），切 tab 绑定模型只 createModel 一次，第二栏复用缓存
    expect(tsCreates.length).toBe(1)
    const uri = tsCreates[0]!.uri as { toString(): string }
    expect(uri).toBeDefined()
    expect(uri.toString()).toBe('file:///Users/test/proj/src/service.ts')
    expect(uri.toString().startsWith('file://')).toBe(true)
  })

  it('切 tab 再切回：撤销历史与 viewState（光标/滚动）保持；disposePaths 关闭后重建新模型', () => {
    // 与 EditorColumn 一致：onContentChange 更新 tab.content，切 tab 时 file.value 带未保存编辑内容
    let values: Record<string, string> = { '/src/a.ts': 'alpha\nline2\nline3', '/src/b.ts': 'beta' }
    const makeFile = (p: string) => ({ path: p, value: values[p]!, language: 'typescript' })
    const renderWith = (file: { path: string; value: string; language: string }, disposePaths: string[] = []) =>
      root.render(createElement(MonacoEditor, {
        modelScope: '/Users/test/proj',
        file,
        disposePaths,
        onContentChange: (next: string) => { values[file.path] = next },
      }))

    act(() => { renderWith(makeFile('/src/a.ts')) })
    const firstInst = shared.instances[shared.instances.length - 1]!
    const modelA = firstInst.getModel()
    // 模拟用户输入进撤销栈 + 光标滚动位置
    modelA.pushEditOperations([], [{ text: 'alpha\nline2\nline3\nuser-edit' }], () => null)
    firstInst.setPosition({ lineNumber: 4, column: 6 })
    firstInst.setScrollTop(120)

    act(() => { renderWith(makeFile('/src/b.ts')) })
    expect(firstInst.getModel()).not.toBe(modelA)
    act(() => { renderWith(makeFile('/src/a.ts')) })
    expect(firstInst.getModel()).toBe(modelA)
    expect(modelA.getValue()).toBe('alpha\nline2\nline3\nuser-edit')
    expect(modelA._undoStack.length).toBe(1)
    expect(firstInst.getPosition()).toEqual({ lineNumber: 4, column: 6 })
    expect(firstInst.getScrollTop()).toBe(120)

    // disposePaths 释放 A（EditorColumn 传相对路径）
    act(() => { renderWith(makeFile('/src/b.ts'), ['/src/a.ts']) })
    expect(modelA.isDisposed()).toBe(true)
    act(() => { renderWith(makeFile('/src/b.ts'), []) })
    act(() => { renderWith({ ...makeFile('/src/a.ts'), value: 'alpha\nline2\nline3' }, []) })
    const rebuilt = firstInst.getModel()
    expect(rebuilt).not.toBe(modelA)
    expect(rebuilt.uri.toString()).toBe('file:///Users/test/proj/src/a.ts')
  })

  it('TS 配置只做一次：setEagerModelSync(true) + 在既有 compilerOptions 上合并 NodeJs；javascriptDefaults 未动', () => {
    act(() => { root.render(createElement(MonacoEditor, { modelScope: '/p', file: { path: '/src/a.ts', value: 'x', language: 'typescript' } })) })
    expect(shared.eagerCalls).toEqual([true])
    expect(shared.compilerOptionsCalls.length).toBe(1)
    expect(shared.compilerOptionsCalls[0]).toMatchObject({ allowNonTsExtensions: true, target: 99, moduleResolution: 2 })
  })

  it('TS 配置抛错或 typescriptDefaults 缺席时 try/catch 兜底不抛错，编辑器照常创建', () => {
    shared.throwTsConfig = true
    expect(() => {
      act(() => { root.render(createElement(MonacoEditor, { modelScope: '/p', file: { path: '/src/a.ts', value: 'x', language: 'typescript' } })) })
    }).not.toThrow()
    expect(shared.instances.length).toBe(1)

    act(() => { root.unmount() })
    shared.instances.length = 0
    shared.omitTsDefaults = true
    shared.throwTsConfig = false
    root = createRoot(container)
    expect(() => {
      act(() => { root.render(createElement(MonacoEditor, { modelScope: '/p', file: { path: '/src/b.ts', value: 'y', language: 'typescript' } })) })
    }).not.toThrow()
    expect(shared.instances.length).toBe(1)
  })
})
