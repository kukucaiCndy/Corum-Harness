import { describe, expect, it } from 'vitest'
import { mergeReadToolRuns, type ToolMergeEntry } from '../src/client/chat/tool-run-merge.ts'
import { foldPartOfTool } from '../src/client/chat/standard-fold.ts'
import type { FoldPart } from '../src/client/chat/standard-fold.ts'
import { basenameOf } from '@corum/corum-ui-base/client'

/** 测试夹具：用工具名构造条目（part 走真实 `foldPartOfTool`，与线上归类同口径）。 */
function entry(
  key: string,
  toolName: string,
  opts: { failed?: boolean; fileName?: string | undefined } = {},
): ToolMergeEntry {
  const part: FoldPart = toolName === ''
    ? 'message'
    : foldPartOfTool(toolName, toolName.startsWith('subagent'))
  return {
    key,
    part: toolName === '' ? undefined : part,
    isTool: toolName !== '',
    failed: opts.failed ?? false,
    fileName: 'fileName' in opts ? opts.fileName : `${key}.ts`,
  }
}

describe('mergeReadToolRuns — 连续 read 同类合并（KbNB5 / l7IC8）', () => {
  it('1. 2 个连续 read（都成功）合成 1 个合并组，count=2，key 稳定取首成员', () => {
    const entries = new Map([
      ['r1', entry('r1', 'read', { fileName: 'INDEX.md' })],
      ['r2', entry('r2', 'grep', { fileName: 'Header.tsx' })],
    ])
    const groups = mergeReadToolRuns(['r1', 'r2'], k => entries.get(k))
    expect(groups).toHaveLength(1)
    expect(groups[0]).toEqual({
      key: 'tool-merge:r1',
      anchorIndex: 0,
      memberKeys: ['r1', 'r2'],
      count: 2,
      fileNames: ['INDEX.md', 'Header.tsx'],
    })
  })

  it('2. 3 个 read 中间夹 1 个 edit → 前后各孤立 read(1) 不合并，整组返回空', () => {
    const entries = new Map([
      ['r1', entry('r1', 'read')],
      ['e1', entry('e1', 'edit')],
      ['r2', entry('r2', 'read')],
      ['r3', entry('r3', 'read')],
    ])
    // r2 + r3 相邻连续仍合并，r1 孤立不合并
    expect(mergeReadToolRuns(['r1', 'e1', 'r2', 'r3'], k => entries.get(k))).toEqual([
      expect.objectContaining({ key: 'tool-merge:r2', anchorIndex: 2, memberKeys: ['r2', 'r3'], count: 2 }),
    ])
    // r1 / e1 / r2 各 1 个 read 被 edit 与别的类型断开 ⇒ 全部不合并
    const singles = new Map([
      ['r1', entry('r1', 'read')],
      ['e1', entry('e1', 'edit')],
      ['r2', entry('r2', 'read')],
    ])
    expect(mergeReadToolRuns(['r1', 'e1', 'r2'], k => singles.get(k))).toEqual([])
  })

  it('3. 2 个连续 read 但其中 1 个 isError（failed=true）→ 不合并（R1 失败永不折叠）', () => {
    const entries = new Map([
      ['r1', entry('r1', 'read')],
      ['r2', entry('r2', 'read', { failed: true })],
      ['r3', entry('r3', 'read')],
    ])
    // 中间可见失败 read 打断连续，两侧各 1 个孤立 read 也不合并
    expect(mergeReadToolRuns(['r1', 'r2', 'r3'], k => entries.get(k))).toEqual([])
  })

  it('4. 2 个连续 read 中间夹 1 个被折叠隐藏的透明节点 → 仍合并，透明节点不进被合并集合', () => {
    const entries = new Map<string, ToolMergeEntry>([
      ['r1', entry('r1', 'read', { fileName: 'A.md' })],
      ['r2', entry('r2', 'read', { fileName: 'B.md' })],
    ])
    const transparent = new Set(['think-hidden'])
    expect(mergeReadToolRuns(
      ['r1', 'think-hidden', 'r2'],
      k => entries.get(k),
      k => transparent.has(k),
    )).toEqual([
      {
        key: 'tool-merge:r1',
        anchorIndex: 0,
        memberKeys: ['r1', 'r2'],
        count: 2,
        fileNames: ['A.md', 'B.md'],
      },
    ])
  })

  it('5. 文件名解析失败 → 该条不进副文案列表；整组都解析不出 ⇒ fileNames 为空（副文案整体省略）', () => {
    const partial = new Map([
      ['r1', entry('r1', 'read', { fileName: undefined })],
      ['r2', entry('r2', 'glob', { fileName: 'AGENTS.md' })],
    ])
    expect(mergeReadToolRuns(['r1', 'r2'], k => partial.get(k))[0]).toMatchObject({
      count: 2,
      fileNames: ['AGENTS.md'],
    })

    const none = new Map([
      ['r1', entry('r1', 'read', { fileName: undefined })],
      ['r2', entry('r2', 'read', { fileName: undefined })],
    ])
    expect(mergeReadToolRuns(['r1', 'r2'], k => none.get(k))[0]).toMatchObject({
      count: 2,
      fileNames: [],
    })
  })

  it('6. 非 read 类（edit / bash / subagent）→ 不合并，即使彼此相邻连续', () => {
    const entries = new Map([
      ['e1', entry('e1', 'edit')],
      ['e2', entry('e2', 'write')],
      ['b1', entry('b1', 'bash')],
      ['b2', entry('b2', 'shell')],
      ['s1', entry('s1', 'subagent')],
      ['s2', entry('s2', 'subagent_spawn')],
    ])
    expect(mergeReadToolRuns(['e1', 'e2', 'b1', 'b2', 's1', 's2'], k => entries.get(k))).toEqual([])
  })

  it('补充：不同 FoldPart 混合 read + list_files（同属 read）跨工具名仍合并，但 read 与 edit 不混并', () => {
    const entries = new Map([
      ['r1', entry('r1', 'read')],
      ['r2', entry('r2', 'list_files')],
      ['r3', entry('r3', 'grep')],
      ['e1', entry('e1', 'edit')],
      ['r4', entry('r4', 'read')],
    ])
    expect(mergeReadToolRuns(['r1', 'r2', 'r3', 'e1', 'r4'], k => entries.get(k))).toEqual([
      expect.objectContaining({ memberKeys: ['r1', 'r2', 'r3'], count: 3 }),
    ])
  })

  it('7. 副文案文件名取纯 basename（ChatView entryOf 同口径）：不同目录同名不去重，cwd 外也不回退完整绝对路径', () => {
    // 回归背景：曾用 shortenPath(filePath, cwd)（cwd = .../packages/desktop），
    // cwd 之外的文件原样返回绝对路径，把副文案 ellipsis 挤爆；设计稿 O1XavJ 为纯 basename。
    const paths = [
      '/Users/kukucai/work/kkc-desktop/package.json',
      '/Users/kukucai/work/kkc-desktop/packages/plugins/session/corum-ui-chat/package.json',
      '/Users/kukucai/work/kkc-desktop/AGENTS.md',
    ]
    const entries = new Map(paths.map((filePath, i) => [
      `r${i + 1}`,
      entry(`r${i + 1}`, 'read', { fileName: basenameOf(filePath) }),
    ]))
    const group = mergeReadToolRuns(['r1', 'r2', 'r3'], k => entries.get(k))[0]
    expect(group?.fileNames).toEqual(['package.json', 'package.json', 'AGENTS.md'])
    // 同名 basename 允许重复（设计稿无去重要求）；Windows 反斜杠路径同样取末段
    expect(basenameOf('C:\\work\\repo\\package.json')).toBe('package.json')
  })
})
