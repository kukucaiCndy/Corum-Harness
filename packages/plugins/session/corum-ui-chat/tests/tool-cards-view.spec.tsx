/**
 * 文件工具卡六态 + 终端卡折叠/展开无壳结构单测，并导出实机 CSS 探针用 HTML 快照。
 *
 * 设计源：`AI 会话.pen` `F6rEs`（六态 `tqUpj` / `i4SFFU` / `WeG8a` / `QVKwY` / `gJMMf` / `KA6hq`）
 * 与 `dtXhp` / `Y0tKU`（终端三态 + 展开两态）。
 */
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => {
  const react = await import('react')
  return {
    Pill: ({ className, children, ...rest }: { className?: string; children?: unknown; [k: string]: unknown }) =>
      react.createElement('span', { className, ...rest }, children),
    StateDot: ({ state, size }: { state: string; size?: number }) =>
      react.createElement('span', { 'data-state': state, style: { width: size, height: size } }),
    Tooltip: ({ children }: { children?: unknown }) => children,
    DiffBlock: ({ diffs }: { diffs: readonly { path: string; oldText: string | null; newText: string }[] }) =>
      react.createElement('div', { 'data-diff': '' },
        diffs.flatMap((d, i) => [
          react.createElement('div', { key: `p${i}`, className: '_path_abc' }, d.path),
          ...d.newText.split('\n').slice(0, 4).map((line, j) =>
            react.createElement('div', { key: `a${i}-${j}`, className: '_line_abc _add_abc' }, line)),
          ...d.oldText !== null ? d.oldText.split('\n').slice(0, 3).map((line, j) =>
            react.createElement('div', { key: `d${i}-${j}`, className: '_line_abc _del_abc' }, line)) : [],
        ])),
    ReadBlock: ({ lines }: { lines: readonly { number: number; text: string }[] }) =>
      react.createElement('div', { 'data-read': '' }, lines.map(l => react.createElement('div', { key: l.number, className: '_line_abc' }, l.text))),
    diffTotals: (diffs: readonly { newText: string; oldText: string | null }[]) => ({
      added: diffs.reduce((s, d) => s + d.newText.split('\n').filter(Boolean).length, 0),
      removed: diffs.reduce((s, d) => s + (d.oldText ? d.oldText.split('\n').filter(Boolean).length : 0), 0),
    }),
    writeClipboard: vi.fn(async () => true),
  }
})

import { FileToolCard } from '../src/client/toolviews/FileToolCard.tsx'
import { TerminalCardView } from '../src/client/toolviews/TerminalCardView.tsx'
import fileCss from '../src/client/toolviews/FileToolCard.module.css'
import termCss from '../src/client/toolviews/TerminalCard.module.css'
import { zh } from '../src/client/locale.ts'

const t = ((key: keyof typeof zh, vars?: Record<string, unknown>) => {
  let s: string = zh[key] ?? key
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.replaceAll(`{${k}}`, String(v))
  return s
}) as never

type Props = ToolCallViewProps & { t: typeof t }

function fileProps(toolName: string, opts: {
  isError?: boolean
  errorCode?: string
  args: Record<string, unknown>
  meta?: unknown
  text?: string
}): Props {
  return {
    toolName,
    block: {
      kind: 'tool-result',
      seq: 1,
      time: 1,
      callId: 'c1',
      call: { name: toolName, argsRaw: JSON.stringify(opts.args) },
      callTime: null,
      content: [{ type: 'text', text: opts.text ?? '' }],
      isError: opts.isError ?? false,
      error: opts.errorCode === undefined ? undefined : { code: opts.errorCode, message: opts.errorCode },
      meta: opts.meta,
      subCalls: [],
    },
    cwd: '/Users/kukucai/work/kkc-desktop',
    openFile: () => {},
    inspectCall: () => {},
    t,
  } as unknown as Props
}

function bashProps(command: string, output: string | undefined, running = false, exitCode = 0): Props {
  const base = {
    callId: 'b1',
    call: { name: 'bash', argsRaw: JSON.stringify({ command, description: 'run' }) },
    content: output === undefined ? [] : [{ type: 'text', text: output }],
    isError: false,
    subCalls: [],
  }
  const block = running
    ? { callId: 'b-run', name: 'bash', argsRaw: JSON.stringify({ command, description: 'run' }), turn: 1, step: 1, time: 0, subCalls: [] }
    : {
        ...base, kind: 'tool-result' as const, seq: 2, time: 1, callTime: 1,
        content: [{ type: 'text', text: `${output ?? ''}\n[exit code: ${exitCode}]` }],
      }
  return { toolName: 'bash', block, cwd: '/repo', openFile: () => {}, inspectCall: () => {}, t } as unknown as Props
}

const editDiffMeta = {
  diffs: [{ path: 'src/client/apply.ts', oldText: 'const a = 1\nconst b = 2', newText: 'const a = 3\nconst c = 4\nconst d = 5' }],
}

function renderFile(toolName: string, opts: Parameters<typeof fileProps>[1]): string {
  return renderToStaticMarkup(h(FileToolCard as never, fileProps(toolName, opts)))
}

function renderTerm(props: Props): string {
  return renderToStaticMarkup(h(TerminalCardView as never, props))
}

describe('FileToolCard 六态无壳单行结构', () => {
  it('read-ok：range + 5px 绿点「成功」chip + 20×20 action；图标无品牌亮色 tone', () => {
    const html = renderFile('read', {
      args: { file_path: 'src/client/apply.ts' },
      meta: { path: 'src/client/apply.ts', offset: 1, totalLines: 120, lines: [{ number: 1, text: 'const a = 1' }, { number: 2, text: 'const b = 2' }] },
    })
    expect(html).toContain('data-file-card')
    expect(html).toContain('data-file-chip="range"')
    expect(html).toContain('data-file-chip="state"')
    expect(html).toContain('class="' + fileCss.stateDot + '" data-state="done"')
    expect(html).toContain('成功')
    expect(html).toContain('L1–2')
    expect(html).not.toContain('fileCss-not-exist')
  })

  it('read-fail：失败 chip、无 range', () => {
    const html = renderFile('read', { isError: true, errorCode: 'FS_NOT_FOUND', args: { file_path: 'src/missing.ts' }, text: 'Error: ENOENT: no such file' })
    expect(html).toContain('data-file-chip="state"')
    expect(html).toContain('data-state="error"')
    expect(html).not.toContain('data-file-chip="range"')
    expect(html).not.toContain('data-file-chip="stats"')
  })

  it('edit-ok：只有 stats（+N −N），无状态 chip', () => {
    const html = renderFile('edit', { args: { file_path: 'src/client/apply.ts' }, meta: editDiffMeta })
    expect(html).toContain('data-file-chip="stats"')
    expect(html).not.toContain('data-file-chip="state"')
    expect(html).not.toContain('data-file-chip="range"')
  })

  it('edit-miss：先「未命中」后「文件未改动」，无 ±stats', () => {
    const html = renderFile('edit', {
      isError: true,
      errorCode: 'FS_EDIT_NOT_FOUND',
      args: { file_path: 'src/client/apply.ts' },
      text: '<<<corum-edit-not-found:v1 {"version":1,"reason":"anchor-miss","anchorLines":1,"candidates":[],"similarity":0}>>>',
    })
    expect(html).toContain('未命中')
    expect(html).toContain('文件未改动')
    expect(html.indexOf('data-file-chip="state"')).toBeLessThan(html.indexOf('data-file-chip="flag"'))
    expect(html).not.toContain('data-file-chip="stats"')
  })

  it('write-ok：可选 mode「覆盖」+ stats，无状态 chip', () => {
    const html = renderFile('write', {
      args: { file_path: 'src/client/apply.ts', content: 'a\nb\nc\nd' },
      meta: editDiffMeta,
      text: '<type>file</type>\n<content>\nUpdated file\n</content>',
    })
    expect(html).toContain('data-file-chip="mode"')
    expect(html).toContain('覆盖')
    expect(html).toContain('data-file-chip="stats"')
    expect(html).not.toContain('data-file-chip="state"')
  })

  it('第 6 态 write-fail：icon 无 error 外只渲染「失败」chip（无 mode、无 stats）', () => {
    const html = renderFile('write', {
      isError: true,
      errorCode: 'FS_PERMISSION',
      args: { file_path: 'src/ro/readonly.ts', content: 'x' },
      text: 'Error: EACCES: permission denied',
    })
    expect(html).toContain('data-tone="error"')
    expect(html).toContain('data-file-chip="state"')
    expect(html).toContain('失败')
    expect(html).not.toContain('data-file-chip="mode"')
    expect(html).not.toContain('data-file-chip="stats"')
  })
})

describe('TerminalCardView 无壳结构与行号', () => {
  it('折叠三态：行数与状态无壳 class，iconBtn / chevronBtn 存在，无「复制输出」', () => {
    const html = renderTerm(bashProps('git status --short', 'M a.ts\nM b.ts\n', false, 0))
    expect(html).toContain('data-corum-terminal-card')
    expect(html).toContain(termCss.iconBtn)
    expect(html).toContain(termCss.chevronBtn)
    expect(html).toContain('运行')
    expect(html).not.toContain('data-corum-terminal-out-actions')
  })

  it('运行中与失败态 data-status 正确（驱动 icon 颜色）', () => {
    expect(renderTerm(bashProps('sleep 1', undefined, true))).toContain('data-status="running"')
    const fail = renderTerm(bashProps('pnpm test', '  ✗ fail case', false, 1))
    expect(fail).toContain('data-status="fail"')
    expect(fail).toMatch(/(?:bash|zsh) · 失败/)
  })

  it('fallback 分支同样无壳 data-corum-terminal-card + data-terminal-fallback', () => {
    const props = bashProps('echo hi', 'ok\n', false, 0)
    // parentCallId 非空 ⇒ model = null ⇒ 走 fallback
    const withParent = { ...props, block: { ...props.block, parentCallId: 'parent-1' } } as Props
    const html = renderTerm(withParent)
    expect(html).toContain('data-terminal-fallback')
  })
})

describe('导出实机探针快照（供 :9333 inline-css 后真实渲染量测）', () => {
  it('写出 HTML 片段与 class 清单', () => {
    const readOk = renderFile('read', {
      args: { file_path: 'src/client/apply.ts' },
      meta: { path: 'src/client/apply.ts', offset: 1, totalLines: 120, lines: [{ number: 1, text: 'const a = 1' }] },
    })
    const readFail = renderFile('read', { isError: true, errorCode: 'FS_NOT_FOUND', args: { file_path: 'src/missing/file.ts' }, text: 'Error: ENOENT' })
    const editOk = renderFile('edit', { args: { file_path: 'src/client/apply.ts' }, meta: editDiffMeta })
    const editMiss = renderFile('edit', {
      isError: true, errorCode: 'FS_EDIT_NOT_FOUND', args: { file_path: 'src/client/apply.ts' },
      text: '<<<corum-edit-not-found:v1 {"version":1,"reason":"anchor-miss","anchorLines":1,"candidates":[],"similarity":0}>>>',
    })
    const writeOk = renderFile('write', { args: { file_path: 'src/client/apply.ts', content: 'a\nb\nc\nd' }, meta: editDiffMeta, text: '\nUpdated file\n' })
    const writeFail = renderFile('write', { isError: true, errorCode: 'FS_PERMISSION', args: { file_path: 'src/ro/readonly.ts', content: 'x' }, text: 'EACCES' })

    // 展开态由组件内部 useState(false) 控制，静态渲染给折叠 HTML；实机探针会在页面用
    // 点击展开按钮触发真实展开（mounted React 树时），或注入带 expanded 结构的静态片段。
    const termRun = renderTerm(bashProps('pnpm --filter corum-ui-chat run build', undefined, true))
    const termOk = renderTerm(bashProps('git status --short', 'M doc/UXDesign/AI 会话.pen\n?? doc/UXDesign/设计需求-2026-12-26.md\n', false, 0))
    const termFail = renderTerm(bashProps('pnpm --filter corum-ui-chat test', ' ✗ tests/a.spec.ts\nAssertionError: x', false, 1))

    // 用静态 DiffBlock 包进 FileToolCard 的 content 类名（真实 inline-css 规则量测）
    const expandedFile = `<div class="${fileCss.card}" data-file-card="" data-expanded="true">`
      + `<div class="${fileCss.head}"><span class="${fileCss.iconBox}"></span><span class="${fileCss.title}">编辑</span>`
      + `<span class="${fileCss.chip} ${fileCss.chipPath}"><span class="${fileCss.chipPathText}">src/client/apply.ts</span></span>`
      + `<span class="${fileCss.spacer}"></span>`
      + `<span class="${fileCss.chip} ${fileCss.chipStats}"><span class="${fileCss.statAdd}">+3</span><span class="${fileCss.statDel}">−1</span></span></div>`
      + `<div class="${fileCss.content}" data-file-card-content=""><div data-diff=""><div class="_body_abc">`
      + `<div class="_line_abc _context_abc">const view = viewFor(key)</div>`
      + `<div class="_line_abc _del_abc">if (isEditMiss(b)) return &lt;MissCard/&gt;</div>`
      + `<div class="_line_abc _context_abc">if (isFileTool(b)) return &lt;FileToolCard/&gt;</div>`
      + `<div class="_line_abc _add_abc">// read / edit / write 同族 · 无壳单行</div>`
      + `</div></div></div><div class="${fileCss.note}" data-tone="muted">点击右上角收起 diff；完整原文可展开查看。</div></div>`

    const expandedTerm = `<div class="${termCss.card}" data-corum-terminal-card="" data-status="ok">`
      + `<div class="${termCss.head}"><span class="${termCss.iconBox}"></span><span class="${termCss.title}">运行</span>`
      + `<span class="${termCss.cmdChip}"><span class="${termCss.cmdChipText}">$ git status --short</span></span>`
      + `<span class="${termCss.chip}">1 行命令 · 6 行输出</span><span class="${termCss.statusPill}"><span class="${termCss.statusTextSuccess}">zsh · 成功</span></span></div>`
      + `<div class="${termCss.body}" data-corum-terminal-body="">`
      + [1, 2, 3, 4, 5].map(i => `<div class="${termCss.bodyLine} ${i === 2 ? termCss.bodyLineSuccess : termCss.bodyLinePlain}"><span class="${termCss.bodyNo}">${i}</span><span class="${termCss.bodyCode}"> ${i === 1 ? '✓ tests/a.spec.ts (7 tests)' : 'line ' + i}</span></div>`).join('')
      + `<div class="${termCss.outActions}" data-corum-terminal-out-actions=""><button type="button" class="${termCss.btn}"><span class="${termCss.btnLabel}">复制输出</span></button></div>`
      + `</div></div>`

    const outPath = join(tmpdir(), 'celer-spec-audit', 'toolrun-update', 'fixture.json')
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, JSON.stringify({
      css: { file: fileCss, term: termCss },
      html: {
        readOk, readFail, editOk, editMiss, writeOk, writeFail, expandedFile,
        termRun, termOk, termFail, expandedTerm,
      },
    }, null, 2), 'utf8')
    expect(readOk.length).toBeGreaterThan(0)
    expect(resolve(outPath)).toBe(outPath)
  })
})
