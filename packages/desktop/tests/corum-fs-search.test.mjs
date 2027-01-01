import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, symlink, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep, relative } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import { CorumFsService } from '../lib/types/host/corum-fs.js'
import { searchProjectFiles, disposeProjectSearchWorker } from '../lib/types/host/corum-search.js'

/**
 * 三平台夹具纪律：一律 `realpath` + `path.join` + `relative()`，不硬编码 `/` 拼接磁盘路径。
 * macOS `os.tmpdir()` 是 `/var/...`（realpath 后 `/private/var/...`），不归一会让 root 校验误判。
 */
async function fixture(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'corum-fs-search-')))
  t.after(async () => {
    assert.ok(relative(await realpath(tmpdir()), base).length > 0)
    await rm(base, { recursive: true, force: true })
  })
  const root = join(base, 'workspace')
  await mkdir(join(root, 'src', 'components'), { recursive: true })
  await mkdir(join(root, 'src', 'services'), { recursive: true })

  await writeFile(join(root, 'src', 'components', 'sidebar.tsx'), [
    "import { createService, type Service } from './service'",
    "export const a = createService('sidebar')",
    "export const CreateService = createService('top')",
    "const precreateService = 'precreateService'",
    '',
  ].join('\n'))
  await writeFile(join(root, 'src', 'services', 'service.ts'), [
    'export function createService() {}',
    'const b = createService()',
    '',
  ].join('\n'))
  await writeFile(join(root, 'README.md'), 'createService in docs\nCreateService uppercase\n')

  // 忽略目录与二进制夹具
  for (const dir of ['node_modules/pkg', '.git', 'dist', 'build', 'lib', '.hidden']) {
    await mkdir(join(root, dir), { recursive: true })
    await writeFile(join(root, dir, 'secret.ts'), 'createService should never match here\n')
  }
  await writeFile(join(root, 'logo.png'), Buffer.from('createService fake png text'))
  await writeFile(join(root, 'src', 'blob.ts'), Buffer.concat([Buffer.from('createService before\0'), Buffer.from('createService after')]))

  // 指向工作区外目录的 symlink：搜索不得跟随越界
  const outside = join(base, 'outside-dir')
  await mkdir(outside)
  await writeFile(join(outside, 'leak.ts'), 'createService outside secret\n')
  await symlink(outside, join(root, 'linked-out'), process.platform === 'win32' ? 'junction' : 'dir')

  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose() })
  const fs = new CorumFsService(ctx)
  await fs.setRoot(root)
  return { base, root, fs }
}

test('corumFs/search 注册为 Typert Remote，且既有 read/list/write 端点与行为不变', async t => {
  const { root, fs } = await fixture(t)
  const names = remoteMethods(fs).map(m => m.exportName ?? m.method)
  assert.ok(names.includes('search'), `remoteMethods 必须含 search，实际：${names.join(',')}`)
  const listed = await fs.list('/')
  assert.ok(listed.entries.some(e => e.name === 'src' && e.type === 'dir'))
  assert.ok(!listed.entries.some(e => e.name === 'node_modules'))
  assert.equal((await fs.read('/README.md')).content.includes('createService'), true)
  await fs.write('/new.txt', 'hello')
  assert.equal((await fs.read('/new.txt')).content, 'hello')
  assert.equal(fs.currentRoot(), root)
})

test('四种匹配组合：普通文本（默认大小写不敏感）/ 整词 / 区分大小写 / 正则，行号列号与 matchStart/matchEnd 精确', async t => {
  const { fs } = await fixture(t)

  // 1) 普通文本 + 默认整词关闭 + 默认大小写不敏感：README 中 createService(1) + CreateService(1) 都命中
  const plain = await fs.search('createService', { matchCase: false, wholeWord: false, regex: false })
  const readme = plain.files.find(f => f.path === '/README.md')
  assert.ok(readme, '普通模式应命中 README.md')
  assert.equal(readme.matches.length, 2)
  assert.deepEqual(readme.matches.map(m => m.line), [1, 2])
  for (const m of readme.matches) {
    assert.equal(m.text.slice(m.matchStart, m.matchEnd).toLowerCase(), 'createservice')
    assert.equal(m.column, m.matchStart + 1)
  }

  // 2) 区分大小写 + 整词（稿面默认整词开）：`CreateService` 内的 `createService` 前贴字母不算整词、`precreateService` 不算整词；
  //    L3 后半段 `= createService('top')` 是独立整词所以仍命中。
  const caseWord = await fs.search('createService', { matchCase: true, wholeWord: true })
  const totalCaseWord = caseWord.totalMatches
  const sidebar = caseWord.files.find(f => f.path === '/src/components/sidebar.tsx')
  assert.ok(sidebar)
  assert.equal(sidebar.matches.length, 3) // L1 import + L2 + L3 第二个 createService（L4 precreateService 非整词排除）
  assert.deepEqual(sidebar.matches.map(m => m.line), [1, 2, 3])
  assert.ok(caseWord.files.every(g => !g.path.includes('\\')), '结果 path 统一正斜杠相对根')

  // 3) 整词开但大小写不敏感：L3 第一个 `CreateService` 也是整词（多 1 处）+ README L2 `CreateService`（多 1 处）
  const wordNoCase = await fs.search('createService', { matchCase: false, wholeWord: true })
  assert.equal(wordNoCase.totalMatches, totalCaseWord + 2)

  // 4) 正则：`createService\('sidebar'\)` 精确匹配调用串
  const regexRes = await fs.search("createService\\('sidebar'\\)", { regex: true, matchCase: true, wholeWord: false })
  assert.equal(regexRes.fileCount, 1)
  assert.equal(regexRes.totalMatches, 1)
  assert.equal(regexRes.files[0].path, '/src/components/sidebar.tsx')
  assert.equal(regexRes.files[0].matches[0].line, 2)
  assert.equal(regexRes.files[0].matches[0].text.slice(regexRes.files[0].matches[0].matchStart, regexRes.files[0].matches[0].matchEnd), "createService('sidebar')")

  // 5) scope 缺省等价于 'project'
  const scoped = await fs.search('createService', { scope: 'project', matchCase: true, wholeWord: true })
  assert.equal(scoped.totalMatches, caseWord.totalMatches)
})

test('按文件分组、组内行序与真实计数（totalMatches = 各组 matches 之和，fileCount = files.length）', async t => {
  const { fs } = await fixture(t)
  const res = await fs.search('createService', { matchCase: true, wholeWord: true })
  const sum = res.files.reduce((acc, f) => acc + f.matches.length, 0)
  assert.equal(res.totalMatches, sum)
  assert.equal(res.fileCount, res.files.length)
  assert.ok(res.files.length >= 2)
  for (const g of res.files) {
    const lines = g.matches.map(m => m.line)
    assert.deepEqual(lines, [...lines].sort((a, b) => a - b), '同文件命中按行号升序')
    assert.ok(g.path.startsWith('/'))
  }
  assert.equal(res.truncated, false)
  assert.equal(typeof res.scannedFiles, 'number')
})

test('上限保护：单文件命中上限 / 总命中上限 / 扫描文件数上限 / 单文件大小上限均生效并返回 truncated 标记', async t => {
  const { root } = await fixture(t)
  // 单文件命中上限
  await writeFile(join(root, 'many.txt'), Array.from({ length: 50 }, () => 'foo foo foo').join('\n'))
  const perFile = await searchProjectFiles(root, 'foo', { wholeWord: true }, { maxMatchesPerFile: 7, maxTotalMatches: 10000 })
  const many = perFile.files.find(f => f.path === '/many.txt')
  assert.ok(many)
  assert.equal(many.matches.length, 7)
  assert.equal(many.truncated, true)
  assert.equal(perFile.truncated, true)

  // 恰好满上限但无更多命中时，不误标 truncated
  await writeFile(join(root, 'exact.txt'), 'foo\nfoo\n')
  const exact = await searchProjectFiles(root, 'foo', { wholeWord: true }, { maxMatchesPerFile: 2 })
  const exactGroup = exact.files.find(f => f.path === '/exact.txt')
  assert.equal(exactGroup.matches.length, 2)
  assert.equal(exactGroup.truncated, undefined)

  // 总命中上限
  const totalCap = await searchProjectFiles(root, 'foo', { wholeWord: true }, { maxTotalMatches: 5, maxMatchesPerFile: 100 })
  assert.equal(totalCap.totalMatches, 5)
  assert.equal(totalCap.truncated, true)

  // 扫描文件数上限
  const scanCap = await searchProjectFiles(root, 'foo', { wholeWord: true }, { maxScanFiles: 3 })
  assert.ok(scanCap.scannedFiles <= 3, `scannedFiles 不应超过 maxScanFiles，实际 ${scanCap.scannedFiles}`)
  assert.equal(scanCap.truncated, true)

  // 单文件大小上限（超过即跳过并标 truncated，不整串读入）
  await writeFile(join(root, 'big.txt'), 'x'.repeat(4096) + ' needle_in_hay')
  const sizeCap = await searchProjectFiles(root, 'needle_in_hay', {}, { maxFileBytes: 1024 })
  assert.ok(!sizeCap.files.some(f => f.path === '/big.txt'))
  assert.equal(sizeCap.truncated, true)

  // 墙钟时间预算极小时安全返回（不卡死）
  const timeCap = await searchProjectFiles(root, 'x', {}, { timeBudgetMs: -1 })
  assert.equal(timeCap.truncated, true)
})

test('忽略规则生效：node_modules / .git / dist / build / lib / 点开头目录 / 二进制文件 / 越界 symlink 均不搜', async t => {
  const { fs } = await fixture(t)
  const res = await fs.search('should never match here', { matchCase: true })
  assert.equal(res.totalMatches, 0)

  // createService 命中集合绝不包含忽略目录与二进制文件
  const all = await fs.search('createService', { matchCase: true })
  const paths = all.files.map(f => f.path)
  for (const p of paths) {
    assert.ok(!p.startsWith('/node_modules/'), p)
    assert.ok(!p.startsWith('/.git/'), p)
    assert.ok(!p.startsWith('/dist/'), p)
    assert.ok(!p.startsWith('/build/'), p)
    assert.ok(!p.startsWith('/lib/'), p)
    assert.ok(!p.startsWith('/.hidden/'), p)
    assert.ok(!p.endsWith('.png'), p)
    assert.ok(!p.endsWith('blob.ts'), `含 NUL 的二进制文件不应被搜：${p}`)
    assert.ok(!p.startsWith('/linked-out'), `不得跟随越界 symlink：${p}`)
  }
  const posix = paths.join('|')
  assert.ok(!posix.includes('\\'), '跨平台返回路径统一 `/` 分隔符')
})

test('错误处理：空 query / 非法正则 / 高风险嵌套量词 / ReDoS 超时 / 不存在根目录均抛明确错误，不静默空结果', async t => {
  const { root, fs } = await fixture(t)
  await assert.rejects(fs.search(''), /must not be empty/)
  await assert.rejects(fs.search('[unclosed', { regex: true }), /正则|Regular expression|Unterminated/i)
  await assert.rejects(fs.search('(a+)+', { regex: true }), /嵌套量词/)

  // ReDoS 实测：`/(a|aa)+$/` 绕开静态嵌套量词预检，在 50 个 a + '!' 上灾难性回溯，Worker 必须在超时内硬终止并报错
  await writeFile(join(root, 'evil.txt'), `${'a'.repeat(50)}!\n`)
  const t0 = Date.now()
  await assert.rejects(
    searchProjectFiles(root, '(a|aa)+$', { regex: true, matchCase: true }, { regexTimeoutMs: 300 }),
    /超时|ReDoS/,
  )
  assert.ok(Date.now() - t0 < 10_000, 'ReDoS 超时保护必须在有限时间内返回')

  // 不存在的项目根目录
  await assert.rejects(searchProjectFiles(join(root, 'no-such-dir-xyz'), 'foo'), /does not exist/)
  // scope 非 project 显式拒绝
  await assert.rejects(fs.search('foo', { scope: 'other' }), /unsupported search scope/)
})

test('search 根跟随 setRoot 切换；跨平台 path 模块校验（relative 与 sep 计算相对路径）', async t => {
  const { root, fs } = await fixture(t)
  const rootRel = relative(root, root)
  assert.equal(rootRel, '')
  assert.equal(typeof sep, 'string')
  assert.equal(sep.length, 1)

  const root2 = join(root, 'src', 'services')
  await fs.setRoot(root2)
  const res = await fs.search('createService', { matchCase: true, wholeWord: true })
  assert.deepEqual(res.files.map(f => f.path), ['/service.ts'])
  await assert.rejects(fs.setRoot(join(root, 'not-exist-dir')), /does not exist/)

  await disposeProjectSearchWorker()
})
