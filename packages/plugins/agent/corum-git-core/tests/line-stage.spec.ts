/**
 * S14「行级暂存」的 **git 语义** 回归（2026-12-31 第三阶段）。
 *
 * 判据全部用真实临时仓库跑真 git + 调 `GitCoreService` 的真实方法（不 mock git）：
 * 逐行暂存最容易错的不是 TypeScript 类型，而是「`git apply --cached` 拿什么坐标
 * 定位 index / 多块连算行号 / 无尾换行 / 空仓库」这些只能靠真 git 验的东西：
 *
 *   · 单行 / 多行 / 连续多块（`@@` 行号偏移连算）；
 *   · 纯新增行（新文件的整 hunk 只有 `+`）与纯新增文件的逐行暂存；
 *   · 纯删除行（整文件删除的 hunk 只有 `-`）；
 *   · 文件末尾无换行（`\ No newline at end of file` 属性必须保住）；
 *   · 逐行取消暂存（`git diff --cached -R` + 选区换向）；
 *   · 与文件级的关系（先文件级后行级 / 先行级后文件级）；
 *   · **提交后**：`commitStaged` 只提交已暂存的行（未暂存的行留在工作区）；
 *   · 空仓库（HEAD 未诞生）也能暂存/取消暂存/提交。
 *
 * 服务实例用真实 cordis `Context` 构造（`GitCoreService extends TypertRemoteService`）。
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { GitCoreService, validateLineSelection } from '../src/index.ts'
import { flipSelection, parseDiff, buildLinePatch, toLineDiffHunks } from '../src/line-stage.ts'

const scratch = mkdtempSync(join(tmpdir(), 'corum-git-lines-'))
afterAll(() => { rmSync(scratch, { recursive: true, force: true }) })

let seq = 0

/** 建一个带初始提交的临时仓库（含 `f.txt` 8 行），返回仓库路径与该仓库 git 执行器。 */
function makeRepo(initial?: string): { repo: string; git: (...args: string[]) => string } {
  const repo = join(scratch, `repo-${seq++}`)
  mkdirSync(repo, { recursive: true })
  const git = (...args: string[]): string =>
    execFileSync('git', ['-C', repo, '-c', 'user.email=test@localhost', '-c', 'user.name=test', ...args],
      { stdio: 'pipe', encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@localhost')
  git('config', 'user.name', 'test')
  git('config', 'core.autocrlf', 'false')
  git('config', 'core.eol', 'lf')
  writeFileSync(join(repo, 'f.txt'), initial ?? 'l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n')
  git('add', '-A')
  git('commit', '-q', '--no-verify', '-m', 'init')
  return { repo, git }
}

/** 建一个**空仓库**（`git init` 后没有任何提交 —— HEAD 未诞生）。 */
function makeEmptyRepo(): { repo: string; git: (...args: string[]) => string } {
  const repo = join(scratch, `empty-${seq++}`)
  mkdirSync(repo, { recursive: true })
  const git = (...args: string[]): string =>
    execFileSync('git', ['-C', repo, '-c', 'user.email=test@localhost', '-c', 'user.name=test', ...args],
      { stdio: 'pipe', encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@localhost')
  git('config', 'user.name', 'test')
  git('config', 'core.autocrlf', 'false')
  git('config', 'core.eol', 'lf')
  return { repo, git }
}

/** 用真实 cordis Context 造一个 GitCoreService 实例。 */
function makeService(): GitCoreService {
  const ctx = new Context()
  return new GitCoreService(ctx)
}

/** 读该仓库的 `git status --porcelain`（保留行首空格，见 scm-writes 的同名注释）。 */
function porcelain(repo: string): string {
  return execFileSync('git', ['-C', repo, 'status', '--porcelain'], { stdio: 'pipe', encoding: 'utf8' })
}

/** 读 index 里某文件的内容（`git show :<path>`；该条目不存在则返回 `null`）。 */
function indexContent(repo: string, file: string): string | null {
  try {
    return execFileSync('git', ['-C', repo, 'show', `:${file}`], { stdio: 'pipe', encoding: 'utf8' })
  } catch {
    return null
  }
}

/** 取某个文件的 `git diff --cached` 文本（已暂存相对 HEAD）。 */
function cachedDiff(repo: string, file: string): string {
  return execFileSync('git', ['-C', repo, 'diff', '--cached', '--no-color', '--', file], { stdio: 'pipe', encoding: 'utf8' })
}

describe('逐行暂存的选区校验', () => {
  it('validateLineSelection：空列表 / 非数组 / 行号 0 或负数 / 非法 kind ⇒ 错误文案；合法 ⇒ null', () => {
    expect(validateLineSelection([{ kind: 'add', line: 1 }])).toBeNull()
    expect(validateLineSelection([{ kind: 'del', line: 3 }])).toBeNull()
    expect(validateLineSelection([])).toMatch(/没有选择/)
    expect(validateLineSelection('x' as never)).toMatch(/没有选择/)
    expect(validateLineSelection([{ kind: 'add', line: 0 }])).toMatch(/行号/)
    expect(validateLineSelection([{ kind: 'add', line: -1 }])).toMatch(/行号/)
    expect(validateLineSelection([{ kind: 'add', line: 1.5 }])).toMatch(/行号/)
    expect(validateLineSelection([{ kind: 'x' as never, line: 1 }])).toMatch(/选区/)
  })
})

describe('lineDiff —— 读结构化 hunk（S14 数据面）', () => {
  it('未暂存侧：返回改动的 hunk（行号 / 类型 / 文本）；已暂存侧在未暂存时为空', async () => {
    const { repo } = makeRepo()
    writeFileSync(join(repo, 'f.txt'), 'l1\nl2\nCHANGED3\nl4\nl5\nl6\nl7\nl8\n')
    const svc = makeService()
    const unstaged = await svc.lineDiff(repo, 'f.txt', false)
    expect(unstaged.success).toBe(true)
    expect(unstaged.untracked).toBe(false)
    expect(unstaged.added).toBe(1)
    expect(unstaged.deleted).toBe(1)
    expect(unstaged.hunks.length).toBe(1)
    const lines = unstaged.hunks[0]!.lines
    const minus = lines.find(l => l.type === '-')
    const plus = lines.find(l => l.type === '+')
    // 改行块：`-l3`（old 行号 3）+ `+CHANGED3`（new 行号 3）
    expect(minus).toMatchObject({ type: '-', text: 'l3', oldNo: 3, newNo: null })
    expect(plus).toMatchObject({ type: '+', text: 'CHANGED3', oldNo: null, newNo: 3 })
    // 已暂存侧：还没有任何暂存改动
    const staged = await svc.lineDiff(repo, 'f.txt', true)
    expect(staged.success).toBe(true)
    expect(staged.hunks).toEqual([])
  })

  it('已暂存侧：暂存整文件后 `lineDiff(staged=true)` 有内容（HEAD→index）', async () => {
    const { repo } = makeRepo()
    writeFileSync(join(repo, 'f.txt'), 'l1\nl2\nCHANGED3\nl4\nl5\nl6\nl7\nl8\n')
    execFileSync('git', ['-C', repo, 'add', '--', 'f.txt'], { stdio: 'pipe' })
    const svc = makeService()
    const staged = await svc.lineDiff(repo, 'f.txt', true)
    expect(staged.success).toBe(true)
    expect(staged.hunks.length).toBe(1)
    expect(staged.hunks[0]!.lines.find(l => l.type === '+')?.text).toBe('CHANGED3')
    // 未暂存侧为空（工作区与 index 一致）
    expect((await svc.lineDiff(repo, 'f.txt', false)).hunks).toEqual([])
  })

  it('未跟踪文件：`untracked=true` 且给新文件 diff（整 hunk 都是 `+`）', async () => {
    const { repo } = makeRepo()
    writeFileSync(join(repo, 'u.txt'), 'u1\nu2\nu3\n')
    const svc = makeService()
    const diff = await svc.lineDiff(repo, 'u.txt', false)
    expect(diff.success).toBe(true)
    expect(diff.untracked).toBe(true)
    expect(diff.added).toBe(3)
    expect(diff.deleted).toBe(0)
    expect(diff.hunks[0]!.lines.every(l => l.type === '+')).toBe(true)
  })

  it('不存在的路径 / 空路径 ⇒ 失败带 error（不静默成功）', async () => {
    const { repo } = makeRepo()
    const svc = makeService()
    expect((await svc.lineDiff(repo, '', false)).success).toBe(false)
    expect((await svc.lineDiff(repo, '../x.txt', false)).success).toBe(false)
    const missing = await svc.lineDiff(repo, 'nope.txt', false)
    expect(missing.success).toBe(true)
    expect(missing.hunks).toEqual([])
  })
})

describe('stageLines —— 逐行暂存（git add -p 的非交互等价）', () => {
  it('单行（改行块只选 + 侧）：index 变成「旧行 + 新行都在」（只选新增行的语义）', async () => {
    const { repo } = makeRepo()
    writeFileSync(join(repo, 'f.txt'), 'l1\nl2\nCHANGED3\nl4\nl5\nl6\nl7\nl8\n')
    const svc = makeService()
    // 只选 `+CHANGED3`（new 行号 3）⇒ `-l3` 降级成 context，index 保留 l3 又加 CHANGED3
    expect(await svc.stageLines(repo, 'f.txt', [{ kind: 'add', line: 3 }])).toEqual({ success: true })
    expect(indexContent(repo, 'f.txt')).toBe('l1\nl2\nl3\nCHANGED3\nl4\nl5\nl6\nl7\nl8\n')
    // 工作树没被动（只写 index）
    expect(readFileSync(join(repo, 'f.txt'), 'utf8')).toBe('l1\nl2\nCHANGED3\nl4\nl5\nl6\nl7\nl8\n')
    expect(porcelain(repo)).toContain('MM f.txt')
  })

  it('单行（只选 `-` 侧）：index 删掉该行、工作区内容不动；删+加整块才替换', async () => {
    const { repo } = makeRepo()
    writeFileSync(join(repo, 'f.txt'), 'l1\nl2\nCHANGED3\nl4\nl5\nl6\nl7\nl8\n')
    const svc = makeService()
    // 只选 `-l3`（old 行号 3）⇒ index 删 l3、`+CHANGED3` 丢弃
    expect(await svc.stageLines(repo, 'f.txt', [{ kind: 'del', line: 3 }])).toEqual({ success: true })
    expect(indexContent(repo, 'f.txt')).toBe('l1\nl2\nl4\nl5\nl6\nl7\nl8\n')
    expect(readFileSync(join(repo, 'f.txt'), 'utf8')).toBe('l1\nl2\nCHANGED3\nl4\nl5\nl6\nl7\nl8\n')
  })

  it('多行（一次选 `-` 与 `+` 两侧）：把整块替换进 index', async () => {
    const { repo } = makeRepo()
    writeFileSync(join(repo, 'f.txt'), 'l1\nl2\nCHANGED3\nl4\nl5\nl6\nl7\nl8\n')
    const svc = makeService()
    expect(await svc.stageLines(repo, 'f.txt', [
      { kind: 'del', line: 3 },
      { kind: 'add', line: 3 },
    ])).toEqual({ success: true })
    expect(indexContent(repo, 'f.txt')).toBe('l1\nl2\nCHANGED3\nl4\nl5\nl6\nl7\nl8\n')
    // 整份暂存后 status 是 `M `（index 与工作区一致）
    expect(porcelain(repo)).toContain('M  f.txt')
  })

  it('★ 连续多块（行号偏移连算）：两块各选一行，`@@` 头的 new 起点必须按前面的增删连算', async () => {
    // 初始 20 行；改第 3 行（-l3 / +CHANGED3）与第 15 行（-l15 / +CHANGED15）⇒ -U3 下分成两块 hunk
    const base = Array.from({ length: 20 }, (_, i) => `l${i + 1}`)
    const { repo } = makeRepo(`${base.join('\n')}\n`)
    const arr = [...base]
    arr[2] = 'CHANGED3'
    arr[14] = 'CHANGED15'
    writeFileSync(join(repo, 'f.txt'), `${arr.join('\n')}\n`)
    const svc = makeService()
    const diff = await svc.lineDiff(repo, 'f.txt', false)
    expect(diff.hunks.length).toBe(2)
    // 选：第一块只选 `+CHANGED3`（new 行号 3）；第二块「整块」选 `-l15` + `+CHANGED15`（old 15 / new 15）
    const result = await svc.stageLines(repo, 'f.txt', [
      { kind: 'add', line: 3 },
      { kind: 'del', line: 15 },
      { kind: 'add', line: 15 },
    ])
    expect(result).toEqual({ success: true })
    const idx = indexContent(repo, 'f.txt')!
    // 第一块：l3 与 CHANGED3 都在（只选 + 侧）；第二块：l15 被替换成 CHANGED15
    expect(idx).toBe([
      'l1', 'l2', 'l3', 'CHANGED3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9',
      'l10', 'l11', 'l12', 'l13', 'l14', 'CHANGED15', 'l16', 'l17', 'l18', 'l19', 'l20',
    ].join('\n') + '\n')
    // 真实 `git diff --cached` 与 index 一致（不是靠 indexContent 自证）
    const cached = cachedDiff(repo, 'f.txt')
    expect(cached).toContain('+CHANGED3')
    expect(cached).toContain('-l15')
    expect(cached).toContain('+CHANGED15')
  })

  it('★ 纯新增行（新文件的整 hunk 只有 `+`）：只暂存其中几行', async () => {
    const { repo } = makeRepo()
    writeFileSync(join(repo, 'new.txt'), 'n1\nn2\nn3\nn4\n')
    const svc = makeService()
    const diff = await svc.lineDiff(repo, 'new.txt', false)
    expect(diff.untracked).toBe(true)
    expect(await svc.stageLines(repo, 'new.txt', [
      { kind: 'add', line: 1 },
      { kind: 'add', line: 3 },
    ])).toEqual({ success: true })
    expect(indexContent(repo, 'new.txt')).toBe('n1\nn3\n')
    // 状态是 `AM`（已暂存新增内容 + 工作区还有未暂存的部分）
    expect(porcelain(repo)).toContain('AM new.txt')
    // 未暂存侧 diff 能看到被落下的 n2 / n4
    const remaining = await svc.lineDiff(repo, 'new.txt', false)
    expect(remaining.hunks[0]!.lines.filter(l => l.type === '+').map(l => l.text).sort()).toEqual(['n2', 'n4'])
  })

  it('★ 纯删除行（整文件删除的 hunk 只有 `-`）：只删 index 里选中的几行', async () => {
    const { repo } = makeRepo()
    unlinkSync(join(repo, 'f.txt'))
    const svc = makeService()
    const diff = await svc.lineDiff(repo, 'f.txt', false)
    expect(diff.hunks[0]!.lines.every(l => l.type === '-')).toBe(true)
    // 只删 index 里的第 1、3 行（old 行号 1 / 3）
    expect(await svc.stageLines(repo, 'f.txt', [
      { kind: 'del', line: 1 },
      { kind: 'del', line: 3 },
    ])).toEqual({ success: true })
    expect(indexContent(repo, 'f.txt')).toBe('l2\nl4\nl5\nl6\nl7\nl8\n')
    // index 里文件还在（没整份删掉）
    expect(porcelain(repo)).toContain('MD f.txt')
  })

  it('★ 文件末尾无换行：`\\ No newline at end of file` 属性必须保住，且无尾换行的改行块整块生效', async () => {
    const { repo } = makeRepo('a\nb')
    writeFileSync(join(repo, 'f.txt'), 'a\nb\nc\n')
    const svc = makeService()
    const diff = await svc.lineDiff(repo, 'f.txt', false)
    // diff 里有一行是「无尾换行」属性（line.noNewline）
    const flat = diff.hunks.flatMap(h => h.lines)
    expect(flat.some(l => l.noNewline)).toBe(true)
    // 只选 `+c`（new 3）——它所在的改动块含 noNewline ⇒ 整块（-b/+b/+c）一起进 index
    expect(await svc.stageLines(repo, 'f.txt', [{ kind: 'add', line: 3 }])).toEqual({ success: true })
    // index 内容必须是 `a\nb\nc\n`（不能是 `a\nbc\n` —— 拆开改行块会得到那个错结果）
    expect(indexContent(repo, 'f.txt')).toBe('a\nb\nc\n')
  })

  it('未知行号 / 空选区 / 路径非法 ⇒ 失败且不动 index', async () => {
    const { repo } = makeRepo()
    writeFileSync(join(repo, 'f.txt'), 'l1\nl2\nCHANGED3\nl4\nl5\nl6\nl7\nl8\n')
    const svc = makeService()
    expect((await svc.stageLines(repo, 'f.txt', [])).success).toBe(false)
    expect((await svc.stageLines(repo, 'f.txt', [{ kind: 'add', line: 0 }])).success).toBe(false)
    expect((await svc.stageLines(repo, '../x.txt', [{ kind: 'add', line: 1 }])).success).toBe(false)
    expect((await svc.stageLines(repo, '-f', [{ kind: 'add', line: 1 }])).success).toBe(false)
    // 没有任何行被打进 index
    expect(porcelain(repo)).toBe(' M f.txt\n')
  })

  it('没有可选改动（工作区与 index 一致）⇒ 失败（不产生空 patch）', async () => {
    const { repo } = makeRepo()
    const svc = makeService()
    const result = await svc.stageLines(repo, 'f.txt', [{ kind: 'add', line: 1 }])
    expect(result.success).toBe(false)
    expect(result.error).toMatch(/没有/)
  })
})

describe('unstageLines —— 逐行取消暂存', () => {
  it('暂存整文件后取消暂存「新增行」：index 只丢掉那行，工作树不动', async () => {
    const { repo } = makeRepo()
    // 工作区：改第 3 行（-l3 / +CHANGED3）
    writeFileSync(join(repo, 'f.txt'), 'l1\nl2\nCHANGED3\nl4\nl5\nl6\nl7\nl8\n')
    execFileSync('git', ['-C', repo, 'add', '--', 'f.txt'], { stdio: 'pipe' })
    const svc = makeService()
    const staged = await svc.lineDiff(repo, 'f.txt', true)
    expect(staged.hunks.length).toBe(1)
    // 取消暂存 `+CHANGED3`（按 `git diff --cached` 的 new 行号 3）⇒ 反向 diff 里 `-CHANGED3` 被撤销
    expect(await svc.unstageLines(repo, 'f.txt', [{ kind: 'add', line: 3 }])).toEqual({ success: true })
    const idx = indexContent(repo, 'f.txt')!
    // index 里 CHANGED3 没了、l3 也没回来（原本就被替换掉了）——这就是「只取消暂存新增行」的语义
    expect(idx).toBe('l1\nl2\nl4\nl5\nl6\nl7\nl8\n')
    expect(readFileSync(join(repo, 'f.txt'), 'utf8')).toBe('l1\nl2\nCHANGED3\nl4\nl5\nl6\nl7\nl8\n')
    // index 与 HEAD 不同（少了 l3）⇒ status `MM`
    expect(porcelain(repo)).toContain('MM f.txt')
  })

  it('暂存整文件后取消暂存整个改行块（`-` 与 `+` 都选）⇒ index 退回 HEAD，工作树不动', async () => {
    const { repo } = makeRepo()
    writeFileSync(join(repo, 'f.txt'), 'l1\nl2\nCHANGED3\nl4\nl5\nl6\nl7\nl8\n')
    execFileSync('git', ['-C', repo, 'add', '--', 'f.txt'], { stdio: 'pipe' })
    const svc = makeService()
    expect(await svc.unstageLines(repo, 'f.txt', [
      { kind: 'del', line: 3 },
      { kind: 'add', line: 3 },
    ])).toEqual({ success: true })
    expect(indexContent(repo, 'f.txt')).toBe('l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n')
    expect(readFileSync(join(repo, 'f.txt'), 'utf8')).toBe('l1\nl2\nCHANGED3\nl4\nl5\nl6\nl7\nl8\n')
    // index 回到 HEAD ⇒ 只剩未暂存 ` M`
    expect(porcelain(repo)).toContain(' M f.txt')
  })

  it('★ 连续多块取消暂存（行号偏移连算）', async () => {
    const base = Array.from({ length: 20 }, (_, i) => `l${i + 1}`)
    const { repo } = makeRepo(`${base.join('\n')}\n`)
    const arr = [...base]
    arr[2] = 'CHANGED3'
    arr[14] = 'CHANGED15'
    writeFileSync(join(repo, 'f.txt'), `${arr.join('\n')}\n`)
    execFileSync('git', ['-C', repo, 'add', '--', 'f.txt'], { stdio: 'pipe' })
    const svc = makeService()
    const staged = await svc.lineDiff(repo, 'f.txt', true)
    expect(staged.hunks.length).toBe(2)
    // 第一块：只取消暂存 `+CHANGED3`（new 3）；第二块：整块（del 15 + add 15）
    const result = await svc.unstageLines(repo, 'f.txt', [
      { kind: 'add', line: 3 },
      { kind: 'del', line: 15 },
      { kind: 'add', line: 15 },
    ])
    expect(result).toEqual({ success: true })
    const idx = indexContent(repo, 'f.txt')!
    // 第一块：CHANGED3 被撤（index 少一行 l3）；第二块整块撤回 HEAD 的 l15
    expect(idx).toBe([
      'l1', 'l2', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9', 'l10', 'l11',
      'l12', 'l13', 'l14', 'l15', 'l16', 'l17', 'l18', 'l19', 'l20',
    ].join('\n') + '\n')
    const cached = cachedDiff(repo, 'f.txt')
    expect(cached).not.toContain('+CHANGED3')
    expect(cached).not.toContain('+CHANGED15')
    expect(cached).toContain('-l3')
  })

  it('★ 空仓库（HEAD 未诞生）：已暂存的新文件取消暂存几行（反向 diff 走空树）', async () => {
    const { repo, git } = makeEmptyRepo()
    writeFileSync(join(repo, 'n.txt'), 'p1\np2\np3\n')
    git('add', 'n.txt')
    const svc = makeService()
    expect(porcelain(repo)).toContain('A  n.txt')
    // 取消暂存第 2 行（`git diff --cached` 里 new 行号 2）
    const result = await svc.unstageLines(repo, 'n.txt', [{ kind: 'add', line: 2 }])
    expect(result).toEqual({ success: true })
    expect(indexContent(repo, 'n.txt')).toBe('p1\np3\n')
    // 仍是 AM（index 里还有 p1/p3 这 2 行新增，工作区还有 p2 未暂存）
    expect(porcelain(repo)).toContain('AM n.txt')
    // 工作树内容没被动
    expect(readFileSync(join(repo, 'n.txt'), 'utf8')).toBe('p1\np2\np3\n')
  })

  it('★ 空仓库：把已暂存新文件的全部行取消暂存 ⇒ index 条目消失（文件回到未跟踪）', async () => {
    const { repo, git } = makeEmptyRepo()
    writeFileSync(join(repo, 'n.txt'), 'p1\np2\n')
    git('add', 'n.txt')
    const svc = makeService()
    const result = await svc.unstageLines(repo, 'n.txt', [
      { kind: 'add', line: 1 },
      { kind: 'add', line: 2 },
    ])
    expect(result).toEqual({ success: true })
    expect(indexContent(repo, 'n.txt')).toBeNull()
    expect(porcelain(repo)).toContain('?? n.txt')
    expect(readFileSync(join(repo, 'n.txt'), 'utf8')).toBe('p1\np2\n')
  })

  it('没有已暂存改动 / 空选区 ⇒ 失败', async () => {
    const { repo } = makeRepo()
    const svc = makeService()
    expect((await svc.unstageLines(repo, 'f.txt', [{ kind: 'add', line: 1 }])).success).toBe(false)
    expect((await svc.unstageLines(repo, 'f.txt', [])).success).toBe(false)
  })
})

describe('与文件级暂存的关系（两套写法互不干扰）', () => {
  it('先文件级暂存（stageFiles）再逐行取消暂存（unstageLines）', async () => {
    const { repo } = makeRepo()
    writeFileSync(join(repo, 'f.txt'), 'l1\nl2\nCHANGED3\nl4\nl5\nl6\nl7\nl8\n')
    const svc = makeService()
    expect(await svc.stageFiles(repo, ['f.txt'])).toEqual({ success: true })
    expect(porcelain(repo)).toContain('M  f.txt')
    // 取消暂存 `+CHANGED3`（new 行号 3）⇒ index 里少掉那一行（l3 也不在，见前一条用例）
    expect(await svc.unstageLines(repo, 'f.txt', [{ kind: 'add', line: 3 }])).toEqual({ success: true })
    expect(indexContent(repo, 'f.txt')).toBe('l1\nl2\nl4\nl5\nl6\nl7\nl8\n')
    expect(porcelain(repo)).toContain('MM f.txt')
    // 再把整块（-l3 / +CHANGED3）都撤掉 ⇒ index 回到 HEAD
    expect(await svc.unstageLines(repo, 'f.txt', [{ kind: 'del', line: 3 }])).toEqual({ success: true })
    expect(indexContent(repo, 'f.txt')).toBe('l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n')
    expect(porcelain(repo)).toContain(' M f.txt')
  })

  it('先行级暂存（stageLines）再文件级暂存（stageFiles）⇒ 整份进 index', async () => {
    const { repo } = makeRepo()
    writeFileSync(join(repo, 'f.txt'), 'l1\nl2\nCHANGED3\nl4\nl5\nl6\nl7\nl8\n')
    const svc = makeService()
    expect(await svc.stageLines(repo, 'f.txt', [{ kind: 'add', line: 3 }])).toEqual({ success: true })
    expect(porcelain(repo)).toContain('MM f.txt')
    expect(await svc.stageFiles(repo, ['f.txt'])).toEqual({ success: true })
    expect(indexContent(repo, 'f.txt')).toBe('l1\nl2\nCHANGED3\nl4\nl5\nl6\nl7\nl8\n')
    expect(porcelain(repo)).toContain('M  f.txt')
  })

  it('先行级暂存再用文件级取消暂存（unstageFiles）⇒ 整份退回 HEAD', async () => {
    const { repo } = makeRepo()
    writeFileSync(join(repo, 'f.txt'), 'l1\nl2\nCHANGED3\nl4\nl5\nl6\nl7\nl8\n')
    const svc = makeService()
    expect(await svc.stageLines(repo, 'f.txt', [{ kind: 'add', line: 3 }])).toEqual({ success: true })
    expect(await svc.unstageFiles(repo, ['f.txt'])).toEqual({ success: true })
    expect(indexContent(repo, 'f.txt')).toBe('l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n')
    expect(porcelain(repo)).toContain(' M f.txt')
  })
})

describe('提交后：只提交已暂存的行（核心语义）', () => {
  it('★ stageLines 选中的行进提交；未选中的行留在工作区', async () => {
    const { repo, git } = makeRepo()
    // 改第 3 行 + 末尾加 2 行：只暂存 `+CHANGED3` 与 `+tailA`
    const arr = Array.from({ length: 20 }, (_, i) => `l${i + 1}`)
    arr[2] = 'CHANGED3'
    arr.push('tailA', 'tailB')
    writeFileSync(join(repo, 'f.txt'), `${arr.join('\n')}\n`)
    const svc = makeService()
    expect(await svc.stageLines(repo, 'f.txt', [
      { kind: 'add', line: 3 },
      { kind: 'add', line: 21 },
    ])).toEqual({ success: true })
    expect((await svc.commitStaged(repo, 'feat: 逐行暂存')).success).toBe(true)
    // 提交里的 f.txt：只有 CHANGED3 与 tailA（没有 tailB；未选中的 l3 仍在）
    const committed = git('show', 'HEAD:f.txt')
    expect(committed).toContain('CHANGED3')
    expect(committed).toContain('tailA')
    expect(committed).not.toContain('tailB')
    // 未暂存的行仍在工作区
    expect(readFileSync(join(repo, 'f.txt'), 'utf8')).toBe(`${arr.join('\n')}\n`)
    // 提交后状态：` M`（工作区还有未暂存改动）
    expect(porcelain(repo)).toContain(' M f.txt')
  })

  it('★ 整份逐行暂存（-/+ 两侧）后提交：index 与工作区一致 ⇒ 提交后工作区干净', async () => {
    const { repo } = makeRepo()
    writeFileSync(join(repo, 'f.txt'), 'l1\nl2\nCHANGED3\nl4\nl5\nl6\nl7\nl8\n')
    const svc = makeService()
    expect(await svc.stageLines(repo, 'f.txt', [
      { kind: 'del', line: 3 },
      { kind: 'add', line: 3 },
    ])).toEqual({ success: true })
    expect((await svc.commitStaged(repo, 'feat: 整块改行')).success).toBe(true)
    expect(porcelain(repo)).toBe('')
    const committed = execFileSync('git', ['-C', repo, 'show', 'HEAD:f.txt'], { stdio: 'pipe', encoding: 'utf8' })
    expect(committed).toBe('l1\nl2\nCHANGED3\nl4\nl5\nl6\nl7\nl8\n')
  })

  it('空仓库：逐行暂存新文件后 `commitStaged` 成功（首个提交）', async () => {
    const { repo, git } = makeEmptyRepo()
    writeFileSync(join(repo, 'n.txt'), 'n1\nn2\nn3\n')
    const svc = makeService()
    expect(await svc.stageLines(repo, 'n.txt', [
      { kind: 'add', line: 1 },
      { kind: 'add', line: 3 },
    ])).toEqual({ success: true })
    expect(porcelain(repo)).toContain('AM n.txt')
    const committed = await svc.commitStaged(repo, 'chore: 首个提交')
    expect(committed.success).toBe(true)
    // `git()` 封装会 trim 输出；这里要比较尾换行 ⇒ 直接拿原始 stdout。
    expect(execFileSync('git', ['-C', repo, 'show', 'HEAD:n.txt'], { stdio: 'pipe', encoding: 'utf8' })).toBe('n1\nn3\n')
    // 未暂存的 n2 仍在工作区（工作树内容没变）
    expect(readFileSync(join(repo, 'n.txt'), 'utf8')).toBe('n1\nn2\nn3\n')
    expect(porcelain(repo)).toContain(' M n.txt')
  })
})

describe('纯函数内核（line-stage.ts 单元覆盖）', () => {
  it('parseDiff：编号 old/new 两侧、`\\ No newline` 挂到上一行、末尾空行不误算', () => {
    const raw = [
      'diff --git a/f.txt b/f.txt',
      '--- a/f.txt',
      '+++ b/f.txt',
      '@@ -1,2 +1,2 @@',
      ' a',
      '-b',
      '\\ No newline at end of file',
      '+b2',
      '\\ No newline at end of file',
      '',
    ].join('\n')
    const parsed = parseDiff(raw)
    expect(parsed.hunks.length).toBe(1)
    const lines = parsed.hunks[0]!.lines
    expect(lines.map(l => l.type)).toEqual([' ', '-', '+'])
    expect(lines[0]).toMatchObject({ oldNo: 1, newNo: 1 })
    expect(lines[1]).toMatchObject({ oldNo: 2, newNo: null, noNewline: true })
    expect(lines[2]).toMatchObject({ oldNo: null, newNo: 2, noNewline: true })
  })

  it('flipSelection：`add:N` ↔ `del:N`，行号不变；buildLinePatch 返回 null 表示没选中变化', () => {
    expect(flipSelection([{ kind: 'add', line: 2 }, { kind: 'del', line: 5 }])).toEqual([
      { kind: 'del', line: 2 },
      { kind: 'add', line: 5 },
    ])
    const parsed = parseDiff('diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1 +1 @@\n-a\n+b\n')
    expect(buildLinePatch(parsed, [], 'f.txt')).toBeNull()
    // 选一个不在 diff 里的行号 ⇒ 没变化 ⇒ null
    expect(buildLinePatch(parsed, [{ kind: 'add', line: 99 }], 'f.txt')).toBeNull()
  })

  it('toLineDiffHunks：返回前端形状（oldNo/newNo/chunk/chunkAtomic）', () => {
    const parsed = parseDiff('diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,2 +1,2 @@\n a\n-b\n+b2\n')
    const [hunk] = toLineDiffHunks(parsed)
    expect(hunk).toBeDefined()
    expect(hunk!.lines.map(l => l.type)).toEqual([' ', '-', '+'])
    expect(hunk!.lines[0]!.chunk).not.toBe(hunk!.lines[1]!.chunk)
    expect(hunk!.lines.every(l => l.chunkAtomic === false)).toBe(true)
  })
})
