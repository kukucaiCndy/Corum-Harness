/**
 * 源代码管理（S8）4 个文件级写接口的 **git 语义** 回归（2026-12-31）。
 *
 * 判据全部用真实临时仓库跑真 git + 调 `GitCoreService` 的真实方法（不 mock git），
 * 因为写操作里最容易错的不是 TypeScript 类型，而是「凭印象以为 git 命令是这个语义」：
 *
 *   · `commitStaged` 必须**只提交已暂存内容**（工作区未暂存的改动不能进提交）——
 *     这是用户 2026-12-31 裁决的核心语义；
 *   · 暂存区为空时 `commitStaged` 必须失败（不产生空提交）；
 *   · `unstageFiles` 在**空仓库（HEAD 未诞生）**里 `git restore --staged` 会 exit 128
 *     ⇒ 必须退回 `git rm --cached`；且 `AM`（已暂存新内容 + 工作区又改）要加 `-f`；
 *   · `discardChanges` **拒绝未跟踪文件**（不做 `git clean`，保守默认 ①），并在
 *     空仓库里拒绝（保守默认 ②）；已跟踪文件要真的还原到 HEAD 内容。
 *
 * 服务实例用真实 cordis `Context` 构造（`GitCoreService extends TypertRemoteService`，
 * 构造会 `super(ctx, 'gitCore')` 注册到 store）——不伪造 `this`、不走私有路径。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { GitCoreService, normalizeGitPaths } from '../src/index.ts'

const scratch = mkdtempSync(join(tmpdir(), 'corum-git-writes-'))
afterAll(() => { rmSync(scratch, { recursive: true, force: true }) })

let seq = 0
/** 建一个带一次初始提交的临时仓库（含 a.txt / b.txt / del.txt），返回仓库路径与该仓库 git 执行器。 */
function makeRepo(): { repo: string; git: (...args: string[]) => string } {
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
  writeFileSync(join(repo, 'a.txt'), 'a0\n')
  writeFileSync(join(repo, 'b.txt'), 'b0\n')
  writeFileSync(join(repo, 'del.txt'), 'del0\n')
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

/**
 * 读该仓库的 `git status --porcelain`（**保留行首空格** —— `XY` 第 1 列是空格时
 * `.trim()` 会把 ` M a.txt` 吃成 `M a.txt`，与 `listChanges` 的真实坑同源）。
 */
function porcelain(repo: string): string {
  return execFileSync('git', ['-C', repo, 'status', '--porcelain'], { stdio: 'pipe', encoding: 'utf8' })
}

describe('panelStatus —— headExists（空仓库判定，供前端禁用取消暂存/放弃改动）', () => {
  it('有 HEAD 的仓库 headExists=true；空仓库 headExists=false', async () => {
    const normal = makeRepo()
    const empty = makeEmptyRepo()
    const svc = makeService()
    expect((await svc.panelStatus(normal.repo)).headExists).toBe(true)
    expect((await svc.panelStatus(empty.repo)).headExists).toBe(false)
  })
})

describe('normalizeGitPaths —— 路径护栏', () => {
  it('去重；拒空路径 / `-` 开头（选项注入） / 绝对路径 / 含 `..`', () => {
    expect(normalizeGitPaths(['a.txt', 'a.txt', 'dir/b.txt'])).toEqual(['a.txt', 'dir/b.txt'])
    expect(() => normalizeGitPaths([''])).toThrow(/不能为空/)
    expect(() => normalizeGitPaths(['-f'])).toThrow(/不合法/)
    expect(() => normalizeGitPaths(['/etc/passwd'])).toThrow(/相对路径/)
    expect(() => normalizeGitPaths(['C:\\Windows\\x'])).toThrow(/相对路径/)
    expect(() => normalizeGitPaths(['../x.txt'])).toThrow(/不合法/)
  })
})

describe('stageFiles —— 文件级暂存', () => {
  it('单文件：已跟踪文件的改动进暂存区（`M `）', async () => {
    const { repo, git } = makeRepo()
    appendFileSync(join(repo, 'a.txt'), 'a1\n')
    const svc = makeService()
    const result = await svc.stageFiles(repo, ['a.txt'])
    expect(result).toEqual({ success: true })
    expect(porcelain(repo)).toContain('M  a.txt')
  })

  it('多文件：一次暂存多个路径（含未跟踪新文件 → `A `）', async () => {
    const { repo, git } = makeRepo()
    appendFileSync(join(repo, 'a.txt'), 'a1\n')
    appendFileSync(join(repo, 'b.txt'), 'b1\n')
    writeFileSync(join(repo, 'new.txt'), 'new\n')
    const svc = makeService()
    expect(await svc.stageFiles(repo, ['a.txt', 'b.txt', 'new.txt'])).toEqual({ success: true })
    const status = porcelain(repo)
    expect(status).toContain('M  a.txt')
    expect(status).toContain('M  b.txt')
    expect(status).toContain('A  new.txt')
    // 未跟踪文件进了 index 之后不再以 `??` 出现
    expect(status).not.toContain('?? new.txt')
  })

  it('未跟踪文件单独暂存（`??` → `A `）', async () => {
    const { repo, git } = makeRepo()
    writeFileSync(join(repo, 'brand-new.ts'), 'export const x = 1\n')
    expect(porcelain(repo)).toContain('?? brand-new.ts')
    const svc = makeService()
    expect(await svc.stageFiles(repo, ['brand-new.ts'])).toEqual({ success: true })
    const status = porcelain(repo)
    expect(status).toContain('A  brand-new.ts')
    expect(status).not.toContain('?? brand-new.ts')
  })

  it('空文件列表 / 路径非法 ⇒ 失败且不写 index', async () => {
    const { repo, git } = makeRepo()
    appendFileSync(join(repo, 'a.txt'), 'a1\n')
    const svc = makeService()
    expect((await svc.stageFiles(repo, [])).success).toBe(false)
    expect((await svc.stageFiles(repo, ['-f'])).success).toBe(false)
    expect((await svc.stageFiles(repo, ['../x.txt'])).success).toBe(false)
    // 护栏先于 git ⇒ 工作区与 index 都没动
    expect(porcelain(repo)).toContain(' M a.txt')
  })
})

describe('unstageFiles —— 文件级取消暂存', () => {
  it('有 HEAD：`git restore --staged` 只改 index，**不动工作树**（内容保留）', async () => {
    const { repo, git } = makeRepo()
    appendFileSync(join(repo, 'a.txt'), 'a1\n')
    git('add', 'a.txt')
    expect(porcelain(repo)).toContain('M  a.txt')
    const svc = makeService()
    expect(await svc.unstageFiles(repo, ['a.txt'])).toEqual({ success: true })
    // index 回到了 HEAD ⇒ 状态变成「未暂存修改」` M`，工作树里的 a1 还在
    const status = porcelain(repo)
    expect(status).toContain(' M a.txt')
    expect(status).not.toContain('M  a.txt')
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('a0\na1\n')
  })

  it('多文件：一次取消暂存多个路径', async () => {
    const { repo, git } = makeRepo()
    appendFileSync(join(repo, 'a.txt'), 'a1\n')
    appendFileSync(join(repo, 'b.txt'), 'b1\n')
    writeFileSync(join(repo, 'new.txt'), 'new\n')
    git('add', 'a.txt', 'b.txt', 'new.txt')
    const svc = makeService()
    expect(await svc.unstageFiles(repo, ['a.txt', 'b.txt', 'new.txt'])).toEqual({ success: true })
    const status = porcelain(repo)
    expect(status).toContain(' M a.txt')
    expect(status).toContain(' M b.txt')
    expect(status).toContain('?? new.txt')
    // 未跟踪文件不能残留 `A `（否则提交会把它带进去）
    expect(status).not.toContain('A  new.txt')
  })

  it('`AM`（已暂存新内容 + 工作区又改）也能取消暂存（空仓库走 `rm --cached -f`）', async () => {
    const { repo, git } = makeEmptyRepo()
    writeFileSync(join(repo, 'a.txt'), 'a1\n')
    git('add', 'a.txt')
    appendFileSync(join(repo, 'a.txt'), 'a2\n')
    expect(porcelain(repo)).toContain('AM a.txt')
    const svc = makeService()
    expect(await svc.unstageFiles(repo, ['a.txt'])).toEqual({ success: true })
    // 彻底退回未跟踪：index 无条目、工作树内容原样保留
    const status = porcelain(repo)
    expect(status).toContain('?? a.txt')
    expect(status).not.toContain('A  a.txt')
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('a1\na2\n')
  })

  it('★ 空仓库（HEAD 未诞生）：`restore --staged` 会 exit 128 ⇒ 退回 `git rm --cached` 成功', async () => {
    const { repo, git } = makeEmptyRepo()
    writeFileSync(join(repo, 'a.txt'), 'a1\n')
    git('add', 'a.txt')
    expect(porcelain(repo)).toContain('A  a.txt')
    // 先确认反证：`restore --staged` 在这个仓库真的会失败（这就是要绕开的原因）
    expect(() => git('restore', '--staged', '--', 'a.txt')).toThrow()
    const svc = makeService()
    expect(await svc.unstageFiles(repo, ['a.txt'])).toEqual({ success: true })
    const status = porcelain(repo)
    expect(status).toContain('?? a.txt')
    expect(status).not.toContain('A  a.txt')
    // 文件本身还在（没被 rm --cached 连带删掉）
    expect(existsSync(join(repo, 'a.txt'))).toBe(true)
  })

  it('暂存区本来就没有这个路径 ⇒ 失败（不静默成功）', async () => {
    const { repo } = makeRepo()
    const svc = makeService()
    const result = await svc.unstageFiles(repo, ['never-staged.txt'])
    expect(result.success).toBe(false)
  })
})

describe('commitStaged —— 只提交已暂存内容（核心语义）', () => {
  it('★ 工作区有未暂存改动时：那些改动**不进提交**，且提交后仍留在工作区', async () => {
    const { repo, git } = makeRepo()
    // a.txt 修改并暂存；b.txt 修改但**不暂存**
    appendFileSync(join(repo, 'a.txt'), 'a1\n')
    appendFileSync(join(repo, 'b.txt'), 'b1\n')
    git('add', 'a.txt')
    const svc = makeService()
    const result = await svc.commitStaged(repo, 'feat: 只提交 a.txt')
    expect(result.success).toBe(true)
    expect(result.commitHash).toBeTruthy()
    // 提交内容只有 a.txt
    const files = git('show', '--name-only', '-z', '--format=', 'HEAD').split('\0').filter(Boolean)
    expect(files).toEqual(['a.txt'])
    expect(git('log', '-1', '--format=%s')).toBe('feat: 只提交 a.txt')
    // 提交后：b.txt 的未暂存改动仍在工作区（没被捎带进提交，也没被丢掉）
    const status = porcelain(repo)
    expect(status).toContain(' M b.txt')
    expect(readFileSync(join(repo, 'b.txt'), 'utf8')).toBe('b0\nb1\n')
  })

  it('index 里的已暂存内容**全部**进这次提交（不只是某个文件）', async () => {
    const { repo, git } = makeRepo()
    appendFileSync(join(repo, 'a.txt'), 'a1\n')
    appendFileSync(join(repo, 'b.txt'), 'b1\n')
    writeFileSync(join(repo, 'new.txt'), 'new\n')
    git('add', 'a.txt', 'b.txt', 'new.txt')
    const svc = makeService()
    expect((await svc.commitStaged(repo, 'feat: 暂存全进')).success).toBe(true)
    const files = git('show', '--name-only', '-z', '--format=', 'HEAD').split('\0').filter(Boolean).sort()
    expect(files).toEqual(['a.txt', 'b.txt', 'new.txt'])
    // 暂存区清空（`Mz3ra`：生成本地提交，已暂存区清空）
    expect(porcelain(repo)).toBe('')
  })

  it('★ 暂存区为空 ⇒ 必须失败（不产生空提交）', async () => {
    const { repo, git } = makeRepo()
    const before = git('rev-parse', 'HEAD')
    const svc = makeService()
    const result = await svc.commitStaged(repo, 'chore: 空提交')
    expect(result.success).toBe(false)
    expect(result.error).toBeTruthy()
    // HEAD 没动（提交没发生）
    expect(git('rev-parse', 'HEAD')).toBe(before)
  })

  it('空仓库（无 HEAD）：暂存区为空也失败；有暂存内容则成功且成为首个提交', async () => {
    const { repo } = makeEmptyRepo()
    const svc = makeService()
    const empty = await svc.commitStaged(repo, 'chore: 空提交')
    expect(empty.success).toBe(false)
    // 放一个暂存文件后能提交（根提交）
    writeFileSync(join(repo, 'one.txt'), 'one\n')
    execFileSync('git', ['-C', repo, 'add', '--', 'one.txt'], { stdio: 'pipe' })
    const ok = await svc.commitStaged(repo, 'chore: 首个提交')
    expect(ok.success).toBe(true)
    expect(execFileSync('git', ['-C', repo, 'log', '--format=%s'], { encoding: 'utf8' }).trim()).toBe('chore: 首个提交')
  })

  it('提交信息为空 / 全空白 ⇒ 失败', async () => {
    const { repo } = makeRepo()
    appendFileSync(join(repo, 'a.txt'), 'a1\n')
    execFileSync('git', ['-C', repo, 'add', 'a.txt'], { stdio: 'pipe' })
    const svc = makeService()
    expect((await svc.commitStaged(repo, '   ')).success).toBe(false)
    expect((await svc.commitStaged(repo, '')).success).toBe(false)
  })
})

describe('discardChanges —— 放弃工作区改动（仅已跟踪文件）', () => {
  it('已跟踪文件被修改：还原到 HEAD 内容；另两个文件不受影响', async () => {
    const { repo, git } = makeRepo()
    appendFileSync(join(repo, 'a.txt'), 'a1\n')
    appendFileSync(join(repo, 'b.txt'), 'b1\n')
    const svc = makeService()
    expect(await svc.discardChanges(repo, ['a.txt'])).toEqual({ success: true })
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('a0\n')
    // b.txt 的改动没被牵连
    expect(readFileSync(join(repo, 'b.txt'), 'utf8')).toBe('b0\nb1\n')
    expect(porcelain(repo)).toContain(' M b.txt')
  })

  it('已跟踪文件被删除（工作树删除、未暂存）：放弃改动把它恢复回来', async () => {
    const { repo } = makeRepo()
    unlinkSync(join(repo, 'del.txt'))
    const svc = makeService()
    expect(await svc.discardChanges(repo, ['del.txt'])).toEqual({ success: true })
    expect(existsSync(join(repo, 'del.txt'))).toBe(true)
    expect(readFileSync(join(repo, 'del.txt'), 'utf8')).toBe('del0\n')
  })

  it('多文件：一次放弃多个已跟踪文件的改动', async () => {
    const { repo, git } = makeRepo()
    appendFileSync(join(repo, 'a.txt'), 'a1\n')
    appendFileSync(join(repo, 'b.txt'), 'b1\n')
    const svc = makeService()
    expect(await svc.discardChanges(repo, ['a.txt', 'b.txt'])).toEqual({ success: true })
    expect(porcelain(repo)).toBe('')
  })

  it('★ 未跟踪文件被拒绝（保守默认 ①：不做 git clean，不删用户没提交过的文件）', async () => {
    const { repo, git } = makeRepo()
    writeFileSync(join(repo, 'untracked.txt'), 'keep me\n')
    const svc = makeService()
    const result = await svc.discardChanges(repo, ['untracked.txt'])
    expect(result.success).toBe(false)
    expect(result.error).toMatch(/未跟踪/)
    // 文件必须还在（绝不能被删）
    expect(existsSync(join(repo, 'untracked.txt'))).toBe(true)
    expect(readFileSync(join(repo, 'untracked.txt'), 'utf8')).toBe('keep me\n')
    expect(porcelain(repo)).toContain('?? untracked.txt')
  })

  it('混合列表（已跟踪 + 未跟踪）：整单拒绝，已跟踪的那个也不动', async () => {
    const { repo } = makeRepo()
    appendFileSync(join(repo, 'a.txt'), 'a1\n')
    writeFileSync(join(repo, 'untracked.txt'), 'keep me\n')
    const svc = makeService()
    const result = await svc.discardChanges(repo, ['a.txt', 'untracked.txt'])
    expect(result.success).toBe(false)
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('a0\na1\n')
    expect(existsSync(join(repo, 'untracked.txt'))).toBe(true)
  })

  it('★ 空仓库（HEAD 未诞生）⇒ 拒绝（保守默认 ②：不做清空文件内容兜底）', async () => {
    const { repo } = makeEmptyRepo()
    writeFileSync(join(repo, 'a.txt'), 'a1\n')
    execFileSync('git', ['-C', repo, 'add', '--', 'a.txt'], { stdio: 'pipe' })
    const svc = makeService()
    const result = await svc.discardChanges(repo, ['a.txt'])
    expect(result.success).toBe(false)
    expect(result.error).toMatch(/空仓库/)
    // 文件内容没被清空
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('a1\n')
  })

  it('路径非法 / 空列表 ⇒ 失败且不动文件', async () => {
    const { repo } = makeRepo()
    appendFileSync(join(repo, 'a.txt'), 'a1\n')
    const svc = makeService()
    expect((await svc.discardChanges(repo, [])).success).toBe(false)
    expect((await svc.discardChanges(repo, ['../x.txt'])).success).toBe(false)
    expect((await svc.discardChanges(repo, ['-f'])).success).toBe(false)
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('a0\na1\n')
  })
})
