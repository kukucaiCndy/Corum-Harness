/**
 * 提交 Diff（S18）只读接口 `gitCore/commitFileDiff` 的 **git 语义** 回归。
 *
 * 判据全部用真实临时仓库跑真 git + 调 `GitCoreService` 的真实方法（不 mock git）：
 *   · 普通提交：改前 / 改后内容逐字节一致（不 trim）；新增文件改前为空；
 *   · 根提交：没有 parent ⇒ 改前为空（不读父树）；
 *   · 文件在该提交被删除 ⇒ 改后为空；
 *   · 合并提交：相对**第一父**（与 `commitDetail` 同口径）；
 *   · 二进制文件：标记 `binary:true` 且不给文本（`before` / `after` 均为空）；
 *   · 护栏：非法 hash（参数注入形态）被拒；`..` / 绝对路径 / `-` 开头路径被拒。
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

const scratch = mkdtempSync(join(tmpdir(), 'corum-git-commit-diff-'))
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
 * 造出覆盖全部边界的临时仓库：
 *
 *   root(initHash): a.txt "alpha\nbeta\n" · del.txt "to be deleted\n" · bin.dat(二进制)
 *     └─ normal(secondHash): a.txt 改后 3 行 · del.txt 删除 · added.txt 新增 · bin2.dat 新增(二进制)
 *          ├─ feat: a.txt 再改 + f1.txt 新增
 *          └─ main: m.txt 新增
 *               └─ merge(mergeHash): 合并 feat（第一父 = main 的提交，第二父 = feat）
 */
function makeRepo(): {
  repo: string
  git: (...args: string[]) => string
  initHash: string
  secondHash: string
  featHash: string
  mainHash: string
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
  writeFileSync(join(repo, 'a.txt'), 'alpha\nbeta\n')
  writeFileSync(join(repo, 'del.txt'), 'to be deleted\n')
  writeFileSync(join(repo, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x00, 0xff]))
  git('add', '-A')
  git('commit', '-q', '--no-verify', '-m', 'root')
  const initHash = git('rev-parse', 'HEAD')
  // 普通提交：改 / 删 / 增 / 二进制新增
  writeFileSync(join(repo, 'a.txt'), 'alpha\nbeta changed\ngamma\n')
  git('rm', '-q', 'del.txt')
  writeFileSync(join(repo, 'added.txt'), 'new file\n')
  writeFileSync(join(repo, 'bin2.dat'), Buffer.from([0x00, 0x00, 0x01, 0x02]))
  git('add', '-A')
  git('commit', '-q', '--no-verify', '-m', 'normal: modify/delete/add/binary')
  const secondHash = git('rev-parse', 'HEAD')
  // feat 分支：改 a.txt + 新增 f1.txt
  git('switch', '-q', '-c', 'feat/x')
  writeFileSync(join(repo, 'a.txt'), 'alpha\nbeta changed\ngamma\nfeat\n')
  writeFileSync(join(repo, 'f1.txt'), 'feat one\n')
  git('add', '-A')
  git('commit', '-q', '--no-verify', '-m', 'feat: one')
  const featHash = git('rev-parse', 'HEAD')
  // main：只新增 m.txt（不改 a.txt ⇒ 合并无冲突）
  git('switch', '-q', 'main')
  writeFileSync(join(repo, 'm.txt'), 'main file\n')
  git('add', '-A')
  git('commit', '-q', '--no-verify', '-m', 'main: add m')
  const mainHash = git('rev-parse', 'HEAD')
  git('merge', '-q', '--no-ff', '-m', 'Merge feat/x into main', 'feat/x')
  const mergeHash = git('rev-parse', 'HEAD')
  return { repo, git, initHash, secondHash, featHash, mainHash, mergeHash }
}

describe('commitFileDiff —— 改动前后内容与四种边界', () => {
  it('普通提交：改前 / 改后内容逐字节一致（不 trim）；新增文件的改前为空', async () => {
    const { repo, secondHash } = makeRepo()
    const svc = makeService()
    const modified = await svc.commitFileDiff(repo, secondHash, 'a.txt')
    expect(modified).toEqual({
      success: true,
      hash: secondHash,
      file: 'a.txt',
      status: 'M',
      before: 'alpha\nbeta\n',
      after: 'alpha\nbeta changed\ngamma\n',
      binary: false,
    })
    const added = await svc.commitFileDiff(repo, secondHash, 'added.txt')
    expect(added.success).toBe(true)
    expect(added.status).toBe('A')
    expect(added.before).toBe('')
    expect(added.after).toBe('new file\n')
    expect(added.binary).toBe(false)
  })

  it('★ 根提交：没有 parent ⇒ 改前为空（新文件内容全在 after）', async () => {
    const { repo, initHash } = makeRepo()
    const root = await makeService().commitFileDiff(repo, initHash, 'a.txt')
    expect(root).toEqual({
      success: true,
      hash: initHash,
      file: 'a.txt',
      status: 'A',
      before: '',
      after: 'alpha\nbeta\n',
      binary: false,
    })
    // 根提交里另一个文件同样改前为空
    const del = await makeService().commitFileDiff(repo, initHash, 'del.txt')
    expect(del.success).toBe(true)
    expect(del.status).toBe('A')
    expect(del.before).toBe('')
    expect(del.after).toBe('to be deleted\n')
  })

  it('★ 文件在该提交被删除 ⇒ 改后为空（改前保留父提交内容）', async () => {
    const { repo, secondHash } = makeRepo()
    const deleted = await makeService().commitFileDiff(repo, secondHash, 'del.txt')
    expect(deleted).toEqual({
      success: true,
      hash: secondHash,
      file: 'del.txt',
      status: 'D',
      before: 'to be deleted\n',
      after: '',
      binary: false,
    })
  })

  it('★ 合并提交：相对第一父（a.txt 相对 main 已改、f1.txt 相对 main 新增；不是相对第二父）', async () => {
    const { repo, mergeHash, featHash } = makeRepo()
    const svc = makeService()
    const merge = await svc.commitFileDiff(repo, mergeHash, 'a.txt')
    expect(merge.success).toBe(true)
    expect(merge.status).toBe('M')
    // 第一父（main）里 a.txt 是 secondHash 的版本；第二父 feat 里是带 feat 的版本。
    // 相对第一父 ⇒ before = main 版本，after = 合并结果（feat 版本）。
    expect(merge.before).toBe('alpha\nbeta changed\ngamma\n')
    expect(merge.after).toBe('alpha\nbeta changed\ngamma\nfeat\n')
    expect(merge.binary).toBe(false)
    // 合并相对第一父新增的文件：before 为空
    const f1 = await svc.commitFileDiff(repo, mergeHash, 'f1.txt')
    expect(f1.success).toBe(true)
    expect(f1.status).toBe('A')
    expect(f1.before).toBe('')
    expect(f1.after).toBe('feat one\n')
    // 对照：在 feat 提交里 a.txt 的改前是第一父 secondHash 版本（同一条 before）
    const feat = await svc.commitFileDiff(repo, featHash, 'a.txt')
    expect(feat.before).toBe('alpha\nbeta changed\ngamma\n')
    expect(feat.after).toBe('alpha\nbeta changed\ngamma\nfeat\n')
  })

  it('★ 二进制文件：标记 binary:true 且不给文本（根提交新增 / 普通提交新增都成立）', async () => {
    const { repo, initHash, secondHash } = makeRepo()
    const svc = makeService()
    const rootBin = await svc.commitFileDiff(repo, initHash, 'bin.dat')
    expect(rootBin.success).toBe(true)
    expect(rootBin.binary).toBe(true)
    expect(rootBin.before).toBe('')
    expect(rootBin.after).toBe('')
    const secondBin = await svc.commitFileDiff(repo, secondHash, 'bin2.dat')
    expect(secondBin.success).toBe(true)
    expect(secondBin.binary).toBe(true)
    expect(secondBin.status).toBe('A')
    expect(secondBin.before).toBe('')
    expect(secondBin.after).toBe('')
  })
})

describe('commitFileDiff —— 护栏（hash / path / 非仓库）', () => {
  it('非法 hash（参数注入形态 / 太短）被拒；合法但不存在的 hash 返回失败不抛错', async () => {
    const { repo, secondHash } = makeRepo()
    const svc = makeService()
    const injected = await svc.commitFileDiff(repo, '--upload-pack=evil', 'a.txt')
    expect(injected.success).toBe(false)
    expect(injected.error).toBe('提交 hash 非法')
    const tooShort = await svc.commitFileDiff(repo, 'abc', 'a.txt')
    expect(tooShort.success).toBe(false)
    expect(tooShort.error).toBe('提交 hash 非法')
    const missing = await svc.commitFileDiff(repo, 'deadbeefdeadbeef', 'a.txt')
    expect(missing.success).toBe(false)
    expect(missing.error).toBeTruthy()
    // 合法 hash 仍能正常读
    expect((await svc.commitFileDiff(repo, secondHash, 'a.txt')).success).toBe(true)
  })

  it('非法路径（`..` / 绝对路径 / `-` 开头）被拒；不存在的文件路径返回失败', async () => {
    const { repo, secondHash } = makeRepo()
    const svc = makeService()
    for (const bad of ['../outside.txt', 'docs/../../outside.txt', '/etc/passwd', 'C:\\Windows\\win.ini', '-f']) {
      const result = await svc.commitFileDiff(repo, secondHash, bad)
      expect(result.success, `${bad} 必须被拒`).toBe(false)
      expect(result.error, `${bad} 必须带错误文案`).toBeTruthy()
      expect(result.before).toBe('')
      expect(result.after).toBe('')
      expect(result.binary).toBe(false)
    }
    const empty = await svc.commitFileDiff(repo, secondHash, '   ')
    expect(empty.success).toBe(false)
    expect(empty.error).toBeTruthy()
  })

  it('非仓库被明确拒绝（不吞错、不抛异常）', async () => {
    const notRepo = join(scratch, `not-repo-${seq++}`)
    mkdirSync(notRepo, { recursive: true })
    const result = await makeService().commitFileDiff(notRepo, 'deadbeef', 'a.txt')
    expect(result.success).toBe(false)
    expect(result.error).toBe('当前工作区不是 git 仓库')
  })
})
