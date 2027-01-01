/**
 * 合并冲突（S17 `ndlfb`）四个接口的 **git 语义 + 安全护栏** 回归（2026-12-31 第十阶段）。
 *
 * 判据全部用真实临时仓库跑真 git + 调 `GitCoreService` 的真实方法（不 mock git）——
 * 合并冲突涉及「用哪一侧覆盖另一侧」，选错会丢改动，凭印象写最危险：
 *   · `conflictStatus`：合并中 / 无冲突 / 非仓库 三态；三方内容（base / ours / theirs）
 *     与冲突标记位置；
 *   · `resolveConflictFile`：**逐文件**显式选择（ours / theirs / manual）写盘 + `git add`
 *     标记已解决；**只动该文件**（其它冲突文件与无冲突文件原样）；被覆盖的另一侧内容
 *     回传在 `discarded` 里（不静默丢失）；解决前两侧内容可读回；
 *   · `finishMerge`：有 unmerged 条目时**提前拒绝**（`unresolved` + conflictFiles）；
 *     全部解决后生成合并提交；
 *   · `abortMerge`：回到合并前（HEAD / 工作树 / porcelain 快照一致）；
 *   · 护栏：路径护栏（`../` / `-f` / 绝对路径 / 非冲突文件）在调 git 前被拒；
 *     非法解决方式 / 手动缺内容被拒；Agent 工作中写方法全部 `busy`（只读 `conflictStatus` 仍可读）；
 *   · 源码守卫：冲突代码体里不得出现 `--force` / `-f` / `checkout --ours` / `checkout --theirs`。
 *
 * 所有仓库建在 `os.tmpdir()` 下，结束即删；不碰本仓库、不推任何远程。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { GitCoreService, apply, parseConflictMarkers } from '../src/index.ts'

const scratch = mkdtempSync(join(tmpdir(), 'corum-git-conflict-'))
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

/** 非 git 目录。 */
function makePlainDir(): string {
  const dir = join(scratch, `plain-${seq++}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** 单文件冲突仓库的公共形状（验 abort 用的操作前快照也在里面）。 */
interface ConflictRepo {
  repo: string
  git: (...args: string[]) => string
  /** 合并前的 HEAD（main 上的本地提交）。 */
  preMergeHead: string
  /** 合并前的工作树快照（path → 内容；只收已知文件）。 */
  preMergeFiles: Record<string, string>
  /** 合并前的 porcelain 原文（未 trim）。 */
  preMergePorcelain: string
}

/** 每侧内容的标记文本（与 `.pen` S17 的当前 / 传入语义同形）。 */
const BASE_SHARED = 'line1\nBASE-SHARED\nline3\n'
const OURS_SHARED = 'line1\nMAIN-SHARED\nline3\n'
const THEIRS_SHARED = 'line1\nFEAT-SHARED\nline3\n'
const BASE_OTHER = 'other1\nBASE-OTHER\nother3\n'
const OURS_OTHER = 'other1\nMAIN-OTHER\nother3\n'
const THEIRS_OTHER = 'other1\nFEAT-OTHER\nother3\n'
const CLEAN_FILE = 'keep me untouched\n'

/**
 * 造一个**真实**合并冲突场景：
 *   · 两个冲突文件（`shared.txt` / `other.txt`：两侧改同一行）
 *   · 一个无冲突文件（`keep.txt`：合并后原样，验「不得动其它文件」）
 *   · 一个仅传入侧新增的文件（`feature-only.txt`：合并冲突时已在 index 里）
 * 合并停在「冲突未解决」现场（MERGE_HEAD + unmerged 条目 + 冲突标记）。
 */
function makeConflictRepo(): ConflictRepo {
  const repo = join(scratch, `conflict-${seq++}`)
  mkdirSync(repo, { recursive: true })
  const git = (...args: string[]): string => gitIn(repo, ...args)
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@localhost')
  git('config', 'user.name', 'test')
  git('config', 'core.autocrlf', 'false')
  git('config', 'core.eol', 'lf')
  writeFileSync(join(repo, 'shared.txt'), BASE_SHARED)
  writeFileSync(join(repo, 'other.txt'), BASE_OTHER)
  writeFileSync(join(repo, 'keep.txt'), CLEAN_FILE)
  git('add', '-A')
  git('commit', '-q', '--no-verify', '-m', 'init')
  // feature 侧改两个文件 + 加一个新文件
  git('checkout', '-q', '-b', 'feature')
  writeFileSync(join(repo, 'shared.txt'), THEIRS_SHARED)
  writeFileSync(join(repo, 'other.txt'), THEIRS_OTHER)
  writeFileSync(join(repo, 'feature-only.txt'), 'from feature\n')
  git('add', '-A')
  git('commit', '-q', '--no-verify', '-m', 'feature: theirs')
  // main 侧改同一行
  git('checkout', '-q', 'main')
  writeFileSync(join(repo, 'shared.txt'), OURS_SHARED)
  writeFileSync(join(repo, 'other.txt'), OURS_OTHER)
  git('add', '-A')
  git('commit', '-q', '--no-verify', '-m', 'main: ours')
  const preMergeHead = git('rev-parse', 'HEAD')
  const preMergeFiles = {
    'shared.txt': readFileSync(join(repo, 'shared.txt'), 'utf8'),
    'other.txt': readFileSync(join(repo, 'other.txt'), 'utf8'),
    'keep.txt': readFileSync(join(repo, 'keep.txt'), 'utf8'),
  }
  const preMergePorcelain = porcelain(repo)
  // 合并 ⇒ 冲突（execFileSync 在 exit 1 时抛错，预期内）
  try { git('merge', '--no-edit', 'feature') } catch { /* 预期冲突 */ }
  return { repo, git, preMergeHead, preMergeFiles, preMergePorcelain }
}

describe('纯函数：parseConflictMarkers', () => {
  it('解析 `<<<<<<<` → `=======` → `>>>>>>>` 的行号（1 起），多块各自独立', () => {
    const text = [
      'l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7',
      '<<<<<<< HEAD',
      'MINE',
      '=======',
      'THEIRS',
      '>>>>>>> feature',
    ].join('\n')
    expect(parseConflictMarkers(text)).toEqual([{ startLine: 8, separatorLine: 10, endLine: 12 }])
  })

  it('无冲突标记 ⇒ 空数组；未闭合的块不计入；代码里缩进的 `=======` 不算分隔', () => {
    expect(parseConflictMarkers('a\nb\nc\n')).toEqual([])
    expect(parseConflictMarkers('<<<<<<< HEAD\nMINE\n=======\nTHEIRS\n')).toEqual([])
    const indented = ['<<<<<<< HEAD', 'MINE', '    =======', '=======', 'THEIRS', '>>>>>>> feature'].join('\n')
    // `    =======` 缩进不算分隔（`startsWith` 判据），真正的 `=======` 才分隔
    expect(parseConflictMarkers(indented)).toEqual([{ startLine: 1, separatorLine: 4, endLine: 6 }])
  })
})

describe('conflictStatus —— 三态（合并中 / 无冲突 / 非仓库）', () => {
  it('★ 合并中：mergeInProgress=true + 2 个冲突文件 + 无冲突文件不在列表里', async () => {
    const { repo } = makeConflictRepo()
    const svc = makeService()
    const status = await svc.conflictStatus(repo)
    expect(status.success).toBe(true)
    expect(status.isRepo).toBe(true)
    expect(status.mergeInProgress).toBe(true)
    expect(status.branch).toBe('main')
    expect(status.operation).toBe('合并')
    expect(status.files.map(f => f.path)).toEqual(['other.txt', 'shared.txt'])
    expect(status.files.some(f => f.path === 'keep.txt')).toBe(false)
    expect(status.files.some(f => f.path === 'feature-only.txt')).toBe(false)
    // 冲突标记位置（两侧各 1 个冲突块）
    for (const file of status.files) {
      expect(file.conflictCount).toBe(1)
      expect(file.binary).toBe(false)
      expect(file.markers).toHaveLength(1)
      expect(file.markers[0]!.startLine).toBeGreaterThan(0)
      expect(file.markers[0]!.separatorLine).toBeGreaterThan(file.markers[0]!.startLine)
      expect(file.markers[0]!.endLine).toBeGreaterThan(file.markers[0]!.separatorLine)
    }
    // mergeHead 是短 hash
    expect(status.mergeHead).toMatch(/^[0-9a-f]{4,}$/)
  })

  it('★ 三方内容正确：base = 共同祖先 / ours = 当前分支 / theirs = 传入侧；工作区含冲突标记', async () => {
    const { repo } = makeConflictRepo()
    const svc = makeService()
    const status = await svc.conflictStatus(repo)
    const shared = status.files.find(f => f.path === 'shared.txt')!
    expect(shared.base).toEqual({ exists: true, text: BASE_SHARED })
    expect(shared.ours).toEqual({ exists: true, text: OURS_SHARED })
    expect(shared.theirs).toEqual({ exists: true, text: THEIRS_SHARED })
    const other = status.files.find(f => f.path === 'other.txt')!
    expect(other.base).toEqual({ exists: true, text: BASE_OTHER })
    expect(other.ours).toEqual({ exists: true, text: OURS_OTHER })
    expect(other.theirs).toEqual({ exists: true, text: THEIRS_OTHER })
    // 工作区当前内容 = 冲突标记文本（含两侧内容）
    expect(shared.worktree).toContain('<<<<<<<')
    expect(shared.worktree).toContain('MAIN-SHARED')
    expect(shared.worktree).toContain('FEAT-SHARED')
    expect(shared.worktree).toContain('>>>>>>>')
    // 三方内容来自 index stage，不是工作区文件（三份互不相同）
    expect(new Set([shared.base.text, shared.ours.text, shared.theirs.text]).size).toBe(3)
  })

  it('无冲突（正常仓库、未在合并中）⇒ mergeInProgress=false、files=[]、operation=null', async () => {
    const { repo } = makeConflictRepo()
    // abort 回到无合并状态
    gitIn(repo, 'merge', '--abort')
    const svc = makeService()
    const status = await svc.conflictStatus(repo)
    expect(status.success).toBe(true)
    expect(status.isRepo).toBe(true)
    expect(status.mergeInProgress).toBe(false)
    expect(status.operation).toBeNull()
    expect(status.files).toEqual([])
    expect(status.incoming).toBe('')
  })

  it('非仓库 ⇒ isRepo=false 空形状（不抛错、不画假冲突）', async () => {
    const dir = makePlainDir()
    const svc = makeService()
    const status = await svc.conflictStatus(dir)
    expect(status.success).toBe(true)
    expect(status.isRepo).toBe(false)
    expect(status.mergeInProgress).toBe(false)
    expect(status.files).toEqual([])
  })
})

describe('resolveConflictFile —— 逐文件显式选择（ours / theirs / manual）', () => {
  it('★ 「用我们的」：只覆盖该文件（内容 = ours）、`git add` 标记已解决；另一侧内容可读回且回传在 `discarded` 里；其它冲突文件与无冲突文件原样', async () => {
    const { repo } = makeConflictRepo()
    const svc = makeService()
    // 写盘前：另一侧（theirs）内容可从 conflictStatus 读回
    const before = await svc.conflictStatus(repo)
    const sharedBefore = before.files.find(f => f.path === 'shared.txt')!
    expect(sharedBefore.theirs.text).toBe(THEIRS_SHARED)
    const keepBefore = readFileSync(join(repo, 'keep.txt'), 'utf8')
    const otherBefore = readFileSync(join(repo, 'other.txt'), 'utf8')
    // 用我们的解决 shared.txt
    const result = await svc.resolveConflictFile(repo, 'shared.txt', { kind: 'ours' })
    expect(result).toMatchObject({ success: true, file: 'shared.txt', kind: 'ours', resolved: true, deleted: false, remaining: 1 })
    // 工作区文件 = ours
    expect(readFileSync(join(repo, 'shared.txt'), 'utf8')).toBe(OURS_SHARED)
    // 另一侧内容没有丢失：回传在 discarded 里
    expect(result.discarded).toEqual({ side: 'theirs', text: THEIRS_SHARED })
    // 已解决：不在 unmerged 列表里（git add 生效），porcelain 变成 `M  shared.txt`
    const after = await svc.conflictStatus(repo)
    expect(after.files.map(f => f.path)).toEqual(['other.txt'])
    expect(after.mergeInProgress).toBe(true)
    // 只动了该文件：另一个冲突文件与无冲突文件原样
    expect(readFileSync(join(repo, 'other.txt'), 'utf8')).toBe(otherBefore)
    expect(readFileSync(join(repo, 'keep.txt'), 'utf8')).toBe(keepBefore)
  })

  it('★ 「用他们的」：只覆盖该文件（内容 = theirs）并 `git add`；ours 内容回传在 `discarded` 里', async () => {
    const { repo } = makeConflictRepo()
    const svc = makeService()
    const result = await svc.resolveConflictFile(repo, 'other.txt', { kind: 'theirs' })
    expect(result).toMatchObject({ success: true, file: 'other.txt', kind: 'theirs', resolved: true, deleted: false, remaining: 1 })
    expect(readFileSync(join(repo, 'other.txt'), 'utf8')).toBe(THEIRS_OTHER)
    expect(result.discarded).toEqual({ side: 'ours', text: OURS_OTHER })
    // shared.txt 仍是冲突原样（不会被顺手改）
    const after = await svc.conflictStatus(repo)
    expect(after.files.map(f => f.path)).toEqual(['shared.txt'])
    expect(readFileSync(join(repo, 'shared.txt'), 'utf8')).toContain('<<<<<<<')
  })

  it('手动编辑：写入自定义内容 + `git add` 标记已解决（discarded 两侧为空）', async () => {
    const { repo } = makeConflictRepo()
    const svc = makeService()
    const custom = 'line1\nMERGED-BY-HAND\nline3\n'
    const result = await svc.resolveConflictFile(repo, 'shared.txt', { kind: 'manual', content: custom })
    expect(result).toMatchObject({ success: true, file: 'shared.txt', kind: 'manual', resolved: true, deleted: false, remaining: 1 })
    expect(readFileSync(join(repo, 'shared.txt'), 'utf8')).toBe(custom)
    expect(result.discarded).toEqual({ side: null, text: '' })
    const after = await svc.conflictStatus(repo)
    expect(after.files.map(f => f.path)).toEqual(['other.txt'])
    // 工作区留下的就是用户写的原文（不再含冲突标记）
    expect(readFileSync(join(repo, 'shared.txt'), 'utf8')).not.toContain('<<<<<<<')
  })
})

describe('finishMerge —— 未解决完拒绝 / 全部解决后生成合并提交', () => {
  it('★ 仍有 unmerged 条目 ⇒ 拒绝（reason=unresolved + 列出冲突文件），不产生提交、MERGE_HEAD 仍在', async () => {
    const { repo } = makeConflictRepo()
    const svc = makeService()
    const headBefore = gitIn(repo, 'rev-parse', 'HEAD')
    await svc.resolveConflictFile(repo, 'shared.txt', { kind: 'ours' })
    const result = await svc.finishMerge(repo)
    expect(result.success).toBe(false)
    expect(result.reason).toBe('unresolved')
    expect(result.conflictFiles).toEqual(['other.txt'])
    expect(result.error).toMatch(/还有 1 个冲突文件未解决/)
    expect(result.error).toContain('other.txt')
    // 没有产生提交、合并仍在进行
    expect(gitIn(repo, 'rev-parse', 'HEAD')).toBe(headBefore)
    expect(gitIn(repo, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD')).toBeTruthy()
  })

  it('★ 全部解决后成功（生成合并提交，两个 parent；MERGE_HEAD 消失，冲突文件内容为所选结果）', async () => {
    const { repo, preMergeHead } = makeConflictRepo()
    const svc = makeService()
    await svc.resolveConflictFile(repo, 'shared.txt', { kind: 'ours' })
    await svc.resolveConflictFile(repo, 'other.txt', { kind: 'manual', content: 'other1\nBOTH-OTHER\nother3\n' })
    const result = await svc.finishMerge(repo, 'Merge feature into main')
    expect(result.success, result.error ?? '').toBe(true)
    expect(result.conflictFiles).toEqual([])
    expect(result.commitHash).toMatch(/^[0-9a-f]{4,}$/)
    // HEAD 前进了，是合并提交（2 个 parent，第一个是合并前的 main）
    const head = gitIn(repo, 'rev-parse', 'HEAD')
    expect(head).not.toBe(preMergeHead)
    const parents = gitIn(repo, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').slice(1)
    expect(parents).toHaveLength(2)
    expect(parents[0]).toBe(preMergeHead)
    // MERGE_HEAD 消失、无 unmerged、提交信息 = 传入的 message
    expect(() => gitIn(repo, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD')).toThrow()
    expect(gitIn(repo, 'log', '-1', '--format=%s')).toBe('Merge feature into main')
    expect(gitIn(repo, 'ls-files', '--unmerged')).toBe('')
    // 结果文件内容 = 所选结果；无冲突文件保持原样；传入侧新增文件被合入
    expect(readFileSync(join(repo, 'shared.txt'), 'utf8')).toBe(OURS_SHARED)
    expect(readFileSync(join(repo, 'other.txt'), 'utf8')).toBe('other1\nBOTH-OTHER\nother3\n')
    expect(readFileSync(join(repo, 'keep.txt'), 'utf8')).toBe(CLEAN_FILE)
    expect(readFileSync(join(repo, 'feature-only.txt'), 'utf8')).toBe('from feature\n')
  })

  it('无 message 时用 `--no-edit`（保留 git 准备的合并说明）；非合并中 ⇒ no-merge 拒绝', async () => {
    const { repo } = makeConflictRepo()
    const svc = makeService()
    await svc.resolveConflictFile(repo, 'shared.txt', { kind: 'ours' })
    await svc.resolveConflictFile(repo, 'other.txt', { kind: 'theirs' })
    const result = await svc.finishMerge(repo)
    expect(result.success, result.error ?? '').toBe(true)
    expect(gitIn(repo, 'log', '-1', '--format=%s')).toMatch(/^Merge branch 'feature'/)
    // 已不在合并中 ⇒ 再次 finishMerge 被拒
    const again = await svc.finishMerge(repo)
    expect(again.success).toBe(false)
    expect(again.reason).toBe('no-merge')
  })
})

describe('abortMerge —— 放弃合并，回到合并前', () => {
  it('★ 合并中 abort：HEAD / 工作树 / porcelain 快照回到合并前；MERGE_HEAD 与 unmerged 消失；无冲突文件与新增文件回滚', async () => {
    const { repo, preMergeHead, preMergeFiles, preMergePorcelain } = makeConflictRepo()
    const svc = makeService()
    // 先解决一个文件（模拟「已经做了解决工作」——abort 会丢弃它）
    await svc.resolveConflictFile(repo, 'shared.txt', { kind: 'ours' })
    const result = await svc.abortMerge(repo)
    expect(result).toMatchObject({ success: true, aborted: true, restored: true, previousHead: preMergeHead, head: preMergeHead })
    // 回到合并前：HEAD 未动、无 MERGE_HEAD、无 unmerged、porcelain 与合并前一致
    expect(gitIn(repo, 'rev-parse', 'HEAD')).toBe(preMergeHead)
    expect(() => gitIn(repo, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD')).toThrow()
    expect(gitIn(repo, 'ls-files', '--unmerged')).toBe('')
    expect(porcelain(repo)).toBe(preMergePorcelain)
    // 工作树文件恢复为合并前（本地 side）内容；冲突标记消失；传入侧新增文件被回滚
    expect(readFileSync(join(repo, 'shared.txt'), 'utf8')).toBe(preMergeFiles['shared.txt'])
    expect(readFileSync(join(repo, 'other.txt'), 'utf8')).toBe(preMergeFiles['other.txt'])
    expect(readFileSync(join(repo, 'keep.txt'), 'utf8')).toBe(preMergeFiles['keep.txt'])
    expect(readFileSync(join(repo, 'shared.txt'), 'utf8')).not.toContain('<<<<<<<')
    expect(existsSync(join(repo, 'feature-only.txt'))).toBe(false)
    // 冲突状态回到「无冲突」
    const status = await svc.conflictStatus(repo)
    expect(status.mergeInProgress).toBe(false)
    expect(status.files).toEqual([])
  })

  it('未在合并中 ⇒ no-merge 拒绝（不谎报成功、不动仓库）', async () => {
    const { repo } = makeConflictRepo()
    const svc = makeService()
    await svc.abortMerge(repo)
    const again = await svc.abortMerge(repo)
    expect(again.success).toBe(false)
    expect(again.reason).toBe('no-merge')
    expect(again.aborted).toBe(false)
  })
})

describe('★ 护栏：路径 / 解决方式 / 非冲突文件（在调 git 之前就被拒，仓库零变化）', () => {
  it('resolveConflictFile：越界 / 选项形态 / 绝对路径 / 非法 kind / 手动缺内容 / 非冲突文件 全部被拒', async () => {
    const { repo } = makeConflictRepo()
    const svc = makeService()
    const beforePorcelain = porcelain(repo)
    const sharedBefore = readFileSync(join(repo, 'shared.txt'), 'utf8')
    const keepBefore = readFileSync(join(repo, 'keep.txt'), 'utf8')
    for (const badPath of ['../shared.txt', 'src/../../etc/passwd', '-f', '--ours', '/etc/passwd', '', '  ']) {
      const result = await svc.resolveConflictFile(repo, badPath, { kind: 'ours' })
      expect(result.success, `应拒绝路径「${badPath}」`).toBe(false)
      expect(result.reason).toBe('invalid-path')
      expect(result.resolved).toBe(false)
    }
    // 非法解决方式
    const badKind = await svc.resolveConflictFile(repo, 'shared.txt', { kind: 'force' })
    expect(badKind.success).toBe(false)
    expect(badKind.reason).toBe('invalid-resolution')
    const noKind = await svc.resolveConflictFile(repo, 'shared.txt', {})
    expect(noKind.success).toBe(false)
    expect(noKind.reason).toBe('invalid-resolution')
    // 手动缺内容
    const noContent = await svc.resolveConflictFile(repo, 'shared.txt', { kind: 'manual' })
    expect(noContent.success).toBe(false)
    expect(noContent.reason).toBe('invalid-content')
    // 非冲突文件（keep.txt）⇒ 拒绝，且文件与仓库零变化
    const notConflicted = await svc.resolveConflictFile(repo, 'keep.txt', { kind: 'ours' })
    expect(notConflicted.success).toBe(false)
    expect(notConflicted.reason).toBe('not-conflicted')
    expect(readFileSync(join(repo, 'keep.txt'), 'utf8')).toBe(keepBefore)
    // 仓库零变化
    expect(porcelain(repo)).toBe(beforePorcelain)
    expect(readFileSync(join(repo, 'shared.txt'), 'utf8')).toBe(sharedBefore)
    // 非仓库 ⇒ not-repo
    const dir = makePlainDir()
    const nonRepo = await svc.resolveConflictFile(dir, 'shared.txt', { kind: 'ours' })
    expect(nonRepo.success).toBe(false)
    expect(nonRepo.reason).toBe('not-repo')
  })

  it('finishMerge / abortMerge：非仓库 ⇒ not-repo；无合并 ⇒ no-merge（不抛错、不写盘）', async () => {
    const dir = makePlainDir()
    const svc = makeService()
    expect((await svc.finishMerge(dir)).reason).toBe('not-repo')
    expect((await svc.abortMerge(dir)).reason).toBe('not-repo')
    const { repo } = makeConflictRepo()
    gitIn(repo, 'merge', '--abort')
    const finished = await svc.finishMerge(repo)
    expect(finished.success).toBe(false)
    expect(finished.reason).toBe('no-merge')
    expect(finished.conflictFiles).toEqual([])
  })
})

describe('★ Agent 工作中拒绝写操作（idle 门禁，复用 workspaceIdle）', () => {
  it('工作区有会话在跑 ⇒ resolveConflictFile / finishMerge / abortMerge 全部 `busy`；只读 conflictStatus 仍可读、冲突现场原样', async () => {
    const { repo } = makeConflictRepo()
    const ctx = new Context()
    apply(ctx)
    const svc = ctx.get('gitCore') as GitCoreService
    const fakeAgent = { session: { id: 'conflict-s1', header: { cwd: repo } } }
    ctx.emit('agent/status', { agent: fakeAgent, status: 'running' })
    const sharedBefore = readFileSync(join(repo, 'shared.txt'), 'utf8')
    const resolved = await svc.resolveConflictFile(repo, 'shared.txt', { kind: 'ours' })
    expect(resolved.success).toBe(false)
    expect(resolved.reason).toBe('busy')
    expect(resolved.error).toMatch(/Agent 正在该工作区工作/)
    const finished = await svc.finishMerge(repo)
    expect(finished.success).toBe(false)
    expect(finished.reason).toBe('busy')
    const aborted = await svc.abortMerge(repo)
    expect(aborted.success).toBe(false)
    expect(aborted.reason).toBe('busy')
    // 只读的 conflictStatus 不被拦（仍能读到冲突）
    const status = await svc.conflictStatus(repo)
    expect(status.mergeInProgress).toBe(true)
    expect(status.files.map(f => f.path)).toEqual(['other.txt', 'shared.txt'])
    // 冲突现场原样（写操作全被拒 ⇒ 一个字节没动）
    expect(readFileSync(join(repo, 'shared.txt'), 'utf8')).toBe(sharedBefore)
    expect(gitIn(repo, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD')).toBeTruthy()
  })
})

describe('源码守卫 —— 合并冲突代码体里不得出现批量覆盖 / 强制参数', () => {
  it('不含 `--force` / `-f` / `checkout --ours` / `checkout --theirs`（剥注释后再判）', () => {
    const strip = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    const backend = readFileSync(join(process.cwd(), 'src/index.ts'), 'utf8')
    const start = backend.indexOf("@Remote('conflictStatus')")
    const end = backend.indexOf('private async isUntrackedFile', start)
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    const code = strip(backend.slice(start, end))
    const whole = strip(backend)
    expect(code).not.toMatch(/--force/)
    expect(code).not.toMatch(/'\-f'/)
    expect(code).not.toMatch(/checkout/)
    expect(code).not.toMatch(/'reset'/)
    expect(code).not.toMatch(/'clean'/)
    // 冲突解决只走「读 stage blob + 写文件 + git add」三条命令
    expect(whole).toMatch(/\['cat-file',\s*'blob',\s*oid\]/)
    expect(whole).toMatch(/\['ls-files',\s*'--unmerged',\s*'-z'\]/)
    expect(code).toMatch(/\['add',\s*'--',\s*target\]/)
    expect(code).toMatch(/\['merge',\s*'--abort'\]/)
    expect(code).toMatch(/\['commit',\s*'--no-verify',\s*'--no-edit'\]/)
    // 绝不自动解决：没有「默认 kind」的兜底分支（kind 必须显式且受白名单校验）
    expect(code).toMatch(/kind !== 'ours' && kind !== 'theirs' && kind !== 'manual'/)
  })
})
