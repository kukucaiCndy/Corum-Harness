import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'

const loadPolishConfigMock = vi.fn<() => { provider: string; model: string; engine?: 'online' | 'local' | 'auto'; reasoningEffort?: string } | undefined>(() => undefined)

vi.mock('../src/profile-store.ts', async (importActual) => {
  const actual = await importActual<typeof import('../src/profile-store.ts')>()
  return {
    ...actual,
    loadPolishConfig: () => loadPolishConfigMock(),
  }
})

const { resolvePolishConfig, requirePolishConfig } = await import('../src/polish-service.ts')

afterEach(() => {
  loadPolishConfigMock.mockReset()
  loadPolishConfigMock.mockReturnValue(undefined)
})

function makeCtx(selection?: { provider: string; model: string; reasoningEffort?: string }): Context {
  return {
    get: (name: string) => (name === 'agentDefaultModel' ? { currentSelection: () => selection } : undefined),
  } as unknown as Context
}

describe('resolvePolishConfig 未配置润色模型时的默认模型兜底', () => {
  it('显式 loadPolishConfig 配置优先，不读默认模型', () => {
    loadPolishConfigMock.mockReturnValue({ engine: 'local', provider: 'local-p', model: 'local-m' })
    const ctx = { get: vi.fn() } as unknown as Context
    expect(resolvePolishConfig(ctx)).toEqual({ engine: 'local', provider: 'local-p', model: 'local-m' })
    expect(ctx.get).not.toHaveBeenCalled()
  })

  it('未配置 polishConfig 时从 agentDefaultModel.currentSelection() 兜底，不强带 reasoningEffort', () => {
    const ctx = makeCtx({ provider: 'ollama-local', model: 'qwen4:35b', reasoningEffort: 'high' })
    expect(resolvePolishConfig(ctx)).toEqual({ engine: 'online', provider: 'ollama-local', model: 'qwen4:35b' })
    expect(requirePolishConfig(ctx)).toEqual({ engine: 'online', provider: 'ollama-local', model: 'qwen4:35b' })
  })

  it('未配置且无可用默认模型时抛出面向用户的清晰错误', () => {
    expect(() => resolvePolishConfig(makeCtx(undefined))).toThrow('未找到可用模型：请先选择模型后再使用 AI 润色')
    expect(() => resolvePolishConfig(makeCtx({ provider: '', model: 'm' }))).toThrow('未找到可用模型')
    expect(() => requirePolishConfig()).toThrow('未找到可用模型')
  })
})
