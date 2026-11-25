import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll } from 'vitest'

import { buildApp } from '../../src/app.js'
import type { AppConfig } from '../../src/config.js'
import type { CorumCloudDb } from '../../src/db/client.js'
import {
  normalizeActor,
  setActor,
  type ActorContext,
  type ActorRole,
  type AuthVia,
} from '../../src/http/context.js'
import type { TestDatabase, TestDatabaseHandle } from './db.js'

/**
 * Fastify 测试装配（VF-1 ③）。
 *
 * 三条硬约束：
 *  1. **只用 `buildApp()`**（`src/app.ts`）——它是 HTTP 层的唯一装配点，钩子/错误信封/
 *     `/healthz` 全是真货。测试**不许**自建 `Fastify()` 或另写一套路由：那样测的是夹具，
 *     不是服务。后续 Step 2..5 的域用例把**真实**的 `registerXxxRoutes` 传进 `routes`，
 *     仍然走同一个 `buildApp`。
 *  2. **配置注入**：`config` 来自 `TestDatabase.config`（或显式传入），于是数据库是那个
 *     隔离测试库、`NODE_ENV=test`、日志静音——不读 dev 的 `process.env` 副作用。
 *  3. **自动 cleanup**：`useTestApp()` 注册 `afterAll(() => app.close())`；手动版由调用方
 *     `close()`。测试库的连接池**不属于**这里（归 `TestDatabase.dispose()`），不重复关。
 *
 * ## 伪造 IP / 会话 / actor
 *
 * - **IP**：`inject({ remoteAddress })` 直接喂 light-my-request，`request.ip` 就是它
 *   （`buildApp` 里 `trustProxy: false`，所以不存在被 `X-Forwarded-For` 覆盖的假象）。
 *   缺省用 TEST-NET-3 的 `203.0.113.10`，稳定的文档网段。
 * - **会话 / actor（默认关闭）**：`fakeAuth` **默认 `false`** —— 伪造身份必须**显式选择**。
 *   理由（2026-11-27 收紧）：Step 2 起会通过 `routes` 挂**真实**的 `registerAuthRoutes`，
 *   而伪造 actor 的钩子是「`onRequest` 里 `setActor()`」——它与真鉴权写的是同一个
 *   `src/http/context.ts` 状态机。默认开启会让「Step 2 的鉴权用例」在**没写任何 token** 的
 *   情况下拿到一个身份，等于把待验的鉴权替换成了夹具（测试绿、线上 401）。
 *   - `fakeAuth: true`：允许在 `inject({ actor })` 里伪造调用方（走 `normalizeActor` +
 *     `setActor`，于是 `getActor/requireActor/requireAdmin` 看到的是同一个 `ActorContext`）；
 *   - `fakeAuth` 不是 `true` 时：`inject({ actor })` **直接抛错**（不静默降级成未认证请求），
 *     于是「以为注入了其实没有」不会变成一条难查的红；
 *   - 传了 `routes`（真实路由）却**没有** `fakeAuth: true` ⇒ **构造期抛错**（见
 *     `createTestApp`）。这条守卫是硬约束：真实鉴权用例必须自己选一种口径
 *     —— 要么 `fakeAuth: true` 明说「我在测业务、鉴权用夹具」，要么不传 `fakeAuth`
 *     并走真 token（此时也不许 `inject({ actor })`）。
 * - `via` 由入参推导：给了 `sessionId` ⇒ `webSession`，否则 `bearer`（与 api.md 的两档一致）。
 */

/** 缺省伪造 IP（RFC 5737 文档网段：不会被误当成真实来源）。 */
export const FAKE_IP = '203.0.113.10'

/** 伪造调用方的入参（比完整 `ActorContext` 少写两个字段）。 */
export interface InjectActor {
  userId: string
  role?: ActorRole | undefined
  via?: AuthVia | undefined
  deviceId?: string | null | undefined
  sessionId?: string | null | undefined
}

export interface InjectOptions {
  method?: string | undefined
  url: string
  payload?: unknown
  headers?: Record<string, string> | undefined
  cookies?: Record<string, string> | undefined
  /** 覆盖伪造 IP（`request.ip`）。 */
  remoteAddress?: string | undefined
  /** 本请求的调用方；`null`/省略 = 未认证（`requireActor` 会 401）。 */
  actor?: InjectActor | null | undefined
}

/** light-my-request 的响应形状（不直接 import 该包：避免测试侧耦合 fastify 的内部依赖）。 */
export type InjectResponse = Awaited<ReturnType<FastifyInstance['inject']>>

export interface TestApp {
  readonly app: FastifyInstance
  readonly config: AppConfig
  /** 带伪造 IP/会话/actor 的请求（自动包 `Cookie` 头）。 */
  inject(options: InjectOptions): Promise<InjectResponse>
  get(url: string, options?: Omit<InjectOptions, 'url' | 'method' | 'payload'>): Promise<InjectResponse>
  post(
    url: string,
    payload?: unknown,
    options?: Omit<InjectOptions, 'url' | 'method' | 'payload'>,
  ): Promise<InjectResponse>
  put(
    url: string,
    payload?: unknown,
    options?: Omit<InjectOptions, 'url' | 'method' | 'payload'>,
  ): Promise<InjectResponse>
  patch(
    url: string,
    payload?: unknown,
    options?: Omit<InjectOptions, 'url' | 'method' | 'payload'>,
  ): Promise<InjectResponse>
  del(url: string, options?: Omit<InjectOptions, 'url' | 'method' | 'payload'>): Promise<InjectResponse>
  /** JSON 便捷读取（非 JSON 响应返回 `null`，不当成断言失败）。 */
  close(): Promise<void>
}

export interface BuildTestAppOptions {
  config: AppConfig
  /** 业务 DB 句柄；给了就 `app.decorate('db', …)`（后续域路由的注入点）。 */
  db?: CorumCloudDb | undefined
  /** 注册**真实**的域路由（`await app.register(registerXxxRoutes, {...})`）。 */
  routes?: ((app: FastifyInstance, config: AppConfig) => void | Promise<void>) | undefined
  /** 伪造认证接缝：**默认 `false`（关闭）**，必须显式 `true` 才允许 `inject({ actor })`。 */
  fakeAuth?: boolean | undefined
  /** 关闭 Fastify 日志（默认 true ⇒ `logger: false` 之外的噪声为零）。 */
}

export interface UseTestAppOptions extends Omit<BuildTestAppOptions, 'config'> {
  /** 配置来源：显式 config，或一个隔离测试库（推荐 ⇒ 库/配置天然对齐）。 */
  config?: AppConfig | undefined
  database?: TestDatabase | TestDatabaseHandle | undefined
  /** 注册 `afterAll(close)`（默认 true）。 */
  autoCleanup?: boolean | undefined
}

function toActor(input: InjectActor): ActorContext {
  return normalizeActor({
    userId: input.userId,
    role: input.role ?? 'user',
    via: input.via ?? (input.sessionId === null || input.sessionId === undefined ? 'bearer' : 'webSession'),
    deviceId: input.deviceId ?? null,
    sessionId: input.sessionId ?? null,
  })
}

function buildCookieHeader(cookies: Record<string, string> | undefined): string | null {
  if (cookies === undefined) return null
  const pairs = Object.entries(cookies).map(([name, value]) => `${name}=${value}`)
  return pairs.length === 0 ? null : pairs.join('; ')
}

/** 装配一个测试用 Fastify 实例（手动生命周期；调用方负责 `close()`）。 */
export async function createTestApp(options: BuildTestAppOptions): Promise<TestApp> {
  // 本请求的伪造 actor：注入 → 钩子读取 → 清空（同一文件内用例串行，故无竞态）
  const authState: { actor: ActorContext | null } = { actor: null }
  const fakeAuth = options.fakeAuth === true

  // 守卫①：挂真实路由 + 未显式开 fakeAuth ⇒ 直接抛。
  // 反过来的形态（默认开、Step 2 的真鉴权用例被覆盖）在 CI 上表现为「鉴权用例全绿、线上全 401」，
  // 所以这条必须在构造期炸，而不是留给读代码的人自觉。
  if (options.routes !== undefined && !fakeAuth) {
    throw new Error(
      [
        'createTestApp：传了 `routes`（真实路由）却没有显式 `fakeAuth: true`。',
        '测试基座在这里**拒绝猜**：伪造 actor 与真鉴权写的是同一个 setActor 状态机，',
        '默认开启会把待验的鉴权替换成夹具。请显式选一种口径：',
        '  · 用夹具测业务：`fakeAuth: true`（然后 `inject({ actor })` 才是伪造调用方）；',
        '  · 测真鉴权：不传 fakeAuth，并在 `headers` 里放真 token（此时不许 `inject({ actor })`）。',
      ].join('\n'),
    )
  }

  const app = buildApp({ config: options.config })
  if (options.db !== undefined) app.decorate('db', options.db)

  if (fakeAuth) {
    // 挂在根实例上：`installRequestContext` 先建的上下文，`setActor` 复用同一个
    app.addHook('onRequest', async (request) => {
      if (authState.actor !== null) setActor(request, authState.actor)
    })
  }

  if (options.routes !== undefined) {
    await options.routes(app, options.config)
  }
  // inject 会自动等就绪；显式 ready 让「注册失败」在构造期就炸，而不是在第一个用例里
  await app.ready()

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    await app.close()
  }

  const inject = async (injectOptions: InjectOptions): Promise<InjectResponse> => {
    const previous = authState.actor
    const headers: Record<string, string> = { ...(injectOptions.headers ?? {}) }
    const cookie = buildCookieHeader(injectOptions.cookies)
    if (cookie !== null) headers.cookie = cookie
    if (injectOptions.actor !== null && injectOptions.actor !== undefined) {
      // 守卫②：没开 fakeAuth 时**不许**伪造身份（也不许静默忽略 —— 静默会让用例看起来
      // 「带着身份请求」而实际未认证，失败现场离真因很远）。见文件头「会话 / actor」。
      if (!fakeAuth) {
        throw new Error(
          `inject({ actor }) 被拒：本 App 未开 fakeAuth（默认 false），伪造身份必须显式选择。` +
            `要么在 useTestApp/createTestApp 里传 fakeAuth: true，要么改用真 token 走 headers。`,
        )
      }
      authState.actor = toActor(injectOptions.actor)
    }
    try {
      const request = {
        method: injectOptions.method ?? 'GET',
        url: injectOptions.url,
        headers,
        remoteAddress: injectOptions.remoteAddress ?? FAKE_IP,
        ...(injectOptions.payload === undefined ? {} : { payload: injectOptions.payload }),
      }
      // 结构上就是 light-my-request 的 `HTTPInjectOptions`；不 import 该包
      // （它只是 fastify 的传递依赖，测试侧不该直连 fastify 的内部依赖）
      return (await app.inject(request as never)) as InjectResponse
    } finally {
      authState.actor = previous
    }
  }

  const withActor = (
    method: string,
    url: string,
    payload: unknown,
    rest: Omit<InjectOptions, 'url' | 'method' | 'payload'> | undefined,
  ): Promise<InjectResponse> => {
    const merged: InjectOptions = { ...(rest ?? {}), method, url }
    if (payload !== undefined) merged.payload = payload
    return inject(merged)
  }

  return {
    app,
    config: options.config,
    inject,
    get: (url, rest) => withActor('GET', url, undefined, rest),
    post: (url, payload, rest) => withActor('POST', url, payload, rest),
    put: (url, payload, rest) => withActor('PUT', url, payload, rest),
    patch: (url, payload, rest) => withActor('PATCH', url, payload, rest),
    del: (url, rest) => withActor('DELETE', url, undefined, rest),
    close,
  }
}

export interface TestAppHandle {
  /** 就绪的 App（`beforeAll` 之后可用）。 */
  readonly app: FastifyInstance
  readonly config: AppConfig
  readonly testApp: TestApp
  inject(options: InjectOptions): Promise<InjectResponse>
  get: TestApp['get']
  post: TestApp['post']
  put: TestApp['put']
  patch: TestApp['patch']
  del: TestApp['del']
  close(): Promise<void>
}

/**
 * vitest 包装：`beforeAll` 装配 + `afterAll` 关闭。
 *
 * ```ts
 * const t = useTestDatabase()
 * const api = useTestApp({ database: t })
 * it('GET /healthz', async () => {
 *   const res = await api.get('/healthz')
 *   expect(res.statusCode).toBe(200)
 * })
 * ```
 */
export function useTestApp(options: UseTestAppOptions): TestAppHandle {
  let ready: TestApp | null = null
  const assertReady = (): TestApp => {
    if (ready === null) {
      throw new Error('测试 App 尚未就绪：请先等 beforeAll（useTestApp 默认已注册）')
    }
    return ready
  }
  const handle: TestAppHandle = {
    get app(): FastifyInstance {
      return assertReady().app
    },
    get config(): AppConfig {
      return assertReady().config
    },
    get testApp(): TestApp {
      return assertReady()
    },
    inject: (injectOptions) => assertReady().inject(injectOptions),
    get: (url, rest) => assertReady().get(url, rest),
    post: (url, payload, rest) => assertReady().post(url, payload, rest),
    put: (url, payload, rest) => assertReady().put(url, payload, rest),
    patch: (url, payload, rest) => assertReady().patch(url, payload, rest),
    del: (url, rest) => assertReady().del(url, rest),
    async close(): Promise<void> {
      if (ready === null) return
      await ready.close()
    },
  }

  beforeAll(async () => {
    const source = options.database
    const database: TestDatabase | undefined =
      source === undefined
        ? undefined
        : 'ready' in source
          ? await source.ready
          : source
    const config = options.config ?? database?.config
    if (config === undefined) {
      throw new Error(
        [
          'useTestApp/createTestApp 缺配置：必须传 `database`（推荐，来自 createTestDatabase 的隔离库）',
          '或显式 `config`（AppConfig）。测试绝不回落到 dev 的 process.env —— 那会把用例指向 dev 库。',
        ].join('\n'),
      )
    }
    ready = await createTestApp({
      config,
      db: options.db ?? database?.db,
      routes: options.routes,
      fakeAuth: options.fakeAuth,
    })
  })

  if (options.autoCleanup !== false) {
    afterAll(async () => {
      await handle.close()
    })
  }

  return handle
}