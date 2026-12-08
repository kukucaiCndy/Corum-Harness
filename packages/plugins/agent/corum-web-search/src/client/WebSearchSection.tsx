/**
 * 「设置 → 扩展 → 联网搜索」section 的渲染面。
 *
 * 只渲染一块内容：**供应商列表** —— 当前生效项 + 每个已注册子 provider 的可用性与
 * 切换按钮（这是「添加并启用其他供应商」的可扩展面：别的插件经
 * `ctx.corumWebSearch.registerSubProvider()` 注册，注册完刷新即出现在这里）。
 *
 * 本面板刻意**不含任何供应商的凭据 / 端点 / 配额编辑控件**：用户口径是「只显示
 * 支持的服务」，配置面一律收敛到各供应商自己的设置页与凭据域。section 因此**不订阅
 * 任何 settings / credentials 面**，只经 host RPC `corumWebSearch/*` 读列表与切换
 * 激活项（写的是 corum-web-search 自己的 `activeProvider`，与官方
 * `web-search-deepseek` namespace 的 host 侧实现无关）。
 *
 * 视觉：全部内联 style + 壳 token，**不引任何 CSS Module**（同 corum-ollama 的
 * 做法，红线 §3.5：插件不得静态 value-import 壳 client bundle 的组件）。
 *
 * @module @corum/corum-web-search/client/WebSearchSection
 */

import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'

/** 子 provider 的列表投影（host `WebSearchStatus` 的同形窄化）。 */
export interface WebSearchSubProviderView {
  id: string
  label: string
  origin: string
  available: boolean
  active: boolean
}

/** host `corumWebSearch/describe` 的返回。 */
export interface WebSearchStatus {
  aggregateId: string
  activeId: string
  activeAvailable: boolean
  subProviders: WebSearchSubProviderView[]
}

/** host RPC（`/api/corumWebSearch/<method>`）。 */
export type WebSearchCall = <T, A extends object = Record<string, unknown>>(
  method: string,
  args?: A,
) => Promise<T>

const MONO: React.CSSProperties = {
  fontFamily: 'JetBrains Mono, ui-monospace, monospace',
  fontSize: 12,
}

const BUTTON: React.CSSProperties = {
  padding: '5px 12px',
  borderRadius: 8,
  border: '1px solid var(--corum-glass-border)',
  background: 'var(--corum-glass-3)',
  color: 'var(--dsw-alias-label-primary)',
  fontSize: 12,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
}

/** 一行「标题 + 说明 + 控件」。 */
function Row({ label, desc, children }: { label: string; desc?: string; children?: ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '10px 2px' }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>{label}</span>
        {desc !== undefined && <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' }}>{desc}</span>}
      </div>
      {children}
    </div>
  )
}

/** 一个分组卡片容器。 */
function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div style={{
      display: 'flex', flexDirection: 'column', gap: 4,
      padding: '12px 14px', borderRadius: 12,
      border: '1px solid var(--corum-glass-border)',
      background: 'var(--corum-glass-1)',
    }}>
      <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--dsw-alias-label-primary)' }}>{title}</span>
      {children}
    </div>
  )
}

/**
 * 「联网搜索」设置 section 的宿主组件。
 *
 * @param props.call - host RPC（`corumWebSearch/*`）。
 */
export function WebSearchSection({ call }: { call: WebSearchCall }) {
  const [status, setStatus] = useState<WebSearchStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const refresh = (): void => {
    void (async () => {
      try {
        setStatus(await call<WebSearchStatus>('describe'))
        setError(null)
      } catch (e) {
        setError(String(e))
      }
    })()
  }

  // 首次拉取供应商列表（只跑一次：`refresh` 每次渲染都会重建，但它的闭包对
  // call/setStatus/setError 都是稳定的）。
  useEffect(() => { refresh() }, [])

  const switchTo = (id: string): void => {
    setBusy(id)
    void (async () => {
      try {
        setStatus(await call<WebSearchStatus>('setActive', { id }))
        setError(null)
      } catch (e) {
        setError(String(e))
      } finally {
        setBusy(null)
      }
    })()
  }

  const activeLabel = status?.subProviders.find(p => p.active)?.label ?? status?.activeId ?? '（读取中…）'

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <Row label="联网搜索" desc="选择用于联网检索的服务。" />

      {/* ── 供应商 ── */}
      <Group title="搜索供应商">
        <Row label="当前生效" desc="切换后立刻生效，不需要重启。">
          <span style={{ ...MONO, color: 'var(--dsw-alias-brand-primary)' }}>{activeLabel}</span>
        </Row>
        {status === null
          ? <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' }}>读取中…</span>
          : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {status.subProviders.map(p => (
                <div key={p.id} style={{
                  display: 'flex', alignItems: 'center', gap: 10,
                  padding: '8px 10px', borderRadius: 10,
                  border: `1px solid ${p.active ? 'var(--corum-glass-border-active)' : 'var(--corum-glass-border)'}`,
                  background: 'var(--corum-glass-2)',
                }}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: 1, minWidth: 0 }}>
                    <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>{p.label}</span>
                    <span style={{ ...MONO, fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' }}>
                      id={p.id} · {p.origin} · {p.available ? '可用' : '不可用（配置未完成）'}
                    </span>
                  </div>
                  {p.active
                    ? <span style={{ fontSize: 11, color: 'var(--dsw-alias-brand-primary)' }}>已启用</span>
                    : (
                      <button type="button" style={{ ...BUTTON, opacity: busy === p.id ? 0.5 : 1 }} disabled={busy !== null} onClick={() => switchTo(p.id)}>
                        {busy === p.id ? '切换中…' : '启用'}
                      </button>
                    )}
                </div>
              ))}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <button type="button" style={BUTTON} disabled={busy !== null} onClick={refresh}>刷新列表</button>
                <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' }}>
                  其他插件注册的搜索供应商（经 corumWebSearch 服务）会在刷新后出现在这里。
                </span>
              </div>
            </div>
            )}
        <span style={{ ...MONO, fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' }}>
          聚合 provider id = {status?.aggregateId ?? 'corum-web-search'}（ctx.web 里 pin 的就是它；子供应商切换只改本站的设置值，不重注册 provider）
        </span>
      </Group>

      {error !== null && (
        <span style={{ fontSize: 11, color: 'var(--dsw-alias-state-error-primary)' }}>{error}</span>
      )}
    </div>
  )
}
