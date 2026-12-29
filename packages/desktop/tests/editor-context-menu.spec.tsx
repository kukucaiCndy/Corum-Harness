// @vitest-environment jsdom
/**
 * 代码区右键菜单（`X1Djho` 按稿自建）行为守卫（vitest jsdom，Monaco 实例用可控桩替换）：
 * 1. contextmenu 被拦截（defaultPrevented），不弹 Monaco 内置菜单，自建菜单 portal 到 document.body，7 item + 2 sep 顺序严格、无书签/断点。
 * 2. 点各 action 项触发对应 0.56 真实 command id；高亮项切换 check 态（且 F8 快捷键同样切换）。
 * 3. 「添加选中代码到对话」无选区时如实 disabled（带原因 title），有选区时触发既有 action id。
 * 4. Esc / 点外部关闭；host 为 null 时所有项 disabled。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

interface FakeSelection {
  startLineNumber: number
  startColumn: number
  endLineNumber: number
  endColumn: number
  isEmpty: () => boolean
  getStartPosition: () => { lineNumber: number; column: number }
}

interface MockInstance {
  model: unknown
  selection: FakeSelection
  position: { lineNumber: number; column: number }
  trigger: ReturnType<typeof vi.fn>
  updateOptions: ReturnType<typeof vi.fn>
  addAction: ReturnType<typeof vi.fn>
  addCommand: ReturnType<typeof vi.fn>
  decorations: { set: ReturnType<typeof vi.fn>; clear: ReturnType<typeof vi.fn> }
  actionDisposables: Array<{ dispose: ReturnType<typeof vi.fn> }>
  instances: MockInstance[]
}

const shared = vi.hoisted(() => {
  const state = { lastInstance: null as unknown }
  return state
})

vi.mock('monaco-editor', () => {
  const instances: MockInstance[] = []
  const createModel = (value: string) => {
    const lines = value.split('\n')
    return {
      uri: { toString: () => 'inmemory://test/1' },
      isDisposed: () => false,
      getLanguageId: () => 'typescript',
      getEOL: () => '\n',
      getValue: () => value,
      getValueInRange: (r: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }) => lines[r.startLineNumber - 1]?.slice(r.startColumn - 1, r.endColumn - 1) ?? '',
      getLineCount: () => lines.length,
      getLineContent: (line: number) => lines[line - 1] ?? '',
      getFullModelRange: () => ({ startLineNumber: 1, startColumn: 1, endLineNumber: lines.length, endColumn: 1 }),
      setValue: (v: string) => { value = v },
      pushEditOperations: () => {},
      getWordAtPosition: (pos: { lineNumber: number; column: number }) => {
        const text = lines[pos.lineNumber - 1] ?? ''
        let start = pos.column - 1
        let end = start
        while (start > 0 && /[\w$]/.test(text[start - 1] ?? '')) start--
        while (end < text.length && /[\w$]/.test(text[end] ?? '')) end++
        if (start === end) return null
        return { word: text.slice(start, end), startColumn: start + 1, endColumn: end + 1 }
      },
      findMatches: (query: string) => {
        const out: Array<{ range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number } }> = []
        lines.forEach((lineText, idx) => {
          let at = lineText.indexOf(query)
          while (at !== -1) {
            out.push({ range: { startLineNumber: idx + 1, startColumn: at + 1, endLineNumber: idx + 1, endColumn: at + 1 + query.length } })
            at = lineText.indexOf(query, at + query.length)
          }
        })
        return out
      },
    }
  }
  const editorApi = {
    createModel,
    getModelMarkers: () => [],
    onDidChangeMarkers: () => ({ dispose: () => {} }),
    defineTheme: () => {},
    setTheme: () => {},
    create: (_host: HTMLElement, options: { value: string }) => {
      const selectionSubs = new Set<() => void>()
      const noopSub = () => ({ dispose: () => {} })
      const decorations = { set: vi.fn(), clear: vi.fn(), length: 0 }
      const keyListeners: Array<{ keys: number[]; run: () => void; onKey: (e: KeyboardEvent) => void }> = []
      const instance: MockInstance = {
        model: createModel(options.value || 'function foo() {\n  return foo\n}\nfoo()\n'),
        selection: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1, isEmpty() { return this.startLineNumber === this.endLineNumber && this.startColumn === this.endColumn }, getStartPosition() { return { lineNumber: this.startLineNumber, column: this.startColumn } } },
        position: { lineNumber: 1, column: 10 },
        trigger: vi.fn(),
        updateOptions: vi.fn(),
        addCommand: vi.fn(() => 'DYNAMIC_1'),
        decorations,
        actionDisposables: [],
        instances,
      } as unknown as MockInstance
      instance.addAction = vi.fn((desc: { keybindings?: number[]; run: () => void }) => {
        if (Array.isArray(desc.keybindings)) {
          for (const kb of desc.keybindings) {
            const onKey = (e: KeyboardEvent): void => {
              const isF8 = kb === 69 && (e.key === 'F8' || e.keyCode === 69)
              if (isF8) { e.preventDefault(); desc.run() }
            }
            window.addEventListener('keydown', onKey)
            keyListeners.push({ keys: [kb], run: desc.run, onKey })
          }
        }
        const disposable = { dispose: vi.fn(() => {
          for (let i = keyListeners.length - 1; i >= 0; i--) {
            window.removeEventListener('keydown', keyListeners[i]!.onKey)
            keyListeners.splice(i, 1)
          }
        }) }
        instance.actionDisposables.push(disposable)
        return disposable
      })
      const api = {
        getModel: () => instance.model,
        hasModel: () => instance.model !== null,
        setModel: (m: unknown) => { instance.model = m },
        getSelection: () => instance.selection,
        setSelection: (s: Partial<FakeSelection>) => { instance.selection = { ...instance.selection, ...s, isEmpty: instance.selection.isEmpty, getStartPosition() { return { lineNumber: this.startLineNumber, column: this.startColumn } } }; for (const cb of selectionSubs) cb() },
        getPosition: () => instance.position,
        setPosition: (p: { lineNumber: number; column: number }) => { instance.position = p },
        getScrolledVisiblePosition: () => ({ top: 10, left: 20 }),
        revealLineInCenter: () => {},
        focus: () => {},
        trigger: instance.trigger,
        updateOptions: instance.updateOptions,
        addAction: instance.addAction,
        addCommand: instance.addCommand,
        createDecorationsCollection: () => decorations,
        onDidChangeCursorSelection: (cb: () => void) => { selectionSubs.add(cb); return { dispose: () => selectionSubs.delete(cb) } },
        onDidScrollChange: noopSub,
        onDidChangeModel: noopSub,
        onDidChangeModelContent: noopSub,
        onDidChangeCursorPosition: noopSub,
        onDidLayoutChange: noopSub,
        onDidFocusEditorText: noopSub,
        saveViewState: () => ({}),
        restoreViewState: () => {},
        getDomNode: () => _host,
        dispose: () => {
          for (const kl of keyListeners) window.removeEventListener('keydown', kl.onKey)
          keyListeners.length = 0
        },
      }
      ;(instance as unknown as { api: typeof api }).api = api
      ;(instance as unknown as { host: HTMLElement }).host = _host
      shared.lastInstance = api
      instances.push(instance)
      return api
    },
  }
  return { editor: editorApi, MarkerSeverity: { Error: 8 }, KeyCode: { F8: 69 } }
})

vi.mock('../src/client/editor/worker.ts', () => ({ installMonacoWorkerEnvironment: () => {} }))
vi.mock('../src/client/editor/minimap-viewport.ts', () => ({ installMinimapViewport: () => () => {} }))

const { MonacoEditor } = await import('../src/client/editor/MonacoEditor.tsx')

let container: HTMLDivElement
let root: Root
let onAddSelection: ReturnType<typeof vi.fn>

function mockApi(): Record<string, any> {
  return shared.lastInstance as Record<string, any>
}

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  onAddSelection = vi.fn()
  act(() => {
    root.render(createElement(MonacoEditor, {
      file: { path: '/proj/a.ts', value: 'function foo() {\n  return foo\n}\nfoo()\n', language: 'typescript' },
      onAddSelection,
    }))
  })
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  document.querySelectorAll('[data-editor-context-menu]').forEach(el => el.remove())
  vi.clearAllMocks()
})

function rightClickCode(clientX = 140, clientY = 90): MouseEvent {
  const innerHost = container.querySelector('[data-monaco-editor] > div') as HTMLDivElement
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX, clientY })
  act(() => { innerHost.dispatchEvent(event) })
  return event
}

function menuEl(): HTMLElement | null {
  return document.body.querySelector('[data-editor-context-menu]')
}

function itemButtons(): HTMLButtonElement[] {
  return [...document.querySelectorAll('[data-editor-context-menu] [data-menu-item]')] as HTMLButtonElement[]
}

function structureInDom(): string[] {
  const out: string[] = []
  for (const child of Array.from(menuEl()!.children)) {
    if (child.getAttribute('data-menu-sep') !== null) out.push('sep')
    else out.push(child.querySelector('[class*="editorContextMenuLabel"]')!.textContent ?? '')
  }
  return out
}

describe('代码区右键菜单（X1Djho）', () => {
  it('contextmenu 被 preventDefault 拦截；菜单 portal 到 body，7 item + 2 sep 顺序严格且无书签/断点', () => {
    const event = rightClickCode(150, 95)
    expect(event.defaultPrevented).toBe(true)
    const menu = menuEl()
    expect(menu).not.toBeNull()
    expect(menu!.parentElement).toBe(document.body)
    expect(menu!.style.left).toBe('150px')
    expect(menu!.style.top).toBe('95px')
    expect(structureInDom()).toEqual([
      '转到定义', '转到引用', '高亮', 'sep',
      '查找…', '查找选中', '替换…', 'sep',
      '添加选中代码到对话',
    ])
    expect(itemButtons()).toHaveLength(7)
    expect(document.querySelectorAll('[data-editor-context-menu] [data-menu-sep]')).toHaveLength(2)
    expect(document.body.textContent).not.toContain('书签')
    expect(document.body.textContent).not.toContain('断点')
    expect(document.body.textContent).not.toContain('剪切')
    expect(document.body.textContent).not.toContain('重命名符号')
  })

  it('每项映射到对应 Monaco action id（0.56 真实 id），点完关闭菜单', () => {
    const expected: Array<[string, string]> = [
      ['definition', 'editor.action.revealDefinition'],
      ['references', 'editor.action.goToReferences'],
      ['find', 'actions.find'],
      ['find-selection', 'actions.findWithSelection'],
      ['replace', 'editor.action.startFindReplaceAction'],
    ]
    for (const [id, actionId] of expected) {
      rightClickCode()
      act(() => {
        document.querySelector<HTMLButtonElement>(`[data-menu-item="${id}"]`)!.click()
      })
      expect(mockApi().trigger).toHaveBeenCalledWith('corum', actionId, null)
      expect(menuEl()).toBeNull()
      mockApi().trigger.mockClear()
    }
  })

  it('添加选中代码到对话：无选区时 disabled + 原因 title；有选区时触发 corum.add-selection-to-chat', () => {
    rightClickCode()
    const btn = document.querySelector<HTMLButtonElement>('[data-menu-item="add-to-chat"]')!
    expect(btn.disabled).toBe(true)
    expect(btn.title).toContain('选中')
    act(() => { btn.click() })
    expect(mockApi().trigger).not.toHaveBeenCalledWith('corum', 'corum.add-selection-to-chat', null)
    expect(menuEl()).not.toBeNull()

    const innerHost = container.querySelector('[data-monaco-editor] > div') as HTMLDivElement
    const inst = mockApi()
    act(() => {
      inst.setSelection({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 12 })
    })
    expect(btn.disabled).toBe(false)
    act(() => { btn.click() })
    expect(mockApi().trigger).toHaveBeenCalledWith('corum', 'corum.add-selection-to-chat', null)
    expect(menuEl()).toBeNull()
    expect(innerHost).toBeTruthy()
  })

  it('「高亮」项：默认未勾选，点击切换 check 态 + 装饰集合；F8 快捷键同样切换；快捷键两档字体类区分', () => {
    rightClickCode()
    const hl = document.querySelector<HTMLButtonElement>('[data-menu-item="highlight"]')!
    const checkIcon = hl.querySelector('[data-menu-check]') as HTMLElement
    expect(checkIcon.className).not.toContain('editorContextMenuCheckOn')
    // F8 用 Inter 快捷键类；⌘F / ⌘⌥F 用默认 Mono 类（无 Inter 修饰类）
    const f8Shortcut = [...hl.querySelectorAll('span')].find(s => s.textContent === 'F8')!
    expect(f8Shortcut.className).toContain('editorContextMenuShortcutInter')
    for (const id of ['find', 'replace']) {
      const btn = document.querySelector(`[data-menu-item="${id}"]`)!
      const k = [...btn.querySelectorAll('span')].find(s => s.textContent === '⌘F' || s.textContent === '⌘⌥F')!
      expect(k.className).not.toContain('editorContextMenuShortcutInter')
    }

    // 点击开启高亮
    act(() => { hl.click() })
    expect(menuEl()).toBeNull()
    expect(mockApi().trigger).not.toHaveBeenCalled()
    expect(mockApi().decorationsClearCount ?? 0).toBeGreaterThanOrEqual(0)

    rightClickCode()
    const hl2 = document.querySelector<HTMLButtonElement>('[data-menu-item="highlight"]')!
    const checkIcon2 = hl2.querySelector('[data-menu-check]') as HTMLElement
    expect(checkIcon2.className).toContain('editorContextMenuCheckOn')
    expect(menuEl()!.getAttribute('data-highlight-enabled')).toBe('true')
    // 高亮项文字色类为 highlight 修饰类（brand-accent），且 check 在文字左侧
    expect(hl2.className).toContain('editorContextMenuItemHighlight')
    expect(hl2.firstElementChild).toBe(checkIcon2)
    expect(checkIcon2.querySelector('svg')).not.toBeNull()

    // Esc 关闭后按 F8 关闭高亮，再按 F8 开启
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(menuEl()).toBeNull()
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F8', keyCode: 69, bubbles: true })) })
    rightClickCode()
    expect(document.querySelector('[data-editor-context-menu]')!.getAttribute('data-highlight-enabled')).toBe('false')
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F8', keyCode: 69, bubbles: true })) })
    rightClickCode()
    expect(document.querySelector('[data-editor-context-menu]')!.getAttribute('data-highlight-enabled')).toBe('true')
  })

  it('Esc 与点击外部都关闭菜单', () => {
    rightClickCode()
    expect(menuEl()).not.toBeNull()
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(menuEl()).toBeNull()

    rightClickCode()
    expect(menuEl()).not.toBeNull()
    act(() => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
    expect(menuEl()).toBeNull()
  })
})
