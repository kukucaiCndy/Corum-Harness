/**
 * 源代码管理第五阶段「分支管理（S13 `mVjgJ`）」的 **git 语义** 回归（2026-12-31）。
 *
 * 判据全部用真实临时仓库跑真 git + 调 `GitCoreService` 的真实方法（不 mock git）：
 * 分支切换里最容易错的不是 TypeScript 类型，而是「脏工作树时切分支会不会偷偷带走/覆盖
 * 改动」「远程分支检出会不会误建分支」「失败后仓库有没有被留在奇怪的状态」：
 *
 *   · `branchOverview`：本地 / 远程分支列表 + 当前分支标识 + 上游 ↑↓（对照 git 真值）；
 *   · `switchBranchSafe` / `switchBranch`：**有未提交改动时拒绝切换**（暂存区有内容 /
 *     工作区有改动 / 两者都有 三种）—— 不自动 stash、不自动丢弃、不加 `-f`/`--force`；
 *   · **源码守卫**：切换命令里不得出现 `--force` / `-f` / `--discard-changes`；
 *   · Agent 工作中（idle 门禁）拒绝切换；
 *   · 分支不存在 ⇒ 明确错误（不静默）；切换失败后 HEAD 与工作树不变；
 *   · 切换成功 ⇒ HEAD 真的指向目标分支；远程分支走 `--track`。
 *
 * 服务实例用真实 cordis `Context` 构造（`GitCoreService extends TypertRemoteService`）。
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { GitCoreService, describeDirtyRefusal, apply } from '../src/index.ts'

const scratch = mkdtempSync(join(tmpdir(), 'corum-git-branches-'))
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
  const ctx = new Context()
  return new GitCoreService(ctx)
}

/** 保留行首空格的 `git status --porcelain`（`XY` 第 1 列可能是空格）。 */
function porcelain(repo: string): string {
  return execFileSync('git', ['-C', repo, 'status', '--porcelain'], { stdio: 'pipe', encoding: 'utf8' })
}

/** 建一个带初始提交 + 两条额外分支（`feat/x` 有独有文件）的临时仓库。 */
function makeRepoWithBranches(): { repo: string; git: (...args: string[]) => string } {
  const repo = join(scratch, `repo-${seq++}`)
  mkdirSync(repo, { recursive: true })
  const git = (...args: string[]): string => gitIn(repo, ...args)
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@localhost')
  git('config', 'user.name', 'test')
  git('config', 'core.autocrlf', 'false')
  git('config', 'core.eol', 'lf')
  writeFileSync(join(repo, 'a.txt'), 'a0\n')
  git('add', '-A')
  git('commit', '-q', '--no-verify', '-m', 'init')
  git('switch', '-q', '-c', 'feat/x')
  writeFileSync(join(repo, 'feature.txt'), 'feat\n')
  git('add', '-A')
  git('commit', '-q', '--no-verify', '-m', 'feat: add feature')
  git('switch', '-q', 'main')
  git('switch', '-q', '-c', 'docs/y')
  writeFileSync(join(repo, 'docs.txt'), 'docs\n')
  git('add', '-A')
  git('commit', '-q', '--no-verify', '-m', 'docs: add docs')
  git('switch', '-q', 'main')
  return { repo, git }
}

/** 造「裸远程 + 工作仓库」：work 的 main 已推到 remote，另有 origin/feat/remote 远程分支。 */
function makeRemoteAndWork(): { remote: string; work: string } {
  const root = join(scratch, `pair-${seq++}`)
  mkdirSync(root, { recursive: true })
  const remote = join(root, 'remote.git')
  const work = join(root, 'work')
  mkdirSync(remote, { recursive: true })
  gitIn(remote, 'init', '-q', '--bare', '-b', 'main')
  mkdirSync(work, { recursive: true })
  gitIn(work, 'init', '-q', '-b', 'main')
  gitIn(work, 'config', 'user.email', 'test@localhost')
  gitIn(work, 'config', 'user.name', 'test')
  gitIn(work, 'config', 'core.autocrlf', 'false')
  gitIn(work, 'config', 'core.eol', 'lf')
  writeFileSync(join(work, 'f.txt'), 'l1\n')
  gitIn(work, 'add', '-A')
  gitIn(work, 'commit', '-q', '--no-verify', '-m', 'init')
  gitIn(work, 'remote', 'add', 'origin', remote)
  gitIn(work, 'push', '-q', '-u', 'origin', 'main')
  // 推一条远程分支（之后本地删掉，只在 refs/remotes 里有）
  gitIn(work, 'switch', '-q', '-c', 'feat/remote')
  writeFileSync(join(work, 'remote-branch.txt'), 'rb\n')
  gitIn(work, 'add', '-A')
  gitIn(work, 'commit', '-q', '--no-verify', '-m', 'remote branch commit')
  gitIn(work, 'push', '-q', '-u', 'origin', 'feat/remote')
  gitIn(work, 'switch', '-q', 'main')
  gitIn(work, 'branch', '-D', 'feat/remote')
  return { remote, work }
}

describe('branchOverview —— 本地 / 远程 / 当前分支标识（对照 git 真值）', () => {
  it('本地分支列表与当前标识正确（`current` / `shortHash` / 相对时间）；`feat/x` 与 `docs/y` 都在', async () => {
    const { repo } = makeRepoWithBranches()
    const svc = makeService()
    const overview = await svc.branchOverview(repo)
    expect(overview.isRepo).toBe(true)
    expect(overview.headExists).toBe(true)
    expect(overview.current).toBe('main')
    expect(overview.local.map(b => b.name).sort()).toEqual(['docs/y', 'feat/x', 'main'])
    // 当前分支标识唯一且就是 main
    expect(overview.local.filter(b => b.current).map(b => b.name)).toEqual(['main'])
    // shortHash 与 git rev-parse --short HEAD 一致（main 的）
    const mainHash = gitIn(repo, 'rev-parse', '--short', 'main')
    expect(overview.local.find(b => b.name === 'main')!.shortHash).toBe(mainHash)
    // 无远程 ⇒ remote 为空、本地分支无上游（upstream=null，ahead/behind=0）
    expect(overview.remote).toEqual([])
    for (const branch of overview.local) {
      expect(branch.upstream).toBeNull()
      expect(branch.ahead).toBe(0)
      expect(branch.behind).toBe(0)
    }
  })

  it('★ 远程分支在列表里（`origin/main` / `origin/feat/remote`），当前分支上游与 ↑↓ 正确', async () => {
    const { work } = makeRemoteAndWork()
    const svc = makeService()
    const overview = await svc.branchOverview(work)
    expect(overview.current).toBe('main')
    expect(overview.upstream).toBe('origin/main')
    // 本地只有 main（feat/remote 已删，只在远程）
    expect(overview.local.map(b => b.name)).toEqual(['main'])
    // 远程分支在 remote 里（origin/HEAD 这类符号引用必须排除，否则会多一个点不动的行）
    const remoteNames = overview.remote.map(b => b.name).sort()
    expect(remoteNames).toEqual(['origin/feat/remote', 'origin/main'])
    expect(remoteNames.some(n => n.endsWith('/HEAD'))).toBe(false)
    const mainLocal = overview.local.find(b => b.name === 'main')!
    expect(mainLocal.upstream).toBe('origin/main')
    expect(mainLocal.ahead).toBe(0)
    expect(mainLocal.behind).toBe(0)
  })

  it('★ 本地领先 / 落后读数（`%(upstream:track)`）与 git rev-list 真值一致', async () => {
    const { work } = makeRemoteAndWork()
    const svc = makeService()
    const remotePath = join(work, '..', 'remote.git')
    // 另一个工作仓库 clone 后推 1 条 ⇒ work 落后 1
    const other = join(scratch, `other-${seq++}`)
    gitIn(scratch, '-c', 'core.autocrlf=false', 'clone', '-q', remotePath, other)
    gitIn(other, 'config', 'user.email', 'test@localhost')
    gitIn(other, 'config', 'user.name', 'test')
    gitIn(other, 'config', 'core.autocrlf', 'false')
    gitIn(other, 'config', 'core.eol', 'lf')
    writeFileSync(join(other, 'remote-only.txt'), 'r\n')
    gitIn(other, 'add', '-A')
    gitIn(other, 'commit', '-q', '--no-verify', '-m', 'remote: add')
    gitIn(other, 'push', '-q', 'origin', 'HEAD:refs/heads/main')
    // work 本地提交 1 条 ⇒ 领先 1，fetch 后落后 1
    writeFileSync(join(work, 'local-only.txt'), 'l\n')
    gitIn(work, 'add', '-A')
    gitIn(work, 'commit', '-q', '--no-verify', '-m', 'local: add')
    expect((await svc.fetch(work)).success).toBe(true)
    const overview = await svc.branchOverview(work)
    const expected = gitIn(work, 'rev-list', '--left-right', '--count', 'HEAD...@{upstream}').split('\t').map(Number)
    expect(expected).toEqual([1, 1])
    const mainLocal = overview.local.find(b => b.name === 'main')!
    expect(mainLocal.ahead).toBe(expected[0])
    expect(mainLocal.behind).toBe(expected[1])
    // 顶层读数与分支行一致
    expect(overview.ahead).toBe(1)
    expect(overview.behind).toBe(1)
  })

  it('空仓库（HEAD 未诞生）：isRepo=true / headExists=false / current 取 HEAD 指向名字 / 分支列表为空，不抛错', async () => {
    const repo = join(scratch, `empty-${seq++}`)
    mkdirSync(repo, { recursive: true })
    gitIn(repo, 'init', '-q', '-b', 'main')
    gitIn(repo, 'config', 'core.autocrlf', 'false')
    gitIn(repo, 'config', 'core.eol', 'lf')
    const svc = makeService()
    const overview = await svc.branchOverview(repo)
    expect(overview.isRepo).toBe(true)
    expect(overview.headExists).toBe(false)
    expect(overview.current).toBe('main')
    expect(overview.local).toEqual([])
    expect(overview.remote).toEqual([])
  })

  it('非仓库 ⇒ isRepo=false 空形状（不画假分支）', async () => {
    const notRepo = join(scratch, `not-repo-${seq++}`)
    mkdirSync(notRepo, { recursive: true })
    const svc = makeService()
    const overview = await svc.branchOverview(notRepo)
    expect(overview.isRepo).toBe(false)
    expect(overview.local).toEqual([])
    expect(overview.remote).toEqual([])
  })
})

describe('★ 未提交改动保护 —— 默认拒绝切换（不自动 stash / 不自动丢弃 / 不强切）', () => {
  it('暂存区有内容（已 `git add`）⇒ switchBranchSafe 拒绝，reason=dirty，dirty.staged 列出文件；HEAD 不动', async () => {
    const { repo, git } = makeRepoWithBranches()
    writeFileSync(join(repo, 'a.txt'), 'a0\nstaged\n')
    git('add', '--', 'a.txt')
    const svc = makeService()
    const result = await svc.switchBranchSafe(repo, 'feat/x', false)
    expect(result.success).toBe(false)
    expect(result.switched).toBe(false)
    expect(result.reason).toBe('dirty')
    expect(result.dirty?.staged).toEqual(['a.txt'])
    expect(result.dirty?.unstaged).toEqual([])
    expect(result.error).toMatch(/未提交改动/)
    expect(result.error).toMatch(/暂存区/)
    expect(result.error).toMatch(/不会自动 stash/)
    // HEAD 没动、改动还在（不丢弃）
    expect(git('rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')
    expect(git('diff', '--cached', '--name-only')).toBe('a.txt')
  })

  it('★ 工作区有改动（未 add，含未跟踪文件）⇒ 拒绝，reason=dirty，dirty.unstaged 列出文件；文件内容没丢', async () => {
    const { repo, git } = makeRepoWithBranches()
    writeFileSync(join(repo, 'a.txt'), 'a0\nmodified\n')
    writeFileSync(join(repo, 'untracked.txt'), 'new\n')
    const svc = makeService()
    const result = await svc.switchBranchSafe(repo, 'feat/x', false)
    expect(result.success).toBe(false)
    expect(result.reason).toBe('dirty')
    expect(result.switched).toBe(false)
    expect(result.dirty?.staged).toEqual([])
    expect(result.dirty?.unstaged.sort()).toEqual(['a.txt', 'untracked.txt'])
    expect(result.error).toMatch(/工作区/)
    // 工作区改动原样保留（未被 stash / 丢弃）
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('a0\nmodified\n')
    expect(readFileSync(join(repo, 'untracked.txt'), 'utf8')).toBe('new\n')
    expect(git('rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')
    // 没有 stash 记录（绝不自动 stash）
    expect(git('stash', 'list')).toBe('')
  })

  it('★ 两者都有（同一文件 MM 或不同文件）⇒ 拒绝，两侧都列出', async () => {
    const { repo, git } = makeRepoWithBranches()
    writeFileSync(join(repo, 'a.txt'), 'a0\nstaged\n')
    git('add', '--', 'a.txt')
    // 同一个文件再改一次 ⇒ MM
    writeFileSync(join(repo, 'a.txt'), 'a0\nstaged\nunstaged\n')
    const svc = makeService()
    const result = await svc.switchBranchSafe(repo, 'feat/x', false)
    expect(result.success).toBe(false)
    expect(result.reason).toBe('dirty')
    expect(result.dirty?.staged).toEqual(['a.txt'])
    expect(result.dirty?.unstaged).toEqual(['a.txt'])
    expect(porcelain(repo)).toContain('MM a.txt')
    // 工作树两项改动都在（不丢弃）
    expect(git('diff', '--cached', '--name-only')).toBe('a.txt')
    expect(git('diff', '--name-only')).toBe('a.txt')
    expect(git('rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')
    expect(git('stash', 'list')).toBe('')
  })

  it('★ 旧的 switchBranch 也拒绝未提交改动（同一个保护，不绕过）；工作树干净时成功', async () => {
    const { repo, git } = makeRepoWithBranches()
    const svc = makeService()
    writeFileSync(join(repo, 'a.txt'), 'a0\ndirty\n')
    const blocked = await svc.switchBranch(repo, 'feat/x')
    expect(blocked.success).toBe(false)
    expect(blocked.error).toMatch(/未提交改动/)
    expect(git('rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')
    // 清掉改动后能切
    git('restore', '--', 'a.txt')
    const ok = await svc.switchBranch(repo, 'feat/x')
    expect(ok).toEqual({ success: true })
    expect(git('rev-parse', '--abbrev-ref', 'HEAD')).toBe('feat/x')
  })

  it('describeDirtyRefusal：三种组合文案不同（只暂存 / 只工作区 / 两者都有），文件多时用「等 N 个」收尾', () => {
    expect(describeDirtyRefusal(['a.ts'], [])).toMatch(/暂存区有 1 个改动（a\.ts）/)
    expect(describeDirtyRefusal(['a.ts'], [])).not.toMatch(/工作区有/)
    expect(describeDirtyRefusal([], ['b.ts'])).toMatch(/工作区有 1 个改动（b\.ts）/)
    expect(describeDirtyRefusal([], ['b.ts'])).not.toMatch(/暂存区有/)
    expect(describeDirtyRefusal(['a.ts'], ['b.ts'])).toMatch(/暂存区有 1 个改动.*工作区有 1 个改动/s)
    const many = describeDirtyRefusal([], ['a', 'b', 'c', 'd', 'e', 'f'])
    expect(many).toMatch(/等 6 个/)
  })
})

describe('★ Agent 工作中拒绝切换（idle 门禁，复用 workspaceIdle）', () => {
  it('工作区有会话在跑 ⇒ switchBranchSafe 拒绝，reason=busy；HEAD 不动', async () => {
    const { repo } = makeRepoWithBranches()
    const ctx = new Context()
    // apply(ctx) 注册了 agent/status 监听器（running 记入 runningWorkspaces、idle 移除）
    apply(ctx)
    const svc = ctx.get('gitCore') as GitCoreService
    const fakeAgent = { session: { id: 's1', header: { cwd: repo } } }
    ctx.emit('agent/status', { agent: fakeAgent, status: 'running' })
    const result = await svc.switchBranchSafe(repo, 'feat/x', false)
    expect(result.success).toBe(false)
    expect(result.reason).toBe('busy')
    expect(result.error).toMatch(/Agent 正在该工作区工作/)
    expect(gitIn(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')
    // 会话结束（idle）后可以切
    ctx.emit('agent/status', { agent: fakeAgent, status: 'idle' })
    const ok = await svc.switchBranchSafe(repo, 'feat/x', false)
    expect(ok.success).toBe(true)
    expect(gitIn(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feat/x')
  })
})

describe('★ 切换失败（分支不存在 / 参数注入）⇒ 明确报错，不静默', () => {
  it('本地不存在的分支 ⇒ not-found + 中文错误「分支不存在」；HEAD 不变', async () => {
    const { repo, git } = makeRepoWithBranches()
    const svc = makeService()
    const result = await svc.switchBranchSafe(repo, 'no-such-branch', false)
    expect(result.success).toBe(false)
    expect(result.switched).toBe(false)
    expect(result.reason).toBe('not-found')
    expect(result.error).toMatch(/分支不存在/)
    expect(git('rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')
  })

  it('远程不存在的分支 ⇒ not-found + 错误；HEAD 不变', async () => {
    const { work } = makeRemoteAndWork()
    const svc = makeService()
    const result = await svc.switchBranchSafe(work, 'origin/nope', true)
    expect(result.success).toBe(false)
    expect(result.reason).toBe('not-found')
    expect(result.error).toMatch(/远程分支不存在/)
    expect(gitIn(work, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')
  })

  it('分支名非法（`-f` 等选项注入 / 含 `..`）⇒ invalid-name，不执行任何 git 写', async () => {
    const { repo, git } = makeRepoWithBranches()
    const svc = makeService()
    const headBefore = git('rev-parse', 'HEAD')
    for (const bad of ['-f', '--force', '--orphan', 'a..b', '']) {
      const result = await svc.switchBranchSafe(repo, bad, false)
      expect(result.success, bad).toBe(false)
      expect(result.reason, bad).toBe('invalid-name')
      expect(result.error, bad).toMatch(/不合法/)
    }
    expect(git('rev-parse', 'HEAD')).toBe(headBefore)
  })
})

describe('★ 切换成功 —— HEAD 真的指向目标分支；远程分支走 --track', () => {
  it('本地分支：`switchBranchSafe` 成功 ⇒ `git branch --show-current` 对照一致', async () => {
    const { repo, git } = makeRepoWithBranches()
    const svc = makeService()
    const result = await svc.switchBranchSafe(repo, 'feat/x', false)
    expect(result).toEqual({ success: true, switched: true })
    expect(git('branch', '--show-current')).toBe('feat/x')
    // 分支独有文件在（证明工作树真的换到 feat/x 的树）
    expect(readFileSync(join(repo, 'feature.txt'), 'utf8')).toBe('feat\n')
    // branchOverview 的 current 也更新了
    expect((await svc.branchOverview(repo)).current).toBe('feat/x')
  })

  it('★ 远程分支检出：`switchBranchSafe(name, true)` ⇒ `git switch --track` 建本地分支并切过去', async () => {
    const { work } = makeRemoteAndWork()
    const svc = makeService()
    const result = await svc.switchBranchSafe(work, 'origin/feat/remote', true)
    expect(result).toEqual({ success: true, switched: true })
    expect(gitIn(work, 'branch', '--show-current')).toBe('feat/remote')
    const overview = await svc.branchOverview(work)
    const local = overview.local.find(b => b.name === 'feat/remote')
    expect(local).toBeTruthy()
    expect(local!.current).toBe(true)
    expect(local!.upstream).toBe('origin/feat/remote')
    // 远程独有文件在（证明切到了远程分支的树）
    expect(readFileSync(join(work, 'remote-branch.txt'), 'utf8')).toBe('rb\n')
  })
})

describe('源码守卫 —— 切换分支不得出现强制 / 丢弃语义参数', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  /** 抽出来两个切换方法的**代码体**（去掉注释 —— 注释里会写「不加 --force / 不自动 stash」）。 */
  function switchBody(): string {
    const safeStart = src.indexOf("@Remote('switchBranchSafe')")
    const oldStart = src.indexOf("@Remote('switchBranch')")
    expect(safeStart).toBeGreaterThan(-1)
    expect(oldStart).toBeGreaterThan(-1)
    const end = src.indexOf('private workspaceIdle', oldStart)
    const raw = src.slice(safeStart, end === -1 ? undefined : end)
    return raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  }

  it('切换命令里没有 `--force` / `-f` / `--discard-changes`', () => {
    const body = switchBody()
    expect(body).not.toMatch(/--force/)
    expect(body).not.toMatch(/--discard-changes/)
    expect(body).not.toMatch(/'switch',\s*'-f'/)
    expect(body).not.toMatch(/switch',\s*'.*--force/)
    // 只有 `git switch <branch>` 与 `git switch --track <branch>` 两种形态
    expect(body).toMatch(/remote \? \['switch', '--track', branch\] : \['switch', branch\]/)
  })

  it('切换前守卫齐全：isSafeBranchName + workspaceIdle + 未提交改动检查；不自动 stash / 不丢弃', () => {
    const body = switchBody()
    expect(body).toMatch(/isSafeBranchName\(branch\)/)
    expect(body).toMatch(/this\.workspaceIdle\(path\)/)
    expect(body).toMatch(/describeDirtyWorktree/)
    // 绝不自动 stash / 自动丢弃（代码里不出现 stash 相关命令）
    expect(body).not.toMatch(/stash/)
    expect(body).not.toMatch(/'checkout'/)
  })
})
