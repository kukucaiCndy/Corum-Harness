/**
 * 源代码管理第四阶段「推送 / 拉取 / 抓取」的 **git 语义** 回归（2026-12-31）。
 *
 * 判据全部用真实临时仓库跑真 git + 调 `GitCoreService` 的真实方法（不 mock git）：
 * 远程交互最容易错的不是 TypeScript 类型，而是「pull 默认会不会 rebase / 冲突后仓库
 * 有没有留在冲突态 / push 会不会强推 / 无远程怎么失败」这些只能靠真 git 验的东西：
 *
 *   · `pull` 的命令**必须显式 `--no-rebase`**（源码守卫 + 行为断言：用户 git 配置
 *     `pull.rebase=true` 时不静默 rebase）；
 *   · `push` **不得**出现 `--force` / `-f`（源码守卫 + 行为断言：非快进必须失败）；
 *   · `pull` 冲突 ⇒ **保留冲突现场**（第十阶段 2026-12-31 行为变更：不再自动
 *     `git merge --abort`）——`MERGE_HEAD` 仍在、工作区带冲突标记、返回 `conflict:true`
 *     + `conflictFiles` + `mergeInProgress:true` + 明确错误；显式 `abortMerge` 才回到合并前；
 *   · `push` 非快进 / 无远程 / 无上游 / 远程不可达 ⇒ 明确中文错误，且**不改动任何东西**；
 *   · `aheadBehind` 计算正确（↑N ↓M，对照 `git rev-list --left-right --count`）；
 *   · `fetch` 只改 `refs/remotes/*`、不动 HEAD 与工作树；
 *   · 不回归：`commitStaged`（只提交已暂存）+ `push` 的「提交并推送」组合。
 *
 * 服务实例用真实 cordis `Context` 构造（`GitCoreService extends TypertRemoteService`）。
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { GitCoreService } from '../src/index.ts'

const scratch = mkdtempSync(join(tmpdir(), 'corum-git-remote-'))
afterAll(() => { rmSync(scratch, { recursive: true, force: true }) })

let seq = 0
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0' }

/** 在某个仓库目录跑真 git（带测试身份；不做任何全局配置修改）。 */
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

/** `git status --porcelain`（**保留行首空格** —— XY 第 1 列可能是空格）。 */
function porcelain(repo: string): string {
  return execFileSync('git', ['-C', repo, 'status', '--porcelain'], { stdio: 'pipe', encoding: 'utf8' })
}

/** 写一个文件并提交（带测试身份）。 */
function commitFile(repo: string, file: string, content: string, message: string): string {
  writeFileSync(join(repo, file), content)
  gitIn(repo, 'add', '-A')
  gitIn(repo, 'commit', '-q', '--no-verify', '-m', message)
  return gitIn(repo, 'rev-parse', 'HEAD')
}

/**
 * 造一套「裸远程 + 工作仓库」：
 *   · `remote.git` = 裸仓库（当 remote）；
 *   · `work` = 克隆出来的工作仓库，`main` 有两次初始提交并已 push 到 remote。
 */
function makeRemoteAndWork(): { remote: string; work: string; svc: GitCoreService; other: string } {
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
  writeFileSync(join(work, 'f.txt'), 'l1\nl2\n')
  gitIn(work, 'add', '-A')
  gitIn(work, 'commit', '-q', '--no-verify', '-m', 'init')
  gitIn(work, 'remote', 'add', 'origin', remote)
  gitIn(work, 'push', '-q', '-u', 'origin', 'main')
  // 第二个工作仓库（模拟「别人」）：克隆 remote，用来制造远程新提交 / 冲突。
  const other = join(root, 'other')
  gitIn(root, '-c', 'core.autocrlf=false', 'clone', '-q', remote, other)
  gitIn(other, 'config', 'user.email', 'test@localhost')
  gitIn(other, 'config', 'user.name', 'test')
  gitIn(other, 'config', 'core.autocrlf', 'false')
  gitIn(other, 'config', 'core.eol', 'lf')
  return { remote, work, other, svc: makeService() }
}

/** 从「别人」仓库推一条新提交到远程（让 work 需要 pull 才能追上）。 */
function pushFromOther(other: string, file: string, content: string, message: string): string {
  writeFileSync(join(other, file), content)
  gitIn(other, 'add', '-A')
  gitIn(other, 'commit', '-q', '--no-verify', '-m', message)
  gitIn(other, 'push', '-q', 'origin', 'HEAD:refs/heads/main')
  return gitIn(other, 'rev-parse', 'HEAD')
}

describe('源码守卫 —— pull 必须显式 --no-rebase；push 不得强推', () => {
  // 读源码做静态守卫（行为断言在下面 describe 里，两条都要）。
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')

  it('`pull` 的 git 参数里显式带 `--no-rebase`（且不依赖 git 配置默认值）', () => {
    expect(src).toMatch(/runGitRemote\(path,\s*\['pull',\s*'--no-rebase'/)
    // 不出现「裸 pull」（没有 --no-rebase 的 pull 会跟着用户 pull.rebase 配置走）
    expect(src).not.toMatch(/runGitRemote\(path,\s*\['pull'\]/)
    expect(src).not.toMatch(/'pull',\s*'--rebase'/)
  })

  it('`push` 固定为 `git push` —— 源码里不出现 `--force` / `-f` / `--force-with-lease`', () => {
    expect(src).toMatch(/runGitRemote\(path,\s*\['push'\]\)/)
    expect(src).not.toMatch(/runGitRemote\(path,\s*\['push',\s*'--force/)
    expect(src).not.toMatch(/runGitRemote\(path,\s*\['push',\s*'-f'/)
    expect(src).not.toMatch(/runGitRemote\(path,\s*\['push',\s*'--force-with-lease/)
    // 也不接带强推语义的参数拼接
    expect(src).not.toMatch(/['"]--force['"]/)
    expect(src).not.toMatch(/push',\s*['"]--force/)
  })
})

describe('aheadBehind —— ↑N ↓M 计算（对照 git rev-list --left-right --count）', () => {
  it('无远程仓库：hasRemote=false、ahead/behind=0、upstream=null；非仓库 isRepo=false', async () => {
    const repo = join(scratch, `lone-${seq++}`)
    mkdirSync(repo, { recursive: true })
    gitIn(repo, 'init', '-q', '-b', 'main')
    gitIn(repo, 'config', 'user.email', 'test@localhost')
    gitIn(repo, 'config', 'user.name', 'test')
    gitIn(repo, 'config', 'core.autocrlf', 'false')
    gitIn(repo, 'config', 'core.eol', 'lf')
    writeFileSync(join(repo, 'a.txt'), 'a\n')
    gitIn(repo, 'add', '-A')
    gitIn(repo, 'commit', '-q', '--no-verify', '-m', 'init')
    const svc = makeService()
    const ab = await svc.aheadBehind(repo)
    expect(ab.isRepo).toBe(true)
    expect(ab.branch).toBe('main')
    expect(ab.ahead).toBe(0)
    expect(ab.behind).toBe(0)
    expect(ab.upstream).toBeNull()
    expect(ab.hasRemote).toBe(false)
    expect(ab.headExists).toBe(true)
    const notRepo = join(scratch, `not-repo-${seq++}`)
    mkdirSync(notRepo, { recursive: true })
    expect(await svc.aheadBehind(notRepo)).toMatchObject({ isRepo: false, ahead: 0, behind: 0 })
  })

  it('★ 本地领先 2、落后 1 ⇒ ahead=2 / behind=1（与 git rev-list 输出一致）', async () => {
    const { work, other, svc } = makeRemoteAndWork()
    // 别人先推 1 条（work 落后 1）
    pushFromOther(other, 'remote-only.txt', 'r\n', 'remote: add remote-only')
    // 先 fetch 让 work 的 remote-tracking ref 追上（aheadBehind 只比较本地 ref，不自己去 fetch）
    expect((await svc.fetch(work)).success).toBe(true)
    // work 本地提交 2 条（领先 2）
    commitFile(work, 'f.txt', 'l1\nl2\nlocal1\n', 'local: change 1')
    commitFile(work, 'g.txt', 'g\n', 'local: add g')
    const ab = await svc.aheadBehind(work)
    const expected = gitIn(work, 'rev-list', '--left-right', '--count', 'HEAD...@{upstream}').split('\t').map(Number)
    expect(expected).toEqual([2, 1])
    expect(ab.ahead).toBe(expected[0])
    expect(ab.behind).toBe(expected[1])
    expect(ab.upstream).toBe('origin/main')
    expect(ab.hasRemote).toBe(true)
  })

  it('拉取后 ahead/behind 归零（同步后不再显示 ↑N ↓M）', async () => {
    const { work, other, svc } = makeRemoteAndWork()
    pushFromOther(other, 'remote-only.txt', 'r\n', 'remote: add remote-only')
    expect((await svc.pull(work)).success).toBe(true)
    const ab = await svc.aheadBehind(work)
    expect(ab.ahead).toBe(0)
    expect(ab.behind).toBe(0)
  })
})

describe('fetch —— 只拉远程引用，不动 HEAD 与工作树', () => {
  it('远程有新提交：fetch 后 ahead/behind 变 ↓1，但 HEAD 与工作树完全没动', async () => {
    const { work, other, svc } = makeRemoteAndWork()
    const headBefore = gitIn(work, 'rev-parse', 'HEAD')
    const treeBefore = gitIn(work, 'rev-parse', 'HEAD^{tree}')
    pushFromOther(other, 'remote-only.txt', 'r\n', 'remote: new commit')
    const result = await svc.fetch(work)
    expect(result.success).toBe(true)
    expect(result.hasRemote).toBe(true)
    // 只更新 refs/remotes：HEAD 未动、工作树没有出现 remote-only.txt
    expect(gitIn(work, 'rev-parse', 'HEAD')).toBe(headBefore)
    expect(gitIn(work, 'rev-parse', 'HEAD^{tree}')).toBe(treeBefore)
    expect(() => readFileSync(join(work, 'remote-only.txt'), 'utf8')).toThrow()
    // aheadBehind 反映「落后 1」（fetch 已更新 remote-tracking ref）
    expect((await svc.aheadBehind(work)).behind).toBe(1)
    expect(porcelain(work)).toBe('')
  })

  it('★ 无远程 ⇒ 明确错误「未配置远程仓库」，reason=no-remote', async () => {
    const { work, svc } = makeRemoteAndWork()
    gitIn(work, 'remote', 'remove', 'origin')
    const result = await svc.fetch(work)
    expect(result.success).toBe(false)
    expect(result.reason).toBe('no-remote')
    expect(result.hasRemote).toBe(false)
    expect(result.error).toMatch(/未配置远程仓库/)
  })

  it('远程地址不可达 ⇒ 明确错误「远程仓库不可达」，不改动任何东西', async () => {
    const { work, svc } = makeRemoteAndWork()
    gitIn(work, 'remote', 'set-url', 'origin', join(scratch, 'does-not-exist-remote.git'))
    const headBefore = gitIn(work, 'rev-parse', 'HEAD')
    const result = await svc.fetch(work)
    expect(result.success).toBe(false)
    expect(result.reason).toBe('unreachable')
    expect(result.error).toMatch(/不可达/)
    expect(gitIn(work, 'rev-parse', 'HEAD')).toBe(headBefore)
  })
})

describe('push —— 禁用强推；非快进失败且不改动任何东西', () => {
  it('快进（本地领先）⇒ 推送成功，裸仓库收到该提交', async () => {
    const { remote, work, svc } = makeRemoteAndWork()
    const hash = commitFile(work, 'f.txt', 'l1\nl2\nlocal\n', 'local: commit')
    expect((await svc.aheadBehind(work)).ahead).toBe(1)
    const result = await svc.push(work)
    expect(result.success).toBe(true)
    expect(result.pushed).toBe(true)
    // 裸仓库真的收到了
    expect(gitIn(remote, 'rev-parse', 'refs/heads/main')).toBe(hash)
    expect((await svc.aheadBehind(work)).ahead).toBe(0)
  })

  it('★ 非快进（远程有本地没有的提交）⇒ 失败并说明「先拉取」，不改动任何东西（绝不 force）', async () => {
    const { remote, work, other, svc } = makeRemoteAndWork()
    // 别人先推到远程
    const remoteHead = pushFromOther(other, 'remote-only.txt', 'r\n', 'remote: add')
    // work 本地提交（分叉），尝试 push
    const localHead = commitFile(work, 'f.txt', 'l1\nl2\nlocal\n', 'local: diverge')
    const porcelainBefore = porcelain(work)
    const result = await svc.push(work)
    expect(result.success).toBe(false)
    expect(result.pushed).toBe(false)
    expect(result.reason).toBe('non-fast-forward')
    expect(result.error).toMatch(/非快进/)
    expect(result.error).toMatch(/先拉取/)
    // 远程没被改（没有强推覆盖）
    expect(gitIn(remote, 'rev-parse', 'refs/heads/main')).toBe(remoteHead)
    // 本地 HEAD / 工作树也没被改
    expect(gitIn(work, 'rev-parse', 'HEAD')).toBe(localHead)
    expect(porcelain(work)).toBe(porcelainBefore)
  })

  it('★ 无远程 ⇒ 明确错误「未配置远程仓库」', async () => {
    const { work, svc } = makeRemoteAndWork()
    gitIn(work, 'remote', 'remove', 'origin')
    const result = await svc.push(work)
    expect(result.success).toBe(false)
    expect(result.reason).toBe('no-remote')
    expect(result.error).toMatch(/未配置远程仓库/)
  })

  it('无上游分支（有远程但当前分支没配 upstream）⇒ 明确错误 reason=no-upstream', async () => {
    const { work, svc } = makeRemoteAndWork()
    gitIn(work, 'checkout', '-q', '-b', 'lone')
    const result = await svc.push(work)
    expect(result.success).toBe(false)
    expect(result.reason).toBe('no-upstream')
    expect(result.error).toMatch(/上游/)
  })

  it('远程地址不可达 ⇒ 明确错误「远程仓库不可达」，不改动任何东西', async () => {
    const { work, svc } = makeRemoteAndWork()
    gitIn(work, 'remote', 'set-url', 'origin', join(scratch, 'no-such-remote.git'))
    const headBefore = gitIn(work, 'rev-parse', 'HEAD')
    const result = await svc.push(work)
    expect(result.success).toBe(false)
    expect(result.error).toMatch(/不可达/)
    expect(gitIn(work, 'rev-parse', 'HEAD')).toBe(headBefore)
  })
})

describe('pull —— 显式 --no-rebase；冲突保留现场（第十阶段行为）', () => {
  it('远程有新提交（无冲突）⇒ 快进拉到该提交，ahead/behind 归零', async () => {
    const { work, other, svc } = makeRemoteAndWork()
    const remoteHash = pushFromOther(other, 'remote-only.txt', 'r\n', 'remote: add')
    const result = await svc.pull(work)
    expect(result.success).toBe(true)
    expect(result.conflict).toBe(false)
    expect(result.aborted).toBe(false)
    expect(result.head).toBe(remoteHash)
    expect(readFileSync(join(work, 'remote-only.txt'), 'utf8')).toBe('r\n')
  })

  it('★ 行为断言：用户 git 配置 `pull.rebase=true` 时，pull 也**不**静默 rebase（显式 --no-rebase）', async () => {
    const { work, other, svc } = makeRemoteAndWork()
    // 强制让 git 配置成「默认 rebase」——若实现依赖默认值，这里就会 rebase
    gitIn(work, 'config', 'pull.rebase', 'true')
    // 本地提交 1 条 + 远程提交 1 条（改不同文件，无冲突）
    commitFile(work, 'g.txt', 'g\n', 'local: add g')
    pushFromOther(other, 'remote-only.txt', 'r\n', 'remote: add remote-only')
    const result = await svc.pull(work)
    expect(result.success).toBe(true)
    // rebase 的判据：本地提交的 parent 变了两条（rebase 会重写），merge 的判据：HEAD 是合并提交（2 个 parent）
    const parents = gitIn(work, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').slice(1)
    expect(parents.length).toBe(2) // merge 提交；rebase 会得到 1 个 parent（重放）
    expect(gitIn(work, 'log', '--oneline', '--merges', '-n', '1')).toContain('Merge')
  })

  it('★ 核心（第十阶段行为）：pull 冲突 ⇒ **保留冲突现场**（不自动中止），返回 conflict:true + conflictFiles + mergeInProgress + 明确错误', async () => {
    const { work, other, svc } = makeRemoteAndWork()
    // 两边改同一条内容的同一行 ⇒ 冲突
    pushFromOther(other, 'f.txt', 'l1\nTHEIRS\n', 'remote: conflict change')
    // 本地（未暂存的在制品也放一点，验证保留现场不会把它丢掉）
    writeFileSync(join(work, 'f.txt'), 'l1\nMINE\n')
    commitFile(work, 'wip.txt', 'wip\n', 'local: add wip file')
    writeFileSync(join(work, 'untracked-wip.txt'), 'keep me\n')
    // 再改 f.txt 造冲突（本地提交）
    commitFile(work, 'f.txt', 'l1\nMINE\n', 'local: conflict change')
    const headBefore = gitIn(work, 'rev-parse', 'HEAD')
    const result = await svc.pull(work)
    expect(result.success).toBe(false)
    expect(result.conflict).toBe(true)
    // ⚠️ 第十阶段：不再自动中止（aborted 恒 false），冲突现场留给合并冲突屏
    expect(result.aborted).toBe(false)
    expect(result.mergeInProgress).toBe(true)
    expect(result.conflictFiles).toEqual(['f.txt'])
    expect(result.error).toMatch(/远程有冲突改动，需要手动处理/)
    expect(result.error).toMatch(/保留冲突现场/)
    // 冲突现场**保留**：MERGE_HEAD 在、HEAD 未动、文件带冲突标记、index 有 unmerged 条目
    expect(gitIn(work, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD')).toBeTruthy()
    expect(gitIn(work, 'rev-parse', 'HEAD')).toBe(headBefore)
    const conflicted = readFileSync(join(work, 'f.txt'), 'utf8')
    expect(conflicted).toContain('<<<<<<<')
    expect(conflicted).toContain('MINE')
    expect(conflicted).toContain('THEIRS')
    expect(conflicted).toContain('>>>>>>>')
    expect(porcelain(work)).toContain('UU f.txt')
    // 未跟踪在制品还在（保留现场不会误删）
    expect(readFileSync(join(work, 'untracked-wip.txt'), 'utf8')).toBe('keep me\n')
    // 合并冲突屏的数据面（conflictStatus）能立刻读到该冲突，三方内容正确
    const status = await svc.conflictStatus(work)
    expect(status.mergeInProgress).toBe(true)
    // 合并来源：pull 自己的上游分支时 `incoming` 用上游名（稿面芯片 `main ← origin/main` 同源）
    expect(status.incoming).toBe('origin/main')
    expect(status.upstream).toBe('origin/main')
    expect(status.files.map(f => f.path)).toEqual(['f.txt'])
    expect(status.files[0]!.base).toEqual({ exists: true, text: 'l1\nl2\n' })
    expect(status.files[0]!.ours).toEqual({ exists: true, text: 'l1\nMINE\n' })
    expect(status.files[0]!.theirs).toEqual({ exists: true, text: 'l1\nTHEIRS\n' })
    expect(status.files[0]!.conflictCount).toBe(1)
  })

  it('★ 冲突后：显式 `abortMerge` 是逃生口，回到合并前；之后再拉能拉到远程提交', async () => {
    const { work, other, svc } = makeRemoteAndWork()
    const remoteHash = pushFromOther(other, 'f.txt', 'l1\nTHEIRS\n', 'remote: conflict change')
    commitFile(work, 'f.txt', 'l1\nMINE\n', 'local: conflict change')
    const headBefore = gitIn(work, 'rev-parse', 'HEAD')
    const conflict = await svc.pull(work)
    expect(conflict.conflict).toBe(true)
    expect(conflict.aborted).toBe(false)
    // 逃生口：放弃合并（前端二次确认后调用；host 做护栏 + `git merge --abort` + 校验）
    const aborted = await svc.abortMerge(work)
    expect(aborted.success).toBe(true)
    expect(aborted.aborted).toBe(true)
    expect(aborted.restored).toBe(true)
    expect(aborted.previousHead).toBe(headBefore)
    expect(aborted.head).toBe(headBefore)
    expect(gitIn(work, 'rev-parse', 'HEAD')).toBe(headBefore)
    expect(() => gitIn(work, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD')).toThrow()
    expect(gitIn(work, 'ls-files', '--unmerged')).toBe('')
    expect(readFileSync(join(work, 'f.txt'), 'utf8')).toBe('l1\nMINE\n')
    // 回到合并前之后再拉：本地先撤销冲突提交 ⇒ 能快进到远程提交
    gitIn(work, 'reset', '-q', '--hard', 'HEAD~1')
    const second = await svc.pull(work)
    expect(second.success).toBe(true)
    expect(second.head).toBe(remoteHash)
    expect(readFileSync(join(work, 'f.txt'), 'utf8')).toBe('l1\nTHEIRS\n')
  })

  it('★ 无远程 ⇒ 明确错误「未配置远程仓库，无法拉取」', async () => {
    const { work, svc } = makeRemoteAndWork()
    gitIn(work, 'remote', 'remove', 'origin')
    const result = await svc.pull(work)
    expect(result.success).toBe(false)
    expect(result.reason).toBe('no-remote')
    expect(result.error).toMatch(/未配置远程仓库/)
    expect(result.conflict).toBe(false)
  })

  it('无上游分支（有远程但当前分支没配 upstream）⇒ 明确错误 reason=no-upstream', async () => {
    const { work, svc } = makeRemoteAndWork()
    gitIn(work, 'checkout', '-q', '-b', 'lone')
    const result = await svc.pull(work)
    expect(result.success).toBe(false)
    expect(result.reason).toBe('no-upstream')
    expect(result.error).toMatch(/上游/)
  })

  it('仓库已处于未结清的合并中 ⇒ 拒绝 pull（不去中止用户原现场）', async () => {
    const { work, other, svc } = makeRemoteAndWork()
    pushFromOther(other, 'f.txt', 'l1\nTHEIRS\n', 'remote: change')
    commitFile(work, 'f.txt', 'l1\nMINE\n', 'local: change')
    // 先 fetch 让 work 看到远程提交，再手动制造一次冲突合并并保留 MERGE_HEAD
    gitIn(work, 'fetch', '-q', 'origin')
    try { gitIn(work, 'merge', '--no-edit', 'origin/main') } catch { /* 预期冲突 */ }
    expect(gitIn(work, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD')).toBeTruthy()
    const result = await svc.pull(work)
    expect(result.success).toBe(false)
    expect(result.reason).toBe('in-progress')
    expect(result.error).toMatch(/合并/)
    // 用户原本的 MERGE_HEAD 仍在（我们没动它）
    expect(gitIn(work, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD')).toBeTruthy()
  })

  it('空仓库（无 HEAD）pull 无远程 ⇒ 明确错误，不崩', async () => {
    const repo = join(scratch, `empty-${seq++}`)
    mkdirSync(repo, { recursive: true })
    gitIn(repo, 'init', '-q', '-b', 'main')
    gitIn(repo, 'config', 'user.email', 'test@localhost')
    gitIn(repo, 'config', 'user.name', 'test')
    gitIn(repo, 'config', 'core.autocrlf', 'false')
    gitIn(repo, 'config', 'core.eol', 'lf')
    const svc = makeService()
    const result = await svc.pull(repo)
    expect(result.success).toBe(false)
    expect(result.reason).toBe('no-remote')
    expect(result.error).toMatch(/未配置远程仓库/)
  })
})

describe('「提交并推送」= commitStaged（只提交已暂存）+ push（第四阶段不新写提交逻辑）', () => {
  it('★ 已暂存 a.txt、未暂存 b.txt ⇒ commitStaged + push 后：远程只多一个带 a.txt 的提交，b.txt 的未暂存改动仍在工作区', async () => {
    const { remote, work, svc } = makeRemoteAndWork()
    writeFileSync(join(work, 'a.txt'), 'a-new\n')
    writeFileSync(join(work, 'b.txt'), 'b-new\n')
    // 只暂存 a.txt
    expect(await svc.stageFiles(work, ['a.txt'])).toEqual({ success: true })
    // 「提交并推送」= commitStaged + push（前端 EditorColumn 是这两步；此处验 host 语义）
    const commit = await svc.commitStaged(work, 'feat: 只提交已暂存')
    expect(commit.success).toBe(true)
    const pushed = await svc.push(work)
    expect(pushed.success).toBe(true)
    // 远程收到该提交
    expect(gitIn(remote, 'rev-parse', 'refs/heads/main')).toBe(gitIn(work, 'rev-parse', 'HEAD'))
    // 提交里只有 a.txt（b.txt 未暂存，没被捎带）
    const files = gitIn(remote, 'show', '--name-only', '-z', '--format=', 'HEAD').split('\0').filter(Boolean)
    expect(files).toEqual(['a.txt'])
    // b.txt 的未暂存改动仍在工作区
    expect(readFileSync(join(work, 'b.txt'), 'utf8')).toBe('b-new\n')
    expect(porcelain(work)).toContain('?? b.txt')
  })
})
