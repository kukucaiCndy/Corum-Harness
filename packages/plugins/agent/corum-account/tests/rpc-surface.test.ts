/**
 * wire 面的**源码形状守卫**（DT‑1①②④ 的可执行判据）。
 *
 * 为什么读源码而不是实例化：`@Remote` 的形参约束是**网关实现**用
 * `Function.prototype.toString` 解析出来的（解构/默认值/rest ⇒ `gateway/signature-invalid`），
 * 而实例化 `TypertRemoteService` 需要整个 host 装配。这里把「签名必须是最朴素的标识符形参」
 * 这条约束对**源码文本**断言一遍，运行代价为零，且回归时立刻红。
 *
 * 覆盖：
 * ① DT‑1 的八个 `@Remote('…')` 一个不少 + 新增名**只允许** DT‑6 的五个 + DT‑8 的一个 + DT‑9 的四个（合计 18）；
 * ② 每个被装饰的方法**零形参或单标识符形参**；
 * ③ `src/**` 里 `window.` / `document.` / `localStorage` 命中数为 **0**（DT‑1④ grep 判据）；
 * ④ 只有 transport 层依赖 `dsh-typert-protocol`（纯逻辑层保持可单测）；
 * ⑤ 插件入口三件套（`name` / `inject` / `apply`）都在，且 apply 幂等。
 *
 * @module tests/rpc-surface.test
 */

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

const SRC_DIR = new URL('../src/', import.meta.url).pathname

/** 读 src 下全部 `.ts`（含子目录）。 */
function sourceFiles(): { name: string; text: string }[] {
  return readdirSync(SRC_DIR, { withFileTypes: true, recursive: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.ts'))
    .map(entry => {
      const path = join(entry.parentPath ?? SRC_DIR, entry.name)
      return { name: path.slice(SRC_DIR.length), text: readFileSync(path, 'utf8') }
    })
}

const SERVICE_SOURCE = readFileSync(join(SRC_DIR, 'account-service.ts'), 'utf8')

/** DT‑1 点名的八个方法（顺序即规格顺序）。一个一个都不能少。 */
const DT1_METHODS = [
  'authStart',
  'authPoll',
  'authStatus',
  'signOut',
  'refresh',
  'getProfile',
  'updateProfile',
  'changePassword',
] as const

/**
 * DT‑6 追加的**白名单**（解锁设置面的登录 / 会话 / 注销 / 我的发布）。
 *
 * 守卫从「恰好八个」放宽成「八个俱在 + 新增只许这五个」，是为了既拦住**删方法**
 * （回归）又拦住**顺手加面**（RPC 面是冻结契约，加一个方法必须改这份白名单）。
 */
const DT6_METHODS = [
  'login',
  'listSessions',
  'deleteAccount',
  'cancelDeletion',
  'listMyPlugins',
] as const

/**
 * DT‑8 追加的白名单（Step 7）。
 *
 * `marketCategories`：云端 M‑f `GET /market/categories` 的 host 转发面 —— 分类 chips 的
 * 唯一数据源。为什么必须经 host：后端 `app.ts` 没有注册任何 CORS 头，而渲染层拿不到
 * token、也不该直连云端，所以「公开端点」四个字在这里不改变通路结论。
 *
 * 与 DT‑6 同一纪律：**加一个方法必须改这份白名单**（RPC 面是冻结契约）。
 */
const DT8_METHODS = ['marketCategories'] as const

/**
 * DT‑9 追加的白名单（Step 7）：评分评论的 host 转发面（api.md §5.6 R‑a ~ R‑d）。
 *
 * 四个方法都必须是 host 侧转发而不是渲染层直连云端：后端 `app.ts` 没有注册任何 CORS 头，
 * 且 R‑b/R‑c/R‑d 需要 Bearer（token 只在 host 的密文 ref 里）⇒ 「公开端点」也不改变通路结论。
 *
 * 与 DT‑6/DT‑8 同一纪律：**加一个方法必须改这份白名单**。
 */
const DT9_METHODS = ['listReviews', 'submitReview', 'editReview', 'deleteReview'] as const

/** 当前允许出现的全部名字（8 + 5 + 1 + 4 = 18）。 */
const EXPECTED_METHODS = [...DT1_METHODS, ...DT6_METHODS, ...DT8_METHODS, ...DT9_METHODS] as const

test('DT-1 的八个 @Remote 一个不少，新增只允许白名单里的（DT-6 五个 + DT-8 一个 + DT-9 四个，合计 18）', () => {
  const matches = [...SERVICE_SOURCE.matchAll(/@Remote\('([^']+)'\)/g)].map(match => match[1])
  for (const name of DT1_METHODS) {
    assert.ok(matches.includes(name), `DT-1 的 ${name} 不能消失`)
  }
  for (const name of matches) {
    assert.ok(
      EXPECTED_METHODS.includes(name as (typeof EXPECTED_METHODS)[number]),
      `${name} 不在白名单里（新增 RPC 方法必须同步这份名单与 DT-1/DT-6/DT-8 规格）`,
    )
  }
  assert.deepEqual([...matches].sort(), [...EXPECTED_METHODS].sort(), '名字集合必须与白名单逐字相同')
  assert.equal(matches.length, EXPECTED_METHODS.length, '每个方法只允许出现一个 @Remote')
})

test('每个 @Remote 方法都是零形参或单标识符形参（网关用 Function.toString 解析）', () => {
  const methods = [...SERVICE_SOURCE.matchAll(/@Remote\('([^']+)'\)\s*\n\s*async ([A-Za-z_$][\w$]*)\(([^)]*)\)/g)]
  assert.equal(methods.length, EXPECTED_METHODS.length, '每个 @Remote 都必须紧跟一个 async 方法声明')
  for (const [, remoteName, methodName, params] of methods) {
    const trimmed = (params ?? '').trim()
    if (trimmed === '') continue
    // 一个形参、无逗号（= 单对象形参），且**名**是普通标识符。
    // TS 的类型标注（`: AuthStartRequest`）在产物里会被擦掉，不属于网关可见的签名；
    // 而解构 `{ a }` / 默认值 `= {}` / rest `...args` 会被网关判 signature-invalid。
    assert.ok(!trimmed.includes(','), `${methodName} 只允许一个形参：${trimmed}`)
    assert.ok(!/[{[\]}=]|\.\.\./.test(trimmed), `${methodName}(${trimmed}) 不能解构/默认值/rest`)
    const name = trimmed.split(':')[0]?.trim() ?? ''
    assert.match(name, /^[A-Za-z_$][\w$]*$/, `${methodName} 的形参名必须是普通标识符（实际 ${name}）`)
  }
})

test('@Remote 名字与实现方法名一致（不出现「导出名 ≠ 方法名」的隐性改名）', () => {
  for (const [, remoteName, methodName] of SERVICE_SOURCE.matchAll(/@Remote\('([^']+)'\)\s*\n\s*async ([A-Za-z_$][\w$]*)\(/g)) {
    assert.equal(methodName, remoteName)
  }
})

test('src 里零 window./document./localStorage（DT-1④ 的 grep 判据）', () => {
  const hits: string[] = []
  for (const file of sourceFiles()) {
    for (const pattern of ['window.', 'document.', 'localStorage', 'sessionStorage']) {
      if (file.text.includes(pattern)) hits.push(`${file.name}: ${pattern}`)
    }
  }
  assert.deepEqual(hits, [], 'host 半不允许任何渲染层全局')
})

test('只有 transport 层依赖 dsh-typert-protocol（逻辑层保持可单测）', () => {
  const dependents = sourceFiles()
    .filter(file => file.text.includes("from '@deepseek-ai/dsh-typert-protocol'"))
    .map(file => file.name)
  assert.deepEqual(dependents, ['account-service.ts'])
})

test('逻辑层零 @deepseek-ai 运行时依赖（只允许 type-only import）', () => {
  const offenders: string[] = []
  for (const file of sourceFiles()) {
    if (file.name === 'account-service.ts' || file.name === 'index.ts') continue
    for (const line of file.text.split('\n')) {
      if (!line.includes("from '@deepseek-ai/")) continue
      if (line.trimStart().startsWith('import type')) continue
      offenders.push(`${file.name}: ${line.trim()}`)
    }
  }
  assert.deepEqual(offenders, [])
})

test('插件入口三件套齐备，apply 幂等（先查后建）', () => {
  const index = readFileSync(join(SRC_DIR, 'index.ts'), 'utf8')
  assert.match(index, /export const name = 'corum-account'/)
  assert.match(index, /export const inject: string\[\] = \[\]/)
  assert.match(index, /export function apply\(ctx: Context\): void/)
  assert.match(index, /ctx\.get\(ACCOUNT_SERVICE\) === undefined/)
})

test('服务名是 corumAccount（RPC 命名空间 corumAccount/<method>，避开官方 account 争用）', () => {
  assert.match(SERVICE_SOURCE, /export const ACCOUNT_SERVICE = 'corumAccount'/)
  assert.match(SERVICE_SOURCE, /super\(ctx, ACCOUNT_SERVICE\)/)
})