/**
 * boundary-isolation.spec.mjs —— 开源主仓的**边界守卫**（原 X-1 服务端隔离守卫的继任者）。
 *
 * ## 为什么这条守卫变了（2026-12 移仓）
 *
 * 本仓是**开源主仓**：闭源内容已整体移到私有仓（Corum-Harness-Project），改为由
 * registry 上的 `0.8.3` 包提供。移仓前这里的断言是「`packages/server/**` 不在桌面构建图里」
 * —— 那条判据的前提（目录存在、只是不许被引用）已经消失，继续断言构建图只会红在
 * 「探针面丢了」上。
 *
 * 判据换成**边界**：这些路径在本树里**不存在**。它守的是移仓的**不可回退性** ——
 * 一次 `git checkout` / 一次误合并 / 一次「先拷回来改改」都会让闭源内容（Fastify 服务端、
 * pg/drizzle 迁移、部署脚本、用户管理系统文档、6 个闭源插件包源码）以源码形态重新进入
 * 公开仓的构建图与发布面。那种回退不会让任何现有门禁变红：`verify-plugin-spec.mjs` 只扫
 * `packages/plugins`（它也不认识这些新名字的依赖面），`tsc` 更不会替你判「这个目录不该在这」。
 *
 * 因此这里的断言都**直接读磁盘**（`existsSync`），不做推断；失败信息点名「该内容在私有仓 /
 * registry 包」——否则下一个人只知道红了，不知道该怎么办。
 *
 * ## 附带的第二条判据：workspace 声明不许把移除的分组重新收回来
 *
 * 光删目录不够：`pnpm-workspace.yaml` 里只要还留着 `packages/server/*` 这一行，
 * 下一次有人把目录拷回来，它就会**静默**重新进工作区、进 `pnpm -r typecheck` 与
 * `pnpm -r test` 的扫描面。目录断言与 workspace 声明断言必须成对，缺一半就等于没守。
 *
 * 本文件由 `scripts/run-script-tests.mjs` 自动收进门禁（它枚举 `scripts/lib/*.spec.mjs`），
 * 新增禁入路径只需要往 `FORBIDDEN_PATHS` 加一行，不需要改任何清单。
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..', '..')

/**
 * 移出本仓的路径：**目录必须不存在**。
 *
 * `why` 会出现在失败信息里 —— 断言红的时候必须能直接读出「这东西现在归哪里」。
 */
// 闭源集（用户 2026-12 方案 A 拍板）：
//   后端 packages/server/**、运维 deploy/**、台账 docs/user-management/**、
//   两个 account 包（登录/鉴权 host + 账户 UI）、编译期契约包。
// **不含**市场类三个包（corum-ide-integrations-ui / -pages-ui / corum-ide-plugin-manager-ui）
// —— 它们在 origin/main 上本来就是公开包，按方案 A 保持公开。
const FORBIDDEN_PATHS = [
  {
    rel: 'packages/server',
    why: '服务端（Fastify + pg + drizzle）整体移出本仓；wire 契约改由 registry 包 @corum/corum-cloud-contract 提供',
  },
  {
    rel: 'deploy',
    why: '发布/回滚/备份脚本属运维面，移入私有仓 Corum-Harness-Project',
  },
  {
    rel: 'docs/user-management',
    why: '用户管理系统 + 插件市场后端文档移入私有仓 Corum-Harness-Project',
  },
  {
    rel: 'packages/server/corum-cloud-contract',
    why: '契约包改由 registry 上的 @corum/corum-cloud-contract@0.8.3 提供，源码不进本仓',
  },
  {
    rel: 'packages/plugins/agent/corum-account',
    why: '闭源包，源码在私有仓 Corum-Harness-Project；发布后由 registry 上的 @corum/corum-account 提供',
  },
  {
    rel: 'packages/plugins/ui/corum-ui-account',
    why: '闭源包，源码在私有仓 Corum-Harness-Project；发布后由 registry 上的 @corum/corum-ui-account 提供',
  },
]

/** 已移除、不得回到 workspace 声明的分组 glob（去掉行首 `- ` 与行尾注释后比对）。 */
/**
 * 豁免开关能放过的范围：**只限两个 account 包目录**（它们是待发布到 registry 的普通插件）。
 * `packages/server` / `deploy` / `docs/user-management` / 契约包**永不放行** ——
 * 那些是真·闭源实现，任何时候出现在公开树都算越界。
 */
function CLOSED_PLUGIN_PATHS_ONLY() {
  return (rel) => rel === 'packages/plugins/agent/corum-account' || rel === 'packages/plugins/ui/corum-ui-account'
}
const FORBIDDEN_WORKSPACE_GLOBS = ['packages/server/*', 'deploy', 'deploy/*']

describe('边界：闭源/私有内容不在开源主仓的树里', () => {
  it('每个移出的路径都真的不存在（不是「存在但没被引用」）', () => {
    // 验证态豁免：发布流水线尚未产出可安装的 registry 版本时，闭源包会被**临时**留在
    // 工作区里以便编译/测试。这条豁免只能由本机显式设置环境变量开启，**CI 永不设置**，
    // 因此推送前的边界仍由 CI 强制。开启时大声打印，避免被当成"已合规"。
    const allowTemp = process.env.BOUNDARY_ALLOW_TEMP_CLOSED === '1'
    if (allowTemp) {
      console.warn(
        '[boundary-isolation] ⚠ 验证态豁免已开启（BOUNDARY_ALLOW_TEMP_CLOSED=1）：' +
          '闭源包暂时留在工作区，**最终提交前必须移除**。CI 不设此变量。',
      )
    }
    const exemptable = CLOSED_PLUGIN_PATHS_ONLY()
    const effectivePaths = allowTemp ? FORBIDDEN_PATHS.filter(({ rel }) => !exemptable(rel)) : FORBIDDEN_PATHS
    const offenders = effectivePaths
      .filter(({ rel }) => existsSync(join(ROOT, rel))).map(
      ({ rel, why }) => `  - ${rel} —— ${why}`,
    )
    assert.deepEqual(
      offenders,
      [],
      `开源主仓里不得出现这些路径（闭源内容已移出本仓，改由私有仓 / registry 包提供）：\n${offenders.join('\n')}`,
    )
  })

  it('探针面本身没坏：本仓该有的目录仍在（防止守卫因为路径写错而永绿）', () => {
    // 反向断言：如果 ROOT 算错或树被整体搬走，上面那条 `deepEqual([])` 会静默通过。
    for (const rel of ['packages/desktop', 'packages/plugins/ui', 'scripts/local-gate.mjs']) {
      assert.ok(existsSync(join(ROOT, rel)), `缺少 ${rel}（ROOT 解析错？守卫会因此永绿）`)
    }
  })

  it('pnpm-workspace.yaml 不再声明已移除的分组', () => {
    const raw = readFileSync(join(ROOT, 'pnpm-workspace.yaml'), 'utf8')
    // 只判 workspace 声明行：注释里提到 `packages/server/*` 是在解释「为什么没有它」。
    const declared = raw
      .split('\n')
      .map((line) => line.replace(/#.*$/, '').trim())
      .filter((line) => line.startsWith('- '))
      .map((line) => line.slice(2).trim())
    const offenders = FORBIDDEN_WORKSPACE_GLOBS.filter((glob) => declared.includes(glob))
    assert.deepEqual(
      offenders,
      [],
      `pnpm-workspace.yaml 不得再把已移出的分组收回工作区：${offenders.join('、')}`,
    )
  })
})
