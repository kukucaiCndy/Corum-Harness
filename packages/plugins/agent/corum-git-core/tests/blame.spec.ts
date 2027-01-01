/**
 * Blame（S16）只读接口 `gitCore/fileBlame` 的 **git 语义** 回归。
 *
 * 判据全部用真实临时仓库跑真 git + 调 `GitCoreService` 的真实方法（不 mock git）：
 *   · 逐行归因：hash / 作者 / 时间 / 内容与 `git blame --line-porcelain` 逐行对账；
 *   · 未提交改动行：git 标 40 个 0 ⇒ `isUncommitted:true`（工作区改动与新增行）；
 *   · 边界：空文件（success + empty + 空 lines）/ 文件不存在 / 未跟踪文件 / 二进制 /
 *     大文件超行数上限；
 *   · 护栏：path（`..` / 绝对路径 / `-` 开头 / 空）与 rev（参数注入形态 / 非白名单）；
 *   · 指定 rev（`HEAD` / 提交 hash）：只归因该修订树（不含工作区改动）；
 *   · 只读：调用前后工作树与 index 均无变化（不做任何写操作）。
 *
 * 所有仓库建在 `os.tmpdir()` 下，结束即删；不碰本仓库、不推任何远程、不做真实写操作。
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  GitCoreService,
  formatBlameRelativeDate,
  parseBlamePorcelain,
} from '../src/index.ts'

const scratch = mkdtempSync(join(tmpdir(), 'corum-git-blame-'))
afterAll(() => { rmSync(scratch, { recursive: true, force: true }) })

let seq = 0
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0' }

/** 在某个目录跑真 git（带测试身份 / 可注入时间；不动任何全局配置）。 */
function gitIn(repo: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync('git', ['-C', repo, '-c', 'user.email=test@localhost', '-c', 'user.name=test', ...args], {
    stdio: 'pipe',
    encoding: 'utf8',
    env: { ...process.env, ...GIT_ENV, ...env },
  }).trim()
}

/** 用真实 cordis Context 造一个 GitCoreService 实例。 */
function makeService(): GitCoreService {
  return new GitCoreService(new Context())
}

const ALICE_DATE = '2026-12-01T10:00:00Z'
const BOB_DATE = '2026-12-02T10:00:00Z'
const ALICE_EPOCH = Math.floor(Date.parse(ALICE_DATE) / 1000)
const BOB_EPOCH = Math.floor(Date.parse(BOB_DATE) / 1000)

/**
 * 造覆盖全部边界的临时仓库（真实提交 + 未提交改动 + 空 / 二进制 / 大文件）：
 *
 *   A（Alice, 2026-12-01）: a.txt `alpha / beta / gamma / delta` · empty.txt(空) ·
 *                          bin.dat(二进制含 NUL) · big.txt(20001 行，超上限)
 *     └─ B（Bob, 2026-12-02）: a.txt 第 2 行 `beta` → `beta-B`
 *   worktree 未提交改动：a.txt 第 3 行 `gamma` → `gamma-work`，末尾追加 `epsilon`
 *   （第 1、4 行仍归 A；第 2 行归 B；第 3、5 行是未提交改动）；另有 untracked.txt 未跟踪。
 */
function makeRepo(): {
  repo: string
  git: (args: string[], env?: Record<string, string>) => string
  hashA: string
  hashB: string
} {
  const repo = join(scratch, `repo-${seq++}`)
  mkdirSync(repo, { recursive: true })
  const git = (args: string[], env: Record<string, string> = {}): string => gitIn(repo, args, env)
  git(['init', '-q', '-b', 'main'])
  git(['config', 'user.email', 'test@localhost'])
  git(['config', 'user.name', 'test'])
  git(['config', 'core.autocrlf', 'false'])
  git(['config', 'core.eol', 'lf'])
  writeFileSync(join(repo, 'a.txt'), 'alpha\nbeta\ngamma\ndelta\n')
  writeFileSync(join(repo, 'empty.txt'), '')
  writeFileSync(join(repo, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x00, 0xff]))
  writeFileSync(join(repo, 'big.txt'), Array.from({ length: 20001 }, (_, i) => `line ${i + 1}`).join('\n') + '\n')
  git(['add', '-A'])
  git(['commit', '-q', '--no-verify', '-m', 'root: alpha beta gamma delta'], {
    GIT_AUTHOR_NAME: 'Alice',
    GIT_AUTHOR_EMAIL: 'alice@example.com',
    GIT_COMMITTER_NAME: 'Alice',
    GIT_AUTHOR_DATE: ALICE_DATE,
    GIT_COMMITTER_DATE: ALICE_DATE,
  })
  const hashA = git(['rev-parse', 'HEAD'])
  writeFileSync(join(repo, 'a.txt'), 'alpha\nbeta-B\ngamma\ndelta\n')
  git(['add', 'a.txt'])
  git(['commit', '-q', '--no-verify', '-m', 'second: beta -> beta-B'], {
    GIT_AUTHOR_NAME: 'Bob',
    GIT_AUTHOR_EMAIL: 'bob@example.com',
    GIT_COMMITTER_NAME: 'Bob',
    GIT_AUTHOR_DATE: BOB_DATE,
    GIT_COMMITTER_DATE: BOB_DATE,
  })
  const hashB = git(['rev-parse', 'HEAD'])
  // 工作区未提交改动：改第 3 行 + 追加一行；另有一个未跟踪文件。
  writeFileSync(join(repo, 'a.txt'), 'alpha\nbeta-B\ngamma-work\ndelta\nepsilon\n')
  writeFileSync(join(repo, 'untracked.txt'), 'not tracked yet\n')
  return { repo, git, hashA, hashB }
}

/**
 * 独立 oracle：直接解析 `git blame --line-porcelain` 的 stdout（测试自己读 git 原文，
 * 不复用被测实现的解析函数），用来与 `fileBlame` 的返回逐行对账。
 */
function gitBlameOracle(repo: string, args: string[]): { hash: string; author: string; time: number; content: string }[] {
  const output = execFileSync('git', ['-C', repo, 'blame', '--line-porcelain', ...args], {
    stdio: 'pipe',
    encoding: 'utf8',
    env: { ...process.env, ...GIT_ENV },
  })
  const out: { hash: string; author: string; time: number; content: string }[] = []
  let hash = ''
  let author = ''
  let time = 0
  for (const raw of output.split('\n')) {
    if (raw.startsWith('\t')) {
      out.push({ hash, author, time, content: raw.slice(1) })
      continue
    }
    const header = /^([0-9a-f]{40}) \d+ \d+(?: \d+)?$/.exec(raw)
    if (header !== null) { hash = header[1]!; author = ''; time = 0; continue }
    if (raw.startsWith('author ')) { author = raw.slice(7); continue }
    if (raw.startsWith('author-time ')) { time = Number(raw.slice(12)) || 0; continue }
  }
  return out
}

describe('fileBlame —— 逐行归因与 git blame 对账', () => {
  it('★ 每行的 hash / 作者 / 时间 / 内容与 `git blame --line-porcelain` 逐行一致', async () => {
    const { repo } = makeRepo()
    const result = await makeService().fileBlame(repo, 'a.txt')
    expect(result.success).toBe(true)
    expect(result.error).toBeUndefined()
    expect(result.file).toBe('a.txt')
    expect(result.rev).toBe('')
    expect(result.binary).toBe(false)
    expect(result.empty).toBe(false)
    expect(result.lines).toHaveLength(5)
    const oracle = gitBlameOracle(repo, ['--', 'a.txt'])
    expect(oracle).toHaveLength(5)
    for (let i = 0; i < oracle.length; i++) {
      const actual = result.lines[i]!
      expect(actual.lineNumber).toBe(i + 1)
      expect(actual.hash).toBe(oracle[i]!.hash)
      expect(actual.author).toBe(oracle[i]!.author)
      expect(actual.timestamp).toBe(oracle[i]!.time)
      expect(actual.content).toBe(oracle[i]!.content)
      expect(actual.shortHash).toBe(oracle[i]!.hash.slice(0, 7))
      expect(actual.relativeDate).not.toBe('')
    }
  })

  it('★ 工作区未提交改动行标 `isUncommitted`（改过的第 3 行 + 新增的第 5 行）', async () => {
    const { repo, hashA, hashB } = makeRepo()
    const result = await makeService().fileBlame(repo, 'a.txt')
    expect(result.success).toBe(true)
    const [l1, l2, l3, l4, l5] = result.lines
    // 第 1、4 行归根提交 A（Alice）；第 2 行归 B（Bob）——都不是未提交。
    expect(l1!).toMatchObject({ lineNumber: 1, hash: hashA, author: 'Alice', content: 'alpha', isUncommitted: false, timestamp: ALICE_EPOCH })
    expect(l4!).toMatchObject({ lineNumber: 4, hash: hashA, author: 'Alice', content: 'delta', isUncommitted: false, timestamp: ALICE_EPOCH })
    expect(l2!).toMatchObject({ lineNumber: 2, hash: hashB, author: 'Bob', content: 'beta-B', isUncommitted: false, timestamp: BOB_EPOCH })
    // 第 3 行为工作区改动、第 5 行为工作区新增：git 给 40 个 0 ⇒ isUncommitted:true。
    expect(l3!).toMatchObject({
      lineNumber: 3,
      hash: '0'.repeat(40),
      shortHash: '0000000',
      author: 'Not Committed Yet',
      content: 'gamma-work',
      isUncommitted: true,
      subject: 'Version of a.txt from a.txt',
    })
    expect(l5!).toMatchObject({ lineNumber: 5, content: 'epsilon', isUncommitted: true })
    expect(l5!.hash).toBe('0'.repeat(40))
    // 未提交行的 relativeDate 按作者时间（= 现在）算 ⇒ 刚刚。
    expect(l3!.relativeDate).toBe('刚刚')
  })

  it('指定 rev：`HEAD` / 提交 hash 只归因该修订树（不含未提交改动）', async () => {
    const { repo, hashA, hashB } = makeRepo()
    const svc = makeService()
    const head = await svc.fileBlame(repo, 'a.txt', 'HEAD')
    expect(head.success).toBe(true)
    expect(head.rev).toBe('HEAD')
    expect(head.lines).toHaveLength(4)
    expect(head.lines.some(l => l.isUncommitted)).toBe(false)
    expect(head.lines[2]).toMatchObject({ lineNumber: 3, content: 'gamma', hash: hashA, author: 'Alice' })
    expect(head.lines[1]).toMatchObject({ lineNumber: 2, content: 'beta-B', hash: hashB, author: 'Bob' })
    // 归因到更早的提交 A（前缀 hash 也可）：整份文件都是 A 的。
    const atA = await svc.fileBlame(repo, 'a.txt', hashA.slice(0, 7))
    expect(atA.success).toBe(true)
    expect(atA.rev).toBe(hashA.slice(0, 7))
    expect(atA.lines).toHaveLength(4)
    expect(atA.lines.every(l => l.hash === hashA && l.author === 'Alice')).toBe(true)
  })

  it('只读：调用前后工作树与 index 无变化（不改任何东西）', async () => {
    const { repo, git } = makeRepo()
    const beforeWork = readFileSync(join(repo, 'a.txt'), 'utf8')
    const beforeStatus = git(['status', '--porcelain=v1'])
    const beforeHead = git(['rev-parse', 'HEAD'])
    await makeService().fileBlame(repo, 'a.txt')
    await makeService().fileBlame(repo, 'a.txt', 'HEAD')
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe(beforeWork)
    expect(git(['status', '--porcelain=v1'])).toBe(beforeStatus)
    expect(git(['rev-parse', 'HEAD'])).toBe(beforeHead)
  })
})

describe('fileBlame —— 空文件 / 文件不存在 / 未跟踪 / 二进制 / 大文件', () => {
  it('★ 空文件：success:true + empty:true + lines:[]', async () => {
    const { repo } = makeRepo()
    const result = await makeService().fileBlame(repo, 'empty.txt')
    expect(result).toEqual({
      success: true,
      file: 'empty.txt',
      rev: '',
      binary: false,
      empty: true,
      lines: [],
    })
  })

  it('★ 文件不存在 ⇒ 明确错误（不抛异常、不画假行）', async () => {
    const { repo } = makeRepo()
    const result = await makeService().fileBlame(repo, 'nope.txt')
    expect(result.success).toBe(false)
    expect(result.error).toContain('文件不存在或无法读取：nope.txt')
    expect(result.lines).toEqual([])
    expect(result.empty).toBe(false)
  })

  it('★ 未跟踪文件 ⇒ 明确错误（「尚未被 git 跟踪」）', async () => {
    const { repo } = makeRepo()
    const result = await makeService().fileBlame(repo, 'untracked.txt')
    expect(result.success).toBe(false)
    expect(result.error).toContain('尚未被 git 跟踪')
    expect(result.lines).toEqual([])
  })

  it('★ 二进制文件（含 NUL）⇒ `binary:true` + 明确错误，不返回逐行内容', async () => {
    const { repo } = makeRepo()
    const result = await makeService().fileBlame(repo, 'bin.dat')
    expect(result.success).toBe(false)
    expect(result.binary).toBe(true)
    expect(result.error).toBe('二进制文件无法逐行 Blame')
    expect(result.lines).toEqual([])
  })

  it('★ 大文件超行数上限（20001 行 > 20000）⇒ 明确错误而非卡死', async () => {
    const { repo } = makeRepo()
    const result = await makeService().fileBlame(repo, 'big.txt')
    expect(result.success).toBe(false)
    expect(result.error).toContain('超过上限（20000 行）')
    expect(result.lines).toEqual([])
  })

  it('非 git 仓库 ⇒ 明确错误', async () => {
    const dir = join(scratch, `plain-${seq++}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'a.txt'), 'hello\n')
    const result = await makeService().fileBlame(dir, 'a.txt')
    expect(result.success).toBe(false)
    expect(result.error).toBe('当前工作区不是 git 仓库')
  })
})

describe('fileBlame —— path / rev 护栏', () => {
  it('★ path 护栏：`..` / 绝对路径 / `-` 开头 / 空 一律拒绝', async () => {
    const { repo } = makeRepo()
    const svc = makeService()
    const parentEsc = await svc.fileBlame(repo, '../secret.txt')
    expect(parentEsc.success).toBe(false)
    expect(parentEsc.error).toContain('文件路径不合法')
    const nestedEsc = await svc.fileBlame(repo, 'src/../../etc/passwd')
    expect(nestedEsc.success).toBe(false)
    expect(nestedEsc.error).toContain('文件路径不合法')
    const abs = await svc.fileBlame(repo, '/etc/passwd')
    expect(abs.success).toBe(false)
    expect(abs.error).toContain('仓库内相对路径')
    const winAbs = await svc.fileBlame(repo, 'C:\\Windows\\win.ini')
    expect(winAbs.success).toBe(false)
    expect(winAbs.error).toContain('仓库内相对路径')
    const dash = await svc.fileBlame(repo, '-f')
    expect(dash.success).toBe(false)
    expect(dash.error).toContain('文件路径不合法')
    const dashLong = await svc.fileBlame(repo, '--output=/tmp/x')
    expect(dashLong.success).toBe(false)
    expect(dashLong.error).toContain('文件路径不合法')
    const emptyPath = await svc.fileBlame(repo, '')
    expect(emptyPath.success).toBe(false)
    expect(emptyPath.error).toBe('文件路径不能为空')
  })

  it('★ rev 护栏：只接受 空 / `HEAD` / 4–64 位十六进制（拒参数注入与非白名单形态）', async () => {
    const { repo } = makeRepo()
    const svc = makeService()
    for (const rev of ['--output=/tmp/x', '-n', 'HEAD~1', 'HEAD^', 'main', 'origin/main', 'abc', 'a'.repeat(65), 'HEAD:README', '{HEAD}']) {
      const result = await svc.fileBlame(repo, 'a.txt', rev)
      expect(result.success, `rev=${rev} 必须被拒`).toBe(false)
      expect(result.error).toBe('修订版本非法')
      expect(result.lines).toEqual([])
    }
    // 合法形态仍通行：HEAD 与 4 位以上十六进制。
    expect((await svc.fileBlame(repo, 'a.txt', 'HEAD')).success).toBe(true)
    const { hashA } = makeRepo()
    expect((await svc.fileBlame(repo, 'a.txt', hashA.slice(0, 4))).success).toBe(true)
  })
})

describe('Blame 纯函数：相对时间口径与 porcelain 解析', () => {
  it('formatBlameRelativeDate：刚刚 / N 分钟前 / N 小时前 / 昨天 / N 天前 / MM-DD / YYYY-MM-DD', () => {
    const now = Math.floor(Date.parse('2026-12-31T12:00:00Z') / 1000)
    expect(formatBlameRelativeDate(now - 10, now)).toBe('刚刚')
    expect(formatBlameRelativeDate(now, now)).toBe('刚刚')
    expect(formatBlameRelativeDate(now + 300, now)).toBe('刚刚')
    expect(formatBlameRelativeDate(now - 3 * 60, now)).toBe('3 分钟前')
    expect(formatBlameRelativeDate(now - 5 * 3600, now)).toBe('5 小时前')
    expect(formatBlameRelativeDate(now - 24 * 3600, now)).toBe('昨天')
    expect(formatBlameRelativeDate(now - 5 * 24 * 3600, now)).toBe('5 天前')
    // 超过 30 天：当年 MM-DD / 跨年 YYYY-MM-DD（与稿面 `10-21` / `11-30` 同口径）。
    expect(formatBlameRelativeDate(Math.floor(Date.parse('2026-10-21T08:00:00Z') / 1000), now)).toBe('10-21')
    expect(formatBlameRelativeDate(Math.floor(Date.parse('2025-11-30T08:00:00Z') / 1000), now)).toBe('2025-11-30')
    expect(formatBlameRelativeDate(0, now)).toBe('')
  })

  it('parseBlamePorcelain：块头 / 内容行（含空行与 tab 开头）/ 未提交 40 个 0 / CRLF 尾', () => {
    const now = 1_800_000_000
    const hash = 'a'.repeat(40)
    const output = [
      `${hash} 1 1 1`,
      'author Alice',
      'author-mail <alice@example.com>',
      `author-time ${now - 180}`,
      'author-tz +0800',
      'summary root',
      'filename f.ts',
      '\tconst a = 1',
      `${'0'.repeat(40)} 2 2 1`,
      'author Not Committed Yet',
      'author-mail <not.committed.yet>',
      `author-time ${now - 10}`,
      'summary Version of f.ts from f.ts',
      'filename f.ts',
      '\t',
      `${hash} 3 3 1`,
      'author Alice',
      `author-time ${now - 180}`,
      'summary root',
      'filename f.ts',
      '\t\tindented\r',
      '',
    ].join('\n')
    const lines = parseBlamePorcelain(output, now)
    expect(lines).toHaveLength(3)
    expect(lines[0]).toMatchObject({
      lineNumber: 1, hash, shortHash: 'aaaaaaa', author: 'Alice', relativeDate: '3 分钟前',
      timestamp: now - 180, subject: 'root', content: 'const a = 1', isUncommitted: false,
    })
    expect(lines[1]).toMatchObject({
      lineNumber: 2, hash: '0'.repeat(40), shortHash: '0000000', author: 'Not Committed Yet',
      content: '', isUncommitted: true, relativeDate: '刚刚',
    })
    expect(lines[2]).toMatchObject({ lineNumber: 3, content: '\tindented', isUncommitted: false })
  })
})
