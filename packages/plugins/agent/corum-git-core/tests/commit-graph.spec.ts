/**
 * 变更图谱（S12）只读拓扑接口的 **git 语义** 回归。
 *
 * 判据全部用真实临时仓库跑真 git + 调 `GitCoreService` 的真实方法（不 mock git）：
 *   · `commitGraph`：完整 parents（合并提交 2 个）、引用标记（本地 / 远程 / 标签 / HEAD）、
 *     拓扑顺序（子先于父）、`origin/HEAD` 符号引用排除、附注标签解引用到提交；
 *   · 与 `git log --all --format=%H %P` 的父列表逐条对账（不靠文本 graph 解析）；
 *   · 空仓库（HEAD 未诞生）与非仓库的降级形状；
 *   · `commitDetail`：元信息 + 文件列表（合并提交取相对第一父、根提交取全量新增）、非法 hash 拒绝。
 *
 * 所有仓库建在 `os.tmpdir()` 下，结束即删；不碰本仓库、不推任何远程。
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { GitCoreService } from '../src/index.ts'

const scratch = mkdtempSync(join(tmpdir(), 'corum-git-graph-'))
afterAll(() => { rmSync(scratch, { recursive: true, force: true }) })

let seq = 0
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0' }

/** 在某个目录跑真 git（带测试身份；不动任何全局配置）。 */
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

/**
 * 造出「有分支分叉 + 合并 + 标签 + 远程跟踪引用」的临时仓库：
 *
 *   init ── main: advance ── merge(Merge feat/x) [main, origin/main, HEAD]
 *     └──── feat/x: one ── two [feat/x, v2.0(附注)]
 *   v1.0(轻量) 打在 main: advance 上。
 *   refs/remotes/origin/HEAD 是符号引用（必须被排除）。
 */
function makeMergeRepo(): {
  repo: string
  git: (...args: string[]) => string
  initHash: string
  mainAdvance: string
  featOne: string
  featTwo: string
  mergeHash: string
} {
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
  const initHash = git('rev-parse', 'HEAD')
  git('switch', '-q', '-c', 'feat/x')
  writeFileSync(join(repo, 'f1.txt'), '1\n')
  git('add', '-A')
  git('commit', '-q', '--no-verify', '-m', 'feat: one')
  const featOne = git('rev-parse', 'HEAD')
  writeFileSync(join(repo, 'f2.txt'), '2\n')
  git('add', '-A')
  git('commit', '-q', '--no-verify', '-m', 'feat: two')
  const featTwo = git('rev-parse', 'HEAD')
  git('switch', '-q', 'main')
  writeFileSync(join(repo, 'm1.txt'), 'm\n')
  git('add', '-A')
  git('commit', '-q', '--no-verify', '-m', 'main: advance')
  const mainAdvance = git('rev-parse', 'HEAD')
  git('merge', '-q', '--no-ff', '-m', 'Merge feat/x into main', 'feat/x')
  const mergeHash = git('rev-parse', 'HEAD')
  git('tag', 'v1.0', mainAdvance)
  git('tag', '-a', 'v2.0', '-m', 'release 2', featTwo)
  // 不推任何真实远程：直接写 refs/remotes（含一个符号引用 origin/HEAD，必须被排除）。
  git('update-ref', 'refs/remotes/origin/main', mergeHash)
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  return { repo, git, initHash, mainAdvance, featOne, featTwo, mergeHash }
}

describe('commitGraph —— 提交拓扑（parents）+ 引用标记', () => {
  it('★ 合并提交有 2 个父提交（完整 hash）；线性提交 1 个；根提交 0 个；子提交排在父提交之前', async () => {
    const { repo, initHash, mainAdvance, featOne, featTwo, mergeHash } = makeMergeRepo()
    const graph = await makeService().commitGraph(repo)
    expect(graph.isRepo).toBe(true)
    expect(graph.headExists).toBe(true)
    const byHash = new Map(graph.commits.map(c => [c.hash, c]))
    expect(byHash.size).toBe(5)
    // 合并提交：2 个完整父 hash（第 1 父 = main 上一条，第 2 父 = feat/x 尖端）
    expect(byHash.get(mergeHash)!.parents).toEqual([mainAdvance, featTwo])
    expect(byHash.get(mergeHash)!.parents.length).toBe(2)
    // 线性提交：各 1 个父
    expect(byHash.get(featTwo)!.parents).toEqual([featOne])
    expect(byHash.get(featOne)!.parents).toEqual([initHash])
    expect(byHash.get(mainAdvance)!.parents).toEqual([initHash])
    // 根提交：无父
    expect(byHash.get(initHash)!.parents).toEqual([])
    // 拓扑顺序：每个父提交都排在子提交之后（泳道算法的前置条件）
    const index = new Map(graph.commits.map((c, i) => [c.hash, i]))
    for (const commit of graph.commits) {
      for (const parent of commit.parents) {
        expect(index.get(parent), `${parent} 必须排在 ${commit.hash} 之后`).toBeGreaterThan(index.get(commit.hash)!)
      }
    }
    // shortHash 是完整 hash 的前缀
    for (const commit of graph.commits) {
      expect(commit.hash.startsWith(commit.shortHash)).toBe(true)
      expect(commit.shortHash.length).toBeGreaterThanOrEqual(7)
    }
  })

  it('★ 与 `git log --all --format=%H %P` 的父列表逐条对账（不解析 graph 文本）', async () => {
    const { repo, git } = makeMergeRepo()
    const graph = await makeService().commitGraph(repo)
    const truth = new Map<string, string[]>()
    for (const line of git('log', '--all', '--format=%H %P').split('\n')) {
      if (line === '') continue
      const [hash, ...parents] = line.split(' ')
      truth.set(hash!, parents.filter(p => p !== ''))
    }
    expect(graph.commits.length).toBe(truth.size)
    for (const [hash, parents] of truth) {
      const commit = graph.commits.find(c => c.hash === hash)
      expect(commit, `${hash} 必须出现在图谱里`).toBeTruthy()
      expect(commit!.parents).toEqual(parents)
    }
  })

  it('★ 引用标记：分支 / 远程分支 / 标签（轻量 + 附注解引用）/ HEAD 唯一；`origin/HEAD` 符号引用被排除', async () => {
    const { repo, initHash, mainAdvance, featOne, featTwo, mergeHash } = makeMergeRepo()
    const graph = await makeService().commitGraph(repo)
    const byHash = new Map(graph.commits.map(c => [c.hash, c]))
    // HEAD：只有 merge 一条 isHead
    expect(graph.commits.filter(c => c.refs.isHead).map(c => c.hash)).toEqual([mergeHash])
    // merge：main + origin/main
    expect(byHash.get(mergeHash)!.refs.branches).toEqual(['main'])
    expect(byHash.get(mergeHash)!.refs.remoteBranches).toEqual(['origin/main'])
    expect(byHash.get(mergeHash)!.refs.tags).toEqual([])
    // feat/x 尖端：分支 + 附注标签 v2.0（解引用到提交，而不是 tag 对象 hash）
    expect(byHash.get(featTwo)!.refs.branches).toEqual(['feat/x'])
    expect(byHash.get(featTwo)!.refs.tags).toEqual(['v2.0'])
    // 轻量标签 v1.0 打在 main: advance 上
    expect(byHash.get(mainAdvance)!.refs.tags).toEqual(['v1.0'])
    expect(byHash.get(mainAdvance)!.refs.branches).toEqual([])
    // 根提交没有引用
    expect(byHash.get(initHash)!.refs).toEqual({ branches: [], remoteBranches: [], tags: [], isHead: false })
    expect(byHash.get(featOne)!.refs).toEqual({ branches: [], remoteBranches: [], tags: [], isHead: false })
    // 任何提交都不得出现 origin/HEAD（符号引用不是分支）
    for (const commit of graph.commits) {
      expect(commit.refs.remoteBranches.some(name => name === 'origin/HEAD' || name.endsWith('/HEAD'))).toBe(false)
      expect(commit.refs.branches).not.toContain('HEAD')
    }
  })

  it('空仓库：isRepo=true / headExists=false / commits=[]（不报 ambiguous HEAD）；非仓库：isRepo=false', async () => {
    const emptyRepo = join(scratch, `empty-${seq++}`)
    mkdirSync(emptyRepo, { recursive: true })
    gitIn(emptyRepo, 'init', '-q', '-b', 'main')
    gitIn(emptyRepo, 'config', 'user.email', 'test@localhost')
    gitIn(emptyRepo, 'config', 'user.name', 'test')
    gitIn(emptyRepo, 'config', 'core.autocrlf', 'false')
    gitIn(emptyRepo, 'config', 'core.eol', 'lf')
    const emptyGraph = await makeService().commitGraph(emptyRepo)
    expect(emptyGraph).toEqual({ isRepo: true, headExists: false, commits: [] })
    const notRepo = join(scratch, `not-repo-${seq++}`)
    mkdirSync(notRepo, { recursive: true })
    const noGraph = await makeService().commitGraph(notRepo)
    expect(noGraph).toEqual({ isRepo: false, headExists: false, commits: [] })
  })
})

describe('commitDetail —— 元信息 + 文件列表', () => {
  it('合并提交：相对第一父列出文件；普通提交与根提交（全量新增）都正确；日期截到分钟', async () => {
    const { repo, initHash, mainAdvance, featTwo } = makeMergeRepo()
    const svc = makeService()
    // 合并提交（相对第一父 main: advance ⇒ feat/x 分支新增的两个文件）
    const headHash = gitIn(repo, 'rev-parse', 'HEAD')
    const merge = await svc.commitDetail(repo, headHash)
    expect(merge.success).toBe(true)
    expect(merge.hash).toBe(headHash)
    expect(merge.parents.length).toBe(2)
    expect(merge.subject).toBe('Merge feat/x into main')
    expect(merge.author).toBe('test')
    expect(merge.date).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
    expect(merge.files.map(f => f.path).sort()).toEqual(['f1.txt', 'f2.txt'])
    expect(merge.files.every(f => f.status === 'A')).toBe(true)
    // 普通提交（feat: two 相对 feat: one 新增 f2.txt）
    const feat = await svc.commitDetail(repo, featTwo)
    expect(feat.success).toBe(true)
    expect(feat.files).toEqual([{ status: 'A', path: 'f2.txt' }])
    expect(feat.parents.length).toBe(1)
    // main: advance 相对根提交新增 m1.txt
    const main = await svc.commitDetail(repo, mainAdvance)
    expect(main.files).toEqual([{ status: 'A', path: 'm1.txt' }])
    // 根提交：全量新增（a.txt）
    const root = await svc.commitDetail(repo, initHash)
    expect(root.success).toBe(true)
    expect(root.parents).toEqual([])
    expect(root.files).toEqual([{ status: 'A', path: 'a.txt' }])
  })

  it('非法 hash（参数注入形态）与非仓库被明确拒绝；不存在的合法 hash 返回失败不抛错', async () => {
    const { repo } = makeMergeRepo()
    const svc = makeService()
    const bad = await svc.commitDetail(repo, '--upload-pack=evil')
    expect(bad.success).toBe(false)
    expect(bad.error).toBe('提交 hash 非法')
    const missing = await svc.commitDetail(repo, 'deadbeefdeadbeef')
    expect(missing.success).toBe(false)
    expect(missing.error).toBeTruthy()
    const notRepo = join(scratch, `not-repo-detail-${seq++}`)
    mkdirSync(notRepo, { recursive: true })
    const noRepo = await svc.commitDetail(notRepo, 'deadbeef')
    expect(noRepo.success).toBe(false)
    expect(noRepo.error).toBe('当前工作区不是 git 仓库')
  })
})
