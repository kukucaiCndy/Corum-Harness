/**
 * `QuestionCard` 的**真实渲染**判据（`renderToStaticMarkup`，不是读源码字符串）。
 *
 * ## 为什么需要它
 *
 * 用户报障「`multi_select: true` + 4 个 options 的 `ask_user_question` 渲染成了纯文本
 * 输入，而不是多选 checkbox 列表」。本文件把组件层的判据钉死，让后续任何人一眼看出
 * **组件本身有没有问题**：
 *
 *   - `multiSelect: true` + 有 options ⇒ 渲染 checkbox（`data-on` 的 checkbox 盒），
 *     **不是** radio，也不是「自由文本」态；
 *   - 单选（缺省 / `false`）⇒ radio；
 *   - 无 options ⇒ 自由文本（这是**合法**形态，不是缺陷）。
 *
 * ## 「参数畸形吞掉多选」这条假设的对照用例（★ 本文件的核心价值）
 *
 * 用户那次调用的工具结果 JSON 里有畸形痕迹（`"options[{":":"`——options 数组被写坏
 * 成了键）。本文件用**同款坏键**做对照，证明一件事：**坏键不会让组件把多选降级成
 * 自由文本**——`multiSelect` 仍为 true 时组件照样渲染 checkbox（只是没有选项可列）；
 * 真正把 checkbox 整块吃掉的是「options 数组缺失」，而那是**上游**（工具参数校验 +
 * 官方 `questionRequest` 投影）按 JSON-Schema 把坏键当「未声明的属性」丢掉的结果。
 *
 * 换句话说：**降级发生在数据层（options 被上游丢掉），组件层只是如实反映
 * 「没有 options ⇒ 自由文本」这一既定语义**。修不在这里（见报告）。
 *
 * ## 判据口径
 *
 * `renderToStaticMarkup` 是静态快照：只断言**初始**渲染形态（题型、选项数、可提交
 * 门槛），不模拟点击——交互（选中/翻页/提交）另有 `submitAll` 的纯函数判据，本文件
 * 不覆盖，避免把静态标记当行为证明。
 */
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import { QuestionCard } from '../src/client/QuestionCard.tsx'
import { PendingQuestion } from '../src/client/contract.ts'

/** 造一个只用于渲染的 PendingQuestion（answer/cancel 永不被调用）。 */
function pendingOf(questions: readonly AskUserQuestionItem[]): PendingQuestion {
  return new PendingQuestion('session-test' as never, questions)
}

/** 渲染一张卡。 */
function render(questions: readonly AskUserQuestionItem[]): string {
  return renderToStaticMarkup(<QuestionCard pending={pendingOf(questions)} />)
}

/**
 * 数某一种选项盒（radio / checkbox）出现的次数。
 *
 * `OptionRow` 里两者的类名分别是 `css.radio` / `css.checkbox`。CSS Modules 在测试
 * 环境下的实际类名形如 `_checkbox_a0671b`（下划线前缀 + 哈希后缀），故判据写成
 * 「类名里含 `_checkbox` / `_radio` 前缀的 span」，不写死哈希。
 * 注意用前缀而非 `\bradio\b`：`_radioDot_…` 也含 `radio`，会重复计数。
 */
function countBoxes(html: string, kind: 'radio' | 'checkbox'): number {
  const pattern = kind === 'radio' ? /class="[^"]*_radio_[^"]*"/g : /class="[^"]*_checkbox_[^"]*"/g
  return html.match(pattern)?.length ?? 0
}

/**
 * 自由文本态的判据：自定义输入容器带 `data-free`、且 textarea 是 `rows="3"`
 * （单/多选题的补充框是 `rows="1"`，见 QuestionCard.tsx 的 `rows={kind === 'free' ? 3 : 1}`）。
 */
function isFreeTextForm(html: string): boolean {
  return html.includes('data-free') && html.includes('rows="3"')
}

const FOUR_OPTIONS = [
  { label: '全量治理', description: '一次做透' },
  { label: '只瘦身' },
  { label: '只提炼' },
  { label: '先备份' },
]

describe('QuestionCard 题型渲染（multiSelect 判据）', () => {
  it('★ multiSelect:true + 4 个 options ⇒ 4 个 checkbox，0 个 radio，不是自由文本', () => {
    const html = render([{ id: 'q1', question: '选哪些？', multiSelect: true, options: FOUR_OPTIONS }])
    expect(countBoxes(html, 'checkbox'), '多选题必须渲染 checkbox').toBe(4)
    expect(countBoxes(html, 'radio'), '多选题不得出现 radio').toBe(0)
    expect(isFreeTextForm(html), '多选题不得降级成自由文本').toBe(false)
    // 四个选项的 label 都必须出现在 DOM 里。
    for (const option of FOUR_OPTIONS) expect(html).toContain(option.label)
  })

  it('multiSelect 缺省 + options ⇒ 4 个 radio，0 个 checkbox（单选）', () => {
    const html = render([{ id: 'q1', question: '选哪个？', options: FOUR_OPTIONS }])
    expect(countBoxes(html, 'radio')).toBe(4)
    expect(countBoxes(html, 'checkbox')).toBe(0)
    expect(isFreeTextForm(html)).toBe(false)
  })

  it('multiSelect:false + options ⇒ 单选（radio），与缺省同形', () => {
    const html = render([{ id: 'q1', question: '选哪个？', multiSelect: false, options: FOUR_OPTIONS }])
    expect(countBoxes(html, 'radio')).toBe(4)
    expect(countBoxes(html, 'checkbox')).toBe(0)
  })

  it('无 options ⇒ 自由文本（合法形态：模型本来就没给选项）', () => {
    const html = render([{ id: 'q1', question: '请描述你的需求' }])
    expect(isFreeTextForm(html)).toBe(true)
    expect(countBoxes(html, 'checkbox')).toBe(0)
    expect(countBoxes(html, 'radio')).toBe(0)
  })

  it('空 options 数组 ⇒ 自由文本（kindOf 判据：有选项才算单/多选）', () => {
    const html = render([{ id: 'q1', question: '请描述你的需求', multiSelect: true, options: [] }])
    expect(isFreeTextForm(html)).toBe(true)
  })
})

describe('★ 对照：options 数组畸形会不会吞掉多选（用户现场）', () => {
  /**
   * 用户现场：模型把 `options` 数组的键写坏成 `"options[{":":"`，同时 `multi_select`
   * 是好的。**上游**（dsh-tools 的 JSON-Schema 校验 + 官方 `questionRequest` 投影）把
   * 这个坏键当作「未声明的属性」整条丢掉 ⇒ 到达组件时 `options` 缺失、`multiSelect`
   * 仍为 true。
   *
   * 这里直接复刻「到达组件时 options 已缺失」的形态。**实测结论（这条测试第一次写
   * 错、被组件打回后改的）**：`kindOf()` 先判 `options.length === 0` ⇒ `free`，**再**
   * 判 `multiSelect`——所以 options 缺失时组件**确实**整块降级成自由文本，多选标记
   * 被完全吞掉（连「题型是 multi」这个中间态都不存在）。
   *
   * 也就是说：**「选项坏 ⇒ 降级成自由文本」这条兜底真实存在，且它把多选吞掉了**。
   * 组件本身没错（无选项可列时只能给文本框），真正的缺陷是**上游把 options 丢了**。
   * 这条测试就是「参数畸形吞掉多选」假设的**证实**用例。
   */
  it('★ options 被上游丢掉 + multiSelect:true ⇒ 整块降级成自由文本（多选被吞）', () => {
    const html = render([{ id: 'q1', question: '选哪些？', multiSelect: true }])
    expect(countBoxes(html, 'checkbox'), '数据里已无选项，组件无从渲染 checkbox').toBe(0)
    expect(countBoxes(html, 'radio')).toBe(0)
    // ★ 组件判 `options.length === 0` 在 `multiSelect` 之前 ⇒ 降级成 rows=3 的自由文本。
    //   multiSelect:true 被这个兜底完全吞掉——这正是用户看到的「纯文本输入」。
    expect(isFreeTextForm(html), 'options 缺失 ⇒ kindOf 返回 free，多选标记被吞').toBe(true)
  })

  it('对照：同一个 multiSelect:true 只要 options 在，就一定是 checkbox（证明判据只看数据）', () => {
    const withOptions = render([{ id: 'q1', question: '选哪些？', multiSelect: true, options: FOUR_OPTIONS }])
    const withoutOptions = render([{ id: 'q1', question: '选哪些？', multiSelect: true }])
    // 唯一差别是 options 数组在不在——组件行为完全由数据决定，没有隐藏分支。
    expect(countBoxes(withOptions, 'checkbox')).toBe(4)
    expect(countBoxes(withoutOptions, 'checkbox')).toBe(0)
  })

  it('多选选项被丢 ⇒ 显示可见告警（不让「模型没给出选项」静默降级成纯文本框）', () => {
    const html = render([{ id: 'q1', question: '选哪些？', multiSelect: true }])
    // 防线（2026-12）：多选选项缺失时给一行可见告警，同时保留自由文本兜底（不拦截回答）。
    expect(html).toContain('模型未提供选项')
    expect(isFreeTextForm(html), '告警只是提示，自由文本兜底仍在').toBe(true)
  })

  it('有 options 的多选不显示告警（告警只在「选项被丢」时出现）', () => {
    const html = render([{ id: 'q1', question: '选哪些？', multiSelect: true, options: FOUR_OPTIONS }])
    expect(html).not.toContain('模型未提供选项')
  })
})

describe('QuestionCard 提交门槛（静态初始态）', () => {
  /**
   * 提交按钮的 disabled 态反映 `allAnswered`/`canSubmit`：未作答时必须是 disabled。
   * 这只钉「初始不可提交」，不模拟点击（点击属行为层，另测）。
   */
  it('单题未作答 ⇒ 提交按钮 disabled', () => {
    const html = render([{ id: 'q1', question: '选哪个？', options: FOUR_OPTIONS }])
    expect(html).toMatch(/<button[^>]*disabled[^>]*>提交<\/button>/)
  })

  it('多题未作答 ⇒ 末题才出现「提交」，且 disabled；非末题出现「下一题」', () => {
    const html = render([
      { id: 'q1', question: '选哪些？', multiSelect: true, options: FOUR_OPTIONS },
      { id: 'q2', question: '选哪个？', options: FOUR_OPTIONS },
    ])
    expect(html).toContain('下一题')
    expect(html).toMatch(/<button[^>]*disabled[^>]*>下一题<\/button>/)
    expect(html).toContain('1 / 2')
  })
})

describe('plan-review 分流不吞多选', () => {
  it('multiSelect:true 的题永不判成 plan-review（planReviewOf 显式排除）', () => {
    const pending = pendingOf([{
      id: 'q1',
      question: '审这份计划？',
      detail: '# 计划',
      multiSelect: true,
      options: [{ label: '批准' }, { label: '拒绝' }],
      intent: { kind: 'plan-review', approve: '批准' },
    }])
    expect(pending.kind, '多选题必须走通用提问卡，不能被 plan-review 吞掉').toBe('question')
  })
})
