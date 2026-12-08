/**
 * 「联网搜索面板只显示支持的服务」的**结构判据**（AST 级，非文本扫描）。
 *
 * ## 为什么是 AST 而不是源码文本守卫
 *
 * 用户口径是「下方 DeepSeek 配置整块移除，只显示支持的服务」。文本守卫有两个方向的
 * 都会骗人：
 *   - **误报**：注释里的「DeepSeek 配置」「API Key」「接口地址」仍会命中（本文件头就
 *     故意保留了这些字样，因为它们解释的是「为什么没有」）；
 *   - **漏报**：文案换个说法（「端点」「Endpoint」「Key」）文本守卫就看不见了。
 *
 * 所以这里用**已经在依赖里的 TypeScript 编译器 API** 解析两个 client 源文件，直接断言
 * 结构事实：
 *   ① 面板渲染树里没有任何 `<Group title="DeepSeek 配置">`（连同 API Key / 接口地址 /
 *     单次搜索次数 / namespace 不可达提示这些 Row），也没有「去哪改 / 去哪配」指引块；
 *   ② 供应商面**原样保留**：「搜索供应商」组、每个子 provider 的「启用」按钮、
 *     「刷新列表」按钮、当前生效项；
 *   ③ client 半**不再**寻址被删控件的数据源：`configForms` / `remote.credentials` /
 *     `credentials/reference-updated` / `webSearchCredentialRef` 一律不出现
 *     （留着就是「订阅/写设置但不渲染」的死逻辑）。
 *
 * ## 为什么不用真实渲染（renderToStaticMarkup）
 *
 * 本包 `package.json` 的 devDependencies 里没有 `react` / `react-dom`（它们是
 * `@corum/corum-ui-base` 的 devDep，本包解析不到），加依赖会改动 package.json ——
 * 本次改动的范围之外。AST 判据覆盖的是同一批结构事实，且不需要新增任何依赖。
 *
 * @module @corum/corum-web-search/tests/settings-panel-shape
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

/** 被测源文件的**绝对路径**（一律 `fileURLToPath`，不依赖 cwd / `__dirname`）。 */
const SECTION = fileURLToPath(new URL('../src/client/WebSearchSection.tsx', import.meta.url))
const CLIENT_ENTRY = fileURLToPath(new URL('../src/client/index.tsx', import.meta.url))

/** 解析一个源文件（只解析，不做类型检查：判据是结构，不是类型）。 */
function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.ES2024,
    /* setParentNodes */ true,
    ts.ScriptKind.TSX,
  )
}

/** 去掉注释后，源码里**实际存在**的渲染文案（文本守卫会误报的地方正是注释）。 */
function stringLiterals(source: ts.SourceFile): string[] {
  const out: string[] = []
  const walk = (node: ts.Node): void => {
    // `JsxText` 是 `<button>刷新列表</button>` 这种**真正渲染出来**的字样；
    // 只收 StringLiteral 会漏掉它，判据就会假绿。
    if (ts.isStringLiteralLike(node)) out.push(node.text)
    else if (ts.isJsxText(node)) out.push(node.text)
    // 注释节点（`//…` / `/*…*/`）不进入遍历 ⇒ 注释里的字样不会被算作渲染文案。
    ts.forEachChild(node, walk)
  }
  walk(source)
  return out
}

/** 源码里出现的标识符 / 属性名 / 导入说明符（与字符串字面量分开放，便于分别断言）。 */
function codeTokens(source: ts.SourceFile): Set<string> {
  const out = new Set<string>()
  const walk = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) out.add(node.text)
    else if (ts.isStringLiteralLike(node)) out.add(node.text)
    ts.forEachChild(node, walk)
  }
  walk(source)
  return out
}

/** 收集 JSX 里所有 `<Tag …>` 的标签名（用于断言「某类控件还在/不在」）。 */
function jsxTagNames(source: ts.SourceFile): Set<string> {
  const out = new Set<string>()
  const walk = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      out.add(node.tagName.getText(source))
    }
    ts.forEachChild(node, walk)
  }
  walk(source)
  return out
}

describe('联网搜索面板：只显示支持的服务', () => {
  const section = parse(SECTION)
  const rendered = stringLiterals(section)

  it('面板里没有 DeepSeek 配置组，也没有任何凭据/端点/配额控件文案', () => {
    for (const removed of [
      'DeepSeek 配置',
      'API Key',
      '接口地址（Endpoint）',
      '单次请求最多搜索次数',
      '保存 Key',
      '恢复默认',
      '去哪改 / 去哪配',
    ]) {
      expect(rendered).not.toContain(removed)
    }
  })

  it('面板里没有把已删控件做成输入框 / password 字段', () => {
    expect(jsxTagNames(section).has('input')).toBe(false)
    // 判据取字面量而非注释：源码注释里解释「为什么没有」，不算渲染面。
    expect(rendered.some(t => t === 'password')).toBe(false)
  })

  it('namespace 不可达提示不再渲染', () => {
    expect(rendered.join('\n')).not.toContain('web-search-deepseek')
  })

  it('页头说明就是那一句「选择用于联网检索的服务。」', () => {
    expect(rendered).toContain('选择用于联网检索的服务。')
  })
})

describe('联网搜索面板：供应商面原样保留', () => {
  const section = parse(SECTION)
  const rendered = stringLiterals(section)

  it('「搜索供应商」组与当前生效项仍在', () => {
    expect(rendered).toContain('搜索供应商')
    expect(rendered).toContain('当前生效')
  })

  it('每个非激活供应商的「启用」按钮与「刷新列表」按钮仍在', () => {
    expect(rendered).toContain('启用')
    expect(rendered).toContain('刷新列表')
    expect(jsxTagNames(section).has('button')).toBe(true)
  })

  it('切换仍然只经 host RPC（describe / setActive），不碰官方 namespace', () => {
    expect(codeTokens(section).has('setActive')).toBe(true)
    expect(codeTokens(section).has('describe')).toBe(true)
  })
})

describe('client 半：不再为已删控件订阅任何数据源', () => {
  const entry = parse(CLIENT_ENTRY)
  const tokens = codeTokens(entry)

  it('不再寻址 settings 面与凭据域', () => {
    for (const dead of [
      'configForms',
      'remote.credentials',
      'credentials/reference-updated',
      'webSearchCredentialRef',
      'WEB_SEARCH_NS',
      'getSnapshot',
      'unset',
    ]) {
      expect(tokens.has(dead)).toBe(false)
    }
  })

  it('注入面只剩 slots + connection', () => {
    const inject = entry.statements.find(
      (s): s is ts.VariableStatement =>
        ts.isVariableStatement(s)
        && s.declarationList.declarations.some(d => (d.name as ts.Identifier).text === 'inject'),
    )
    expect(inject).toBeDefined()
    const decl = inject!.declarationList.declarations.find(
      d => (d.name as ts.Identifier).text === 'inject',
    )!
    expect(decl.initializer?.getText(entry)).toBe("['slots', 'connection']")
  })
})
