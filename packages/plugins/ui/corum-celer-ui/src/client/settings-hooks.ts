/**
 * 设置中心的订阅钩子（把 `SettingsFace` 的纯数据面变成 React 可订阅读写面）。
 *
 * 关键约定：
 * - 镜像（`describe()`）是**一个**共享源；`useSettingsSnapshot` 订阅它并触发重渲染。
 * - `useNamespace` 从镜像里取一个 ns 的 `{ value, user, revision, writable }`。
 * - `useMutate` 包一层 `mutate`：成功后把返回的 namespace 视图 `acceptView` 折回镜像、
 *   并返回 `{ ok, error }`，调用方据此显示行内错误（不静默失败）。
 *
 * @module @corum/corum-celer-ui/client/settings-hooks
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  fieldOp, findNamespace, isSettingsReady,
  type SettingsFace, type SettingsNamespaceView, type SettingsOp,
  type SettingsSnapshot,
} from './settings-face.ts'

/** 空快照（服务缺席 / 尚未就绪时的稳定引用）。 */
const EMPTY_SNAPSHOT: SettingsSnapshot = { status: 'idle', view: undefined, error: null }

/**
 * 订阅设置镜像快照。
 * @param face - 数据面。
 * @returns 当前快照（变更即重渲染）。
 */
export function useSettingsSnapshot(face: SettingsFace): SettingsSnapshot {
  const describe = face.describe
  const subscribe = useCallback((listener: () => void) => {
    if (describe === undefined) return () => {}
    return describe.subscribe(listener)
  }, [describe])
  const getSnapshot = useCallback((): SettingsSnapshot => {
    if (describe === undefined) return EMPTY_SNAPSHOT
    return describe.getSnapshot()
  }, [describe])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  useEffect(() => {
    if (describe === undefined) return undefined
    void describe.ensure().catch(() => { /* ensure 失败由错误态呈现 */ })
    return undefined
  }, [describe])
  return snapshot
}

/** 一个命名空间的读面。 */
export interface NamespaceRead {
  /** 合成值（user > base > schema 默认）。 */
  readonly value: Record<string, unknown>
  /** 用户层（只有被覆盖的键才在）。 */
  readonly user: Record<string, unknown>
  /** 写入围栏用的 revision。 */
  readonly revision: number | undefined
  /** 已就绪且可写。 */
  readonly ready: boolean
  /** 镜像里是否在册。 */
  readonly present: boolean
}

/** 取一个命名空间的读面（未在册时给空对象）。 */
export function useNamespace(face: SettingsFace, ns: string): NamespaceRead {
  const snapshot = useSettingsSnapshot(face)
  const view = findNamespace(snapshot, ns)
  return {
    value: (view?.value ?? {}) as Record<string, unknown>,
    user: (view?.user ?? {}) as Record<string, unknown>,
    revision: view?.revision,
    ready: isSettingsReady(snapshot),
    present: view !== undefined,
  }
}

/** 写操作的返回。 */
export interface MutateResult {
  readonly ok: boolean
  readonly error?: string
}

/**
 * 写一个命名空间（带围栏 revision + 折叠回镜像）。
 * @param face - 数据面。
 * @param ns - 命名空间名。
 * @param revision - 当前 revision（围栏）。
 * @returns 写入函数。
 */
export function useMutate(
  face: SettingsFace,
  ns: string,
  revision: number | undefined,
): (ops: readonly SettingsOp[]) => Promise<MutateResult> {
  const mutate = face.mutate
  const describe = face.describe
  return useCallback(async (ops: readonly SettingsOp[]): Promise<MutateResult> => {
    if (mutate === undefined) return { ok: false, error: '设置写面不可用' }
    try {
      const res = await mutate(ns, ops, revision)
      if (!res.ok) return { ok: false, error: res.error?.message ?? '写入失败' }
      if (res.value !== undefined) describe?.acceptView(res.value)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  }, [mutate, describe, ns, revision])
}

/**
 * 写一个字段（`set` / `unset` 二态：`value === undefined` ⇒ unset 回落合成值）。
 * @param face - 数据面。
 * @param ns - 命名空间名。
 * @param revision - revision。
 * @param field - 字段名。
 * @returns (值) => Promise<MutateResult>。
 */
export function useSetField(
  face: SettingsFace,
  ns: string,
  revision: number | undefined,
  field: string,
): (value: unknown) => Promise<MutateResult> {
  const mutate = useMutate(face, ns, revision)
  return useCallback((value: unknown) => mutate(fieldOp(field, value)), [mutate, field])
}

/**
 * 订阅一个 cordis 服务面（`get` / `subscribe`）的快照（`useSyncExternalStore` 包装）。
 * @param service - 服务面（可为 null）。
 * @returns 当前快照（或 null）。
 */
export function useServiceSnapshot<T>(
  service: { getSnapshot: () => T; subscribe: (listener: () => void) => () => void } | undefined,
): T | undefined {
  const subscribe = useCallback((listener: () => void) => {
    if (service === undefined) return () => {}
    return service.subscribe(listener)
  }, [service])
  const getSnapshot = useCallback(() => service?.getSnapshot(), [service])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * 把偏好服务规范化成 `{ getSnapshot, subscribe }` 快照源。
 *
 * 两种服务形状都要接：
 * - `contextmenu`-style `{ getPrefs, subscribe }`（`fontPrefs` / `editorDisplayPrefs`）
 * - `{ getPrefs, subscribePrefs }`（desktop 的 `notifications` 服务 —— 它的订阅名
 *   是 `subscribePrefs`，**不是** `subscribe`；传错会让订阅静默失效：开关能写、
 *   外部变更不回显）。
 * @param service - 偏好服务。
 * @returns 快照源（服务缺席返回 undefined）。
 */
export function prefsSource<T>(
  service:
    | { getPrefs: () => T; subscribe?: (listener: () => void) => () => void; subscribePrefs?: (listener: () => void) => () => void }
    | undefined,
): { getSnapshot: () => T; subscribe: (listener: () => void) => () => void } | undefined {
  if (service === undefined) return undefined
  const subscribe = service.subscribe ?? service.subscribePrefs
  if (subscribe === undefined) return undefined
  return { getSnapshot: () => service.getPrefs(), subscribe: (listener) => subscribe(listener) }
}

/**
 * 异步任务（按钮动作：复制诊断 / 打开目录 / 测试连通性……）的通用状态机。
 * @returns 运行态 + 执行函数 + 结果（成功文案或错误）。
 */
export function useAsyncAction(): {
  running: boolean
  message: string | null
  error: string | null
  run: (fn: () => Promise<string | void>) => Promise<void>
  clear: () => void
} {
  const [running, setRunning] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const alive = useRef(true)
  useEffect(() => () => { alive.current = false }, [])
  const run = useCallback(async (fn: () => Promise<string | void>) => {
    setRunning(true)
    setError(null)
    setMessage(null)
    try {
      const result = await fn()
      if (!alive.current) return
      if (typeof result === 'string') setMessage(result)
    } catch (e) {
      if (!alive.current) return
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (alive.current) setRunning(false)
    }
  }, [])
  const clear = useCallback(() => { setMessage(null); setError(null) }, [])
  return { running, message, error, run, clear }
}

/** 命名空间视图的窄化读取（供页面做无副作用的默认值推断）。 */
export function userOf(view: SettingsNamespaceView | undefined): Record<string, unknown> {
  return (view?.user ?? {}) as Record<string, unknown>
}
