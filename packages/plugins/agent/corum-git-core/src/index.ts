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
import { resolve, sep } from 'node:path'
import { TypertRemoteService, Remote } from '@deepseek-ai/dsh-typert-protocol'
import { gitSafeDirectoryArgs } from '@corum/corum-platform'
import {
  ensureRepo,
  initRepo,
  isGitRepo,
} from './git-primitives.ts'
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

  /**
   * 切换分支。
   *
   * 三道门：① **idle 门禁**（host 侧再判一次，不能只信 UI——UI 的 `running`
   * 只看本会话 agent，而同一工作区可能还有continuable 后台子 Agent 在跑）；
   * ② 分支名严格校验（防 `-f` / `--orphan` 一类**参数注入**：`git checkout <branch>`
   * 会把以 `-` 开头的 token 当选项）；③ 用 `git switch` 而非 `git checkout`——
   * `checkout -- <name>` 是「恢复文件」语义，名字撞同名文件时会歧义。
   * @param path - 工作区目录。
   * @param branch - 目标分支名（本地或远程跟踪分支短名）。
   */
  @Remote('switchBranch')
  async switchBranch(path: string, branch: string): Promise<{ success: boolean; error?: string }> {
    if (!isSafeBranchName(branch)) return { success: false, error: `分支名不合法：${branch}` }
    if (!this.workspaceIdle(path)) return { success: false, error: 'Agent 正在该工作区工作，暂不可切换分支' }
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
