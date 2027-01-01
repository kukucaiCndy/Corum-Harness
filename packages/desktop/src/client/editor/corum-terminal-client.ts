/**
 * corumTerminalClient —— host `corumTerminal`（node-pty）RPC 与事件推送封装。
 * 调用形态与参考实现 `corum-ide-panel-bottom-ui/src/client/BottomPanel.tsx` 一致：
 * `connection.rpc.call('/api', 'corumTerminal/<method>', { args })` + `remote.$on` 事件订阅。
 *
 * @module corum-desktop/client/editor/corum-terminal-client
 */
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'

/** host Typert Remote 信封。 */
export interface CorumTerminalEnvelope<T> {
  ok: boolean
  value?: T
  error?: { message?: string }
}

export interface TerminalOutputFrame {
  id: string
  data: string
  seq: number
}

export interface TerminalExitFrame {
  id: string
  exitCode: number
}

/** 终端能力注入面（EditorColumn 与 TerminalPanel 共用）。 */
export interface TerminalCapability {
  create: (cwd?: string) => Promise<CorumTerminalEnvelope<{ id: string }>>
  write: (id: string, data: string) => Promise<CorumTerminalEnvelope<{ written: boolean }>>
  resize: (id: string, cols: number, rows: number) => Promise<CorumTerminalEnvelope<{ resized: boolean }>>
  kill: (id: string) => Promise<CorumTerminalEnvelope<{ killed: boolean }>>
  snapshot: (id: string, afterSeq?: number) => Promise<CorumTerminalEnvelope<{ seq: number; data: string; truncated: boolean }>>
  onOutput: (listener: (frame: TerminalOutputFrame) => void) => () => void
  onExit: (listener: (frame: TerminalExitFrame) => void) => () => void
}

/** 构造 corumTerminal 调用面（desktop client apply 持 connection + remote 后调用一次）。 */
export function createCorumTerminalClient(
  connection: Pick<ConnectionHandle, 'rpc'>,
  remote: { $on: unknown },
): TerminalCapability {
  const subscribe = remote.$on as (event: string, listener: (frame: never) => void) => () => void
  const call = async <T>(method: string, args: Record<string, unknown>): Promise<CorumTerminalEnvelope<T>> =>
    await connection.rpc.call('/api', `corumTerminal/${method}`, { args }) as unknown as CorumTerminalEnvelope<T>
  return {
    create: cwd => call('create', cwd !== undefined ? { cwd } : {}),
    write: (id, data) => call('write', { id, data }),
    resize: (id, cols, rows) => call('resize', { id, cols, rows }),
    kill: id => call('kill', { id }),
    snapshot: (id, afterSeq) => call('snapshot', afterSeq !== undefined ? { id, afterSeq } : { id }),
    onOutput: listener => subscribe.call(remote, 'corum/terminal/output', listener as never),
    onExit: listener => subscribe.call(remote, 'corum/terminal/exit', listener as never),
  }
}
