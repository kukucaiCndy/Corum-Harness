/**
 * Stash（S15 `eQukx`）五个接口的 **git 语义 + 安全护栏** 回归（2026-12-31 第九阶段）。
 *
 * 判据全部用真实临时仓库跑真 git + 调 `GitCoreService` 的真实方法（不 mock git）——
 * stash 是**有数据丢失风险**的写接口，凭印象写最危险：
 *   · `stashList`：结构化条目（index / ref / message / 分支 / 时间 / 逐文件增删行数）；
 *   · `stashPush`：工作树变干净 + 条目进列表；**未跟踪文件默认不被 stash**（不加
 *     `-u` / `-a`，文件原样留在工作区）；只有未跟踪改动时不假装成功（`no-changes`）；
 *   · `stashApply`：工作树恢复 + **条目仍在列表**；
 *   · `stashPop`：工作树恢复 + 条目从列表移除（多条时只删目标那条，index 会移位）；
 *   · **`stashPop` / `stashApply` 冲突**：条目保留 + 明确中文错误 + 冲突现场留在工作区
 *     （`<<<<<<<` / `=======` / `>>>>>>>`，index 里 `UU`）—— **不自动丢弃**；
 *   · `stashDrop`：条目消失；多条时只删目标那条；删不存在的 ref 明确报错；
 *   · ref 护栏：只接受 `stash@{N}`（非法形态在调 git 之前就被拒，仓库零变化）；
 *   · Agent 工作中（idle 门禁）拒绝四个写方法；只读的 `stashList` 不被拦；
 *   · 源码守卫：Stash 代码体里不得出现 `stash clear` / `--force` / `-f` / `-u` / `-a`。
 *
 * 所有仓库建在 `os.tmpdir()` 下，结束即删；不碰本仓库、不推任何远程。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  GitCoreService,
  apply,
  isSafeStashRef,
  parseStashListOutput,
  parseStashNumstat,
  parseStashSubject,
} from '../src/index.ts'

const scratch = mkdtempSync(join(tmpdir(), 'corum-git-stash-'))
afterAll(() => { rmSync(scratch, { recursive: true, force: true }) })

let seq = 0
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0' }

/** 在某个仓库目录跑真 git（带测试身份；不动任何全局配置）。 */
function gitIn(repo: string, ...args: string[]): string {
  return execFileSync('git', ['-C', repo, '-c', 'user.email=test@localhost', '-c', 'user.name=test', ...args], {
    stdio: 'pipe',
    encoding: 'utf8',
    env: { ...process.env, ...GIT_ENV },
  }).trim()
}

/** 用真实 cordis Context 造一个 GitCoreService 实例。 */
function makeService(): GitCoreService {
  return new GitCoreService(new Context())
}

/** 保留行首空格的 `git status --porcelain`（`XY` 第 1 列可能是空格）。 */
function porcelain(repo: string): string {
  return execFileSync('git', ['-C', repo, 'status', '--porcelain'], {
    stdio: 'pipe',
    encoding: 'utf8',
    env: { ...process.env, ...GIT_ENV },
  })
}

/** 带一次初始提交的临时仓库（a.txt 3 行 / b.txt 1 行）。 */
function makeRepo(): { repo: string; git: (...args: string[]) => string } {
  const repo = join(scratch, `repo-${seq++}`)
  mkdirSync(repo, { recursive: true })
  const git = (...args: string[]): string => gitIn(repo, ...args)
  git('init', '-q', '-b', 'main')
  // stash 会创建 stash 提交，需要 committer 身份；写进仓库本地配置保证测试自洽（不依赖全局 git 配置）。
  git('config', 'user.email', 'test@localhost')
  git('config', 'user.name', 'test')
  git('config', 'core.autocrlf', 'false')
  git('config', 'core.eol', 'lf')
  writeFileSync(join(repo, 'a.txt'), 'line1\nline2\nline3\n')
  writeFileSync(join(repo, 'b.txt'), 'b0\n')
  git('add', '-A')
  git('commit', '-q', '--no-verify', '-m', 'init')
  return { repo, git }
}

/** 空仓库（`git init` 后没有任何提交 —— HEAD 未诞生）。 */
function makeEmptyRepo(): string {
  const repo = join(scratch, `empty-${seq++}`)
  mkdirSync(repo, { recursive: true })
  gitIn(repo, 'init', '-q', '-b', 'main')
  gitIn(repo, 'config', 'user.email', 'test@localhost')
  gitIn(repo, 'config', 'user.name', 'test')
  gitIn(repo, 'config', 'core.autocrlf', 'false')
  gitIn(repo, 'config', 'core.eol', 'lf')
  return repo
}

/** 非 git 目录。 */
function makePlainDir(): string {
  const dir = join(scratch, `plain-${seq++}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** 改 a.txt 第一行并建一条 stash（供多条 / apply / pop / drop 用例复用）。 */
async function stashA(svc: GitCoreService, repo: string, message: string): Promise<void> {
  writeFileSync(join(repo, 'a.txt'), 'line1-STASH\nline2\nline3\n')
  const result = await svc.stashPush(repo, message)
  expect(result.success, result.error ?? '').toBe(true)
}

/** 改 b.txt 并建一条 stash。 */
async function stashB(svc: GitCoreService, repo: string, message: string): Promise<void> {
  writeFileSync(join(repo, 'b.txt'), 'b0-STASH\n')
  const result = await svc.stashPush(repo, message)
  expect(result.success, result.error ?? '').toBe(true)
}

describe('纯函数：parseStashSubject / parseStashListOutput / parseStashNumstat', () => {
  it('parseStashSubject：`On <分支>: <自定义说明>` 拆干净；`WIP on <分支>: ...` 保留 WIP 原文；认不出原样返回', () => {
    expect(parseStashSubject('On main: wip: 行级暂存草图')).toEqual({ branch: 'main', message: 'wip: 行级暂存草图' })
    expect(parseStashSubject('On feat/a: fix: xxx')).toEqual({ branch: 'feat/a', message: 'fix: xxx' })
    expect(parseStashSubject('WIP on main: 506dcc3 init')).toEqual({ branch: 'main', message: 'WIP on main: 506dcc3 init' })
    expect(parseStashSubject('weird subject')).toEqual({ branch: '', message: 'weird subject' })
  })

  it('parseStashListOutput：`\\x1f` 分隔三字段（ref / gs / ct），合法 ref 才收；相对时间按中文口径算', () => {
    const now = 1_798_766_000
    const raw = [
      `stash@{0}\x1fOn main: wip: 行级暂存草图\x1f${now - 600}`,
      `stash@{1}\x1fWIP on main: abc1234 init\x1f${now - 86400}`,
      `garbage\x1fshould skip\x1f${now}`,
      '',
    ].join('\n')
    const parsed = parseStashListOutput(raw, now)
    expect(parsed).toEqual([
      { index: 0, ref: 'stash@{0}', message: 'wip: 行级暂存草图', branch: 'main', relativeDate: '10 分钟前', timestamp: now - 600 },
      { index: 1, ref: 'stash@{1}', message: 'WIP on main: abc1234 init', branch: 'main', relativeDate: '昨天', timestamp: now - 86400 },
    ])
  })

  it('parseStashNumstat：普通 / 二进制（`-`）/ 多行；认不出跳过', () => {
    expect(parseStashNumstat('14\t3\tsrc/a.ts\n2\t1\tsrc/theme.css\n-\t-\tlogo.png\n')).toEqual([
      { path: 'src/a.ts', added: 14, deleted: 3, binary: false },
      { path: 'src/theme.css', added: 2, deleted: 1, binary: false },
      { path: 'logo.png', added: 0, deleted: 0, binary: true },
    ])
    expect(parseStashNumstat('')).toEqual([])
  })
})

describe('stashList —— 结构化列出（只读）', () => {
  it('两条 stash：index / ref / message / 分支 / 时间 / 逐文件增删行数 全对（自定义说明 + 默认 WIP）', async () => {
    const { repo, git } = makeRepo()
    const svc = makeService()
    await stashA(svc, repo, 'wip: 行级暂存草图')
    await stashB(svc, repo, '')
    const list = await svc.stashList(repo)
    expect(list.success).toBe(true)
    expect(list.isRepo).toBe(true)
    expect(list.headExists).toBe(true)
    expect(list.stashes).toHaveLength(2)
    const [top, bottom] = list.stashes
    // 最上面是后建的（b.txt，空说明 ⇒ git 默认 WIP）
    expect(top!.index).toBe(0)
    expect(top!.ref).toBe('stash@{0}')
    expect(top!.branch).toBe('main')
    expect(top!.message).toMatch(/^WIP on main: /)
    expect(top!.timestamp).toBeGreaterThan(0)
    expect(top!.relativeDate).toMatch(/刚刚|分钟前|小时前|昨天|天前/)
    expect(top!.files).toEqual([{ path: 'b.txt', added: 1, deleted: 1, binary: false }])
    // 下面是自定义说明那条（a.txt 改 1 行 ⇒ +1 −1）
    expect(bottom!.index).toBe(1)
    expect(bottom!.ref).toBe('stash@{1}')
    expect(bottom!.branch).toBe('main')
    expect(bottom!.message).toBe('wip: 行级暂存草图')
    expect(bottom!.files).toEqual([{ path: 'a.txt', added: 1, deleted: 1, binary: false }])
    // 真 git 的 stash 条数对得上
    expect(git('stash', 'list').split('\n').filter(Boolean)).toHaveLength(2)
  })

  it('非 git 目录 ⇒ `{ success:true, isRepo:false, headExists:false, stashes:[] }`（不报错、不画假条目）', async () => {
    const svc = makeService()
    const list = await svc.stashList(makePlainDir())
    expect(list).toEqual({ success: true, isRepo: false, headExists: false, stashes: [] })
  })

  it('空仓库（无 HEAD）⇒ isRepo:true / headExists:false / stashes:[]', async () => {
    const svc = makeService()
    const list = await svc.stashList(makeEmptyRepo())
    expect(list.success).toBe(true)
    expect(list.isRepo).toBe(true)
    expect(list.headExists).toBe(false)
    expect(list.stashes).toEqual([])
  })

  it('只读：调用 stashList 前后工作树与 stash 列表都不变', async () => {
    const { repo } = makeRepo()
    const svc = makeService()
    await stashA(svc, repo, 's1')
    writeFileSync(join(repo, 'a.txt'), 'dirty worktree\n')
    const before = porcelain(repo)
    await svc.stashList(repo)
    expect(porcelain(repo)).toBe(before)
    expect(gitIn(repo, 'stash', 'list').split('\n').filter(Boolean)).toHaveLength(1)
  })
})

describe('stashPush —— 创建 Stash（默认不含未跟踪文件）', () => {
  it('★ 暂存后工作树变干净 + 条目进列表；未跟踪文件**不被 stash**、原样留在工作区', async () => {
    const { repo } = makeRepo()
    // 已跟踪改动（未暂存 a.txt + 已暂存 b.txt）+ 未跟踪 u.txt
    writeFileSync(join(repo, 'a.txt'), 'line1\nline2-X\nline3\n')
    writeFileSync(join(repo, 'b.txt'), 'b0-STAGED\n')
    gitIn(repo, 'add', 'b.txt')
    writeFileSync(join(repo, 'untracked.txt'), 'untracked-keep\n')
    const svc = makeService()
    const result = await svc.stashPush(repo, 'wip: 两个改动')
    expect(result).toEqual({ success: true, created: true, ref: 'stash@{0}' })
    // 工作树：已跟踪改动被 stash 走 ⇒ 只剩未跟踪文件
    const status = porcelain(repo)
    expect(status).not.toContain('a.txt')
    expect(status).not.toContain('b.txt')
    expect(status).toContain('?? untracked.txt')
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('line1\nline2\nline3\n')
    expect(readFileSync(join(repo, 'b.txt'), 'utf8')).toBe('b0\n')
    // 未跟踪文件仍在磁盘、内容未变（不是被删也不是被 stash）
    expect(existsSync(join(repo, 'untracked.txt'))).toBe(true)
    expect(readFileSync(join(repo, 'untracked.txt'), 'utf8')).toBe('untracked-keep\n')
    // 条目进列表：包含两个已跟踪文件，不包含未跟踪文件
    const list = await svc.stashList(repo)
    expect(list.stashes).toHaveLength(1)
    expect(list.stashes[0]!.message).toBe('wip: 两个改动')
    expect(list.stashes[0]!.branch).toBe('main')
    expect(list.stashes[0]!.files.map(f => f.path).sort()).toEqual(['a.txt', 'b.txt'])
    expect(list.stashes[0]!.files.map(f => f.path)).not.toContain('untracked.txt')
  })

  it('★ 只有未跟踪文件改动 ⇒ 不假装成功：`success:false, reason:no-changes`；文件仍在、不建空条目', async () => {
    const { repo } = makeRepo()
    writeFileSync(join(repo, 'only-untracked.txt'), 'u\n')
    const svc = makeService()
    const result = await svc.stashPush(repo, '只暂存未跟踪文件')
    expect(result.success).toBe(false)
    expect(result.created).toBe(false)
    expect(result.reason).toBe('no-changes')
    expect(result.error).toMatch(/未跟踪文件不会被 Stash/)
    expect(readFileSync(join(repo, 'only-untracked.txt'), 'utf8')).toBe('u\n')
    expect(gitIn(repo, 'stash', 'list')).toBe('')
  })

  it('没有 message（空 / 纯空白 / 不传）⇒ 走 git 默认 WIP 说明，成功建条目', async () => {
    const { repo } = makeRepo()
    const svc = makeService()
    writeFileSync(join(repo, 'a.txt'), 'line1\nline2-X\nline3\n')
    const result = await svc.stashPush(repo, '   ')
    expect(result.success).toBe(true)
    const list = await svc.stashList(repo)
    expect(list.stashes[0]!.message).toMatch(/^WIP on main: /)
  })

  it('工作树完全干净 ⇒ `no-changes` 且不建条目', async () => {
    const { repo } = makeRepo()
    const svc = makeService()
    const result = await svc.stashPush(repo, 'clean')
    expect(result.success).toBe(false)
    expect(result.reason).toBe('no-changes')
    expect(gitIn(repo, 'stash', 'list')).toBe('')
  })

  it('空仓库（无 HEAD）⇒ `success:false, reason:no-head`（明确拒绝，不跑坏仓库）', async () => {
    const repo = makeEmptyRepo()
    writeFileSync(join(repo, 'a.txt'), 'x\n')
    const svc = makeService()
    const result = await svc.stashPush(repo, 'x')
    expect(result.success).toBe(false)
    expect(result.reason).toBe('no-head')
    expect(result.error).toMatch(/空仓库/)
  })

  it('非仓库 ⇒ `success:false, reason:not-repo`', async () => {
    const svc = makeService()
    const result = await svc.stashPush(makePlainDir(), 'x')
    expect(result.success).toBe(false)
    expect(result.reason).toBe('not-repo')
  })
})

describe('stashApply —— 应用但保留条目', () => {
  it('★ 应用后工作树恢复 stash 内容 + **条目仍在列表**（`retained:true` / `removed:false`）', async () => {
    const { repo } = makeRepo()
    const svc = makeService()
    await stashA(svc, repo, 's1')
    expect(porcelain(repo)).toBe('')
    const result = await svc.stashApply(repo, 'stash@{0}')
    expect(result.success).toBe(true)
    expect(result.conflict).toBe(false)
    expect(result.applied).toBe(true)
    expect(result.retained).toBe(true)
    expect(result.removed).toBe(false)
    expect(result.ref).toBe('stash@{0}')
    expect(result.conflictFiles).toEqual([])
    // 工作树恢复成 stash 里的内容
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('line1-STASH\nline2\nline3\n')
    expect(porcelain(repo)).toContain(' M a.txt')
    // 条目仍在列表（应用不删条目）
    const list = await svc.stashList(repo)
    expect(list.stashes).toHaveLength(1)
    expect(list.stashes[0]!.message).toBe('s1')
  })

  it('应用不存在的条目 ⇒ `not-found` 明确报错，工作树不变', async () => {
    const { repo } = makeRepo()
    const svc = makeService()
    await stashA(svc, repo, 's1')
    await svc.stashPop(repo, 'stash@{0}')
    const result = await svc.stashApply(repo, 'stash@{0}')
    expect(result.success).toBe(false)
    expect(result.reason).toBe('not-found')
    expect(result.error).toMatch(/找不到该 Stash 条目/)
    expect(result.conflict).toBe(false)
  })
})

describe('stashPop —— 应用并删除条目', () => {
  it('★ 弹出后工作树恢复 + 条目从列表移除（`removed:true` / `retained:false`）', async () => {
    const { repo } = makeRepo()
    const svc = makeService()
    await stashA(svc, repo, 's1')
    const result = await svc.stashPop(repo, 'stash@{0}')
    expect(result.success).toBe(true)
    expect(result.conflict).toBe(false)
    expect(result.applied).toBe(true)
    expect(result.retained).toBe(false)
    expect(result.removed).toBe(true)
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('line1-STASH\nline2\nline3\n')
    expect(porcelain(repo)).toContain(' M a.txt')
    expect(gitIn(repo, 'stash', 'list')).toBe('')
    expect((await svc.stashList(repo)).stashes).toEqual([])
  })

  it('★ 多条 stash 时只删目标那条（pop `stash@{1}`）：另一条仍在，index 移位后 ref 回到 `stash@{0}`', async () => {
    const { repo } = makeRepo()
    const svc = makeService()
    await stashA(svc, repo, 'first-a')
    await stashB(svc, repo, 'second-b')
    // stash@{0} = second-b（b.txt）；stash@{1} = first-a（a.txt）
    const result = await svc.stashPop(repo, 'stash@{1}')
    expect(result.success).toBe(true)
    expect(result.removed).toBe(true)
    expect(result.retained).toBe(false)
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('line1-STASH\nline2\nline3\n')
    expect(readFileSync(join(repo, 'b.txt'), 'utf8')).toBe('b0\n')
    const list = await svc.stashList(repo)
    expect(list.stashes).toHaveLength(1)
    expect(list.stashes[0]!.ref).toBe('stash@{0}')
    expect(list.stashes[0]!.message).toBe('second-b')
  })

  it('★ `stashPop` 冲突：条目保留 + 明确错误 + 冲突现场留在工作区（不自动丢弃、不自动 checkout/reset）', async () => {
    const { repo, git } = makeRepo()
    const svc = makeService()
    await stashA(svc, repo, 's1')
    // 在 HEAD 上改同一行并提交 ⇒ pop 必然冲突
    writeFileSync(join(repo, 'a.txt'), 'line1-COMMIT\nline2\nline3\n')
    git('add', '-A')
    git('commit', '-q', '--no-verify', '-m', 'conflicting commit')
    const result = await svc.stashPop(repo, 'stash@{0}')
    expect(result.success).toBe(false)
    expect(result.reason).toBe('conflict')
    expect(result.conflict).toBe(true)
    expect(result.retained).toBe(true)
    expect(result.removed).toBe(false)
    expect(result.applied).toBe(false)
    expect(result.conflictFiles).toContain('a.txt')
    expect(result.error).toMatch(/冲突/)
    expect(result.error).toMatch(/Stash 条目已保留/)
    expect(result.error).toMatch(/手动处理/)
    expect(result.error).toMatch(/不会自动丢弃冲突现场/)
    // 条目保留（没有自动删）
    const list = await svc.stashList(repo)
    expect(list.stashes).toHaveLength(1)
    expect(list.stashes[0]!.ref).toBe('stash@{0}')
    expect(list.stashes[0]!.message).toBe('s1')
    // 冲突现场留在工作区：index 里 UU，文件里三向冲突标记（两边内容都在）
    expect(porcelain(repo)).toContain('UU a.txt')
    const conflicted = readFileSync(join(repo, 'a.txt'), 'utf8')
    expect(conflicted).toContain('<<<<<<<')
    expect(conflicted).toContain('=======')
    expect(conflicted).toContain('>>>>>>>')
    expect(conflicted).toContain('line1-COMMIT')
    expect(conflicted).toContain('line1-STASH')
  })

  it('★ `stashApply` 冲突：同样保留条目 + 明确错误 + 冲突现场不丢（不自动 checkout/reset）', async () => {
    const { repo, git } = makeRepo()
    const svc = makeService()
    await stashA(svc, repo, 's1')
    writeFileSync(join(repo, 'a.txt'), 'line1-COMMIT\nline2\nline3\n')
    git('add', '-A')
    git('commit', '-q', '--no-verify', '-m', 'conflicting commit')
    const result = await svc.stashApply(repo, 'stash@{0}')
    expect(result.success).toBe(false)
    expect(result.reason).toBe('conflict')
    expect(result.conflict).toBe(true)
    expect(result.retained).toBe(true)
    expect(result.removed).toBe(false)
    expect(result.conflictFiles).toContain('a.txt')
    expect(result.error).toMatch(/应用 Stash 时发生冲突/)
    expect(result.error).toMatch(/Stash 条目已保留/)
    expect((await svc.stashList(repo)).stashes).toHaveLength(1)
    expect(porcelain(repo)).toContain('UU a.txt')
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toContain('<<<<<<<')
  })
})

describe('stashDrop —— 删除条目（危险，二次确认在 UI 层）', () => {
  it('★ 删除后条目消失；多条时只删目标那条', async () => {
    const { repo } = makeRepo()
    const svc = makeService()
    await stashA(svc, repo, 'first-a')
    await stashB(svc, repo, 'second-b')
    const result = await svc.stashDrop(repo, 'stash@{0}')
    expect(result).toEqual({ success: true, dropped: true, ref: 'stash@{0}' })
    const list = await svc.stashList(repo)
    expect(list.stashes).toHaveLength(1)
    expect(list.stashes[0]!.message).toBe('first-a')
    expect(list.stashes[0]!.ref).toBe('stash@{0}')
    // 再删剩下那条 ⇒ 空
    const second = await svc.stashDrop(repo, 'stash@{0}')
    expect(second.success).toBe(true)
    expect((await svc.stashList(repo)).stashes).toEqual([])
    // 工作树不受 drop 影响（drop 只删条目，不动工作区文件）
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('line1\nline2\nline3\n')
  })

  it('删除不存在的条目 ⇒ `not-found` 明确报错；仓库不变', async () => {
    const { repo } = makeRepo()
    const svc = makeService()
    await stashA(svc, repo, 's1')
    const result = await svc.stashDrop(repo, 'stash@{7}')
    expect(result.success).toBe(false)
    expect(result.reason).toBe('not-found')
    expect(result.error).toMatch(/找不到该 Stash 条目/)
    expect(result.dropped).toBe(false)
    expect((await svc.stashList(repo)).stashes).toHaveLength(1)
  })
})

describe('★ Stash 引用护栏（只接受 stash@{N}，防参数注入）', () => {
  const BAD_REFS = [
    '', '-f', '--force', 'stash@{0} --force', 'stash@{0}; rm -rf .', 'stash@{-1}', 'stash@{a}',
    'stash@{0', 'stash@{0}}', 'stash@{1000000}', ' stash@{0}', 'stash@{0} ', 'HEAD', 'stash@{0}\n',
  ]
  it('isSafeStashRef：合法 `stash@{0}` / `stash@{12}` 通过；注入形态一律拒', () => {
    expect(isSafeStashRef('stash@{0}')).toBe(true)
    expect(isSafeStashRef('stash@{12}')).toBe(true)
    for (const ref of BAD_REFS) expect(isSafeStashRef(ref), `应拒绝「${ref}」`).toBe(false)
    expect(isSafeStashRef(undefined)).toBe(false)
    expect(isSafeStashRef(null)).toBe(false)
    expect(isSafeStashRef(0)).toBe(false)
  })

  it('非法 ref 在调 git 之前被拒（apply / pop / drop 全部 `invalid-ref`）；仓库与 stash 列表零变化', async () => {
    const { repo } = makeRepo()
    const svc = makeService()
    await stashA(svc, repo, 's1')
    const beforeStatus = porcelain(repo)
    for (const ref of BAD_REFS) {
      const applied = await svc.stashApply(repo, ref)
      expect(applied.success, `apply ${ref}`).toBe(false)
      expect(applied.reason).toBe('invalid-ref')
      const popped = await svc.stashPop(repo, ref)
      expect(popped.success, `pop ${ref}`).toBe(false)
      expect(popped.reason).toBe('invalid-ref')
      const dropped = await svc.stashDrop(repo, ref)
      expect(dropped.success, `drop ${ref}`).toBe(false)
      expect(dropped.reason).toBe('invalid-ref')
      expect(dropped.dropped).toBe(false)
    }
    expect(porcelain(repo)).toBe(beforeStatus)
    expect((await svc.stashList(repo)).stashes).toHaveLength(1)
  })
})

describe('★ Agent 工作中拒绝写操作（idle 门禁，复用 workspaceIdle）', () => {
  it('工作区有会话在跑 ⇒ stashPush / stashApply / stashPop / stashDrop 全部 `busy` 拒绝；只读 stashList 仍可读', async () => {
    const { repo } = makeRepo()
    const ctx = new Context()
    apply(ctx)
    const svc = ctx.get('gitCore') as GitCoreService
    // 先建一条 stash（此时还没有会话在跑）
    await stashA(svc, repo, 'busy-guard')
    const fakeAgent = { session: { id: 'stash-s1', header: { cwd: repo } } }
    ctx.emit('agent/status', { agent: fakeAgent, status: 'running' })
    const pushed = await svc.stashPush(repo, 'x')
    expect(pushed.success).toBe(false)
    expect(pushed.reason).toBe('busy')
    expect(pushed.error).toMatch(/Agent 正在该工作区工作/)
    const applied = await svc.stashApply(repo, 'stash@{0}')
    expect(applied.success).toBe(false)
    expect(applied.reason).toBe('busy')
    const popped = await svc.stashPop(repo, 'stash@{0}')
    expect(popped.success).toBe(false)
    expect(popped.reason).toBe('busy')
    const dropped = await svc.stashDrop(repo, 'stash@{0}')
    expect(dropped.success).toBe(false)
    expect(dropped.reason).toBe('busy')
    // 只读的 stashList 不被拦
    const listed = await svc.stashList(repo)
    expect(listed.success).toBe(true)
    expect(listed.stashes).toHaveLength(1)
    // 仓库确实没被写（仍只有那 1 条 stash）
    expect(gitIn(repo, 'stash', 'list').split('\n').filter(Boolean)).toHaveLength(1)
    // 会话结束（idle）后写操作恢复
    ctx.emit('agent/status', { agent: fakeAgent, status: 'idle' })
    const okPop = await svc.stashPop(repo, 'stash@{0}')
    expect(okPop.success).toBe(true)
  })
})

describe('源码守卫 —— Stash 代码体不得出现 clear / force / -f / -u / -a', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  /** 抽 Stash 服务段（`@Remote('stashList')` 到分支管理段之前）的**代码体**（去注释）。 */
  function stashBody(): string {
    const start = src.indexOf("@Remote('stashList')")
    const end = src.indexOf('// ── 分支管理（S13', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    return src.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  }
  /** Stash 辅助函数段（`Stash（S15` 辅助到 `normalizeGitPaths` 之前）的代码体。 */
  function stashHelpersBody(): string {
    const start = src.indexOf('// ── Stash（S15 `eQukx`）辅助')
    const end = src.indexOf('export function normalizeGitPaths', start)
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    return src.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  }

  it('绝不使用 `git stash clear`（一次删全部）', () => {
    const body = stashBody() + stashHelpersBody()
    expect(body).not.toMatch(/'stash',\s*'clear'/)
    expect(body).not.toMatch(/\bclear\b/)
    // 全文件也不出现 `['stash', 'clear']` 之类形态
    const whole = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    expect(whole).not.toMatch(/['"]stash['"]\s*,\s*['"]clear['"]/)
  })

  it('绝不使用 `--force` / `-f` 之类绕过保护的参数', () => {
    const body = stashBody() + stashHelpersBody()
    expect(body).not.toMatch(/--force/)
    expect(body).not.toMatch(/'\-f'/)
    expect(body).not.toMatch(/"-f"/)
    expect(body).not.toMatch(/--discard-changes/)
  })

  it('默认不包含未跟踪文件：stash push / show 参数里不得出现 `-u` / `-a` / `--include-untracked` / `--all`', () => {
    const body = stashBody() + stashHelpersBody()
    expect(body).not.toMatch(/'\-u'/)
    expect(body).not.toMatch(/"-u"/)
    expect(body).not.toMatch(/'\-a'/)
    expect(body).not.toMatch(/"-a"/)
    expect(body).not.toMatch(/--include-untracked/)
    expect(body).not.toMatch(/--all/)
    // push 只有两种形态：`['stash', 'push']` 与 `['stash', 'push', \`--message=${text}\`]`
    expect(body).toMatch(/\['stash',\s*'push'\]/)
    expect(body).toMatch(/`--message=\$\{text\}`/)
  })

  it('冲突后不自动丢弃：Stash 代码体里没有 checkout / reset / restore / clean / merge --abort', () => {
    const body = stashBody() + stashHelpersBody()
    expect(body).not.toMatch(/'checkout'/)
    expect(body).not.toMatch(/'reset'/)
    expect(body).not.toMatch(/'restore'/)
    expect(body).not.toMatch(/'clean'/)
    expect(body).not.toMatch(/merge',\s*'--abort/)
  })

  it('护栏齐全：写方法全部过 workspaceIdle；ref 先过 isSafeStashRef', () => {
    const body = stashBody()
    expect(body).toMatch(/@Remote\('stashList'\)[\s\S]*?async stashList/)
    // 四个写方法（push / restoreStash / drop）都调 workspaceIdle
    expect(body.match(/this\.workspaceIdle\(/g)?.length).toBeGreaterThanOrEqual(3)
    expect(body).toMatch(/isSafeStashRef\(ref\)/)
    expect(body).toMatch(/stashApply[\s\S]*?restoreStash\(path, ref, 'apply'\)/)
    expect(body).toMatch(/stashPop[\s\S]*?restoreStash\(path, ref, 'pop'\)/)
  })
})
