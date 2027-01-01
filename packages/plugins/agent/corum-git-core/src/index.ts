/**
 * @corum/corum-git-core — cordis 服务面（host 装配点）。
 *
 * ## 服务面
 *
 * `gitCore`（cordis 服务，host 侧）：
 *   - `ensureRepo(path)` / `isRepo(path)` / `init(path)` —— 包装 git-primitives，
 *     供 host 创建入口（corum-agent / corumProject）作**强制前置**直调（同进程，
 *     不走 RPC）；也经 `@Remote` 暴露给 client（与旧 desktop corumGit RPC 同名兼容）。
 *   - `assertGitWorkspace(path)` —— 不变式①的机制门禁：创建工作区/任务/项目前的
 *     强制前置；失败（目录不可写/git 缺失）**抛错阻断创建**（fail-loud，不静默降级）。
 *   - `panelStatus(path)` / `listBranches(path)` / `listChanges(path)` /
 *     `recentLog(path)` —— Git 面板只读 RPC（2026-11-26 新增）。
 *   - `commitGraph(path)` / `commitDetail(path, hash)` —— 变更图谱（S12）只读 RPC：
 *     提交拓扑（完整 parents）+ 引用标记（分支 / 远程 / 标签 / HEAD）+ 单提交详情。
 *   - `commitFileDiff(path, hash, file)` —— 提交 Diff（S18）只读 RPC：某提交某文件的
 *     改动前后内容（根提交 / 删除 / 合并相对第一父 / 二进制标记）。
 *   - `fileBlame(path, file, rev?)` —— Blame（S16）只读 RPC：某文件逐行的提交归因
 *     （`git blame --line-porcelain`；未提交行标 `isUncommitted`；二进制 / 空文件 /
 *     超长文件 / 路径与 rev 护栏）。
 *   - `stashList(path)` —— Stash（S15）只读 RPC：`git stash list` 结构化条目
 *     （index / ref / message / 分支 / 时间 / 逐文件增删行数）。
 *   - `stashPush(path, message?)` / `stashApply(path, ref)` / `stashPop(path, ref)` /
 *     `stashDrop(path, ref)` —— Stash（S15）写 RPC：默认**不含未跟踪文件**；
 *     ref 护栏只接受 `stash@{N}`；apply / pop 冲突时保留条目与冲突现场（不自动丢弃）；
 *     不使用 `git stash clear`、不使用 `--force` / `-f`。
 *   - `conflictStatus(path)` —— 合并冲突（S17）只读 RPC：是否处于合并中 + 冲突文件列表 +
 *     每个文件的三方内容（base / ours / theirs，来自 index stage 1/2/3 的 blob）与冲突
 *     标记位置；不进写门禁表。
 *   - `resolveConflictFile(path, file, resolution)` / `finishMerge(path, message?)` /
 *     `abortMerge(path)` —— 合并冲突（S17）写 RPC：**逐文件显式选择**（ours / theirs /
 *     manual）写盘并 `git add` 标记已解决；`finishMerge` 在有未解决冲突时提前拒绝；
 *     `abortMerge` 是危险动作（返回 `restored` 校验）；**绝不自动解决冲突**、不使用
 *     `--force` / `-f` / `checkout --ours` / `checkout --theirs`。
 *   - `pull(path)` 的冲突处理在第十阶段改为**保留冲突现场**（不再自动 `merge --abort`），
 *     返回 `conflict:true` + `conflictFiles` + `mergeInProgress`，由合并冲突屏接管。
 *   - `switchBranch(path, branch)` / `commitFiles(path, files, message)` ——
 *     Git 面板写操作 RPC（2026-11-26 新增）。
 *   - `stageFiles(path, files)` / `unstageFiles(path, files)` / `commitStaged(path, message)` /
 *     `discardChanges(path, files)` —— 源代码管理（S8）文件级写接口（2026-12-31 新增；
 *     `commitStaged` 只提交已暂存内容，`commitFiles` 保留兼容）。
 *
 * ## turn-stopping 催提交机制已删除（2026-11-26）
 *
 * 旧机制在 `agent/turn-stopping` 钩子里检查 git 改动、出提交卡片、steer LLM 自己提交。
 * 2026-11-26 用户定调：改为「用户在会话外操作 git（切分支/手动提交），下一轮对话
 * 开始时注入给 Agent」。旧的 turn-stopping / commit-card / steer 机制**整体删除**。
 * git-primitives.ts 的 `settleCommit` / `hasEffectiveChanges` 等原语**保留**（orchestration
 * 的收口提交路径仍依赖）。
 *
 * ## 不可卸载
 *
 * 本插件是 **corum 核心插件**（用户 2026-09-16 策略③）：cordis.patch.yml 的 insert
 * 段挂载行带 `# core: non-removable` 标记注释；插件管理器（corum-ide-plugin-manager-ui
 * / 设置·插件管理）按包名 `@corum/corum-git-core` 过滤，不显示启停/卸载入口。
 * cordis 本身无原生「不可卸载」行属性，故这是**约定 + UI 过滤 + 文档标记**三层。
 *
 * @module corum-git-core
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { spawn } from 'node:child_process'
import { existsSync, unlinkSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { TypertRemoteService, Remote } from '@deepseek-ai/dsh-typert-protocol'
import { gitSafeDirectoryArgs } from '@corum/corum-platform'
import {
  ensureRepo,
  initRepo,
  isGitRepo,
} from './git-primitives.ts'
import {
  buildLinePatch,
  flipSelection,
  parseDiff,
  toLineDiffHunks,
  type LineDiffHunk,
  type LineSelection,
} from './line-stage.ts'
import { isSafeBranchName, parsePorcelainZText } from './porcelain.ts'
import { injectMessageSpec, shouldInject } from './pre-step.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** git 管理核心机制（corum 核心插件，不可卸载）：工作区 git 侦测/初始化/创建前置门禁 + Git 面板 RPC。 */
    gitCore: GitCoreService
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Git 面板操作的注入消息来源（producer-owned，确定性标记）。 */
    'git-panel': { kind: 'git-panel' }
  }
}

/**
 * git 管理核心服务（corum 核心插件，不可卸载）。
 *
 * host 侧 cordis 服务：既经 `@Remote` 暴露 RPC（service 名 `gitCore`，client 可调），
 * 也供 host 创建入口**同进程直调**（corum-agent/corumProject 经 `ctx.gitCore` inject
 * 后调 `assertGitWorkspace` 作创建前置——不变式①的机制保证落点）。
 */
export class GitCoreService extends TypertRemoteService {
  constructor(ctx: Context) {
    super(ctx, 'gitCore')
  }

  /** 侦测目录是否是 git 仓库（含 worktree/子目录）。 */
  @Remote('status')
  async status(path: string): Promise<{ isRepo: boolean }> {
    return { isRepo: await isGitRepo(path) }
  }

  /** 初始化 git 仓库（`git init` + 空初始 commit；幂等）。 */
  @Remote('init')
  async init(path: string): Promise<{ initialized: boolean; alreadyRepo: boolean }> {
    const result = await initRepo(path)
    if (result.initialized) this.ctx.logger.info(`git-core: initialized ${path}`)
    return result
  }

  /** 保证目录是 git 仓库（已是则原样返回，否则 init + 初始 commit）。 */
  @Remote('ensureRepo')
  async ensureRepoRemote(path: string): Promise<{ initialized: boolean; alreadyRepo: boolean }> {
    return await this.init(path)
  }

  /**
   * 不变式①的机制门禁（host 创建入口的强制前置）：
   * 创建工作区/任务/项目**之前**必须调用——保证目标目录是 git 仓库；
   * 失败（路径非法/不可写/git 缺失）**抛错阻断创建**（fail-loud，不静默降级）。
   *
   * @param path - 任意绝对目录路径（待创建的工作区/任务/项目目录）。
   */
  async assertGitWorkspace(path: string): Promise<void> {
    await ensureRepo(path)
  }

  // ── Git 面板 RPC（2026-11-26 新增）──────────────────────────────────

  /**
   * Git 面板状态：当前分支 + ahead/behind + upstream + 已暂存/未暂存计数。
   *
   * `stagedCount` / `unstagedCount` 来自 `git status --porcelain` 的 `XY` 两列
   * （见 `porcelain.ts` 的 `splitPorcelainXY`）：同一个文件两列都有改动时会同时
   * 计入两侧（`MM`），因为它在两个分区里都要列出来。非仓库 / 读不到时恒 0。
   * @param path - 工作区目录。
   */
  @Remote('panelStatus')
  async panelStatus(path: string): Promise<{
    branch: string
    ahead: number
    behind: number
    upstream: string | null
    isRepo: boolean
    stagedCount: number
    unstagedCount: number
    /** HEAD 是否已诞生（空仓库 = false；`unstageFiles` / `discardChanges` 在该态会失败）。 */
    headExists: boolean
  }> {
    const { isRepo } = await this.status(path)
    if (!isRepo) return { branch: '', ahead: 0, behind: 0, upstream: null, isRepo: false, stagedCount: 0, unstagedCount: 0, headExists: false }
    const head = await runGitText(path, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    const headExists = head.ok
    const branchResult = await runGitText(path, ['rev-parse', '--abbrev-ref', 'HEAD'])
    const branch = branchResult.text
    const upstreamRaw = await runGitText(path, ['rev-parse', '--abbrev-ref', '@{upstream}'])
    const upstream: string | null = upstreamRaw.ok && upstreamRaw.text !== '' ? upstreamRaw.text : null
    const abRaw = await runGitText(path, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'])
    let ahead = 0
    let behind = 0
    if (abRaw.ok) {
      const parts = abRaw.text.split('\t')
      ahead = Number(parts[0] ?? '0') || 0
      behind = Number(parts[1] ?? '0') || 0
    }
    const porcelain = await runGitTextRaw(path, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    let stagedCount = 0
    let unstagedCount = 0
    if (porcelain.ok) {
      for (const entry of parsePorcelainZText(porcelain.raw)) {
        if (entry.staged !== '') stagedCount += 1
        if (entry.unstaged !== '') unstagedCount += 1
      }
    }
    return { branch, ahead, behind, upstream, isRepo: true, stagedCount, unstagedCount, headExists }
  }

  /**
   * 分支列表（含当前标记 + 相对最后提交时间）。
   * @param path - 工作区目录。
   */
  @Remote('listBranches')
  async listBranches(path: string): Promise<{
    current: string
    branches: { name: string; current: boolean; lastCommitRelative: string }[]
  }> {
    const currentResult = await runGitText(path, ['rev-parse', '--abbrev-ref', 'HEAD'])
    const current = currentResult.text
    // --format=%(refname:short) %(committerdate:relative)
    const raw = await runGitText(path, ['for-each-ref', '--format=%(refname:short)\t%(committerdate:relative)', 'refs/heads/'])
    const branches = raw.ok
      ? raw.text.split('\n').filter(Boolean).map(line => {
          const [name, lastCommitRelative] = line.split('\t')
          return { name: name ?? '', current: name === current, lastCommitRelative: lastCommitRelative ?? '' }
        })
      : []
    return { current, branches }
  }

  /**
   * 未提交文件列表（状态 M/A/D/?? + 增删行数 + 已暂存/未暂存两列状态）。
   *
   * `staged` / `unstaged` 来自 `XY` 两列拆分（`porcelain.ts` 的 `splitPorcelainXY`）：
   * 已暂存分区用 `staged !== ''`，未暂存分区用 `unstaged !== ''`；`MM` / `AM` 的文件
   * 会同时出现在两个分区里（与 git 语义一致）。`status` 仍保留原两字符 trim 值，
   * 兼容既有调用方与徽标映射。
   * @param path - 工作区目录。
   */
  @Remote('listChanges')
  async listChanges(path: string): Promise<{
    files: { path: string; status: string; added: number; deleted: number; staged: string; unstaged: string }[]
  }> {
    // ⚠️ 用**未 trim** 的 stdout：porcelain 的两字符状态码里首字符可能是空格
    // （` D del.txt` = 工作区删除、未暂存），trim 会把这空格吃掉，后续 slice(3)
    // 就少切一位 ⇒ 路径变成 `el.txt`（真机实测抓到）。
    const porcelain = await runGitTextRaw(path, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    if (!porcelain.ok) return { files: [] }
    // 重命名/复制记录在 -z 下是两条字段（目标在前、源在后），必须多消费一条，
    // 否则源路径会被当成一条独立记录 ⇒ 幽灵行 ⇒ 提交时 `git add` 不存在的路径。
    const entries = parsePorcelainZText(porcelain.raw)
    const files: { path: string; status: string; added: number; deleted: number; staged: string; unstaged: string }[] = []
    for (const entry of entries) {
      // 取增删行数（未跟踪文件不在 `git diff` 里，故为 0/0，与改动前一致）
      const numstat = await runGitText(path, ['diff', '--numstat', '--', entry.path])
      let added = 0
      let deleted = 0
      if (numstat.ok && numstat.text !== '') {
        const parts = numstat.text.split('\t')
        added = parts[0] === '-' ? 0 : (Number(parts[0]) || 0)
        deleted = parts[1] === '-' ? 0 : (Number(parts[1]) || 0)
      }
      files.push({ path: entry.path, status: entry.status, added, deleted, staged: entry.staged, unstaged: entry.unstaged })
    }
    return { files }
  }

  /**
   * 最近提交列表。
   *
   * 形参必须是**纯标识符**（网关用 `Function.toString` 解析形参名，默认值/解构/
   * rest 一律抛 `gateway/signature-invalid`），故条数由调用方显式给，缺省取 10。
   * @param path - 工作区目录。
   * @param count - 返回条数。
   */
  @Remote('recentLog')
  async recentLog(path: string, count: number): Promise<{
    commits: { hash: string; subject: string; author: string; relativeDate: string }[]
  }> {
    const limit = Number.isFinite(count) && count > 0 ? Math.min(Math.trunc(count), 200) : 10
    const raw = await runGitText(path, [
      'log', `--max-count=${limit}`,
      '--format=%h\t%s\t%an\t%cr',
    ])
    const commits = raw.ok
      ? raw.text.split('\n').filter(Boolean).map(line => {
          const [hash, subject, author, relativeDate] = line.split('\t')
          return { hash: hash ?? '', subject: subject ?? '', author: author ?? '', relativeDate: relativeDate ?? '' }
        })
      : []
    return { commits }
  }

  // ── 变更图谱（S12 `Frmwy`；只读拓扑接口）────────────────────────────────
  //
  // 既有 `recentLog` 只给 `{hash, subject, author, relativeDate}`，**没有 parents、
  // 没有引用标记**，画不出泳道与合并曲线。本组只新增只读接口（不改 `recentLog`，
  // 旧 `GitPanelDock` 仍在用）：
  //   · `commitGraph`：`git log --all` 的提交 + **完整 parents** + 引用标记（分支 /
  //     远程分支 / 标签 / 当前 HEAD）；
  //   · `commitDetail`：单条提交的元信息 + 文件列表（S12 底部 detail 面板用；完整
  //     提交 Diff 屏是后续阶段，不在此做）。
  // 两条都是只读 ⇒ **不入写门禁表**（`default-session-directory-gate.ts`）。

  /**
   * 变更图谱只读数据面（S12 `Frmwy`）：全部提交的拓扑（parents 完整 hash）+ 引用标记。
   *
   * 取数（不解析 `git log --graph` 文本 —— 脆弱）：
   *   - 提交 + parents：`git log --all --date-order --format=<%H>…<%P>`（`%P` 给完整
   *     父提交 hash；合并提交有 2 个及以上）；`--date-order` 保证**子提交一定排在父
   *     提交之前**（泳道算法依赖这个顺序）；最多取 1000 条防超大仓库拖垮 UI。
   *   - 引用：`git for-each-ref --format=<object> <%refname> <symref> <peeled>`：
   *     · 符号引用（`%(symref)` 非空，如 `origin/HEAD`）一律跳过；
   *     · 附注标签的 `%(objectname)` 是 tag 对象 hash，不是 commit ⇒ 用 `%(*objectname)`
   *       解引用后的对象（轻量标签该字段为空，回落到 `%(objectname)`）；
   *     · 本接口返回的是 `for-each-ref` 的字母序分组，未排序 —— 由前端 `sortCurrentFirst` 处理。
   *   - 空仓库：`rev-parse --verify --quiet HEAD` 失败 ⇒ `headExists:false`、`commits:[]`
   *     （不跑 `git log`，也不会把 `fatal: ambiguous 'HEAD'` 带出来）；
   *     当前分支名不需要在这里读（`symbolic-ref --short HEAD` 由 `branchOverview` 给）。
   * 非仓库 / git 不可用 ⇒ `{ isRepo:false, headExists:false, commits:[] }`（不画假图）。
   * @param path - 工作区目录。
   */
  @Remote('commitGraph')
  async commitGraph(path: string): Promise<{
    isRepo: boolean
    headExists: boolean
    commits: {
      hash: string
      shortHash: string
      parents: string[]
      subject: string
      author: string
      relativeDate: string
      refs: { branches: string[]; remoteBranches: string[]; tags: string[]; isHead: boolean }
    }[]
  }> {
    if (!await isGitRepo(path)) return { isRepo: false, headExists: false, commits: [] }
    const headResult = await runGitText(path, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    const headExists = headResult.ok
    const headHash = headExists ? headResult.text : ''
    // 引用 → 提交映射（branches / remoteBranches / tags 分桶；同一提交可带多类引用）。
    const refsByCommit = new Map<string, { branches: string[]; remoteBranches: string[]; tags: string[] }>()
    if (headExists) {
      const refsRaw = await runGitText(path, ['for-each-ref', '--format=%(objectname)\t%(refname)\t%(symref)\t%(*objectname)'])
      if (refsRaw.ok) {
        for (const line of refsRaw.text.split('\n')) {
          if (line === '') continue
          const [objectname, refname, symref, peeled] = line.split('\t')
          if ((refname ?? '') === '') continue
          // 符号引用（`refs/remotes/origin/HEAD` 等）不是分支，跳过。
          if ((symref ?? '') !== '') continue
          const target = (peeled ?? '') !== '' ? peeled! : (objectname ?? '')
          if (target === '') continue
          let bucket: { branches: string[]; remoteBranches: string[]; tags: string[] } | undefined
          if (refname!.startsWith('refs/heads/')) {
            bucket = refsByCommit.get(target) ?? { branches: [], remoteBranches: [], tags: [] }
            bucket.branches.push(refname!.slice('refs/heads/'.length))
            refsByCommit.set(target, bucket)
          } else if (refname!.startsWith('refs/remotes/')) {
            bucket = refsByCommit.get(target) ?? { branches: [], remoteBranches: [], tags: [] }
            bucket.remoteBranches.push(refname!.slice('refs/remotes/'.length))
            refsByCommit.set(target, bucket)
          } else if (refname!.startsWith('refs/tags/')) {
            bucket = refsByCommit.get(target) ?? { branches: [], remoteBranches: [], tags: [] }
            bucket.tags.push(refname!.slice('refs/tags/'.length))
            refsByCommit.set(target, bucket)
          }
        }
      }
    }
    const commits: {
      hash: string
      shortHash: string
      parents: string[]
      subject: string
      author: string
      relativeDate: string
      refs: { branches: string[]; remoteBranches: string[]; tags: string[]; isHead: boolean }
    }[] = []
    if (headExists) {
      // 字段分隔用 `\x1f`（提交说明里出现 tab/空格都不会拆错），记录分隔用 `\x1e`。
      const logRaw = await runGitText(path, [
        'log', '--all', '--date-order', '--max-count=1000',
        '--format=%H%x1f%h%x1f%P%x1f%s%x1f%an%x1f%cr%x1e',
      ])
      if (logRaw.ok) {
        for (const record of logRaw.text.split('\x1e')) {
          const line = record.replace(/^\n+/, '')
          if (line.trim() === '') continue
          const [hash, shortHash, parentsRaw, subject, author, relativeDate] = line.split('\x1f')
          if ((hash ?? '') === '') continue
          const bare = refsByCommit.get(hash!) ?? { branches: [], remoteBranches: [], tags: [] }
          commits.push({
            hash: hash!,
            shortHash: shortHash ?? '',
            parents: (parentsRaw ?? '').split(' ').filter(p => p !== ''),
            subject: subject ?? '',
            author: author ?? '',
            relativeDate: relativeDate ?? '',
            refs: {
              branches: [...bare.branches],
              remoteBranches: [...bare.remoteBranches],
              tags: [...bare.tags],
              // 与 `rev-parse HEAD` 比对：分离 HEAD 也能标对（不依赖分支名）。
              isHead: headExists && hash! === headHash,
            },
          })
        }
      }
    }
    return { isRepo: true, headExists, commits }
  }

  /**
   * 单条提交详情（S12 底部 detail 面板）：元信息 + 文件列表。
   *
   * `git show` 的合并提交默认是 combined diff（干净合并会空）⇒ 文件列表统一取
   * **相对第一个父提交**的差异（`git diff --name-status <p1> <hash>`）；根提交没有
   * 父 ⇒ `git diff-tree --no-commit-id --name-status -r --root <hash>`。
   * `hash` 先过护栏：只接受 4–64 位十六进制（拒绝 `-` 开头的参数注入形态）。
   * 只读（不改工作树/index/refs），不入写门禁表。
   * @param path - 工作区目录。
   * @param hash - 提交 hash（完整或前缀）。
   */
  @Remote('commitDetail')
  async commitDetail(path: string, hash: string): Promise<{
    success: boolean
    error?: string
    hash: string
    shortHash: string
    parents: string[]
    author: string
    date: string
    subject: string
    files: { status: string; path: string }[]
  }> {
    const empty = { hash: '', shortHash: '', parents: [] as string[], author: '', date: '', subject: '', files: [] as { status: string; path: string }[] }
    if (!await isGitRepo(path)) return { success: false, error: '当前工作区不是 git 仓库', ...empty }
    if (!/^[0-9a-fA-F]{4,64}$/.test(hash)) return { success: false, error: '提交 hash 非法', ...empty }
    const meta = await runGitText(path, ['show', '-s', '--format=%H%x1f%h%x1f%P%x1f%an%x1f%ci%x1f%s', hash])
    if (!meta.ok) return { success: false, error: meta.stderr || '读取提交失败', ...empty }
    const [full, short, parentsRaw, author, date, subject] = meta.text.split('\x1f')
    const parents = (parentsRaw ?? '').split(' ').filter(p => p !== '')
    const filesRaw = parents.length > 0
      ? await runGitText(path, ['diff', '--name-status', parents[0]!, full ?? hash])
      : await runGitText(path, ['diff-tree', '--no-commit-id', '--name-status', '-r', '--root', full ?? hash])
    const files: { status: string; path: string }[] = []
    if (filesRaw.ok) {
      for (const line of filesRaw.text.split('\n')) {
        if (line === '') continue
        const parts = line.split('\t')
        if (parts.length < 2) continue
        const status = (parts[0] ?? '').trim()
        // 重命名 / 复制是 `R100\told\tnew` / `C100\told\tnew` ⇒ 取最后一段作路径。
        const filePath = parts[parts.length - 1] ?? ''
        if (status === '' || filePath === '') continue
        files.push({ status, path: filePath })
        if (files.length >= 500) break
      }
    }
    // `%ci` 形如 `2026-09-27 02:42:00 +0800` ⇒ 截到分钟（稿面 detail 时间口径）。
    const isoMinute = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(date ?? '') ? date!.slice(0, 16) : (date ?? '')
    return {
      success: true,
      hash: full ?? hash,
      shortHash: short ?? '',
      parents,
      author: author ?? '',
      date: isoMinute,
      subject: subject ?? '',
      files,
    }
  }

  // ── 提交 Diff（S18 `Pt1ua` / `LUR7X`；2026-12-31 第七阶段新增，只读）───────
  //
  // `commitDetail` 只给文件列表，拿不到**改动前后内容**；本接口补齐提交 Diff 屏
  // 需要的单个文件改前 / 改后文本（不改 `commitDetail` 已有返回形状）：
  //   · 改后：`git show <hash>:<path>`；改前：`git show <parents[0]>:<path>`；
  //   · 边界：根提交（无 parent）⇒ 改前为空；文件在该提交被删除 ⇒ 改后为空；
  //     合并提交 ⇒ 相对第一父（与 `commitDetail` 同口径）；二进制文件 ⇒ `binary:true`
  //     且不给文本（`before` / `after` 为空串）；
  //   · 护栏：`hash` 先过 `/^[0-9a-fA-F]{4,64}$/`（拒 `-` 开头参数注入），
  //     `file` 走 `normalizeGitPaths`（拒 `..` / 绝对路径 / `-` 开头）。
  // 只读（不改工作树/index/refs）⇒ **不入写门禁表**（`default-session-directory-gate.ts`）。

  /**
   * 单文件在某个提交里的改动前后内容（S18 提交 Diff 屏只读数据面）。
   *
   * 取数：
   *   · 元信息 `git show -s --format=%H%x1f%P <hash>`（完整 hash + parents）；
   *   · 状态 `git diff --name-status -M <p1> <full>`（根提交 `git diff-tree --root`）——
   *     与 `commitDetail` 同一口径；重命名 / 复制（`R100` / `C100`）取旧路径读改前；
   *   · 改前 `git show <p1>:<oldPath>`、改后 `git show <full>:<path>`，**原始字节**
   *     （不 trim，保留缩进 / 尾换行）；命中 NUL 字节 ⇒ 二进制（`binary:true`，不给文本）。
   *   非仓库 / 非法 hash / 非法路径 / 读不到提交 ⇒ `{ success:false, error }`。
   * @param path - 工作区目录。
   * @param hash - 提交 hash（完整或前缀）。
   * @param file - 仓库内相对路径（该提交改动的文件）。
   */
  @Remote('commitFileDiff')
  async commitFileDiff(path: string, hash: string, file: string): Promise<{
    success: boolean
    error?: string
    hash: string
    file: string
    status: string
    before: string
    after: string
    binary: boolean
  }> {
    const empty = { hash: '', file: '', status: '', before: '', after: '', binary: false }
    if (!await isGitRepo(path)) return { success: false, error: '当前工作区不是 git 仓库', ...empty }
    if (!/^[0-9a-fA-F]{4,64}$/.test(hash)) return { success: false, error: '提交 hash 非法', ...empty }
    let normalized: string[]
    try {
      normalized = normalizeGitPaths([file])
    } catch (error) {
      return { success: false, error: String(error instanceof Error ? error.message : error), ...empty }
    }
    const target = normalized[0]!
    const meta = await runGitText(path, ['show', '-s', '--format=%H%x1f%P', hash])
    if (!meta.ok) return { success: false, error: meta.stderr || '读取提交失败', ...empty }
    const [fullRaw, parentsRaw] = meta.text.split('\x1f')
    const full = fullRaw ?? hash
    const parents = (parentsRaw ?? '').split(' ').filter(p => p !== '')
    const firstParent = parents[0] ?? null
    // 相对第一父的文件状态（根提交全量新增）；重命名 / 复制时旧路径用于读改前内容。
    const statusRaw = firstParent !== null
      ? await runGitText(path, ['diff', '--name-status', '-M', firstParent, full])
      : await runGitText(path, ['diff-tree', '--no-commit-id', '--name-status', '-r', '--root', '-M', full])
    let status = ''
    let oldPath = target
    if (statusRaw.ok) {
      for (const line of statusRaw.text.split('\n')) {
        if (line === '') continue
        const parts = line.split('\t')
        if (parts.length < 2) continue
        const code = (parts[0] ?? '').trim()
        const listedPath = parts[parts.length - 1] ?? ''
        if (listedPath !== target) continue
        status = code
        if ((code.startsWith('R') || code.startsWith('C')) && parts.length >= 3) oldPath = parts[1] ?? target
        break
      }
    }
    // 改前：根提交没有父提交 ⇒ 空串（不读父树）；其余从第一父的旧路径读原始字节。
    let before = ''
    let after = ''
    let binary = false
    if (firstParent !== null) {
      const beforeBlob = await gitShowBlob(path, firstParent, oldPath)
      if (beforeBlob.ok) {
        binary = binary || beforeBlob.binary
        before = beforeBlob.binary ? '' : beforeBlob.text
      }
    }
    // 改后：文件在该提交被删除 ⇒ `git show <hash>:<path>` 失败 ⇒ 空串。
    const afterBlob = await gitShowBlob(path, full, target)
    if (afterBlob.ok) {
      binary = binary || afterBlob.binary
      after = afterBlob.binary ? '' : afterBlob.text
    }
    if (binary) return { success: true, hash: full, file: target, status: status === '' ? 'M' : status, before: '', after: '', binary: true }
    return { success: true, hash: full, file: target, status: status === '' ? 'M' : status, before, after, binary: false }
  }

  // ── Blame（S16 `q0n0a`；2026-12-31 第八阶段新增，只读）──────────────────────
  //
  // `git blame --line-porcelain [<rev>] -- <file>` 逐行归因。S16 Blame 屏需要
  // 「这一行最后是谁、在哪个提交、什么时候改的」—— 现有只读接口（commitGraph /
  // commitDetail / commitFileDiff）都拿不到**逐行**归属，故新增本接口：
  //   · 不传 `rev`（默认）⇒ `git blame --line-porcelain -- <file>`：归因**工作区**，
  //     未提交的改动行 git 会给 40 个 0 的 hash ⇒ 标 `isUncommitted:true`；
  //   · 传 `rev`（`HEAD` / 4–64 位十六进制）⇒ 只归因该修订树里的内容（不含工作区改动）；
  //   · 空文件 ⇒ `success:true, empty:true, lines:[]`；
  //   · 二进制文件（原始字节含 NUL）⇒ `success:false, binary:true, error`；
  //   · 文件不存在 / 未被跟踪 / 该修订里没有 ⇒ `success:false, error`；
  //   · 行数超过 `MAX_BLAME_LINES`（20000）⇒ `success:false, error`（不跑 blame、不卡死）；
  //   · 护栏：`file` 走 `normalizeGitPaths`（拒 `..` / 绝对路径 / `-` 开头 / 空）；
  //     `rev` 只接受空 / `HEAD` / `/^[0-9a-fA-F]{4,64}$/`（拒参数注入形态）。
  // 只读（不改工作树/index/refs）⇒ **不入写门禁表**（`default-session-directory-gate.ts`）。

  /**
   * 某文件逐行 Blame 归因（S16 Blame 屏只读数据面）。
   *
   * 取数：`git blame --line-porcelain [<rev>] -- <file>`（结构化输出，按块解析
   * `hash line-number` + `author` / `author-time` / `summary` + `\t<内容>`）；
   * 相对时间由 `author-time` 在 TS 侧按稿面中文口径算（`3 分钟前` / `昨天` / `10-21`）。
   * 二进制 / 行数上限 / 空文件 / 不存在 分别有明确返回（见上方段注释）。
   * @param path - 工作区目录。
   * @param file - 仓库内相对路径。
   * @param rev - 可选修订（空 = 工作区；`HEAD` 或 4–64 位十六进制）。
   */
  @Remote('fileBlame')
  async fileBlame(path: string, file: string, rev?: string): Promise<{
    success: boolean
    error?: string
    file: string
    rev: string
    binary: boolean
    empty: boolean
    lines: {
      lineNumber: number
      hash: string
      shortHash: string
      author: string
      relativeDate: string
      timestamp: number
      subject: string
      content: string
      isUncommitted: boolean
    }[]
  }> {
    const empty = { file: '', rev: '', binary: false, empty: false, lines: [] as BlameLineResult[] }
    if (!await isGitRepo(path)) return { success: false, error: '当前工作区不是 git 仓库', ...empty }
    const revRaw = typeof rev === 'string' ? rev.trim() : ''
    // rev 护栏：只接受空（工作区）/ `HEAD` / 4–64 位十六进制（拒 `-` 开头等参数注入形态）。
    if (revRaw !== '' && revRaw !== 'HEAD' && !/^[0-9a-fA-F]{4,64}$/.test(revRaw)) {
      return { success: false, error: '修订版本非法', ...empty }
    }
    let normalized: string[]
    try {
      normalized = normalizeGitPaths([file])
    } catch (error) {
      return { success: false, error: String(error instanceof Error ? error.message : error), ...empty }
    }
    const target = normalized[0]!
    const base = { file: target, rev: revRaw, binary: false, empty: false, lines: [] as BlameLineResult[] }
    // 先读「要归因的那份内容」的原始字节：一次拿齐 不存在 / 二进制（NUL）/ 空文件 /
    // 行数上限 四个判据，避免对超大或二进制文件白跑 blame。
    let sourceBytes: Buffer
    if (revRaw === '') {
      try {
        sourceBytes = await readFile(resolve(path, target))
      } catch {
        return { success: false, error: `文件不存在或无法读取：${target}`, ...base }
      }
    } else {
      const blob = await runGitBytes(path, ['show', `${revRaw}:${target}`])
      if (!blob.ok) return { success: false, error: `文件在该修订中不存在：${target}`, ...base }
      sourceBytes = blob.bytes
    }
    if (sourceBytes.includes(0)) return { success: false, error: '二进制文件无法逐行 Blame', ...base, binary: true }
    if (sourceBytes.length === 0) return { success: true, ...base, empty: true, lines: [] }
    const lineCount = countSourceLines(sourceBytes)
    if (lineCount > MAX_BLAME_LINES) {
      return { success: false, error: `文件行数（${lineCount}）超过上限（${MAX_BLAME_LINES} 行），无法显示 Blame`, ...base }
    }
    // 取数：不传 rev = 归因工作区（未提交行 git 给 40 个 0 的 hash）。
    const blameArgs = revRaw === ''
      ? ['blame', '--line-porcelain', '--', target]
      : ['blame', '--line-porcelain', revRaw, '--', target]
    const blame = await runGitBytes(path, blameArgs)
    if (!blame.ok) {
      const detail = blame.stderr
      if (/no such path|does not exist/i.test(detail)) {
        return { success: false, error: `文件尚未被 git 跟踪，无法显示 Blame：${target}`, ...base }
      }
      if (/binary/i.test(detail)) return { success: false, error: '二进制文件无法逐行 Blame', ...base, binary: true }
      return { success: false, error: detail === '' ? '读取 Blame 失败' : `读取 Blame 失败：${detail}`, ...base }
    }
    const lines = parseBlamePorcelain(blame.bytes.toString('utf8'))
    return { success: true, ...base, empty: lines.length === 0, lines }
  }

  // ── Stash（S15 `eQukx`；2026-12-31 第九阶段新增）────────────────────────
  //
  // S15 Stash 屏需要「列出 / 创建 / 应用 / 弹出 / 删除」五件事；前八阶段里
  // stash 全部无 RPC（需求单需求 3 缺口清单 #10）：
  //   · `stashList`（只读）：`git stash list --format=...` 结构化每条（index / ref /
  //     message / 分支 / 时间 / 改动文件与增删行数）；不进写门禁表；
  //   · `stashPush`（写）：`git stash push --message=<msg>` —— **默认不包含未跟踪
  //     文件**（不加 `-u` / `-a`）：未跟踪文件被 stash 后用户可能以为文件丢了；
  //     没有可暂存的已跟踪改动时 git 会 exit 0 但不建条目 ⇒ 用前后条数判出来报错；
  //   · `stashApply`（写）：`git stash apply <ref>`（应用但**保留**条目）；
  //   · `stashPop`（写）：`git stash pop <ref>`（应用 + 删除条目）；
  //   · `stashDrop`（写，危险）：`git stash drop <ref>`（前端二次确认后才发）；
  //   · 护栏：`ref` 只接受 `stash@{N}` 形式（`isSafeStashRef`，防参数注入）；
  //     写方法全部过 `workspaceIdle`（Agent 正在该工作区工作时拒绝）；
  //   · **冲突**：apply / pop 冲突时 git 会把冲突标记留在工作区并**保留** stash 条目
  //     （实测 `git stash pop` 冲突不删条目）——本接口**不自动** `checkout` / `reset`
  //     丢弃冲突现场，返回 `conflict:true` + 明确中文错误 + 冲突文件列表；
  //   · **绝不使用** `git stash clear`（一次删全部），**绝不使用** `--force` / `-f`。

  /**
   * 列出全部 Stash 条目（S15 只读数据面）。
   *
   * 每条：`index`（0 起）/ `ref`（`stash@{N}`）/ `message`（自定义说明；默认 WIP
   * 保留原文）/ `branch`（从 reflog subject 解析）/ `relativeDate`（中文相对时间，
   * 与 S16 同口径）/ `timestamp`（epoch 秒）/ `files`（`git stash show --numstat`
   * 的逐文件增删行数，二进制 `binary:true` 且增删为 0）。
   * 非仓库 ⇒ `{ success:true, isRepo:false, headExists:false, stashes:[] }`；
   * 读不到 ⇒ `{ success:false, error, … }`。只读 ⇒ **不入写门禁表**。
   * @param path - 工作区目录。
   */
  @Remote('stashList')
  async stashList(path: string): Promise<{
    success: boolean
    error?: string
    isRepo: boolean
    headExists: boolean
    stashes: StashEntryResult[]
  }> {
    if (!await isGitRepo(path)) return { success: true, isRepo: false, headExists: false, stashes: [] }
    const head = await runGitText(path, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    const headExists = head.ok && head.text !== ''
    const raw = await runGitTextRaw(path, ['stash', 'list', '--format=%gd%x1f%gs%x1f%ct'])
    if (!raw.ok) {
      const detail = raw.stderr
      return { success: false, error: detail === '' ? '读取 Stash 列表失败' : `读取 Stash 列表失败：${detail}`, isRepo: true, headExists, stashes: [] }
    }
    const listed = parseStashListOutput(raw.raw).slice(0, MAX_STASH_ENTRIES)
    const stashes: StashEntryResult[] = []
    for (const entry of listed) {
      stashes.push({ ...entry, files: await listStashFiles(path, entry.ref) })
    }
    return { success: true, isRepo: true, headExists, stashes }
  }

  /**
   * 创建一条 Stash（S15 写接口）：`git stash push [--message=<message>]`。
   *
   * **默认不包含未跟踪文件**（不加 `-u` / `-a`）：未跟踪文件一旦被 stash 走，用户
   * 可能以为文件丢了；本阶段不提供「包含未跟踪」选项（与稿面 hint「Stash 只保存
   * 已跟踪文件的改动」一致）。没有可暂存的已跟踪改动时 git 会 exit 0 但**不建条目**
   * ⇒ 用前后条数判出来报 `no-changes`（不假装成功）。空仓库（无 HEAD）直接拒绝。
   * @param path - 工作区目录。
   * @param message - Stash 说明（空/纯空白 ⇒ 用 git 默认 WIP 说明）。
   */
  @Remote('stashPush')
  async stashPush(path: string, message?: string): Promise<{
    success: boolean
    error?: string
    reason?: string
    created: boolean
    ref?: string
  }> {
    if (!await isGitRepo(path)) return { success: false, error: '当前工作区不是 git 仓库', reason: 'not-repo', created: false }
    if (!this.workspaceIdle(path)) return { success: false, error: 'Agent 正在该工作区工作，暂不可创建 Stash', reason: 'busy', created: false }
    const head = await runGitText(path, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    if (!head.ok || head.text === '') return { success: false, error: '空仓库（尚无提交），无法创建 Stash', reason: 'no-head', created: false }
    const text = typeof message === 'string' ? message.trim() : ''
    if (text.includes('\u0000')) return { success: false, error: 'Stash 说明包含非法字符', reason: 'invalid-message', created: false }
    const before = await stashCount(path)
    // ⚠️ 绝不加 `-u` / `-a`（默认只暂存已跟踪文件的改动）。
    const args = text === '' ? ['stash', 'push'] : ['stash', 'push', `--message=${text}`]
    const result = await runGitText(path, args)
    if (!result.ok) {
      const detail = result.stderr
      return { success: false, error: detail === '' ? '创建 Stash 失败' : `创建 Stash 失败：${detail}`, reason: 'git-error', created: false }
    }
    const after = await stashCount(path)
    if (after <= before) {
      return { success: false, error: '没有可暂存的改动（Stash 只保存已跟踪文件的改动，未跟踪文件不会被 Stash）', reason: 'no-changes', created: false }
    }
    return { success: true, created: true, ref: 'stash@{0}' }
  }

  /**
   * 应用一条 Stash（`git stash apply <ref>`；**应用但不删除条目**）。
   *
   * 冲突时 git 把冲突标记留在工作区并保留 stash 条目 —— 本接口**不自动丢弃冲突现场**
   * （不 `checkout` / 不 `reset`），返回 `conflict:true` + 明确中文错误 + 冲突文件列表。
   * `ref` 只接受 `stash@{N}`（护栏 `isSafeStashRef`）；无 `--force`。
   * @param path - 工作区目录。
   * @param ref - Stash 引用（`stash@{N}`）。
   */
  @Remote('stashApply')
  async stashApply(path: string, ref: string): Promise<StashRestoreResult> {
    return await this.restoreStash(path, ref, 'apply')
  }

  /**
   * 弹出并删除一条 Stash（`git stash pop <ref>`；应用 + 删除条目）。
   *
   * 冲突时 git 会把冲突标记留在工作区并**保留** stash 条目（不自动删）—— 本接口同样
   * 不自动丢弃冲突现场，返回 `conflict:true` + `retained:true` + 明确中文错误。
   * 成功时 `removed:true`（按「ref 是否仍指向原 stash 提交」判断，不能只看 ref 仍在
   * 列表里 —— pop 掉 `stash@{0}` 后 `stash@{0}` 会变成原 `stash@{1}`）。
   * @param path - 工作区目录。
   * @param ref - Stash 引用（`stash@{N}`）。
   */
  @Remote('stashPop')
  async stashPop(path: string, ref: string): Promise<StashRestoreResult> {
    return await this.restoreStash(path, ref, 'pop')
  }

  /**
   * 删除一条 Stash（`git stash drop <ref>`；**危险**：永久删除，不可恢复）。
   *
   * 二次确认由前端弹（`ConfirmDialog` danger），host 只做参数护栏 + idle 门禁 + 删除
   * + 删后校验（按「ref 是否仍指向原 stash 提交」判定；条目仍在则报 verify-failed）。
   * **绝不使用** `git stash clear`（一次删全部），**绝不使用** `--force`。
   * @param path - 工作区目录。
   * @param ref - Stash 引用（`stash@{N}`）。
   */
  @Remote('stashDrop')
  async stashDrop(path: string, ref: string): Promise<{
    success: boolean
    error?: string
    reason?: string
    dropped: boolean
    ref: string
  }> {
    if (!isSafeStashRef(ref)) return { success: false, error: 'Stash 引用非法（只接受 stash@{N} 形式）', reason: 'invalid-ref', dropped: false, ref: '' }
    if (!await isGitRepo(path)) return { success: false, error: '当前工作区不是 git 仓库', reason: 'not-repo', dropped: false, ref }
    if (!this.workspaceIdle(path)) return { success: false, error: 'Agent 正在该工作区工作，暂不可删除 Stash', reason: 'busy', dropped: false, ref }
    const before = await runGitText(path, ['rev-parse', '--verify', '--quiet', ref])
    if (!before.ok || before.text === '') return { success: false, error: `找不到该 Stash 条目：${ref}`, reason: 'not-found', dropped: false, ref }
    const beforeHash = before.text
    const result = await runGitText(path, ['stash', 'drop', ref])
    if (!result.ok) {
      const detail = result.stderr
      return { success: false, error: detail === '' ? '删除 Stash 失败' : `删除 Stash 失败：${detail}`, reason: 'git-error', dropped: false, ref }
    }
    const after = await runGitText(path, ['rev-parse', '--verify', '--quiet', ref])
    if (after.ok && after.text === beforeHash) {
      return { success: false, error: '删除 Stash 条目后校验失败：条目仍在列表中', reason: 'verify-failed', dropped: false, ref }
    }
    return { success: true, dropped: true, ref }
  }

  /**
   * apply / pop 的共同实现（`git stash apply|pop <ref>`）。
   *
   * 冲突判定：`git ls-files --unmerged -z` 有记录 或 stderr 含 `CONFLICT` /
   * `could not apply` —— 命中即返回 `conflict:true` + 明确中文错误 + 冲突文件列表；
   * 条目保留与否按「ref 是否仍指向原 stash 提交」判定（不依赖 ref 名存在）。
   * 绝不自动 checkout / reset 丢弃冲突现场，绝不加 `--force` / `-f`。
   * @param path - 工作区目录。
   * @param ref - Stash 引用（`stash@{N}`）。
   * @param mode - `apply`（应用保留）或 `pop`（应用并删除）。
   */
  private async restoreStash(path: string, ref: string, mode: 'apply' | 'pop'): Promise<StashRestoreResult> {
    const empty = { conflict: false, applied: false, retained: false, removed: false, conflictFiles: [] as string[] }
    if (!isSafeStashRef(ref)) return { success: false, error: 'Stash 引用非法（只接受 stash@{N} 形式）', reason: 'invalid-ref', ref: '', ...empty }
    const label = mode === 'pop' ? '弹出' : '应用'
    if (!await isGitRepo(path)) return { success: false, error: '当前工作区不是 git 仓库', reason: 'not-repo', ref, ...empty }
    if (!this.workspaceIdle(path)) return { success: false, error: `Agent 正在该工作区工作，暂不可${label} Stash`, reason: 'busy', ref, ...empty }
    const before = await runGitText(path, ['rev-parse', '--verify', '--quiet', ref])
    if (!before.ok || before.text === '') return { success: false, error: `找不到该 Stash 条目：${ref}`, reason: 'not-found', ref, ...empty }
    const beforeHash = before.text
    const result = await runGitText(path, ['stash', mode, ref])
    // 只看 git 报错不够稳（冲突文案随版本/语言变化）；以 index 里的 unmerged 记录为准。
    const unmerged = await listUnmergedFiles(path)
    const conflict = unmerged.length > 0 || /CONFLICT|could not apply|merge conflict/i.test(result.stderr)
    const after = await runGitText(path, ['rev-parse', '--verify', '--quiet', ref])
    const retained = after.ok && after.text === beforeHash
    if (conflict) {
      return {
        success: false,
        error: `${label} Stash 时发生冲突：冲突现场已留在工作区（含冲突标记），Stash 条目已保留，请手动处理冲突后重试（不会自动丢弃冲突现场）`,
        reason: 'conflict',
        conflict: true,
        applied: false,
        retained,
        removed: false,
        ref,
        conflictFiles: unmerged,
      }
    }
    if (!result.ok) {
      const detail = result.stderr
      return {
        success: false,
        error: detail === '' ? `${label} Stash 失败` : `${label} Stash 失败：${detail}`,
        reason: 'git-error',
        conflict: false,
        applied: false,
        retained,
        removed: false,
        ref,
        conflictFiles: [],
      }
    }
    return {
      success: true,
      conflict: false,
      applied: true,
      retained,
      removed: mode === 'pop' ? !retained : false,
      ref,
      conflictFiles: [],
    }
  }

  // ── 分支管理（S13 `mVjgJ`；2026-12-31 第五阶段新增）─────────────────────
  //
  // `listBranches`（只读，含当前标记 + 最后提交相对时间）与 `switchBranch`
  // （写，带 idle 门禁 + 分支名护栏）是第一轮既有接口，**保持不动**（旧
  // `corum-ui-commit-card` 的 `GitPanelDock` 仍在用）。S13 分支屏新增以下三项：
  //   · `branchOverview`（只读）：一次给出当前分支 / 上游 / ↑↓ / 本地分支（含上游与
  //     增减）/ 远程分支 —— 远程分支标记与每个分支的 `↑N ↓M` 只有它给得出；
  //   · `switchBranchSafe`（写）：切换前的**未提交改动保护**（暂存区/工作区有内容一律
  //     拒绝，不自动 stash、不自动丢弃、绝不加 `-f`/`--force`）；成功后 `switchBranch`
  //     同样拒绝这些情况（见其实现）；
  //   · 远程分支「检出」经 `switchBranchSafe(branch, remote: true)` 走 `git switch --track`。

  /**
   * 分支总览（S13 分支屏只读数据面）。
   *
   * 与 `listBranches` 的分工：后者只有本地分支名 + 相对时间（旧 `GitPanelDock` 的
   * 形状，不动它）；本接口补 S13 屏幕要的全部读数：
   *   · `current` / `headExists` / `upstream` / `ahead` / `behind`（当前分支与上游）；
   *   · `local[]`：本地分支（`name` / `current` / `shortHash` / `lastCommitRelative` /
   *     `upstream` / `ahead` / `behind`，后两项来自 `%(upstream:track,nobracket)`，
   *     无上游为 `null`）；
   *   · `remote[]`：远程跟踪分支（`name` 如 `origin/main` / `shortHash` /
   *     `lastCommitRelative`）。
   * 全用 `for-each-ref` + `rev-list --left-right --count`：空仓库（HEAD 未诞生）时
   * `for-each-ref` 仍正常退出且列表为空，不会把 `fatal: ambiguous 'HEAD'` 带出来。
   * 非仓库 / git 不可用 ⇒ `isRepo:false` 空形状（不画假分支）。
   * @param path - 工作区目录。
   */
  @Remote('branchOverview')
  async branchOverview(path: string): Promise<{
    isRepo: boolean
    headExists: boolean
    current: string
    upstream: string | null
    ahead: number
    behind: number
    local: {
      name: string
      current: boolean
      shortHash: string
      lastCommitRelative: string
      upstream: string | null
      ahead: number
      behind: number
    }[]
    remote: {
      name: string
      shortHash: string
      lastCommitRelative: string
    }[]
  }> {
    const empty = { isRepo: false, headExists: false, current: '', upstream: null, ahead: 0, behind: 0, local: [], remote: [] }
    if (!await isGitRepo(path)) return empty
    const head = await runGitText(path, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    const headExists = head.ok
    // `--abbrev-ref HEAD` 在空仓库里会 exit 128（`ambiguous 'HEAD'`）⇒ 用 `symbolic-ref --short`
    // 兜底：它不看对象是否存在，只读 HEAD 指向哪个 ref（空仓库也能给出 `refs/heads/main`）。
    const branchResult = await runGitText(path, ['symbolic-ref', '--short', 'HEAD'])
    const current = branchResult.ok ? branchResult.text : ''
    // 当前分支的上游与 ↑↓（与 `aheadBehind` 同源）。
    const upstreamRaw = await runGitText(path, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
    const upstream: string | null = upstreamRaw.ok && upstreamRaw.text !== '' ? upstreamRaw.text : null
    let ahead = 0
    let behind = 0
    if (upstream !== null) {
      const ab = await runGitText(path, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'])
      if (ab.ok) {
        const parts = ab.text.split('\t')
        ahead = Number(parts[0] ?? '0') || 0
        behind = Number(parts[1] ?? '0') || 0
      }
    }
    // 本地分支：`%(upstream:track,nobracket)` 形如 `ahead 1, behind 2`（空格分隔逗号 + 空格）；
    // 无上游时该字段为空串。**不带 `:nobracket`** 时是 `[ahead 1]`，解析前要剥方括号。
    const localRaw = await runGitText(path, [
      'for-each-ref',
      '--format=%(refname:short)\t%(objectname:short)\t%(committerdate:relative)\t%(upstream:short)\t%(upstream:track,nobracket)',
      'refs/heads/',
    ])
    const local: {
      name: string
      current: boolean
      shortHash: string
      lastCommitRelative: string
      upstream: string | null
      ahead: number
      behind: number
    }[] = []
    if (localRaw.ok) {
      for (const line of localRaw.text.split('\n')) {
        if (line === '') continue
        const [name, shortHash, lastCommitRelative, upstreamShort, track] = line.split('\t')
        const parsed = parseUpstreamTrack(track ?? '')
        const upstreamName = (upstreamShort ?? '') !== '' ? (upstreamShort as string) : null
        local.push({
          name: name ?? '',
          current: (name ?? '') === current,
          shortHash: shortHash ?? '',
          lastCommitRelative: lastCommitRelative ?? '',
          upstream: upstreamName,
          ahead: parsed.ahead,
          behind: parsed.behind,
        })
      }
    }
    // 远程跟踪分支：`%(refname:short)` 形如 `origin/main`（remote 前缀已在短名里）。
    // 符号引用（`origin/HEAD`）排除掉 —— 它不是分支，画出来会多一个点不动的行。
    const remoteRaw = await runGitText(path, [
      'for-each-ref',
      '--format=%(refname:short)\t%(objectname:short)\t%(committerdate:relative)\t%(symref)',
      'refs/remotes/',
    ])
    const remote: { name: string; shortHash: string; lastCommitRelative: string }[] = []
    if (remoteRaw.ok) {
      for (const line of remoteRaw.text.split('\n')) {
        if (line === '') continue
        const [name, shortHash, lastCommitRelative, symref] = line.split('\t')
        if ((symref ?? '') !== '') continue
        if ((name ?? '') === '') continue
        remote.push({ name: name!, shortHash: shortHash ?? '', lastCommitRelative: lastCommitRelative ?? '' })
      }
    }
    return { isRepo: true, headExists, current, upstream, ahead, behind, local, remote }
  }

  /**
   * 带**未提交改动保护**的分支切换（S13 分支屏的写入口）。
   *
   * 用户 2026-12-31 硬约束（第五阶段）：有未提交改动时**默认拒绝切换 + 明确提示**；
   * **不自动 stash、不自动丢弃、不强制切换**（`-f` / `--force` 一律禁用）。故本方法
   * 在切之前逐条判：
   *   ① 分支名护栏（`isSafeBranchName`，拒 `-` 开头 ⇒ 挡 `-f` / `--orphan` 参数注入）；
   *   ② Agent idle 门禁（`workspaceIdle`，同一棵工作树的任何会话在跑都拒）；
   *   ③ **未提交改动保护**：暂存区有内容 / 工作区有改动 / 两者都有 ⇒ 拒绝并列出改了什么
   *      （不自动处理，让用户先自己提交或暂存）；
   *   ④ 未结清的合并/变基/拣选/回滚中 ⇒ 拒绝（先让用户处理完）。
   * 远程分支「检出」：`remote=true` ⇒ `git switch --track <remote/branch>`（本地没有同名
   * 分支时才成功；已存在时 git 自己报 `already exists`，原样返回 —— 不去猜用户想切哪个）。
   * @param path - 工作区目录。
   * @param branch - 目标分支名（本地名；`remote=true` 时为 `origin/main` 形状的远程短名）。
   * @param remote - 是否把 `branch` 当远程跟踪分支检出（默认 `false` = 本地分支）。
   */
  @Remote('switchBranchSafe')
  async switchBranchSafe(path: string, branch: string, remote: boolean): Promise<{
    success: boolean
    error?: string
    /** 失败原因分类（`invalid-name` / `busy` / `dirty` / `in-progress` / `not-found` / `other`）。 */
    reason?: string
    /** `dirty` 时如实列出未提交改动（暂存区 / 工作区两侧）。 */
    dirty?: { staged: string[]; unstaged: string[] }
    /** 是否真的切到了目标分支。 */
    switched: boolean
  }> {
    if (!isSafeBranchName(branch)) return { success: false, error: `分支名不合法：${branch}`, reason: 'invalid-name', switched: false }
    if (!this.workspaceIdle(path)) return { success: false, error: 'Agent 正在该工作区工作，暂不可切换分支', reason: 'busy', switched: false }
    const pending = await operationInProgress(path)
    if (pending !== null) {
      return { success: false, error: `仓库正处于未结清的${pending}中，请先处理后再切换分支`, reason: 'in-progress', switched: false }
    }
    // ③ 未提交改动保护：porcelain 的 `-z` 记录拆出 staged / unstaged 两列，
    // 只要任一侧非空就拒绝（**不做自动 stash / 自动丢弃**）。
    const porcelain = await runGitTextRaw(path, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    if (!porcelain.ok) return { success: false, error: porcelain.stderr || '读取 git 状态失败', reason: 'other', switched: false }
    const staged: string[] = []
    const unstaged: string[] = []
    for (const entry of parsePorcelainZText(porcelain.raw)) {
      if (entry.staged !== '') staged.push(entry.path)
      if (entry.unstaged !== '') unstaged.push(entry.path)
    }
    if (staged.length > 0 || unstaged.length > 0) {
      return {
        success: false,
        reason: 'dirty',
        switched: false,
        dirty: { staged, unstaged },
        error: describeDirtyRefusal(staged, unstaged),
      }
    }
    // 目标是否存在：报错信息要比 git 的 `invalid reference` 更直白。
    if (remote) {
      const ref = await runGitText(path, ['show-ref', '--verify', '--quiet', `refs/remotes/${branch}`])
      if (!ref.ok) return { success: false, error: `远程分支不存在：${branch}`, reason: 'not-found', switched: false }
    } else {
      const ref = await runGitText(path, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
      if (!ref.ok) return { success: false, error: `分支不存在：${branch}`, reason: 'not-found', switched: false }
    }
    // ④ 用 `git switch`（git ≥2.23）而不是 `checkout`（`checkout -- <name>` 是恢复文件语义）。
    // `remote=true` ⇒ `--track` 建本地分支并切过去（git 自己在同名分支已存在时拒绝）。
    // **任何情况下都不加 `-f` / `--force` / `--discard-changes`**。
    const args = remote ? ['switch', '--track', branch] : ['switch', branch]
    const result = await runGitText(path, args)
    if (!result.ok) return { success: false, error: result.stderr || '切换分支失败', reason: 'other', switched: false }
    // 切完再校验 HEAD 确实指向目标（失败不静默：如实报错让人看 git status）。
    const after = await runGitText(path, ['symbolic-ref', '--short', 'HEAD'])
    const afterBranch = after.ok ? after.text : ''
    if (afterBranch === '' || (remote ? afterBranch === branch : afterBranch !== branch)) {
      return { success: false, error: `切换后 HEAD 未指向目标分支（当前：${afterBranch || '未知'}）`, reason: 'other', switched: false }
    }
    return { success: true, switched: true }
  }

  /**
   * 切换分支。
   *
   * 三道门：① **idle 门禁**（host 侧再判一次，不能只信 UI——UI 的 `running`
   * 只看本会话 agent，而同一工作区可能还有continuable 后台子 Agent 在跑）；
   * ② 分支名严格校验（防 `-f` / `--orphan` 一类**参数注入**：`git checkout <branch>`
   * 会把以 `-` 开头的 token 当选项）；③ 用 `git switch` 而非 `git checkout`——
   * `checkout -- <name>` 是「恢复文件」语义，名字撞同名文件时会歧义。
   *
   * ⑤（第五阶段补）**未提交改动保护**：暂存区有内容 / 工作区有改动 ⇒ 默认拒绝并说明
   * 有什么改动（**不自动 stash、不丢弃**）。
   * @param path - 工作区目录。
   * @param branch - 目标分支名（本地或远程跟踪分支短名）。
   */
  @Remote('switchBranch')
  async switchBranch(path: string, branch: string): Promise<{ success: boolean; error?: string }> {
    if (!isSafeBranchName(branch)) return { success: false, error: `分支名不合法：${branch}` }
    if (!this.workspaceIdle(path)) return { success: false, error: 'Agent 正在该工作区工作，暂不可切换分支' }
    // ⑤ 未提交改动保护：与 `switchBranchSafe` 同一条判据（任何写入口都不许在脏工作树上切分支）。
    const dirtyGuard = await describeDirtyWorktree(path)
    if (dirtyGuard !== null) return { success: false, error: dirtyGuard }
    // 用 `switch`（git ≥2.23）而不是 `checkout`：`checkout -- <name>` 是**恢复文件**语义，
    // 名字与工作树里任一文件同名时会歧义甚至误删改动；`switch` 只接受分支，无此歧义。
    const result = await runGitText(path, ['switch', branch])
    if (!result.ok) return { success: false, error: result.stderr }
    return { success: true }
  }

  /**
   * 该工作区是否没有 agent 在跑。
   *
   * 判据是**所有**正在跑的会话的 cwd（由 `agent/status` 维护），而不是某一个会话的
   * `running`：同一 cwd 下可能有另一个会话（含 continuable 后台子 Agent）正在写同一棵
   * 工作树，此时切分支会把它的工作树换掉。
   * @param path - 工作区目录（比较 absolute cwd）。
   */
  private workspaceIdle(path: string): boolean {
    for (const cwd of runningWorkspaces.values()) {
      if (isSameWorkspace(cwd, path)) return false
    }
    return true
  }

  /**
   * 在选中路径里，找出重命名/复制记录的**删除源**（要一并提交的旧路径）。
   *
   * 只认「源路径已不存在」的那些：既避免把仍在磁盘上的普通同名改动误并进来，
   * 也保证用户只勾新路径时旧路径确实被删掉。
   * @param path - 工作区目录。
   * @param files - 用户选中的路径。
   * @returns 需要附加到本次提交的旧路径（可能是空数组）。
   */
  private async renameSourcesFor(path: string, files: readonly string[]): Promise<string[]> {
    // 同 listChanges：必须用未 trim 的输出（首字符可能是状态码的空格占位）。
    const porcelain = await runGitTextRaw(path, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    if (!porcelain.ok) return []
    const selected = new Set(files)
    const sources: string[] = []
    for (const entry of parsePorcelainZText(porcelain.raw)) {
      if (entry.renameSource === null) continue
      if (!selected.has(entry.path)) continue
      sources.push(entry.renameSource)
    }
    return sources
  }

  /**
   * 提交选定文件（提交信息由调用方拼好传入，不调 LLM）。
   *
   * 只提交**调用方选中的路径**：先 `git add -- <files>`，再用 `git commit --only --`
   * 限定路径集合。不用裸 `git commit`（那会把 index 里别人已暂存的内容一并带进
   * 这次提交，用户的「勾选」就形同虚设）。
   * @param path - 工作区目录。
   * @param files - 要提交的文件路径列表。
   * @param message - 提交信息。
   */
  @Remote('commitFiles')
  async commitFiles(path: string, files: string[], message: string): Promise<{
    success: boolean
    commitHash?: string
    error?: string
  }> {
    if (files.length === 0) return { success: false, error: '没有选择文件' }
    if (message.trim() === '') return { success: false, error: '提交信息不能为空' }
    if (!this.workspaceIdle(path)) return { success: false, error: 'Agent 正在该工作区工作，暂不可提交' }
    // 重命名的删除源必须一起进这次提交：`commit --only -- b.txt` 只写 b.txt，
    // 旧路径 a.txt 仍留在 HEAD 树里、删除又卡在暂存区 ⇒ 用户会看到一条无法理解的
    // `D a.txt`，仓库里同名文件同时存在新旧两份。
    const sources = await this.renameSourcesFor(path, files)
    // `add` 只给选中文件：重命名的删除源在磁盘上已不存在，`git add -- <它>` 会
    // `pathspec did not match` 整单失败。删除源交给 `commit --only` 一并写进提交。
    const addResult = await runGitText(path, ['add', '--', ...files])
    if (!addResult.ok) return { success: false, error: addResult.stderr }
    // commit：`--only` + 路径集合 ⇒ 只提交这批路径（含重命名删除源），
    // 不挟带 index 里的其它暂存内容。
    const paths = [...new Set([...files, ...sources])]
    const commitResult = await runGitText(path, ['commit', '--no-verify', '--only', '-m', message, '--', ...paths])
    if (!commitResult.ok) return { success: false, error: commitResult.stderr }
    // 取 commit hash
    const hashResult = await runGitText(path, ['rev-parse', '--short', 'HEAD'])
    const commitHash: string | undefined = hashResult.ok && hashResult.text !== '' ? hashResult.text : undefined
    return { success: true, ...(commitHash === undefined ? {} : { commitHash }) }
  }

  // ── 待注入的 git 操作（agent/pre-step 一次性投递）─────────────────────

  /**
   * 记录一条 git 操作（供下一轮用户消息时注入给 Agent）。
   *
   * 由 UI 在切换分支/提交后调用。操作存在内存 Map（sessionId → operations[]），
   * `agent/pre-step` 监听器在下一轮用户消息时取出并注入，注入后清空。
   * @param sessionId - 会话 id。
   * @param operation - 操作描述（如「切换：main → feat/x（成功）」）。
   */
  @Remote('recordGitOperation')
  async recordGitOperation(sessionId: string, operation: string): Promise<{ recorded: boolean }> {
    const ops = pendingGitOperations.get(sessionId) ?? []
    ops.push(operation)
    pendingGitOperations.set(sessionId, ops)
    return { recorded: true }
  }

  /**
   * 取当前待注入的 git 操作（供 UI 展示「下轮注入预览」）。
   * @param sessionId - 会话 id。
   */
  @Remote('getPendingGitOperations')
  async getPendingGitOperations(sessionId: string): Promise<{ operations: string[] }> {
    return { operations: pendingGitOperations.get(sessionId) ?? [] }
  }

  // ── 源代码管理写接口（2026-12-31 新增；文件级，语义遵循用户裁决）────────

  /**
   * 文件级暂存：`git add -- <paths>`。
   *
   * 未跟踪文件（`??`）也能暂存（`git add` 会把新文件写进 index 成 `A`）。
   * 与 `commitFiles` 不同：本方法**只写 index**，不提交、不碰工作树。
   * 路径先过 {@link normalizeGitPaths}（拒 `-` 开头、绝对路径、`..`）。
   * @param path - 工作区目录。
   * @param files - 要暂存的文件路径列表（仓库内相对路径）。
   */
  @Remote('stageFiles')
  async stageFiles(path: string, files: string[]): Promise<{ success: boolean; error?: string }> {
    let normalized: string[]
    try {
      normalized = normalizeGitPaths(files)
    } catch (error) {
      return { success: false, error: String(error instanceof Error ? error.message : error) }
    }
    if (normalized.length === 0) return { success: false, error: '没有选择文件' }
    if (!this.workspaceIdle(path)) return { success: false, error: 'Agent 正在该工作区工作，暂不可暂存' }
    const result = await runGitText(path, ['add', '--', ...normalized])
    if (!result.ok) return { success: false, error: result.stderr }
    return { success: true }
  }

  /**
   * 文件级取消暂存。
   *
   * 有 HEAD（普通情况）用 `git restore --staged -- <paths>`（只改 index，不动工作树）。
   * **空仓库（HEAD 未诞生）时 `git restore --staged` 会 `fatal: could not resolve 'HEAD'`
   * （exit 128）** ⇒ 改用 `git rm --cached -r -- <paths>`（把 index 里的条目摘掉，
   * 工作树文件原样保留；`-r` 兼容目录路径）。
   *
   * ⚠️ `rm --cached` 对「已暂存新内容且工作区又改过」（`AM`）会拒并提示
   * `use -f to force removal` —— 故加 `-f` 才让这类文件也能取消暂存。
   * @param path - 工作区目录。
   * @param files - 要取消暂存的文件路径列表。
   */
  @Remote('unstageFiles')
  async unstageFiles(path: string, files: string[]): Promise<{ success: boolean; error?: string }> {
    let normalized: string[]
    try {
      normalized = normalizeGitPaths(files)
    } catch (error) {
      return { success: false, error: String(error instanceof Error ? error.message : error) }
    }
    if (normalized.length === 0) return { success: false, error: '没有选择文件' }
    if (!this.workspaceIdle(path)) return { success: false, error: 'Agent 正在该工作区工作，暂不可取消暂存' }
    const head = await runGitText(path, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    const result = head.ok
      ? await runGitText(path, ['restore', '--staged', '--', ...normalized])
      : await runGitText(path, ['rm', '--cached', '-r', '-f', '--', ...normalized])
    if (!result.ok) return { success: false, error: result.stderr }
    return { success: true }
  }

  /**
   * 提交**已暂存**的内容：`git commit --no-verify -m <message>`。
   *
   * 标准 git 语义（用户 2026-12-31 裁决）：**不带 `--only`、不自动 `add`** ⇒
   * 工作区里未暂存的改动**不会**进这次提交，index 里的已暂存内容全部进提交。
   * 与 `commitFiles`（勾选文件直接提交）刻意分开，后者保留不动。
   *
   * 暂存区为空 ⇒ 必须失败（不产生空提交）：先 `git diff --cached --quiet` 探测。
   * ⚠️ 该命令在「空仓库」里**即使暂存区为空也返回 exit 1**（未诞生 HEAD ⇒ 索引
   * 与「空树」比较，`diff --cached --quiet` 语义不能区分）——实测 git 2.54 如此。
   * 故空仓库下改用 `git ls-files --cached` 判「index 里有没有东西」。
   * @param path - 工作区目录。
   * @param message - 提交信息（非空）。
   */
  @Remote('commitStaged')
  async commitStaged(path: string, message: string): Promise<{
    success: boolean
    commitHash?: string
    error?: string
  }> {
    if (message.trim() === '') return { success: false, error: '提交信息不能为空' }
    if (!this.workspaceIdle(path)) return { success: false, error: 'Agent 正在该工作区工作，暂不可提交' }
    const head = await runGitText(path, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    const staged = head.ok
      ? await runGitText(path, ['diff', '--cached', '--quiet'])
      : await runGitText(path, ['ls-files', '--cached'])
    const hasStaged = head.ok ? !staged.ok : (staged.ok && staged.text !== '')
    if (!hasStaged) return { success: false, error: '暂存区为空，没有可提交的内容' }
    const commitResult = await runGitText(path, ['commit', '--no-verify', '-m', message])
    if (!commitResult.ok) return { success: false, error: commitResult.stderr }
    const hashResult = await runGitText(path, ['rev-parse', '--short', 'HEAD'])
    const commitHash: string | undefined = hashResult.ok && hashResult.text !== '' ? hashResult.text : undefined
    return { success: true, ...(commitHash === undefined ? {} : { commitHash }) }
  }

  /**
   * 放弃工作区改动：`git restore -- <paths>`（只对**已跟踪**文件生效）。
   *
   * **未跟踪文件（`??`）一律拒绝**（用户 2026-12-31 保守默认 ①）：`git clean`
   * 会删掉用户从未提交过的文件，风险太大 ⇒ 这里不接 `clean`，直接返回错误。
   * 判断方式：先 `git status --porcelain -z` 看每条记录的 `XY` —— `??` 就是未跟踪。
   *
   * **空仓库（HEAD 未诞生）也拒绝**（保守默认 ②）：`git restore` / `git checkout`
   * 在未诞生 HEAD 时 `pathspec did not match any file(s) known to git`（exit 1）——
   * 不做「清空文件内容」兜底（避免误删）。让前端在同样条件下禁用按钮。
   * @param path - 工作区目录。
   * @param files - 要放弃改动的文件路径列表（必须是已跟踪文件）。
   */
  @Remote('discardChanges')
  async discardChanges(path: string, files: string[]): Promise<{ success: boolean; error?: string }> {
    let normalized: string[]
    try {
      normalized = normalizeGitPaths(files)
    } catch (error) {
      return { success: false, error: String(error instanceof Error ? error.message : error) }
    }
    if (normalized.length === 0) return { success: false, error: '没有选择文件' }
    if (!this.workspaceIdle(path)) return { success: false, error: 'Agent 正在该工作区工作，暂不可放弃改动' }
    const head = await runGitText(path, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    if (!head.ok) return { success: false, error: '空仓库（尚无提交）暂不支持放弃改动' }
    const porcelain = await runGitTextRaw(path, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    if (!porcelain.ok) return { success: false, error: porcelain.stderr }
    const untracked = new Set<string>()
    for (const entry of parsePorcelainZText(porcelain.raw)) {
      if (entry.status === '??') untracked.add(entry.path)
    }
    const blocked = normalized.filter(file => untracked.has(file))
    if (blocked.length > 0) return { success: false, error: `未跟踪文件不支持放弃改动（不做 git clean）：${blocked.join(', ')}` }
    const result = await runGitText(path, ['restore', '--', ...normalized])
    if (!result.ok) return { success: false, error: result.stderr }
    return { success: true }
  }

  // ── 源代码管理逐行暂存（S14 `MG9kv`；2026-12-31 第三阶段新增）───────────

  /**
   * 取单个文件的 diff（S14 行级暂存界面用）→ 结构化 hunk 列表。
   *
   * `staged = false`：`git diff`（index → 工作区，即「未暂存」侧的改动；未跟踪文件用
   * `git diff --no-index -- /dev/null <file>` 得到新文件 diff）。
   * `staged = true`：`git diff --cached`（HEAD → index，即「已暂存」侧的改动）。
   *
   * 二进制文件返 `success:false`（逐行暂存对二进制没有语义）；失败统一带 `error`。
   * @param path - 工作区目录。
   * @param file - 仓库内相对路径。
   * @param staged - `true` = 已暂存侧（HEAD→index）；`false` = 未暂存侧（index→工作区）。
   */
  @Remote('lineDiff')
  async lineDiff(path: string, file: string, staged: boolean): Promise<{
    success: boolean
    error?: string
    hunks: LineDiffHunk[]
    /** 未跟踪（`??`）文件：只能先暂存（没有「取消暂存」）。 */
    untracked: boolean
    /** 新增行数（diff 里 `+` 行的数量）。 */
    added: number
    /** 删除行数（diff 里 `-` 行的数量）。 */
    deleted: number
  }> {
    let normalized: string[]
    try {
      normalized = normalizeGitPaths([file])
    } catch (error) {
      return { success: false, error: String(error instanceof Error ? error.message : error), hunks: [], untracked: false, added: 0, deleted: 0 }
    }
    const target = normalized[0]!
    const untracked = await this.isUntrackedFile(path, target)
    // 展示用**正向** cached diff（HEAD → index：`+` 行号 = index 行号），与 `lineDiff`
    // 返回给前端的行号一致；写入用反向 diff 在 `unstageLines` 里自己取。
    const diff = await this.diffForFile(path, target, staged ? 'staged-forward' : 'unstaged', untracked)
    if (!diff.ok) {
      return { success: false, error: diff.error, hunks: [], untracked, added: 0, deleted: 0 }
    }
    if (diff.binary) {
      return { success: false, error: '二进制文件不支持逐行暂存', hunks: [], untracked, added: 0, deleted: 0 }
    }
    if (diff.text === '') {
      return { success: true, hunks: [], untracked, added: 0, deleted: 0 }
    }
    const parsed = parseDiff(diff.text)
    let added = 0
    let deleted = 0
    for (const hunk of parsed.hunks) {
      for (const line of hunk.lines) {
        if (line.type === '+') added += 1
        else if (line.type === '-') deleted += 1
      }
    }
    return { success: true, hunks: toLineDiffHunks(parsed), untracked, added, deleted }
  }

  /**
   * 逐行暂存：把 `selection` 选中的行加进 index（`git add -p` 的非交互等价）。
   *
   * 流程：`git diff`（index → 工作区）→ {@link parseDiff} → {@link buildLinePatch}
   * 剪出只含选中行的小 patch → `git apply --cached`（只写 index，**不动工作树**）。
   * 未跟踪文件走 `git diff --no-index -- /dev/null <file>` 得到新文件 diff
   * （`git apply --cached` 对 index 里不存在的路径能新建条目），不预先 `git add -N`。
   *
   * 选区按 `add:N`（new 侧行号）/ `del:N`（old 侧行号）给出，与 `lineDiff` 返回的
   * `oldNo` / `newNo` 一致；多块时 {@link buildLinePatch} 连算 `@@` 头偏移。
   * @param path - 工作区目录。
   * @param file - 仓库内相对路径。
   * @param selection - 选中的行（`{ kind, line }`）。
   */
  @Remote('stageLines')
  async stageLines(path: string, file: string, selection: LineSelection[]): Promise<{ success: boolean; error?: string }> {
    let normalized: string[]
    try {
      normalized = normalizeGitPaths([file])
    } catch (error) {
      return { success: false, error: String(error instanceof Error ? error.message : error) }
    }
    const target = normalized[0]!
    const selectionError = validateLineSelection(selection)
    if (selectionError !== null) return { success: false, error: selectionError }
    if (!this.workspaceIdle(path)) return { success: false, error: 'Agent 正在该工作区工作，暂不可暂存' }
    const untracked = await this.isUntrackedFile(path, target)
    const diff = await this.diffForFile(path, target, 'unstaged', untracked)
    if (!diff.ok) return { success: false, error: diff.error }
    if (diff.binary) return { success: false, error: '二进制文件不支持逐行暂存' }
    if (diff.text === '') return { success: false, error: '该文件没有未暂存的改动' }
    const parsed = parseDiff(diff.text)
    const patch = buildLinePatch(parsed, selection, target)
    if (patch === null) return { success: false, error: '没有选中任何改动行' }
    const applied = await runGitApplyCached(path, patch)
    if (!applied.ok) return { success: false, error: applied.error }
    return { success: true }
  }

  /**
   * 逐行取消暂存：把 `selection` 选中的行从 index 撤掉（只改 index，**不动工作树**）。
   *
   * 用 `git diff --cached -R`（**index → HEAD**）作源：old 侧恒为 index，与
   * `git apply --cached` 的「old 侧 = index」约定一致；前端给的选区（按
   * `git diff --cached` 的行号）经 {@link flipSelection} 换向后套同一套剪法。
   * 空仓库（HEAD 未诞生）也能用（`git diff --cached` 对空树比较，输出新文件 diff）。
   * @param path - 工作区目录。
   * @param file - 仓库内相对路径。
   * @param selection - 选中的行（按 `git diff --cached` 的行号）。
   */
  @Remote('unstageLines')
  async unstageLines(path: string, file: string, selection: LineSelection[]): Promise<{ success: boolean; error?: string }> {
    let normalized: string[]
    try {
      normalized = normalizeGitPaths([file])
    } catch (error) {
      return { success: false, error: String(error instanceof Error ? error.message : error) }
    }
    const target = normalized[0]!
    const selectionError = validateLineSelection(selection)
    if (selectionError !== null) return { success: false, error: selectionError }
    if (!this.workspaceIdle(path)) return { success: false, error: 'Agent 正在该工作区工作，暂不可取消暂存' }
    const diff = await this.diffForFile(path, target, 'staged', false)
    if (!diff.ok) return { success: false, error: diff.error }
    if (diff.binary) return { success: false, error: '二进制文件不支持逐行暂存' }
    if (diff.text === '') return { success: false, error: '该文件没有已暂存的改动' }
    const parsed = parseDiff(diff.text)
    const patch = buildLinePatch(parsed, flipSelection(selection), target)
    if (patch === null) return { success: false, error: '没有选中任何改动行' }
    const applied = await runGitApplyCached(path, patch)
    if (!applied.ok) return { success: false, error: applied.error }
    return { success: true }
  }

  // ── 源代码管理第四阶段：推送 / 拉取 / 抓取（2026-12-31 新增）─────────────

  /**
   * 算当前分支相对上游的 `↑N ↓M`（分支 chip 显示用；**只读**，无副作用）。
   *
   * 与 `panelStatus` 里的 `ahead` / `behind` 同源（`git rev-list --left-right --count
   * HEAD...@{upstream}`），但单独成接口：分支 chip 的同步按钮只需这三项，不必重读
   * 整个状态。无上游 / 空仓库时 ahead/behind 恒 0、`upstream` 为 null。
   * @param path - 工作区目录。
   */
  @Remote('aheadBehind')
  async aheadBehind(path: string): Promise<{
    isRepo: boolean
    branch: string
    ahead: number
    behind: number
    upstream: string | null
    headExists: boolean
    /** 是否配置了至少一个远程仓库（`git remote` 非空）。 */
    hasRemote: boolean
  }> {
    if (!await isGitRepo(path)) {
      return { isRepo: false, branch: '', ahead: 0, behind: 0, upstream: null, headExists: false, hasRemote: false }
    }
    const head = await runGitText(path, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    const headExists = head.ok
    const branchResult = await runGitText(path, ['rev-parse', '--abbrev-ref', 'HEAD'])
    const branch = branchResult.ok ? branchResult.text : ''
    const upstreamRaw = await runGitText(path, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
    const upstream: string | null = upstreamRaw.ok && upstreamRaw.text !== '' ? upstreamRaw.text : null
    let ahead = 0
    let behind = 0
    if (upstream !== null) {
      const ab = await runGitText(path, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'])
      if (ab.ok) {
        const parts = ab.text.split('\t')
        ahead = Number(parts[0] ?? '0') || 0
        behind = Number(parts[1] ?? '0') || 0
      }
    }
    const remotes = await runGitText(path, ['remote'])
    const hasRemote = remotes.ok && remotes.text !== ''
    return { isRepo: true, branch, ahead, behind, upstream, headExists, hasRemote }
  }

  /**
   * `git fetch` —— 只拉远程引用（更新 `refs/remotes/*`），**不动工作树与本地分支**。
   *
   * 无远程仓库 ⇒ 明确失败（`未配置远程仓库`）。不检查 `workspaceIdle`：fetch 不写
   * 工作树，agent 正在该工作区跑也可以安全执行（「刷新」按钮会顺带调它）。
   * 远程不可达 / 无凭据 ⇒ 按 stderr 归类成中文错误（不静默重试）。
   * @param path - 工作区目录。
   */
  @Remote('fetch')
  async fetch(path: string): Promise<{
    success: boolean
    error?: string
    /** 失败原因分类（`no-remote` / `auth` / `unreachable` / `other`）。 */
    reason?: string
    /** 是否配置了远程仓库。 */
    hasRemote: boolean
    /** `git fetch` 的引用更新摘要（无更新时为空串）。 */
    summary: string
  }> {
    if (!await isGitRepo(path)) return { success: false, error: '当前工作区不是 git 仓库', reason: 'not-repo', hasRemote: false, summary: '' }
    const hasRemote = (await gitRemoteNames(path)).length > 0
    if (!hasRemote) return { success: false, error: '未配置远程仓库，无法抓取', reason: 'no-remote', hasRemote: false, summary: '' }
    const result = await runGitRemote(path, ['fetch'])
    if (!result.ok) {
      const { reason, error } = classifyRemoteFailure(result.stderr, 'fetch')
      return { success: false, error, reason, hasRemote, summary: '' }
    }
    return { success: true, hasRemote, summary: result.stderr !== '' ? result.stderr : result.stdout }
  }

  /**
   * `git pull --no-rebase` —— **先拉后推**的拉取动作；**显式 `--no-rebase`**。
   *
   * 不静默 rebase（需求单 `zAIgV`）：`git pull` 的默认行为取决于用户 git 配置的
   * `pull.rebase`，所以**必须显式传 `--no-rebase`**，不能依赖默认值。
   *
   * 冲突处理（⚠️ **2026-12-31 第十阶段改动**，合并冲突屏 S17 已实现）：pull 发生合并
   * 冲突 ⇒ **不再自动中止**，**保留冲突现场**（标准 git 行为：`MERGE_HEAD` 留着、工作区
   * 带冲突标记、unmerged 条目留在 index），返回 `conflict:true` + `conflictFiles` +
   * `mergeInProgress:true` + 明确中文错误，前端据此打开合并冲突屏；用户可在屏里逐文件
   * 解决后完成合并，或显式点「放弃合并」走 `abortMerge`。**这里不自动 abort、不自动
   * checkout/reset**（尊重用户现场）。
   *
   * 若仓库在拉取前**已经**处于未结清的合并/变基/拣选态 ⇒ 直接拒绝（不去中止用户原本的
   * 操作现场）。
   * @param path - 工作区目录。
   */
  @Remote('pull')
  async pull(path: string): Promise<{
    success: boolean
    error?: string
    /** 失败原因分类（`no-remote` / `conflict` / `auth` / `unreachable` / `other`）。 */
    reason?: string
    /** 是否因合并冲突失败（冲突现场**已保留**，等用户在合并冲突屏处理）。 */
    conflict: boolean
    /** ⚠️ 第十阶段起恒为 `false`（不再自动中止合并）；保留字段以兼容既有调用方。 */
    aborted: boolean
    /** 冲突文件列表（`git ls-files --unmerged`；无冲突为空数组）。 */
    conflictFiles: string[]
    /** 冲突后仓库是否处于合并中（`MERGE_HEAD` 存在）。 */
    mergeInProgress: boolean
    /** 拉取前的 HEAD（空仓库为空串）。 */
    previousHead: string
    /** 拉取后（或冲突中断后）的 HEAD。 */
    head: string
  }> {
    const empty = { conflict: false, aborted: false, conflictFiles: [] as string[], mergeInProgress: false, previousHead: '', head: '' }
    if (!await isGitRepo(path)) return { success: false, error: '当前工作区不是 git 仓库', reason: 'not-repo', ...empty }
    const hasRemote = (await gitRemoteNames(path)).length > 0
    if (!hasRemote) return { success: false, error: '未配置远程仓库，无法拉取', reason: 'no-remote', ...empty }
    if (!this.workspaceIdle(path)) return { success: false, error: 'Agent 正在该工作区工作，暂不可拉取', reason: 'busy', ...empty }
    const pending = await operationInProgress(path)
    if (pending !== null) {
      return { success: false, error: `仓库正处于未结清的${pending}中，请先处理后再拉取`, reason: 'in-progress', ...empty }
    }
    const headBefore = await runGitText(path, ['rev-parse', 'HEAD'])
    const previousHead = headBefore.ok ? headBefore.text : ''
    // ⚠️ **必须显式 `--no-rebase`**（不静默 rebase）；`--no-edit` 避免合并提交弹编辑器。
    const result = await runGitRemote(path, ['pull', '--no-rebase', '--no-edit'])
    if (result.ok) {
      const headAfter = await runGitText(path, ['rev-parse', 'HEAD'])
      return { success: true, conflict: false, aborted: false, conflictFiles: [], mergeInProgress: false, previousHead, head: headAfter.ok ? headAfter.text : previousHead }
    }
    // 失败：先判是否进入「合并中」（MERGE_HEAD）或工作树出现 unmerged 条目 —— 这才是冲突；
    // 本地改动会被覆盖 / 无上游 / 远程不可达等都不会起合并，直接归类报错、不动仓库。
    const mergeHead = await runGitText(path, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])
    const unmerged = await listUnmergedFiles(path)
    const conflicted = mergeHead.ok || unmerged.length > 0
    if (!conflicted) {
      const { reason, error } = classifyRemoteFailure(result.stderr, 'pull')
      return { success: false, error, reason, conflict: false, aborted: false, conflictFiles: [], mergeInProgress: false, previousHead, head: previousHead }
    }
    // 冲突 ⇒ **保留冲突现场**（不自动 abort / checkout / reset）：等用户在合并冲突屏逐文件
    // 解决（resolveConflictFile -> finishMerge）或显式放弃（abortMerge）。
    const headConflict = await runGitText(path, ['rev-parse', 'HEAD'])
    return {
      success: false,
      reason: 'conflict',
      conflict: true,
      aborted: false,
      conflictFiles: unmerged,
      mergeInProgress: mergeHead.ok,
      previousHead,
      head: headConflict.ok ? headConflict.text : previousHead,
      error: unmerged.length > 0
        ? `远程有冲突改动，需要手动处理（已保留冲突现场，${unmerged.length} 个冲突文件；请在合并冲突屏解决后完成合并，或选择放弃合并）`
        : '远程有冲突改动，需要手动处理（已保留合并现场，请在合并冲突屏处理，或选择放弃合并）',
    }
  }

  /**
   * `git push` —— 推送当前分支到上游。
   *
   * **一律禁用强制推送**：命令固定为 `git push`，不接 `--force` / `-f` / `--force-with-lease`
   * 任何形态（需求单硬约束：绝不强推）。非快进 ⇒ 失败并说明「远程有本地没有的提交，
   * 请先拉取后再推送」；无远程 / 无上游 / 无凭据 ⇒ 分别给出明确中文错误，不静默重试。
   * @param path - 工作区目录。
   */
  @Remote('push')
  async push(path: string): Promise<{
    success: boolean
    error?: string
    /** 失败原因分类（`no-remote` / `no-upstream` / `non-fast-forward` / `auth` / `unreachable` / `other`）。 */
    reason?: string
    /** 是否真的把提交推到了远程。 */
    pushed: boolean
  }> {
    if (!await isGitRepo(path)) return { success: false, error: '当前工作区不是 git 仓库', reason: 'not-repo', pushed: false }
    const hasRemote = (await gitRemoteNames(path)).length > 0
    if (!hasRemote) return { success: false, error: '未配置远程仓库，无法推送', reason: 'no-remote', pushed: false }
    if (!this.workspaceIdle(path)) return { success: false, error: 'Agent 正在该工作区工作，暂不可推送', reason: 'busy', pushed: false }
    const result = await runGitRemote(path, ['push'])
    if (result.ok) return { success: true, pushed: true }
    const { reason, error } = classifyRemoteFailure(result.stderr, 'push')
    return { success: false, error, reason, pushed: false }
  }

  // ── 合并冲突（S17 `ndlfb`；2026-12-31 第十阶段新增）─────────────────────
  //
  // S17 合并冲突屏需要「看冲突 -> 选一侧 / 手写内容 -> 标记已解决 -> 完成合并 / 放弃合并」。
  // 前九阶段里冲突解决全部无 RPC（需求单需求 3 缺口清单 #10；`git-primitives.ts` 的
  // `mergeInProgress` 也没暴露）。本阶段新增四项：
  //   · `conflictStatus`（只读）：是否处于合并中 + 冲突文件列表 + 每个文件的三方内容
  //     （base = stage 1 / ours = stage 2 / theirs = stage 3）与冲突标记位置；
  //     不进写门禁表；
  //   · `resolveConflictFile`（写）：对**单个**文件按用户显式选择（`ours` / `theirs` /
  //     `manual`）写盘并 `git add -- <file>` 标记已解决；
  //   · `finishMerge`（写）：**所有**冲突解决后才允许 `git commit`（有 unmerged 条目时
  //     提前拒绝并给明确错误，不靠 git commit 的报错）；
  //   · `abortMerge`（写，**危险**）：`git merge --abort` 放弃合并、回到合并前。
  //
  // 🔴 安全保护（硬要求，改动本段前先读）：
  //   · **绝不自动解决任何冲突** —— 只按调用方显式传入的 `kind` 处理，缺省/非法即拒绝；
  //   · **逐文件、显式选择** —— 只处理传入的**单个**路径，且该路径必须**当前真的在
  //     unmerged 列表里**（不在就拒绝，绝不顺手改其它文件）；
  //   · **绝不使用** `--force` / `-f` / `git checkout --ours` / `git checkout --theirs`
  //     之类的批量覆盖命令：两侧内容用 `git cat-file blob <stage-oid>` 读出（只读对象库），
  //     再直接写工作区文件；
  //   · 被覆盖的另一侧内容随返回一起回传（`discarded`），前端可提示 / 用户可找回；
  //   · 写方法全部过 `workspaceIdle`（Agent 正在该工作区工作时拒绝）；
  //   · `abortMerge` 的前端二次确认由调用方弹（host 只做参数/状态护栏 + 中止 + 校验）。

  /**
   * 冲突状态（S17 只读数据面）：当前是否有未结清的合并 + 冲突文件与三方内容。
   *
   * 取数（逐项都是 git 自己的结构，不解析工作区 diff 文案）：
   *   · 是否合并中：`git rev-parse --verify --quiet MERGE_HEAD`（`operationInProgress` 同源）；
   *   · 冲突文件：`git ls-files --unmerged -z`（stage 1 base / 2 ours / 3 theirs 各一条）；
   *   · 三方内容：`git cat-file blob <该 stage 的 object id>`（原始字节；含 NUL ⇒ `binary`）；
   *     某一侧没有该文件（新增/删除冲突）⇒ `{ exists:false, text:'' }`；
   *   · 工作区当前内容：直接读盘（含冲突标记）＋ `parseConflictMarkers` 给出标记行号；
   *   · 合并目标 `incoming`：`MERGE_MSG` 首行 `Merge branch '<x>'` 解析，解析不到退回
   *     当前分支的 upstream（如 `origin/main`），仍没有则空串（不编造）。
   * 非仓库 ⇒ `isRepo:false` 空形状；未在合并中 ⇒ `mergeInProgress:false, files:[]`。
   * 只读（不改工作树/index/refs）⇒ **不入写门禁表**。
   * @param path - 工作区目录。
   */
  @Remote('conflictStatus')
  async conflictStatus(path: string): Promise<{
    success: boolean
    error?: string
    isRepo: boolean
    mergeInProgress: boolean
    operation: string | null
    branch: string
    upstream: string | null
    incoming: string
    mergeHead: string
    files: ConflictFileResult[]
  }> {
    const empty = { isRepo: false, mergeInProgress: false, operation: null, branch: '', upstream: null, incoming: '', mergeHead: '', files: [] as ConflictFileResult[] }
    if (!await isGitRepo(path)) return { success: true, ...empty }
    const branchRaw = await runGitText(path, ['rev-parse', '--abbrev-ref', 'HEAD'])
    const branch = branchRaw.ok ? branchRaw.text : ''
    const pending = await operationInProgress(path)
    const mergeHeadRaw = await runGitText(path, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])
    const mergeInProgress = mergeHeadRaw.ok
    const shortRaw = await runGitText(path, ['rev-parse', '--short', 'MERGE_HEAD'])
    const mergeHead = mergeInProgress && shortRaw.ok ? shortRaw.text : ''
    const upstreamRaw = await runGitText(path, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
    const upstream: string | null = upstreamRaw.ok && upstreamRaw.text !== '' ? upstreamRaw.text : null
    if (!mergeInProgress) {
      return { success: true, isRepo: true, mergeInProgress: false, operation: pending, branch, upstream, incoming: '', mergeHead: '', files: [] }
    }
    let incoming = ''
    const mergeMsgPath = await runGitText(path, ['rev-parse', '--git-path', 'MERGE_MSG'])
    if (mergeMsgPath.ok && mergeMsgPath.text !== '') {
      try {
        const first = (await readFile(resolve(path, mergeMsgPath.text), 'utf8')).split('\n')[0] ?? ''
        const matched = /^Merge (?:remote-tracking )?branch(?:es)? '([^']+)'/.exec(first)
        if (matched !== null) incoming = matched[1] ?? ''
      } catch { /* MERGE_MSG 读不到 ⇒ 退回 upstream */ }
    }
    // pull 自己的上游分支时 MERGE_MSG 写的是分支短名（`main`），而用户看到的是上游名
    // （`origin/main`）⇒ 解析出的名字与当前分支同名且配了 upstream 时用 upstream（不编造）。
    if (incoming !== '' && upstream !== null && incoming === branch) incoming = upstream
    if (incoming === '' && upstream !== null) incoming = upstream
    const entries = await listUnmergedEntries(path)
    const byPath = new Map<string, Map<number, string>>()
    for (const entry of entries) {
      const stages = byPath.get(entry.path) ?? new Map<number, string>()
      stages.set(entry.stage, entry.oid)
      byPath.set(entry.path, stages)
    }
    const files: ConflictFileResult[] = []
    for (const [filePath, stages] of byPath) {
      const readSide = async (stage: number): Promise<ConflictSideContent & { binary: boolean }> => {
        const oid = stages.get(stage)
        if (oid === undefined) return { exists: false, text: '', binary: false }
        const blob = await readStageBlob(path, oid)
        if (!blob.ok) return { exists: false, text: '', binary: false }
        return { exists: true, text: blob.text, binary: blob.binary }
      }
      const base = await readSide(1)
      const ours = await readSide(2)
      const theirs = await readSide(3)
      const binary = base.binary || ours.binary || theirs.binary
      let worktree = ''
      try {
        const bytes = await readFile(resolve(path, filePath))
        worktree = bytes.includes(0) ? '' : bytes.toString('utf8')
      } catch { /* 工作区文件不存在（如删除冲突）⇒ 空串 */ }
      const markers = binary ? [] : parseConflictMarkers(worktree)
      files.push({
        path: filePath,
        conflictCount: markers.length,
        binary,
        base: { exists: base.exists, text: binary ? '' : base.text },
        ours: { exists: ours.exists, text: binary ? '' : ours.text },
        theirs: { exists: theirs.exists, text: binary ? '' : theirs.text },
        worktree,
        markers,
      })
    }
    files.sort((a, b) => a.path.localeCompare(b.path))
    return { success: true, isRepo: true, mergeInProgress: true, operation: pending, branch, upstream, incoming, mergeHead, files }
  }

  /**
   * 解决**单个**冲突文件（`ours` / `theirs` / `manual`）并 `git add -- <file>` 标记已解决。
   *
   * 硬约束（与上方段注释一致）：
   *   · 只处理传入的这一个路径，且它必须**当前在 unmerged 列表里**（否则 `reason:'not-conflicted'`
   *     直接拒绝，不动任何文件）；
   *   · `ours` / `theirs` 用 `git cat-file blob <stage-oid>` 读该侧内容（**不用**
   *     `git checkout --ours/--theirs` 批量覆盖），写盘后再 `git add -- <file>`；
   *   · 该侧没有该文件（新增/删除冲突）⇒ 删除工作区文件后 `git add` 标记删除；
   *   · `manual` 要求 `resolution.content` 是字符串（可空串），按 UTF-8 写入；
   *   · 被覆盖的另一侧内容原样回传在 `discarded` 里（丢不丢由用户决定，不静默）；
   *   · 护栏：`file` 走 `normalizeGitPaths`（拒空 / `-` 开头 / 绝对路径 / `..`），
   *     且写盘前再确认绝对路径仍在工作区内；
   *   · `workspaceIdle` 门禁 + 写后校验（`git add` 后该路径不再出现在 unmerged 列表）。
   * @param path - 工作区目录。
   * @param file - 冲突文件（仓库内相对路径）。
   * @param resolution - 用户显式选择：`{ kind: 'ours' | 'theirs' | 'manual', content? }`。
   */
  @Remote('resolveConflictFile')
  async resolveConflictFile(
    path: string,
    file: string,
    resolution: { kind?: string; content?: string },
  ): Promise<{
    success: boolean
    error?: string
    reason?: string
    file: string
    kind: string
    resolved: boolean
    deleted: boolean
    remaining: number
    discarded: { side: 'ours' | 'theirs' | null; text: string }
  }> {
    const fail = (error: string, reason: string, extra: Partial<{ file: string; kind: string; remaining: number }> = {}) => ({
      success: false, error, reason, file: extra.file ?? '', kind: extra.kind ?? '', resolved: false, deleted: false, remaining: extra.remaining ?? 0, discarded: { side: null as 'ours' | 'theirs' | null, text: '' },
    })
    let normalized: string[]
    try {
      normalized = normalizeGitPaths([file])
    } catch (error) {
      return fail(String(error instanceof Error ? error.message : error), 'invalid-path')
    }
    const target = normalized[0]!
    const kind = typeof resolution?.kind === 'string' ? resolution.kind : ''
    if (kind !== 'ours' && kind !== 'theirs' && kind !== 'manual') {
      return fail('解决方式非法（只接受 ours / theirs / manual）', 'invalid-resolution', { file: target })
    }
    if (kind === 'manual' && typeof resolution?.content !== 'string') {
      return fail('手动解决必须提供文件内容', 'invalid-content', { file: target, kind })
    }
    if (!await isGitRepo(path)) return fail('当前工作区不是 git 仓库', 'not-repo', { file: target, kind })
    if (!this.workspaceIdle(path)) return fail('Agent 正在该工作区工作，暂不可解决冲突', 'busy', { file: target, kind })
    const mergeHead = await runGitText(path, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])
    if (!mergeHead.ok) return fail('当前没有进行中的合并（MERGE_HEAD 不存在）', 'no-merge', { file: target, kind })
    // 只允许处理**当前真的冲突着**的那一个文件（不在列表里 ⇒ 拒绝，绝不顺手改别的文件）。
    const entries = await listUnmergedEntries(path)
    const stages = new Map<number, string>()
    for (const entry of entries) {
      if (entry.path === target) stages.set(entry.stage, entry.oid)
    }
    if (stages.size === 0) {
      return fail(`该文件当前没有冲突，未做任何改动：${target}`, 'not-conflicted', { file: target, kind, remaining: new Set(entries.map(e => e.path)).size })
    }
    const abs = resolve(path, target)
    const rootAbs = resolve(path)
    if (abs !== rootAbs && !abs.startsWith(rootAbs + sep)) {
      return fail(`文件路径越出工作区：${target}`, 'invalid-path', { file: target, kind })
    }
    // 被覆盖的另一侧内容（回传，不静默丢弃）。
    const readStageText = async (stage: number): Promise<string> => {
      const oid = stages.get(stage)
      if (oid === undefined) return ''
      const blob = await readStageBlob(path, oid)
      return blob.ok && !blob.binary ? blob.text : ''
    }
    let bytes: Buffer | null = null
    let discardedSide: 'ours' | 'theirs' | null = null
    let discardedText = ''
    if (kind === 'manual') {
      bytes = Buffer.from(resolution.content as string, 'utf8')
    } else {
      const chosenStage = kind === 'ours' ? 2 : 3
      const otherStage = kind === 'ours' ? 3 : 2
      discardedSide = kind === 'ours' ? 'theirs' : 'ours'
      discardedText = await readStageText(otherStage)
      const oid = stages.get(chosenStage)
      if (oid === undefined) {
        // 该侧没有该文件（新增/删除冲突）⇒ 删除工作区文件，`git add` 会暂存删除。
        bytes = null
      } else {
        const blob = await readStageBlob(path, oid)
        if (!blob.ok) return fail('读取该侧冲突内容失败', 'read-failed', { file: target, kind })
        bytes = Buffer.from(blob.text, 'utf8')
      }
    }
    let deleted = false
    if (bytes === null) {
      if (existsSync(abs)) unlinkSync(abs)
      deleted = true
    } else {
      try {
        await writeFile(abs, bytes)
      } catch (error) {
        return fail(`写入工作区文件失败：${String(error instanceof Error ? error.message : error)}`, 'write-failed', { file: target, kind })
      }
    }
    const added = await runGitText(path, ['add', '--', target])
    if (!added.ok) {
      return fail(added.stderr === '' ? '标记已解决（git add）失败' : `标记已解决（git add）失败：${added.stderr}`, 'git-error', { file: target, kind })
    }
    const after = await listUnmergedFiles(path)
    if (after.includes(target)) {
      return fail('解决后校验失败：该文件仍在冲突列表中', 'verify-failed', { file: target, kind, remaining: after.length })
    }
    return {
      success: true,
      file: target,
      kind,
      resolved: true,
      deleted,
      remaining: after.length,
      discarded: { side: discardedSide, text: discardedText },
    }
  }

  /**
   * 完成合并（所有冲突都已解决后 `git commit` 生成合并提交）。
   *
   * 拒绝条件（提前判，不靠 git commit 的报错）：
   *   · 不在合并中（无 `MERGE_HEAD`）⇒ `reason:'no-merge'`；
   *   · **仍有 unmerged 条目** ⇒ `reason:'unresolved'` + `conflictFiles`（`git commit` 在有
   *     unmerged 条目时会失败，这里提前判并给明确中文错误）；
   *   · Agent 正在该工作区工作 ⇒ `reason:'busy'`。
   * 提交信息：传了就 `-m <message>`，没传就 `--no-edit`（用 git 准备好的合并信息）。
   * 提交后校验：`MERGE_HEAD` 必须消失，否则如实报 `verify-failed`。
   * @param path - 工作区目录。
   * @param message - 可选合并提交信息。
   */
  @Remote('finishMerge')
  async finishMerge(path: string, message?: string): Promise<{
    success: boolean
    error?: string
    reason?: string
    commitHash?: string
    conflictFiles: string[]
  }> {
    if (!await isGitRepo(path)) return { success: false, error: '当前工作区不是 git 仓库', reason: 'not-repo', conflictFiles: [] }
    if (!this.workspaceIdle(path)) return { success: false, error: 'Agent 正在该工作区工作，暂不可完成合并', reason: 'busy', conflictFiles: [] }
    const mergeHead = await runGitText(path, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])
    if (!mergeHead.ok) return { success: false, error: '当前没有进行中的合并（MERGE_HEAD 不存在）', reason: 'no-merge', conflictFiles: [] }
    const unmerged = await listUnmergedFiles(path)
    if (unmerged.length > 0) {
      const shown = unmerged.slice(0, 5).join('、')
      const suffix = unmerged.length > 5 ? ` 等 ${unmerged.length} 个` : ''
      return {
        success: false,
        error: `还有 ${unmerged.length} 个冲突文件未解决（${shown}${suffix}），请全部解决后再完成合并`,
        reason: 'unresolved',
        conflictFiles: unmerged,
      }
    }
    const text = typeof message === 'string' ? message.trim() : ''
    if (text.includes('\u0000')) return { success: false, error: '提交信息包含非法字符', reason: 'invalid-message', conflictFiles: [] }
    const args = text === '' ? ['commit', '--no-verify', '--no-edit'] : ['commit', '--no-verify', '-m', text]
    const committed = await runGitText(path, args)
    if (!committed.ok) {
      return {
        success: false,
        error: committed.stderr === '' ? '完成合并（git commit）失败' : `完成合并（git commit）失败：${committed.stderr}`,
        reason: 'git-error',
        conflictFiles: [],
      }
    }
    const stillMerging = await runGitText(path, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])
    if (stillMerging.ok) {
      return { success: false, error: '合并提交后校验失败：MERGE_HEAD 仍存在', reason: 'verify-failed', conflictFiles: [] }
    }
    const hashResult = await runGitText(path, ['rev-parse', '--short', 'HEAD'])
    const commitHash: string | undefined = hashResult.ok && hashResult.text !== '' ? hashResult.text : undefined
    return { success: true, ...(commitHash === undefined ? {} : { commitHash }), conflictFiles: [] }
  }

  /**
   * 放弃合并（`git merge --abort`；**危险**：丢弃已做的冲突解决工作）。
   *
   * 前端二次确认后才调用（与 `stashDrop` 同一形态）；host 只做护栏 + 中止 + 校验：
   *   · 不在合并中 ⇒ `reason:'no-merge'`（不报成功）；
   *   · `workspaceIdle` 门禁；
   *   · 中止前记下 HEAD 与 `git status --porcelain=v1 -z` 原始快照（**不 trim**），
   *     中止后比对：`MERGE_HEAD` 消失 + 快照一致 + HEAD 未动 ⇒ `restored:true`，
   *     不一致则如实标 `restored:false`（不谎报「已恢复」）。
   * 绝不使用 `--force` / `-f` / `reset --hard`：命令固定为 `git merge --abort`。
   * @param path - 工作区目录。
   */
  @Remote('abortMerge')
  async abortMerge(path: string): Promise<{
    success: boolean
    error?: string
    reason?: string
    aborted: boolean
    restored: boolean
    previousHead: string
    head: string
  }> {
    const empty = { aborted: false, restored: false, previousHead: '', head: '' }
    if (!await isGitRepo(path)) return { success: false, error: '当前工作区不是 git 仓库', reason: 'not-repo', ...empty }
    if (!this.workspaceIdle(path)) return { success: false, error: 'Agent 正在该工作区工作，暂不可放弃合并', reason: 'busy', ...empty }
    const mergeHead = await runGitText(path, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])
    if (!mergeHead.ok) return { success: false, error: '当前没有进行中的合并（MERGE_HEAD 不存在）', reason: 'no-merge', ...empty }
    const headBefore = await runGitText(path, ['rev-parse', 'HEAD'])
    const previousHead = headBefore.ok ? headBefore.text : ''
    const aborted = await runGitText(path, ['merge', '--abort'])
    if (!aborted.ok) {
      return {
        success: false,
        error: aborted.stderr === '' ? '放弃合并（git merge --abort）失败' : `放弃合并（git merge --abort）失败：${aborted.stderr}`,
        reason: 'git-error',
        aborted: false,
        restored: false,
        previousHead,
        head: previousHead,
      }
    }
    const mergeHeadAfter = await runGitText(path, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])
    const headAfter = await runGitText(path, ['rev-parse', 'HEAD'])
    const head = headAfter.ok ? headAfter.text : previousHead
    // 「回到合并前」的判据：MERGE_HEAD 消失 + 无 unmerged 条目 + HEAD 未动。
    // （porcelain 快照在中止后自然与「合并前」不同——合并前的修改已被 abort 还原，故只做
    //  结构判据：HEAD 未动 + 无 unmerged + 无 MERGE_HEAD + 中止命令成功。）
    const unmergedAfter = await listUnmergedFiles(path)
    const restored = !mergeHeadAfter.ok && unmergedAfter.length === 0 && (previousHead === '' || head === previousHead)
    if (!restored) {
      return {
        success: false,
        error: '已执行「放弃合并」，但工作区未能完全回到合并前状态（HEAD 变动或仍有冲突条目），请用 git status 检查',
        reason: 'not-restored',
        aborted: true,
        restored: false,
        previousHead,
        head,
      }
    }
    return { success: true, aborted: true, restored: true, previousHead, head }
  }

  /**
   * 该文件是否未跟踪（`??`）。
   * @param path - 工作区目录。
   * @param file - 仓库内相对路径。
   */
  private async isUntrackedFile(path: string, file: string): Promise<boolean> {
    const porcelain = await runGitTextRaw(path, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', file])
    if (!porcelain.ok) return false
    for (const entry of parsePorcelainZText(porcelain.raw)) {
      if (entry.path === file && entry.status === '??') return true
    }
    return false
  }

  /**
   * 取单文件 diff 文本（S14 用）。
   *
   * - `staged` ⇒ `git diff --cached -R`（**index → HEAD**，供 `unstageLines` 反向应用）；
   * - `staged-forward` ⇒ `git diff --cached`（**HEAD → index**，供 `lineDiff(staged=true)` 展示）；
   * - `unstaged` 且未跟踪 ⇒ `git diff --no-index -- /dev/null <file>`（新文件 diff）；
   * - `unstaged` 且已跟踪 ⇒ `git diff`（**index → 工作区**）。
   *
   * 一律 `--no-color --no-ext-diff --no-renames -U3`：颜色码与外部 diff 工具会破坏
   * patch 解析；`--no-renames` 保证 hunk 只描述内容（重命名的路径切换由文件级写接口管）。
   * ⚠️ `git diff --no-index` 在「有差异」时 exit 1 ⇒ 不能按 `ok` 判失败，按 stdout 是否非空。
   * @param path - 工作区目录。
   * @param file - 仓库内相对路径。
   * @param mode - `'staged'`（index→HEAD）/ `'staged-forward'`（HEAD→index）/ `'unstaged'`。
   * @param untracked - 该文件是否未跟踪（仅 `unstaged` 模式有意义）。
   */
  private async diffForFile(
    path: string,
    file: string,
    mode: 'staged' | 'staged-forward' | 'unstaged',
    untracked: boolean,
  ): Promise<{ ok: boolean; error: string; text: string; binary: boolean }> {
    const common = ['--no-color', '--no-ext-diff', '--no-renames', '-U3']
    if (mode === 'staged') {
      const raw = await runGitTextRaw(path, ['diff', '--cached', '-R', ...common, '--', file])
      if (!raw.ok) return { ok: false, error: raw.stderr || '读取已暂存改动失败', text: '', binary: false }
      return { ok: true, error: '', text: raw.raw, binary: raw.raw.includes('Binary files ') || raw.raw.includes('GIT binary patch') }
    }
    if (mode === 'staged-forward') {
      const raw = await runGitTextRaw(path, ['diff', '--cached', ...common, '--', file])
      if (!raw.ok) return { ok: false, error: raw.stderr || '读取已暂存改动失败', text: '', binary: false }
      return { ok: true, error: '', text: raw.raw, binary: raw.raw.includes('Binary files ') || raw.raw.includes('GIT binary patch') }
    }
    if (untracked) {
      const raw = await runGitTextRaw(path, ['diff', '--no-index', '--no-color', '--no-ext-diff', '--', '/dev/null', file])
      // `--no-index` 有差异即 exit 1；空输出 = 空文件（没有可暂存的行）。
      if (!raw.ok && raw.stderr !== '' && raw.raw === '') return { ok: false, error: raw.stderr, text: '', binary: false }
      return { ok: true, error: '', text: raw.raw, binary: raw.raw.includes('Binary files ') || raw.raw.includes('GIT binary patch') }
    }
    const raw = await runGitTextRaw(path, ['diff', ...common, '--', file])
    if (!raw.ok) return { ok: false, error: raw.stderr || '读取未暂存改动失败', text: '', binary: false }
    return { ok: true, error: '', text: raw.raw, binary: raw.raw.includes('Binary files ') || raw.raw.includes('GIT binary patch') }
  }
}

/**
 * 校验逐行暂存的行选区。
 *
 * 只接受 `{ kind: 'add' | 'del', line: 正整数 }`；其他形状（空列表 / 非数组 /
 * 行号 0 或负数 / 非数值）一律返回错误文案（不静默当空选区）。
 * @param selection - 调用方传入的选区。
 * @returns `null` = 合法；否则为错误文案。
 */
export function validateLineSelection(selection: readonly LineSelection[]): string | null {
  if (!Array.isArray(selection) || selection.length === 0) return '没有选择任何行'
  for (const item of selection) {
    if (typeof item !== 'object' || item === null) return '选区格式不合法'
    if (item.kind !== 'add' && item.kind !== 'del') return `选区格式不合法：${String(item.kind)}`
    if (!Number.isInteger(item.line) || item.line < 1) return `行号不合法：${String(item.line)}`
  }
  return null
}

/**
 * 把 patch 写进 index：`git apply --cached --whitespace=nowarn`（stdin 喂 patch）。
 *
 * 必须走 stdin 而不是临时文件：① 不落盘、无遗留；② patch 正文可能含任意字节
 * （含 NUL 的风险很小但存在），走管道最稳。`--whitespace=nowarn` 避免 patch 里
 * 尾部空白触发警告被当成失败。**只写 index，绝不动工作树**。
 * @param path - 工作区目录。
 * @param patch - unified diff 文本。
 */
function runGitApplyCached(path: string, patch: string): Promise<{ ok: boolean; error: string }> {
  return new Promise(resolvePromise => {
    const child = spawn('git', [...gitSafeDirectoryArgs(path), 'apply', '--cached', '--whitespace=nowarn'], {
      cwd: path,
      stdio: ['pipe', 'ignore', 'pipe'],
      shell: false,
    })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.on('error', () => resolvePromise({ ok: false, error: 'spawn failed' }))
    child.on('exit', code => {
      if (code === 0) { resolvePromise({ ok: true, error: '' }); return }
      resolvePromise({ ok: false, error: stderr.trim() || `git apply 失败（exit ${String(code)}）` })
    })
    child.stdin.on('error', () => { /* 子进程提前退出时忽略 EPIPE；exit 回调给错误文案 */ })
    child.stdin.end(patch)
  })
}

// ── Blame（S16）辅助（2026-12-31 第八阶段）──────────────────────────────────

/** Blame 行数上限：超过直接返回明确错误，不对超大文件跑 `git blame`。 */
const MAX_BLAME_LINES = 20000

/** `fileBlame` 返回的单行归因形状。 */
export interface BlameLineResult {
  lineNumber: number
  hash: string
  shortHash: string
  author: string
  relativeDate: string
  timestamp: number
  subject: string
  content: string
  isUncommitted: boolean
}

/**
 * 把 epoch 秒格式化成稿面口径的中文相对时间：`刚刚` / `N 分钟前` / `N 小时前` /
 * `昨天` / `N 天前` / 当年 `MM-DD` / 跨年 `YYYY-MM-DD`（与 `.pen` 的 `3 分钟前`、
 * `昨天`、`10-21`、`11-30` 同口径）。
 * @param timestampSeconds - 提交作者时间（epoch 秒）。
 * @param nowSeconds - 当前时间（epoch 秒；可注入，便于单测固定时钟）。
 */
export function formatBlameRelativeDate(
  timestampSeconds: number,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): string {
  if (!Number.isFinite(timestampSeconds) || timestampSeconds <= 0) return ''
  const diff = nowSeconds - timestampSeconds
  // 未来时间（时钟偏差 / 测试夹具）按「刚刚」处理，不出现负数分钟。
  if (diff < 60) return '刚刚'
  const minutes = Math.floor(diff / 60)
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days === 1) return '昨天'
  if (days < 30) return `${days} 天前`
  const date = new Date(timestampSeconds * 1000)
  const now = new Date(nowSeconds * 1000)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  if (date.getFullYear() === now.getFullYear()) return `${month}-${day}`
  return `${date.getFullYear()}-${month}-${day}`
}

/**
 * 源文件字节的行数（按换行切；末行无换行也算一行；空字节 = 0 行）。
 * @param bytes - 源文件原始字节。
 */
function countSourceLines(bytes: Buffer): number {
  if (bytes.length === 0) return 0
  const parts = bytes.toString('utf8').split('\n')
  if (parts[parts.length - 1] === '') parts.pop()
  return parts.length
}

/**
 * 解析 `git blame --line-porcelain` 输出成逐行归因。
 *
 * 输出格式（每行一条记录，块首行 `<40hex> <orig> <final> [<count>]`，随后是
 * `author` / `author-mail` / `author-time` / `summary` / `filename` 等键值行，
 * 最后是 `\t<该行内容>`；`--line-porcelain` 下**每一行**都带完整块头，不省略）。
 * 40 个 0 的 hash = 工作区未提交内容 ⇒ `isUncommitted:true`（hash / shortHash 保留
 * git 原值，另由前端按未提交组展示）。
 * @param output - `git blame --line-porcelain` 的原始 stdout。
 * @param nowSeconds - 当前时间（epoch 秒；可注入，便于单测固定时钟）。
 */
export function parseBlamePorcelain(
  output: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): BlameLineResult[] {
  const result: BlameLineResult[] = []
  let header: { hash: string; lineNumber: number } | null = null
  let author = ''
  let authorTime = 0
  let subject = ''
  for (const raw of output.split('\n')) {
    // 内容行以 `\t` 开头（文件内容本身以 tab 开头时是 `\t\t...`，slice(1) 后仍保留）。
    if (raw.startsWith('\t')) {
      if (header === null) continue
      const content = raw.slice(1).replace(/\r$/, '')
      result.push({
        lineNumber: header.lineNumber,
        hash: header.hash,
        shortHash: header.hash.slice(0, 7),
        author,
        relativeDate: formatBlameRelativeDate(authorTime, nowSeconds),
        timestamp: authorTime,
        subject,
        content,
        isUncommitted: /^0{40}$/.test(header.hash),
      })
      continue
    }
    const headerMatch = /^([0-9a-f]{40}) \d+ (\d+)(?: \d+)?$/.exec(raw)
    if (headerMatch !== null) {
      header = { hash: headerMatch[1]!, lineNumber: Number(headerMatch[2]) }
      author = ''
      authorTime = 0
      subject = ''
      continue
    }
    if (raw.startsWith('author ')) { author = raw.slice(7); continue }
    if (raw.startsWith('author-time ')) { authorTime = Number(raw.slice(12)) || 0; continue }
    if (raw.startsWith('summary ')) { subject = raw.slice(8); continue }
  }
  return result
}

// ── Stash（S15 `eQukx`）辅助（2026-12-31 第九阶段）─────────────────────────

/** Stash 列表条目上限（防超大仓库拖垮 UI；每条还要各跑一次 `git stash show`）。 */
const MAX_STASH_ENTRIES = 100

/** `stashList` 里某条 Stash 的改动文件（`git stash show --numstat` 一行）。 */
export interface StashFileStat {
  path: string
  added: number
  deleted: number
  /** 二进制文件（numstat 的增删为 `-`）⇒ `added` / `deleted` 为 0。 */
  binary: boolean
}

/** `stashList` 的单条 Stash（结构化）。 */
export interface StashEntryResult {
  index: number
  ref: string
  message: string
  branch: string
  relativeDate: string
  timestamp: number
  files: StashFileStat[]
}

/** `stashApply` / `stashPop` 的统一返回形状。 */
export interface StashRestoreResult {
  success: boolean
  error?: string
  reason?: string
  conflict: boolean
  applied: boolean
  retained: boolean
  removed: boolean
  ref: string
  conflictFiles: string[]
}

/**
 * Stash 引用护栏：只接受 `stash@{N}` 形式（`N` = 0 或非零开头的 1–6 位数字）。
 *
 * 防参数注入（`-f` / `--force` / 带空格的多参数 / shell 元字符一律拒），也在调用任何
 * git 命令**之前**校验 —— 非法 ref 不会到达 git 进程。
 * @param ref - 调用方传入的 Stash 引用。
 */
export function isSafeStashRef(ref: unknown): ref is string {
  return typeof ref === 'string' && /^stash@\{(?:0|[1-9]\d{0,5})\}$/.test(ref)
}

/**
 * 解析 `git stash list` 的 reflog 主题（`%gs`）成「分支 + 说明」。
 *
 * 两种 git 写法：
 *   · 自定义说明：`On <branch>: <message>` ⇒ `message` 取 `<message>`（干净标题）；
 *   · 默认 WIP：`WIP on <branch>: <hash> <subject>` ⇒ `message` 保留原文（带 WIP 语义）。
 * 认不出的形态 ⇒ `branch:''`、`message` 原样返回（不猜）。
 * @param subject - `%gs` 的原始文本。
 */
export function parseStashSubject(subject: string): { branch: string; message: string } {
  const on = /^On (.+?): (.*)$/.exec(subject)
  if (on !== null) return { branch: on[1] ?? '', message: on[2] ?? '' }
  const wip = /^WIP on (.+?): (.*)$/.exec(subject)
  if (wip !== null) return { branch: wip[1] ?? '', message: subject }
  return { branch: '', message: subject }
}

/**
 * 解析 `git stash list --format='%gd%x1f%gs%x1f%ct'` 的输出成结构化条目。
 *
 * 字段以 `\x1f` 分隔（说明里可能有 `:` / 空格，不能用空白或冒号切）；非法 ref 行
 * 直接跳过（存量脏数据不把整个列表带崩）。
 * @param raw - stdout 原文。
 * @param nowSeconds - 当前时间（epoch 秒；可注入，便于单测固定时钟）。
 */
export function parseStashListOutput(
  raw: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Array<Omit<StashEntryResult, 'files'>> {
  const out: Array<Omit<StashEntryResult, 'files'>> = []
  for (const line of raw.split('\n')) {
    if (line === '') continue
    const parts = line.split('\x1f')
    if (parts.length < 3) continue
    const ref = (parts[0] ?? '').trim()
    if (!isSafeStashRef(ref)) continue
    const subject = parts[1] ?? ''
    const timestamp = Number(parts[2]) || 0
    const { branch, message } = parseStashSubject(subject)
    const index = Number(ref.slice('stash@{'.length, -1))
    out.push({
      index: Number.isFinite(index) ? index : 0,
      ref,
      message,
      branch,
      relativeDate: formatBlameRelativeDate(timestamp, nowSeconds),
      timestamp,
    })
  }
  return out
}

/**
 * 解析 `git stash show --numstat` 的逐文件增删行数。
 *
 * 每行 `<added>\t<deleted>\t<path>`（二进制为 `-` ⇒ `binary:true` 且增删记 0）；
 * 路径里含 tab 时用 `slice(2).join('\t')` 还原（不切丢后半段）。
 * @param raw - `git stash show --numstat` 的 stdout。
 */
export function parseStashNumstat(raw: string): StashFileStat[] {
  const files: StashFileStat[] = []
  for (const line of raw.split('\n')) {
    if (line === '') continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const addedRaw = parts[0] ?? ''
    const deletedRaw = parts[1] ?? ''
    const path = parts.slice(2).join('\t')
    if (path === '') continue
    const binary = addedRaw === '-' || deletedRaw === '-'
    files.push({
      path,
      added: binary ? 0 : (Number(addedRaw) || 0),
      deleted: binary ? 0 : (Number(deletedRaw) || 0),
      binary,
    })
  }
  return files
}

/** 当前仓库的 stash 条目数（`git stash list --format=%gd` 行数；失败 = 0）。 */
async function stashCount(cwd: string): Promise<number> {
  const result = await runGitText(cwd, ['stash', 'list', '--format=%gd'])
  if (!result.ok || result.text === '') return 0
  return result.text.split('\n').filter(line => line.trim() !== '').length
}

/** 某条 Stash 的改动文件列表（`git stash show --numstat <ref>`；失败 = 空数组）。 */
async function listStashFiles(cwd: string, ref: string): Promise<StashFileStat[]> {
  const result = await runGitTextRaw(cwd, ['stash', 'show', '--numstat', ref])
  if (!result.ok) return []
  return parseStashNumstat(result.raw)
}

/**
 * 规范化用户传入的路径集合。
 *
 * 拒绝空路径、**以 `-` 开头**的路径（会被 git 当选项——`-f` / `--cached` 之流；
 * `git add -- -foo` 虽可挡，但 `rm --cached -- -f` 仍可能被解析成选项语义，干脆
 * 在入口一律拒掉）、绝对路径与含 `..` 的路径（限定在工作区内，防越界）。
 * @param paths - 调用方给的文件路径列表。
 * @returns 去重后的路径列表。
 */
export function normalizeGitPaths(paths: readonly string[]): string[] {
  const out: string[] = []
  for (const raw of paths) {
    const path = raw.trim()
    if (path === '') throw new Error('文件路径不能为空')
    if (path.startsWith('-')) throw new Error(`文件路径不合法：${path}`)
    if (path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path)) throw new Error(`文件路径必须是仓库内相对路径：${path}`)
    if (path.split(/[\\/]/).includes('..')) throw new Error(`文件路径不合法：${path}`)
    if (!out.includes(raw)) out.push(raw)
  }
  return out
}

// ── 合并冲突（S17 `ndlfb`）辅助（2026-12-31 第十阶段）──────────────────────

/** 冲突文件某一侧（base / ours / theirs）的内容。 */
export interface ConflictSideContent {
  /** 该侧是否存在（新增/删除冲突时某一侧没有这个文件）。 */
  exists: boolean
  /** 文本内容（二进制时为 `''`）。 */
  text: string
}

/** 工作区文件里一个冲突标记块的位置（行号 1 起）。 */
export interface ConflictMarkerBlock {
  /** `<<<<<<<` 所在行。 */
  startLine: number
  /** `=======` 所在行。 */
  separatorLine: number
  /** `>>>>>>>` 所在行。 */
  endLine: number
}

/** `conflictStatus` 里的单个冲突文件（三方内容 + 冲突标记位置）。 */
export interface ConflictFileResult {
  path: string
  /** 冲突块数量（`<<<<<<<` … `>>>>>>>` 的组数）。 */
  conflictCount: number
  /** 任一侧（或工作区）为二进制（含 NUL 字节）。 */
  binary: boolean
  base: ConflictSideContent
  ours: ConflictSideContent
  theirs: ConflictSideContent
  /** 工作区当前内容（含冲突标记；文件不存在则为空串）。 */
  worktree: string
  markers: ConflictMarkerBlock[]
}

/** `git ls-files --unmerged -z` 的一条记录（stage 1 base / 2 ours / 3 theirs）。 */
interface UnmergedEntry {
  path: string
  mode: string
  oid: string
  stage: number
}

/**
 * 解析工作区文件里的冲突标记块（`<<<<<<<` → `=======` → `>>>>>>>`）。
 *
 * 只认行首标记（`line.startsWith`）—— 代码里缩进出现的 `=======` 只有在已进入冲突块
 * 之后才会计入。行号从 1 起；未闭合的块（缺 `=======` 或缺 `>>>>>>>`）**不计入**（不猜）。
 * @param text - 工作区文件文本。
 */
export function parseConflictMarkers(text: string): ConflictMarkerBlock[] {
  const blocks: ConflictMarkerBlock[] = []
  const lines = text.split('\n')
  let start = -1
  let separator = -1
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (start === -1) {
      if (line.startsWith('<<<<<<<')) start = i + 1
      continue
    }
    if (separator === -1) {
      // diff3 形态的 `|||||||` 基准段：不影响结束位置，忽略即可。
      if (line.startsWith('=======')) separator = i + 1
      continue
    }
    if (line.startsWith('>>>>>>>')) {
      blocks.push({ startLine: start, separatorLine: separator, endLine: i + 1 })
      start = -1
      separator = -1
    }
  }
  return blocks
}

/**
 * index 里的 unmerged 记录（`git ls-files --unmerged -z`），带 stage 号与 object id。
 *
 * 格式：`<mode> <object> <stage>\t<path>`（`-z` ⇒ NUL 分隔，不做 trim）。
 * `path` 里可能有空格/中文，故只按第一个 `\t` 切（`path` 取其后整段）。
 * @param cwd - 仓库目录。
 */
async function listUnmergedEntries(cwd: string): Promise<UnmergedEntry[]> {
  const raw = await runGitTextRaw(cwd, ['ls-files', '--unmerged', '-z'])
  if (!raw.ok || raw.raw === '') return []
  const out: UnmergedEntry[] = []
  for (const record of raw.raw.split('\0')) {
    if (record === '') continue
    const tab = record.indexOf('\t')
    if (tab === -1) continue
    const meta = record.slice(0, tab).split(' ')
    const mode = meta[0] ?? ''
    const oid = meta[1] ?? ''
    const stage = Number(meta[2] ?? '0')
    if (oid === '' || !Number.isFinite(stage) || stage <= 0) continue
    out.push({ path: record.slice(tab + 1), mode, oid, stage })
  }
  return out
}

/**
 * 按 object id 读一个 blob 的原始字节（`git cat-file blob <oid>`）。
 *
 * 用对象 id 而不是 `git show :<stage>:<path>`：oid 由 git 自己给出（十六进制），
 * 不含路径解析问题，也不经过任何覆盖命令（**绝不用** `git checkout --ours/--theirs`）。
 * 含 NUL 字节 ⇒ `binary:true` 且不给文本。
 * @param cwd - 仓库目录。
 * @param oid - `git ls-files --unmerged` 给出的 object id（十六进制）。
 */
async function readStageBlob(cwd: string, oid: string): Promise<{ ok: boolean; binary: boolean; text: string }> {
  if (!/^[0-9a-fA-F]{4,64}$/.test(oid)) return { ok: false, binary: false, text: '' }
  const result = await runGitBytes(cwd, ['cat-file', 'blob', oid])
  if (!result.ok) return { ok: false, binary: false, text: '' }
  if (result.bytes.includes(0)) return { ok: true, binary: true, text: '' }
  return { ok: true, binary: false, text: result.bytes.toString('utf8') }
}

/**
 * 两个 cwd 是否指向同一工作区。
 *
 * 只做**路径等价**判断（先用 `resolve` 归一，再容忍末尾分隔符差异）；
 * 符号链接/大小写不敏感文件系统上的等价性不在此展开——宁可漏判（放行）也不误判
 * （把用户正常操作挡掉），因为 UI 侧还有一道 `running` 判据。
 * @param a - 一个绝对路径。
 * @param b - 另一个绝对路径。
 */
export function isSameWorkspace(a: string, b: string): boolean {
  const norm = (value: string): string => {
    const resolved = resolve(value)
    return resolved.length > 1 && resolved.endsWith(sep) ? resolved.slice(0, -1) : resolved
  }
  return norm(a) === norm(b)
}

/**
 * 正在跑、且已知 cwd 的会话（`sessionId → cwd`）。
 *
 * 由 `agent/status` 事件维护：`running` 记入、`idle` 移除。用事件而不是读
 * `ctx.agents` 注册表——本插件是不可卸载的核心插件，把 `agents` 列成 inject 依赖
 * 会牵动装配顺序（git-core 需在 agent 栈就绪前就能提供 `assertGitWorkspace`）。
 * @see GitCoreService.workspaceIdle
 */
const runningWorkspaces = new Map<string, string>()

// ── 远程操作（fetch / pull / push）辅助（2026-12-31 第四阶段）─────────────

/**
 * 远程操作的 git 执行包装：`GIT_TERMINAL_PROMPT=0` 禁掉终端凭据提示。
 *
 * 不加它的话无凭据时 git 会卡在交互提示上（host 是后台进程，永远等不到输入），
 * RPC 就一直挂起。显式关掉提示后 git 立刻以「could not read Username」失败，
 * 归类成「无凭据 / 鉴权失败」的中文错误返回，不静默重试。
 * 其它环境变量（PATH / 用户配置 / 凭据 helper）原样继承。
 */
function runGitRemote(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise(resolvePromise => {
    const child = spawn('git', [...gitSafeDirectoryArgs(cwd), ...args], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.on('error', () => resolvePromise({ ok: false, stdout: '', stderr: 'spawn failed' }))
    child.on('exit', code => resolvePromise({ ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim() }))
  })
}

/**
 * 仓库配置的远程名列表（`git remote`）。非仓库 / git 缺失 → 空数组。
 * @param cwd - 仓库目录。
 */
async function gitRemoteNames(cwd: string): Promise<string[]> {
  const result = await runGitText(cwd, ['remote'])
  if (!result.ok || result.text === '') return []
  return result.text.split('\n').map(line => line.trim()).filter(Boolean)
}

/**
 * 仓库是否处于**未结清的**合并 / 变基 / 拣选 / 回滚中。
 *
 * 返回中文操作名（`合并` / `变基` / `拣选` / `回滚`），或在无进行中操作时返回 `null`。
 * 判据只读 git 自己的状态文件（`rev-parse --verify` 查 `MERGE_HEAD` / `REBASE_HEAD` /
 * `CHERRY_PICK_HEAD` / `REVERT_HEAD`），不猜、不看输出文案。
 *
 * 用途：`pull` 之前先判——若用户已经手里有一个未结清的操作，不去中止它（那是用户
 * 原本的现场），直接拒绝并提示先处理。
 * @param cwd - 仓库目录。
 */
async function operationInProgress(cwd: string): Promise<string | null> {
  const checks: [string, string][] = [
    ['MERGE_HEAD', '合并'],
    ['REBASE_HEAD', '变基'],
    ['CHERRY_PICK_HEAD', '拣选'],
    ['REVERT_HEAD', '回滚'],
  ]
  for (const [ref, label] of checks) {
    const result = await runGitText(cwd, ['rev-parse', '--verify', '--quiet', ref])
    if (result.ok) return label
  }
  return null
}

/**
 * 当前 index 里的 unmerged（冲突）文件路径列表（`git ls-files --unmerged -z`）。
 *
 * `--unmerged` 每条记录以 stage 号区分（1 base / 2 ours / 3 theirs），同一路径最多三条；
 * 这里只去重取路径。输出以 NUL 分隔（`-z`），故不做 trim。
 * @param cwd - 仓库目录。
 */
async function listUnmergedFiles(cwd: string): Promise<string[]> {
  const raw = await runGitTextRaw(cwd, ['ls-files', '--unmerged', '-z'])
  if (!raw.ok || raw.raw === '') return []
  const paths = new Set<string>()
  for (const record of raw.raw.split('\0')) {
    if (record === '') continue
    // 格式：`<mode> <object> <stage>\t<path>`
    const tab = record.indexOf('\t')
    if (tab === -1) continue
    paths.add(record.slice(tab + 1))
  }
  return [...paths]
}

/**
 * 解析 `git for-each-ref --format='%(upstream:track,nobracket)'` 的读数。
 *
 * 格式（git 2.30+）：`ahead 2, behind 1` / `ahead 2` / `behind 1` / 空串（已同步或无上游）。
 * 不做任何猜测：只认 `ahead N` 与 `behind N` 两个词，其余当 0。
 * @param track - `%(upstream:track,nobracket)` 的原始值。
 */
export function parseUpstreamTrack(track: string): { ahead: number; behind: number } {
  const aheadMatch = track.match(/ahead (\d+)/)
  const behindMatch = track.match(/behind (\d+)/)
  return {
    ahead: aheadMatch === null ? 0 : Number(aheadMatch[1]) || 0,
    behind: behindMatch === null ? 0 : Number(behindMatch[1]) || 0,
  }
}

/**
 * 未提交改动拒绝切换时的用户可读文案（列出**差了什么**）。
 *
 * 三种情况分开说：只暂存区有内容 / 只工作区有改动 / 两者都有。列出前几个文件路径
 * （多了用「等 N 个」收尾），明确告诉用户「先提交或暂存，不会自动 stash / 丢弃」。
 * @param staged - 暂存区（index 相对 HEAD）有改动的路径。
 * @param unstaged - 工作区（工作树相对 index）有改动的路径（含未跟踪）。
 */
export function describeDirtyRefusal(staged: readonly string[], unstaged: readonly string[]): string {
  const list = (files: readonly string[]): string => {
    const shown = files.slice(0, 5).join('、')
    return files.length > 5 ? `${shown} 等 ${files.length} 个` : shown
  }
  const parts: string[] = []
  if (staged.length > 0) parts.push(`暂存区有 ${staged.length} 个改动（${list(staged)}）`)
  if (unstaged.length > 0) parts.push(`工作区有 ${unstaged.length} 个改动（${list(unstaged)}）`)
  return `有未提交改动，不能切换分支：${parts.join('；')}。请先提交或自行暂存 / 处理后重试（不会自动 stash、不会丢弃改动）`
}

/**
 * 读工作树的未提交改动并生成拒绝文案（`switchBranch` 的改动保护用）。
 *
 * 用**未 trim** 的 `status --porcelain=v1 -z`（`XY` 两列拆开，见 `parsePorcelainZText`），
 * 返回 `null` = 工作树干净（可以切）；非空字符串 = 拒绝切换的原因文案。
 * 非仓库 / git 不可用 ⇒ 也返回字符串（拒绝并说明读不到状态，不冒险切）。
 * @param cwd - 工作区目录。
 */
async function describeDirtyWorktree(cwd: string): Promise<string | null> {
  const porcelain = await runGitTextRaw(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  if (!porcelain.ok) return porcelain.stderr || '读取 git 状态失败，暂不可切换分支'
  const staged: string[] = []
  const unstaged: string[] = []
  for (const entry of parsePorcelainZText(porcelain.raw)) {
    if (entry.staged !== '') staged.push(entry.path)
    if (entry.unstaged !== '') unstaged.push(entry.path)
  }
  if (staged.length === 0 && unstaged.length === 0) return null
  return describeDirtyRefusal(staged, unstaged)
}

/**
 * 把远程操作（fetch / pull / push）的 git stderr 归类成明确的中文错误。
 *
 * 验证环境常无远程 / 无凭据 / 远程不可达；**不静默重试、不掩盖失败**，把 git 原文保留
 * 在错误里便于排查，前面给出用户能看懂的中文结论。归类顺序按「最能说明问题」的优先：
 *   · 推送被拒且非快进 ⇒ `non-fast-forward`（提示先拉取）
 *   · 无上游 ⇒ `no-upstream`
 *   · 鉴权 / 凭据 ⇒ `auth`
 *   · 远程不存在 / 不可达 ⇒ `unreachable`
 *   · 其余 ⇒ `other`（仍给出中文结论 + 原文）
 * @param stderr - git 的 stderr（已 trim）。
 * @param action - 动作名（`fetch` / `pull` / `push`，仅用于错误文案）。
 */
function classifyRemoteFailure(stderr: string, action: 'fetch' | 'pull' | 'push'): { reason: string; error: string } {
  const text = stderr
  const detail = text === '' ? '' : `（git：${text.split('\n')[0]}）`
  if (/non-fast-forward|fetch first|\[rejected\]|rejected.*non-fast-forward/i.test(text) || (action === 'push' && /\(non-fast-forward\)/.test(text))) {
    return { reason: 'non-fast-forward', error: `远程有本地没有的提交，推送被拒（非快进）。请先拉取后再推送${detail}` }
  }
  if (/no upstream branch|has no upstream|There is no tracking information/i.test(text)) {
    return { reason: 'no-upstream', error: `当前分支没有配置上游分支，无法${action === 'pull' ? '拉取' : action === 'push' ? '推送' : '抓取'}${detail}` }
  }
  if (/Authentication failed|could not read Username|terminal prompts disabled|Permission denied|access denied|invalid username or password|401|403/i.test(text)) {
    return { reason: 'auth', error: `远程鉴权失败（无凭据或无权限），请检查远程仓库的访问凭据${detail}` }
  }
  if (/does not appear to be a git repository|Could not read from remote repository|repository not found|No such file or directory|Could not resolve host|unable to access|Network is unreachable|Connection refused/i.test(text)) {
    return { reason: 'unreachable', error: `远程仓库不可达${detail}` }
  }
  if (/No configured push destination|No remote repository specified|does not have any commits yet/i.test(text)) {
    return { reason: 'no-remote', error: `未配置远程仓库，无法${action === 'pull' ? '拉取' : action === 'push' ? '推送' : '抓取'}${detail}` }
  }
  return { reason: 'other', error: `${action === 'pull' ? '拉取' : action === 'push' ? '推送' : '抓取'}失败${detail === '' ? '' : detail}` }
}

// ── 待注入的 git 操作（内存存储，sessionId → operations[]）──────────────

/**
 * 每会话待注入的 git 操作列表。
 *
 * UI 调 `recordGitOperation` RPC 记录（切换/提交），`agent/pre-step` 监听器
 * 在下一轮用户消息时取出并注入，注入后清空（一次性投递）。
 *
 * 持久化：注入内容写会话日志（`createUserMessage` → inbox spliced），重启后可重建。
 * 待注入状态本身是内存的——重启后丢失，但操作已落地（git switch/commit 是持久化的），
 * 只是「告诉 Agent」这一步没了，用户重开面板能看到当前状态。
 */
const pendingGitOperations = new Map<string, string[]>()

// ── Git 面板 RPC 的 git 命令执行辅助（shell:false，三平台安全）──────────

/**
 * 在目录下跑一个 git 子命令，返回 stdout + stderr + ok。
 *
 * 与 git-primitives.ts 的 `runGit` 不同：本函数是 host 侧 RPC 专用的异步包装，
 * 供面板 RPC 直接调（不经过 git-primitives 的同步路径）。
 * `spawn` 一律 `shell:false`（三平台安全：argv 原样传，不走 shell 解释，
 * 分支名/路径含非 ASCII 也不会被 shell 吃掉——PR #245 同类修复）。
 */
function runGitTextRaw(cwd: string, args: string[]): Promise<{ ok: boolean; raw: string; stderr: string }> {
  return new Promise(resolve => {
    const child = spawn('git', [...gitSafeDirectoryArgs(cwd), ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: false })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.on('error', () => resolve({ ok: false, raw: '', stderr: 'spawn failed' }))
    child.on('exit', code => resolve({ ok: code === 0, raw: stdout, stderr: stderr.trim() }))
  })
}

/**
 * 跑一个 git 子命令并返回**原始字节**（不 trim、按 Buffer 收集后一次性 UTF-8 解码）。
 *
 * 供 `git show <rev>:<path>` 读文件内容（S18 提交 Diff）用：内容里的缩进 / 尾换行 /
 * 多字节字符必须原样保留，不能走 {@link runGitText} 的 trim 口径，也不能按 chunk
 * 逐段 `toString`（多字节字符跨 chunk 会被截成替换符）。
 * @param cwd - 仓库目录。
 * @param args - git 参数。
 */
function runGitBytes(cwd: string, args: string[]): Promise<{ ok: boolean; bytes: Buffer; stderr: string }> {
  return new Promise(resolvePromise => {
    const child = spawn('git', [...gitSafeDirectoryArgs(cwd), ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: false })
    const chunks: Buffer[] = []
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.on('error', () => resolvePromise({ ok: false, bytes: Buffer.alloc(0), stderr: 'spawn failed' }))
    child.on('exit', code => resolvePromise({ ok: code === 0, bytes: Buffer.concat(chunks), stderr: stderr.trim() }))
  })
}

/**
 * 读某个提交树里的文件内容（`git show <rev>:<path>`）。
 *
 * 二进制判据：原始字节含 NUL（`0x00`）⇒ `binary:true` 且 `text:''`（不给文本）。
 * 该提交树里没有这个路径（新增文件的改前 / 删除文件的改后）⇒ `ok:false`。
 * @param cwd - 仓库目录。
 * @param rev - 提交 hash（完整或前缀）。
 * @param filePath - 仓库内相对路径。
 */
async function gitShowBlob(cwd: string, rev: string, filePath: string): Promise<{ ok: boolean; text: string; binary: boolean }> {
  const result = await runGitBytes(cwd, ['show', `${rev}:${filePath}`])
  if (!result.ok) return { ok: false, text: '', binary: false }
  if (result.bytes.includes(0)) return { ok: true, text: '', binary: true }
  return { ok: true, text: result.bytes.toString('utf8'), binary: false }
}

/**
 * 跑一个 git 子命令并返回 **trim 过的** stdout/stderr。
 *
 * ⚠️ 只用于「输出按行解析、行首空格无意义」的场景。`--porcelain -z` 这类
 * **格式里行首空格是状态码占位**的输出必须走 {@link runGitTextRaw}：
 * 实测 ` D del.txt` 被 trim 成 `D del.txt` 后，`slice(3)` 少切一位，路径变成
 * `el.txt`。
 * @param cwd - 仓库目录。
 * @param args - git 参数。
 */
function runGitText(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string; text: string }> {
  return new Promise(resolve => {
    const child = spawn('git', [...gitSafeDirectoryArgs(cwd), ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: false })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.on('error', () => resolve({ ok: false, stdout: '', stderr: 'spawn failed', text: '' }))
    child.on('exit', code => {
      const ok = code === 0
      resolve({ ok, stdout: stdout.trim(), stderr: stderr.trim(), text: stdout.trim() })
    })
  })
}

/**
 * 插件 apply（cordis 装配点）：new 出 GitCoreService 挂到 host ctx，
 * 并注册 `agent/pre-step` 监听器（一次性注入待投递的 git 操作）。
 * cordis.patch.yml 的 insert 段挂载行使本 apply 运行（immediately）。
 * @param ctx - host cordis context。
 */
export function apply(ctx: Context): void {
  new GitCoreService(ctx)
  // agent/pre-step：在用户发新消息时，把待注入的 git 操作追加为一条 user message。
  // 与 corum-goal-round-driver 同形：只读判断 + 返回 decision，缺省放行。
  ctx.on('agent/pre-step', async ({ agent, messages }, next): Promise<PreStepDecision> => {
    const sessionId = String(agent.session.id)
    const ops = pendingGitOperations.get(sessionId)
    // 无待注入操作 / 本步不是用户新发起的一轮 → 直接放行。
    if (ops === undefined || !shouldInject(ops, messages)) return next()
    // 先放行：下游可能 reject（`{kind:'reject'}`）或抛错，那时这条注入消息一个 step 都
    // 没进过，操作绝不能算「已投递」——只有确认放行才注入并清空。
    const decision = await next()
    if (decision.kind === 'reject') return decision
    decision.messages.push(createUserMessage(injectMessageSpec(ops)))
    pendingGitOperations.delete(sessionId)
    return decision
  })
  // 跟踪「哪些工作区正有 agent 在跑」，供 switchBranch / commitFiles 的 idle 门禁。
  ctx.on('agent/status', ({ agent, status }) => {
    const sessionId = String(agent.session.id)
    if (status === 'running') {
      const cwd = agent.session.header.cwd
      if (cwd === undefined) runningWorkspaces.delete(sessionId)
      else runningWorkspaces.set(sessionId, cwd)
    } else {
      runningWorkspaces.delete(sessionId)
    }
  })
  // 会话销毁时清掉待投递与运行中记录，避免长期运行下这两个 Map 只增不减。
  ctx.on('session/disposed', (session: { id: string }) => {
    pendingGitOperations.delete(String(session.id))
    runningWorkspaces.delete(String(session.id))
  })
}
