/**
 * 无工作区会话（PR #153 最小移植）的行为钉子：
 *   · 不传 cwd ⇒ host 在 `<CORUM_HOME>/workspaces/<sessionId>` 分配独立持久目录；
 *   · 无工作区会话**不复用** blank 泳道（每次直接对话都是新会话）；
 *   · sessionId 前缀不变（corum-task- / corum-chat-），显式 cwd 的复用语义不变。
 */
import { readFileSync, realpathSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { installModelSelection, type Agent } from '@deepseek-ai/dsh-agent'
import { Session } from '@deepseek-ai/dsh-session'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import { makeHarness, makeProfile, type Harness } from './harness.ts'
import { readDefaultSessionDirectories } from '../src/default-session-directories.ts'

// 官方只导出整个 Controller；执行其发布包中的原版纯投影，避免在测试复制 fold 规则。
const published = readFileSync(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-api-session-controller'), 'utf8')
const projectionSource = published.slice(published.indexOf('const modelSelectionSchema ='), published.indexOf('function installModelSelectionProjection('))
const officialProjection = new Function('z$1', `${projectionSource}; return modelSelectionProjection`)(z)
const { turnBoundaryProjectionDefinition } = await import(new URL('../../../../../node_modules/.pnpm/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js', import.meta.url).href)

let h: Harness
afterEach(() => h?.cleanup())

function fixture() {
  h = makeHarness()
  h.writeProfile(makeProfile({ id: 'routing-profile', model: { provider: 'local', model: 'profile-b' } }))
  h.provideGet('settings', { get: () => ({ user: { default: 'routing-profile' } }) })
  h.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'local', model: 'global-a' }) })
  h.provide('gitCore', { assertGitWorkspace: async () => {} })
  h.provide('agentPresets', { mount: async () => {}, select: async () => {} })
  const ctx = new Context()
  const projections = new SessionProjectionRegistry(ctx)
  projections.register(officialProjection)
  projections.register(turnBoundaryProjectionDefinition)
  h.provide('sessionProjections', projections)
  const live: Agent[] = []
  const cwds: string[] = []
  async function construct(args: any) {
    const session = Session.create(args.sessionId)
    const agentCtx = new Context()
    agentCtx.provide('sessionProjections', projections)
    const agent = { session, ctx: agentCtx } as Agent
    cwds.push(args.meta.cwd)
    await args.setup(agentCtx, agent)
    installModelSelection(agentCtx, { current: { provider: 'stale', model: 'old' }, assembled: undefined })
    live.push(agent)
    return { agent }
  }
  h.provide('agents', { create: construct, get: () => undefined })
  h.provide('sessions', { list: () => live.map(a => a.session), get: (id: string) => live.find(a => String(a.session.id) === id)?.session })
  return { cwds }
}

describe('无工作区会话（PR #153 最小移植）', () => {
  it('不传 cwd：分配独立持久目录、登记清单、不复用 blank 泳道、前缀不变', async () => {
    const { cwds } = fixture()
    const first = await h.service.createAgentForTask(undefined)
    expect(first.sessionId).toMatch(/^corum-task-/)
    const directory = join(realpathSync(h.home), 'workspaces', String(first.sessionId))
    expect(existsSync(directory)).toBe(true)
    expect(cwds).toEqual([directory])
    expect(readDefaultSessionDirectories(h.home).sessions).toEqual({ [String(first.sessionId)]: directory })

    // 第二次直接对话：独立目录 ⇒ 不复用上一次的 blank 泳道（显式 cwd 才会复用）。
    const second = await h.service.createAgentForTask()
    expect(second.sessionId).not.toBe(first.sessionId)
    expect(second.sessionId).toMatch(/^corum-task-/)
    expect(cwds).toHaveLength(2)
    expect(Object.keys(readDefaultSessionDirectories(h.home).sessions)).toHaveLength(2)
  })

  it('显式 cwd 行为不变：同目录同 profile 复用 blank 泳道，且不进默认目录清单', async () => {
    fixture()
    const first = await h.service.createAgentForTask(h.home, 'routing-profile')
    const again = await h.service.createAgentForTask(h.home, 'routing-profile')
    expect(again.sessionId).toBe(first.sessionId)
    expect(readDefaultSessionDirectories(h.home).sessions).toEqual({})
  })
})
