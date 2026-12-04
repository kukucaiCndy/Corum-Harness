import { describe, it } from 'node:test'
import { strictEqual, ok } from 'node:assert'
import { createHash } from 'node:crypto'
import { writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

/**
 * rehearse-v4-migration.mjs 的 fixture 测试。
 *
 * 测试统计逻辑（版本分布计数）和源 hash 确定性。
 * 不依赖完整闭包——只测纯函数逻辑。
 */

// ⚠️ **必须 import 真实现，不要复制**（2026-11-29 修）
//
// 这里原先写着「脚本是 ESM 且有副作用（await main），不能直接 import ⇒ 复制等价实现
// （与脚本保持同步）」——**"保持同步"靠人记，于是已经漂移了**：真实现对
// `session.jsonl(.zstd)` 返回 **0**（v0 分支），副本漏了这条只返回 undefined，
// 而本文件还**断言 undefined** ⇒ 测试里有一条与生产行为相矛盾的断言
// （照它去"修"脚本会把 v0 判定弄坏）。
//
// 现在脚本加了 is-main 判断（只在直接执行时跑 main）⇒ 可以安全 import。
import { parseSessionVersion } from '../../../scripts/rehearse-v4-migration.mjs'

/** 清单 hash 的**概念**验证用（脚本里对文件清单做 sha256，`createHash` 同一套）——
 * 这一条测的是「排序后 hash 才稳定」这个性质，属于算法性质而非脚本实现细节，故保留本地实现。 */
function sha256String(text) {
  return createHash('sha256').update(text).digest('hex')
}

describe('parseSessionVersion', () => {
  it('解析 v2 文件名', () => {
    strictEqual(parseSessionVersion('session.v2.jsonl.zstd'), 2)
  })

  it('解析 v3 文件名', () => {
    strictEqual(parseSessionVersion('session.v3.jsonl.zstd'), 3)
  })

  it('解析 v4 文件名', () => {
    strictEqual(parseSessionVersion('session.v4.jsonl.zstd'), 4)
  })

  it('解析无压缩文件名', () => {
    strictEqual(parseSessionVersion('session.v2.jsonl'), 2)
  })

  it('无版本号 session 文件 = **v0**（不是 undefined）', () => {
    // 真实现有这条分支：`session.jsonl(.zstd)` ⇒ 0（脚本 :214）。副本当年漏了它，
    // 于是本文件断言了 undefined —— 一条与生产行为相矛盾的断言。
    strictEqual(parseSessionVersion('session.jsonl.zstd'), 0)
    strictEqual(parseSessionVersion('session.jsonl'), 0)
  })

  it('非 session 文件返回 undefined', () => {
    strictEqual(parseSessionVersion('session.lock'), undefined)
    strictEqual(parseSessionVersion('random.txt'), undefined)
  })
})

describe('版本统计', () => {
  it('从文件名列表统计版本分布', () => {
    const filenames = [
      'session.v2.jsonl.zstd',
      'session.v2.jsonl.zstd',
      'session.v3.jsonl.zstd',
      'session.v3.jsonl.zstd',
      'session.v3.jsonl.zstd',
      'session.v4.jsonl.zstd',
      'session.jsonl.zstd', // v0, no version
      'session.lock', // not a session file
    ]
    const versionFromFilename = {}
    for (const f of filenames) {
      const v = parseSessionVersion(f)
      if (v !== undefined) {
        versionFromFilename[v] = (versionFromFilename[v] ?? 0) + 1
      }
    }
    strictEqual(versionFromFilename[2], 2)
    strictEqual(versionFromFilename[3], 3)
    strictEqual(versionFromFilename[4], 1)
    // v0 **会**被计入：脚本的统计口径是 `if (v !== undefined)`（:339），而 0 !== undefined。
    // 副本时代这里断言的是 undefined（「v0 not counted」）——与脚本实际行为相反。
    strictEqual(versionFromFilename[0], 1)
  })
})

describe('源 hash 确定性', () => {
  it('相同内容产生相同 hash', () => {
    const files = [
      { relPath: 'proj1/sess1/session.v2.jsonl.zstd', sha256: 'aaa', size: 100 },
      { relPath: 'proj1/sess2/session.v3.jsonl.zstd', sha256: 'bbb', size: 200 },
    ]
    const combined = createHash('sha256')
    for (const f of files) {
      combined.update(`${f.relPath}\0${f.sha256}\0${f.size}\n`)
    }
    const hash1 = combined.digest('hex')

    // 重新计算，顺序相同
    const combined2 = createHash('sha256')
    for (const f of files) {
      combined2.update(`${f.relPath}\0${f.sha256}\0${f.size}\n`)
    }
    const hash2 = combined2.digest('hex')
    strictEqual(hash1, hash2)
  })

  it('不同顺序产生不同 hash（验证排序必要性）', () => {
    const filesA = [
      { relPath: 'a', sha256: 'aaa', size: 100 },
      { relPath: 'b', sha256: 'bbb', size: 200 },
    ]
    const filesB = [
      { relPath: 'b', sha256: 'bbb', size: 200 },
      { relPath: 'a', sha256: 'aaa', size: 100 },
    ]
    const hashA = createHash('sha256')
    for (const f of filesA) hashA.update(`${f.relPath}\0${f.sha256}\0${f.size}\n`)
    const hashB = createHash('sha256')
    for (const f of filesB) hashB.update(`${f.relPath}\0${f.sha256}\0${f.size}\n`)
    ok(hashA.digest('hex') !== hashB.digest('hex'), 'different order should produce different hash')
  })

  it('排序后不同初始顺序产生相同 hash', () => {
    const filesA = [
      { relPath: 'a', sha256: 'aaa', size: 100 },
      { relPath: 'b', sha256: 'bbb', size: 200 },
    ]
    const filesB = [
      { relPath: 'b', sha256: 'bbb', size: 200 },
      { relPath: 'a', sha256: 'aaa', size: 100 },
    ]
    // 排序后比较
    filesA.sort((a, b) => a.relPath < b.relPath ? -1 : 1)
    filesB.sort((a, b) => a.relPath < b.relPath ? -1 : 1)
    const hashA = createHash('sha256')
    for (const f of filesA) hashA.update(`${f.relPath}\0${f.sha256}\0${f.size}\n`)
    const hashB = createHash('sha256')
    for (const f of filesB) hashB.update(`${f.relPath}\0${f.sha256}\0${f.size}\n`)
    strictEqual(hashA.digest('hex'), hashB.digest('hex'))
  })
})

describe('临时目录 fixture', () => {
  it('创建临时 sessions 目录并验证结构', () => {
    const tempDir = join(tmpdir(), `corum-rehearse-fixture-${process.pid}`)
    rmSync(tempDir, { recursive: true, force: true })
    mkdirSync(join(tempDir, 'sessions', 'proj1', 'sess1'), { recursive: true })
    writeFileSync(join(tempDir, 'sessions', 'proj1', 'sess1', 'session.v2.jsonl.zstd'), 'fake-content')
    writeFileSync(join(tempDir, 'sessions', 'proj1', 'sess1', 'session.lock'), 'lock')

    // 验证文件存在
    ok(existsSync(join(tempDir, 'sessions', 'proj1', 'sess1', 'session.v2.jsonl.zstd')))
    ok(existsSync(join(tempDir, 'sessions', 'proj1', 'sess1', 'session.lock')))

    // 验证版本解析
    strictEqual(parseSessionVersion('session.v2.jsonl.zstd'), 2)

    rmSync(tempDir, { recursive: true, force: true })
  })
})
