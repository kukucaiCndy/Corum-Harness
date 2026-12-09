/**
 * 「常规面板不出现调试噪声」的**真实渲染**判据。
 *
 * ## 为什么是渲染断言，而不是源码文本守卫
 *
 * 2026-12 的精简把「配置文件路径 / Agent 工具名 / `scan.problems` 诊断 / 基座版本未知」
 * 这类调试面从「浏览器自动化」面板上拿掉了。源码文本守卫挡不住「文案换了位置又冒出来」
 * （`describeEndpoint` 里就有一处 `基座版本未知` 的**注释**，文本守卫会误报/漏报），
 * 只有真的把视图渲染出来、断言产出 HTML 里没有这些字样，判据才成立。
 *
 * 因此面板被抽成纯视图 `CdpPanelView`（无 hook，数据与回调全由容器下发），
 * 本文件直接 `renderToStaticMarkup` 它 —— 覆盖的是**用户真正看到的那份 HTML**。
 *
 * ## 本文件钉住什么
 *
 *   ① 常规夹具（扫描有结果 / 配置有端点 / 设置已载入 / 草稿为空）下：三块标题
 *      「浏览器自动化」「发现的端点」「已添加的端点」「手动添加端点」都在，端点状态
 *      （在线 · 只读 / 离线（端口无应答）/ 被护栏禁用）照旧给结论；
 *   ② 调试噪声**一律不渲染**：诊断、配置文件、Agent 工具名、基座版本未知；
 *   ③ **错误不吞**：操作错误走底部那行；`lastError` 是真错误（解析/校验失败）时仍给
 *      「配置问题：…」一行；`lastError` 属「配置文件不存在」这种正常默认形态时不提示；
 *   ④ 端点卡按 `endpointKind` 分档（chrome / electron / corum / unknown）都不崩，
 *      corum 端点读不到基座版本时整段省略而不是渲染「基座版本未知」。
 *
 * @module @corum/corum-cdp-router/tests/panel-copy
 */

import { fileURLToPath } from 'node:url'

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeAll, describe, expect, it } from 'vitest'

/** 被测模块的**绝对路径**：一律 `fileURLToPath`（不依赖 cwd / `__dirname`）。 */
const CLIENT_ENTRY = fileURLToPath(new URL('../src/client/index.tsx', import.meta.url))

type ClientModule = typeof import('../src/client/index.tsx')
/** 视图的输入面（`PanelViewProps` 未导出，按组件签名取，结构上等价）。 */
type PanelProps = Parameters<ClientModule['CdpPanelView']>[0]

let CdpPanelView: ClientModule['CdpPanelView']

beforeAll(async () => {
  ;({ CdpPanelView } = await import(CLIENT_ENTRY) as ClientModule)
})

/** 一条手起的 Chrome 端点（`releaseVersion` 恒 null —— 它根本没有基座）。 */
const CHROME_ROW = {
  id: 'chrome-9333',
  port: 9333,
  role: 'other',
  endpointKind: 'chrome',
  appName: 'Chrome',
  releaseVersion: null,
  releaseCommit: null,
  electronVersion: null,
  browserVersion: '156.0.8078.80',
  headless: false,
  source: 'port-scan',
} as const

/** 一条 corum 端点，且**读不到基座版本**（本地/开发构建的常态）。 */
const CORUM_ROW = {
  id: 'corum-9222',
  port: 9222,
  role: 'main',
  endpointKind: 'corum',
  appName: null,
  releaseVersion: null,
  releaseCommit: null,
  electronVersion: '33.2.1',
  browserVersion: null,
  source: 'pid-record',
} as const

/** 扫描结果：带非空 `problems`（诊断面已删，必须不渲染）。 */
const SCAN = {
  targets: [CHROME_ROW, CORUM_ROW],
  problems: ['端口 9333 拒绝连接（这是诊断信息，不该出现在常规面板）'],
  scannedAt: '2026-12-08T10:00:00.000Z',
  scanning: false,
} as const

/** 配置：三条端点覆盖三种状态结论。 */
const LISTED = {
  configPath: '/Users/kukucai/.corum/cdp-targets.json',
  generation: 7,
  targets: [
    {
      id: 'chrome-1',
      ip: '127.0.0.1',
      port: 9333,
      readOnly: true,
      allowMain: false,
      description: '本机 Chrome',
      disabled: null,
      reachable: true,
      probeError: null,
    },
    {
      id: 'gone',
      ip: '127.0.0.1',
      port: 9444,
      readOnly: true,
      allowMain: false,
      disabled: null,
      reachable: false,
      probeError: 'connect ECONNREFUSED 127.0.0.1:9444',
    },
    {
      id: 'main',
      ip: '127.0.0.1',
      port: 9222,
      readOnly: false,
      allowMain: false,
      disabled: '主实例端口需 allowMain',
      reachable: false,
      probeError: null,
    },
  ],
  lastError: null,
} as const

const SETTINGS = {
  autoDiscover: true,
  scanIntervalMs: 60_000,
  activeIntervalMs: 60_000,
  timerActive: true,
  minIntervalMs: 5_000,
  maxIntervalMs: 600_000,
  defaultIntervalMs: 60_000,
  lastScanAt: '2026-12-08T10:00:00.000Z',
} as const

const DRAFT = { id: '', ip: '127.0.0.1', port: '', description: '' } as const

/** 回调面：视图只渲染，写动作由容器走 RPC —— 这里全部空实现。 */
const ACTIONS = {
  rescan: () => {},
  toggleAuto: () => {},
  changeInterval: () => {},
  saveInterval: () => {},
  changeDraft: () => {},
  addEndpoint: () => {},
  removeEndpoint: () => {},
  requestBuiltinBrowserPanel: () => {},
}

const BASE_PROPS = {
  listed: LISTED,
  scan: SCAN,
  settings: SETTINGS,
  intervalValue: '60',
  intervalDirty: false,
  autoOn: true,
  busy: false,
  error: null,
  draft: DRAFT,
  actions: ACTIONS,
  browserAvailable: true,
  browserError: null,
  browserNote: null,
} satisfies PanelProps

/** 渲染一份面板 HTML（`overrides` 只覆盖要变的字段）。 */
function render(overrides: Partial<PanelProps> = {}): string {
  return renderToStaticMarkup(createElement(CdpPanelView, { ...BASE_PROPS, ...overrides }))
}

/** 调试噪声黑名单：出现在渲染结果里即判失败。 */
const DEBUG_NOISE = [
  '诊断',
  '配置文件',
  'cdp_upsert_target',
  'cdp_remove_target',
  'cdp_adopt_discovered',
  '基座版本未知',
  'Agent 侧同一套能力',
] as const

describe('常规面板：只给结论，不给调试面', () => {
  it('三块标题与端点状态都在', () => {
    const html = render()
    expect(html).toContain('浏览器自动化')
    expect(html).not.toContain('CDP 自动化')
    expect(html).toContain('发现的端点')
    expect(html).toContain('已添加的端点')
    expect(html).toContain('手动添加端点')
    // 端点状态：三条配置给出三种结论（探活结果，不是「配置合法」）
    expect(html).toContain('在线 · 只读')
    expect(html).toContain('离线（端口无应答）')
    expect(html).toContain('被护栏禁用')
    // 已添加的端点：id · ip:port + 删除动作
    expect(html).toContain('chrome-1 · 127.0.0.1:9333')
    expect(html).toContain('删除')
  })

  it('内置浏览器入口：壳缺席时按钮禁用，失败原因如实渲染', () => {
    // 「可用」态的按钮不能带 disabled 属性；面板里另有「保存」按钮本来就是 disabled，
    // 故断言只看**打开内置浏览器**那颗按钮自己（用 data 属性圈出来，避免误伤）。
    const on = render()
    expect(on).toContain('打开内置浏览器')
    expect(on).not.toMatch(/<button[^>]*data-browser-open[^>]*disabled/)
    const off = render({ browserAvailable: false })
    expect(off).toContain('打开内置浏览器')
    expect(off).toMatch(/<button[^>]*data-browser-open[^>]*disabled/)
    expect(render({ browserError: '内置浏览器不可用' })).toContain('内置浏览器不可用')
    // 请求已被编辑器区接收 ⇒ 给一行可读提示（不静默）。
    expect(render({ browserNote: '已在编辑器区打开内置浏览器' })).toContain('已在编辑器区打开内置浏览器')
  })

  it('调试噪声一律不渲染（含非空 scan.problems 与 configPath）', () => {
    const html = render()
    for (const noise of DEBUG_NOISE) expect(html).not.toContain(noise)
    // 配置文件路径与 scan.problems 的原文都不该出现
    expect(html).not.toContain('cdp-targets.json')
    expect(html).not.toContain(SCAN.problems[0])
  })

  it('扫描到的端点卡：chrome 与 corum 都渲染，且不出现「基座版本未知」', () => {
    const html = render()
    expect(html).toContain('Chrome · 127.0.0.1:9333')
    expect(html).toContain('Corum · 127.0.0.1:9222')
    expect(html).toContain('浏览器')
    expect(html).toContain('主实例')
    expect(html).not.toContain('基座版本未知')
  })

  it('四类端点卡（chrome / electron / corum / unknown）都不崩', () => {
    const html = render({
      scan: {
        targets: [
          CHROME_ROW,
          { ...CORUM_ROW, id: 'corum-9448', port: 9448, role: 'verify', endpointKind: 'corum', releaseVersion: '0.8.4', releaseCommit: 'abc1234' },
          { ...CHROME_ROW, id: 'el-1', port: 9555, endpointKind: 'electron', appName: '某 Electron 应用', browserVersion: null, electronVersion: '33.2.1' },
          { ...CHROME_ROW, id: 'unknown-1', port: 9666, endpointKind: 'unknown', appName: null, browserVersion: null },
        ],
        problems: [],
        scannedAt: '2026-12-08T10:00:00.000Z',
      },
    })
    expect(html).toContain('某 Electron 应用 · 127.0.0.1:9555')
    expect(html).toContain('CDP 端点 · 127.0.0.1:9666')
    expect(html).toContain('未识别')
    expect(html).toContain('验证实例')
    expect(html).toContain('基座 0.8.4')
    expect(html).not.toContain('基座版本未知')
  })
})

describe('错误面：精简掉的是调试面，不是错误面', () => {
  it('有实际操作错误时，底部那行错误可见', () => {
    const html = render({ error: 'RPC 失败：ECONNREFUSED 127.0.0.1:9448' })
    expect(html).toContain('RPC 失败：ECONNREFUSED 127.0.0.1:9448')
  })

  it('lastError 是真错误（解析/校验失败）时仍给「配置问题」一行', () => {
    const html = render({ listed: { ...LISTED, lastError: 'E_INVALID: 未知键 foo' } })
    expect(html).toContain('配置问题：')
    expect(html).toContain('E_INVALID: 未知键 foo')
  })

  it('lastError = 配置文件不存在（正常默认形态）时不提示', () => {
    const html = render({
      listed: {
        ...LISTED,
        lastError: '配置文件不存在，已按示例处理（autoDiscover: true，targets: 0）',
      },
    })
    expect(html).not.toContain('配置问题')
    expect(html).not.toContain('配置文件不存在')
  })
})
