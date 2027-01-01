/**
 * corum-desktop/corum-review-undo —— 「拒绝」的撤销记录仓库（独立于活轮次）。
 *
 * ## 为什么独立于 `corum-review-recovery.ts`
 *
 * 现有 `rollback` 只在**活轮次**可用（`corum-review.ts` `rollback`：冻结的轮次直接返回
 * 「当前没有进行中的轮次」），而 S22 的「拒绝」在轮次收尾后仍要能撤销拒绝。所以撤销点
 * 不能挂在轮次 / rollback 的 recovery batch 上，必须自己落盘：
 *
 * - 每次拒绝**写盘前**，把「拒绝前（Agent 改后）的 after 内容 + 拒绝后要写入的内容 +
 *   被拒 hunk 列表 + 目标路径」存成一条记录；
 * - 记录放在 `$CORUM_HOME/review/<workspace 哈希>/reject-undo/<uuid>.json`（与影子仓库、
 *   轮次 journal 同级，`review` 目录本来就被默认会话目录迁移整目录拷贝）；
 * - 撤销时校验当前文件内容仍等于「拒绝后写入的内容」才写回 after 内容（冲突即拒绝，
 *   绝不覆盖用户后续修改），成功后消费记录；
 * - 过期由 `prune(retentionDays)` 清理（与 `pruneRepo` 同一保留期口径），并设总数上限，
 *   **绝不无限增长**。
 *
 * 记录里的 `workspace` 是记录时刻的原始工作区字符串（与影子仓库目录哈希同源）；默认会话
 * 目录迁移后目录会随 `review` 一起搬走，但记录里的旧路径与新会话路径不一致时撤销会
 * fail-closed（「会话项目已切换，未撤销拒绝」），不会写错位置。
 *
 * @module corum-desktop/host/corum-review-undo
 */

import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'

/** 单个文件内容上限（与 RecoveryStore 同一口径：超大文件拒绝保存撤销记录，不改工作区）。 */
const MAX_IMAGE_BYTES = 4 * 1024 * 1024

/** 全仓最多保留的撤销记录条数（超出按最旧淘汰，防止记录无限增长）。 */
export const MAX_REJECT_UNDOS = 50

/** 一条撤销记录的磁盘形态（`after` / `rejected` 均为 base64，与 RecoveryStore 的 image 同构）。 */
export interface RejectUndoRecord {
  /** 记录 id（`randomUUID()`，即对外返回的 `recoveryId`）。 */
  readonly id: string
  readonly sessionId: string
  /** 记录时刻的工作区（原始字符串，与 `review/<sha1(workspace)[0,16]>/` 同源）。 */
  readonly workspace: string
  /** 工作区相对路径（git 形态）。 */
  readonly path: string
  /** 被拒的 hunk id 列表（`beforeStart:beforeEnd`，诊断用）。 */
  readonly hunks: readonly string[]
  readonly createdAt: number
  /** 文件权限位（写回时恢复）。 */
  readonly mode: number
  /** **拒绝前**（Agent 改后）的内容（base64）—— 撤销时写回的目标。 */
  readonly after: string
  /** **拒绝后**写入的内容（base64）—— 撤销前的冲突校验基线。 */
  readonly rejected: string
}

export interface RejectUndoSummary {
  readonly id: string
  readonly workspace: string
  readonly path: string
  readonly hunks: readonly string[]
  readonly createdAt: number
}

export interface RejectUndoSaveInput {
  readonly sessionId: string
  readonly workspace: string
  readonly path: string
  readonly afterContent: string
  readonly rejectedContent: string
  readonly hunkIds: readonly string[]
}

export type RejectUndoSaveResult =
  | { ok: true; id: string }
  | { ok: false; message: string }

export type RejectUndoResult =
  | { ok: true; content: string }
  | { ok: false; message: string }

interface FoundRecord {
  readonly record: RejectUndoRecord
  readonly file: string
}

/** Host 私有撤销记录仓：写盘前先落盘；撤销按内容校验，绝不覆盖后续修改。 */
export class RejectUndoStore {
  /** `$CORUM_HOME/review`（与 CorumReviewService.repoRoot 的父目录一致）。 */
  private readonly reviewRoot: string

  constructor(reviewRoot: string) {
    this.reviewRoot = reviewRoot
  }

  /** 某工作区的记录目录：`<reviewRoot>/<sha1(workspace)[0,16]>/reject-undo`（与 repoRoot 同源哈希）。 */
  private workspaceDir(workspace: string): string {
    return join(this.reviewRoot, createHash('sha1').update(workspace).digest('hex').slice(0, 16), 'reject-undo')
  }

  /** 所有已存在的工作区记录目录（`review/<key>/reject-undo`）。 */
  private workspaceDirs(): string[] {
    let names: string[]
    try { names = readdirSync(this.reviewRoot) } catch { return [] }
    const dirs: string[] = []
    for (const name of names) {
      const dir = join(this.reviewRoot, name, 'reject-undo')
      if (existsSync(dir)) dirs.push(dir)
    }
    return dirs
  }

  /** 记录目标文件的绝对路径；拒绝绝对路径、越界路径与指向工作区外的 symlink 目录。 */
  private target(workspace: string, path: string): string {
    let root: string
    try { root = realpathSync(workspace) } catch { throw new Error('工作区已不存在，无法操作文件') }
    if (isAbsolute(path)) throw new Error('文件路径超出工作区')
    const file = resolve(root, path)
    if (file === root || !file.startsWith(root + sep)) throw new Error('文件路径超出工作区')
    let parent = dirname(file)
    while (!existsSync(parent) && parent !== root) parent = dirname(parent)
    const realParent = realpathSync(parent)
    if (realParent !== root && !realParent.startsWith(root + sep)) throw new Error('文件目录指向工作区外部')
    return file
  }

  /** 读取目标文件当前字节（含权限位）；不存在 / 非普通文件 / 过大都如实报错。 */
  private image(file: string): { content: string; mode: number } {
    let stat
    try { stat = lstatSync(file) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('文件已不存在，无法撤销拒绝')
      throw error
    }
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('仅支持普通文件，不能操作目录或 symlink')
    if (stat.size > MAX_IMAGE_BYTES) throw new Error('文件过大，无法安全恢复内容')
    return { content: readFileSync(file).toString('base64'), mode: stat.mode & 0o777 }
  }

  /** 原子写回（临时文件 + rename），并恢复权限位。 */
  private write(file: string, image: { content: string; mode: number }): void {
    mkdirSync(dirname(file), { recursive: true })
    const temp = join(dirname(file), `.corum-undo-${randomUUID()}.tmp`)
    try {
      writeFileSync(temp, Buffer.from(image.content, 'base64'), { mode: image.mode, flush: true })
      chmodSync(temp, image.mode)
      renameSync(temp, file)
    } finally { if (existsSync(temp)) rmSync(temp) }
  }

  /**
   * 写一条撤销记录（拒绝写盘前调用）。
   *
   * @param now - 记录时刻（测试可注入以验证保留期清理）。
   */
  save(input: RejectUndoSaveInput, now: number = Date.now()): RejectUndoSaveResult {
    try {
      // 路径校验：必须在工作区内（与后续写回同一个 target 判据）。
      const file = this.target(input.workspace, input.path)
      const stat = lstatSync(file)
      if (!stat.isFile() || stat.isSymbolicLink()) return { ok: false, message: '仅支持普通文件，不能记录撤销点' }
      const afterBytes = Buffer.from(input.afterContent, 'utf8')
      if (afterBytes.length > MAX_IMAGE_BYTES || Buffer.byteLength(input.rejectedContent, 'utf8') > MAX_IMAGE_BYTES) {
        return { ok: false, message: '文件过大，无法保存撤销记录' }
      }
      const id = randomUUID()
      const record: RejectUndoRecord = {
        id,
        sessionId: input.sessionId,
        workspace: input.workspace,
        path: input.path,
        hunks: [...input.hunkIds],
        createdAt: now,
        mode: stat.mode & 0o777,
        after: afterBytes.toString('base64'),
        rejected: Buffer.from(input.rejectedContent, 'utf8').toString('base64'),
      }
      const dir = this.workspaceDir(input.workspace)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const recordFile = join(dir, id + '.json')
      const temp = recordFile + '.tmp'
      try {
        writeFileSync(temp, JSON.stringify(record), { mode: 0o600, flush: true })
        renameSync(temp, recordFile)
      } finally { if (existsSync(temp)) rmSync(temp) }
      this.enforceCap()
      return { ok: true, id }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }

  /** 每条记录的文件路径 + 摘要（按 createdAt 倒序；损坏文件直接忽略，不阻断其它记录）。 */
  private all(): FoundRecord[] {
    const found: FoundRecord[] = []
    for (const dir of this.workspaceDirs()) {
      let names: string[]
      try { names = readdirSync(dir) } catch { continue }
      for (const name of names) {
        if (!/^[\da-f-]{36}\.json$/.test(name)) continue
        const file = join(dir, name)
        try {
          const record = JSON.parse(readFileSync(file, 'utf8')) as RejectUndoRecord
          if (record.id + '.json' !== name || typeof record.workspace !== 'string' || typeof record.path !== 'string') continue
          if (typeof record.after !== 'string' || typeof record.rejected !== 'string' || typeof record.createdAt !== 'number') continue
          found.push({ record, file })
        } catch { continue }
      }
    }
    found.sort((a, b) => b.record.createdAt - a.record.createdAt)
    return found
  }

  /** 按 id 查找记录（拒绝非法 id，避免路径穿越）。 */
  find(id: string): FoundRecord | null {
    if (!/^[\da-f-]{36}$/.test(id)) return null
    for (const dir of this.workspaceDirs()) {
      const file = join(dir, id + '.json')
      if (!existsSync(file)) continue
      try {
        const record = JSON.parse(readFileSync(file, 'utf8')) as RejectUndoRecord
        if (record.id !== id || typeof record.workspace !== 'string' || typeof record.path !== 'string') return null
        if (typeof record.after !== 'string' || typeof record.rejected !== 'string') return null
        return { record, file }
      } catch { return null }
    }
    return null
  }

  /** 记录总数超过上限时按最旧淘汰（不发 prune，供内部使用）。 */
  private enforceCap(): void {
    const all = this.all()
    for (const item of all.slice(MAX_REJECT_UNDOS)) { try { rmSync(item.file, { force: true }) } catch { /* 清理失败无害 */ } }
  }

  /**
   * 按保留天数清理过期记录（与 `pruneRepo` 同一口径：`retentionDays <= 0` 视为全部过期），
   * 并把总数压到 `MAX_REJECT_UNDOS` 以内。
   *
   * @returns 被删掉的记录条数。
   */
  prune(retentionDays: number, now: number = Date.now()): number {
    const days = Number.isFinite(retentionDays) ? Math.max(0, retentionDays) : 0
    const cutoff = now - days * 86400 * 1000
    let removed = 0
    const kept: FoundRecord[] = []
    for (const item of this.all()) {
      if (days <= 0 || item.record.createdAt <= cutoff) {
        try { rmSync(item.file, { force: true }); removed += 1 } catch { /* 清理失败无害 */ }
      } else {
        kept.push(item)
      }
    }
    // kept 已按 createdAt 倒序 ⇒ 超过上限的尾部淘汰。
    for (const item of kept.slice(MAX_REJECT_UNDOS)) {
      try { rmSync(item.file, { force: true }); removed += 1 } catch { /* 清理失败无害 */ }
    }
    return removed
  }

  /** 消费记录（撤销成功 / 记录作废后删文件）。 */
  remove(id: string): void {
    if (!/^[\da-f-]{36}$/.test(id)) return
    for (const dir of this.workspaceDirs()) {
      const file = join(dir, id + '.json')
      if (existsSync(file)) { try { rmSync(file, { force: true }) } catch { /* 清理失败无害 */ } }
    }
  }

  /**
   * 撤销一次拒绝：把记录里的 `after` 内容写回工作区文件。
   *
   * 冲突保护：只当当前磁盘内容**仍等于拒绝后写入的内容**（`rejected`）才写回；
   * 拒绝后用户又改过文件 ⇒ 如实报冲突，不覆盖。
   */
  undo(record: RejectUndoRecord): RejectUndoResult {
    try {
      const file = this.target(record.workspace, record.path)
      const current = this.image(file)
      if (current.content !== record.rejected) {
        return { ok: false, message: '文件在拒绝后已修改，存在冲突，未覆盖当前内容' }
      }
      this.write(file, { content: record.after, mode: record.mode })
      return { ok: true, content: Buffer.from(record.after, 'base64').toString('utf8') }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }

  /** 列出记录摘要（诊断 / 测试用；可选按工作区过滤）。 */
  list(workspace?: string): RejectUndoSummary[] {
    const items = this.all()
    return items
      .filter(item => workspace === undefined || item.record.workspace === workspace)
      .map(item => ({
        id: item.record.id,
        workspace: item.record.workspace,
        path: item.record.path,
        hunks: [...item.record.hunks],
        createdAt: item.record.createdAt,
      }))
  }
}
