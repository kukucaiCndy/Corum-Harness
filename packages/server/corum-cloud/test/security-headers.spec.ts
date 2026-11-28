import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { FastifyInstance } from 'fastify'
import { afterAll, describe, expect, it } from 'vitest'

import { buildApp } from '../src/app.js'
import {
  DEFAULT_GATE_PROFILE,
  ConfigError,
  loadConfig,
  type AppConfig,
} from '../src/config.js'
import { DEFAULT_RATE_LIMITS } from '../src/http/rate-limit.js'
import {
  CORS_ALLOW_ORIGIN_HEADER,
  CORS_ALLOW_CREDENTIALS_HEADER,
  CORS_ALLOW_METHODS_HEADER,
  CSP_HEADER,
  DEFAULT_HSTS_MAX_AGE_SECONDS,
  DEFAULT_SECURITY_HEADERS,
  FORWARDED_PROTO_HEADER,
  HSTS_HEADER,
  HTML_CONTENT_SECURITY_POLICY,
  HTTPS_REDIRECT_STATUS_CODE,
  buildHstsHeaderValue,
  forwardedProtoOf,
  httpsRedirectTarget,
  installSecurityHeaders,
  isHttpsEffective,
  resolveSecurityHeadersConfig,
  type SecurityHeadersConfig,
} from '../src/http/security-headers.js'
import { TEST_MONITORING_CONFIG, TEST_READINESS_CONFIG, TEST_UPSTREAM_CONFIG } from './helpers/config.js'

/**
 * SEC‑3（传输与浏览器面安全头）的回归用例。
 *
 * 四条判据逐条对应 `steps/step-08-security-closeout.md` 的 SEC‑3①..④：
 *  ① `x-forwarded-proto: http|ws` ⇒ **308 到 https**，Location 保留 path + query；
 *     **没有该头** ⇒ 不跳（dev / 内网直连的形态；也是 `trustProxy: false` 的配套口径）；
 *  ② https 有效的响应带 `Strict-Transport-Security`（`max-age` 默认 1 年）；
 *  ③ CORS：默认**一枚头都不发**（= 全拒，`*` 在配置解析期就炸）；白名单精确回显；
 *  ④ 所有 `text/html` 响应带 CSP（`default-src 'self'` 起头），且**页面原文里没有 `<script>`**、
 *     没有内联事件处理属性 —— 「响应头 + 页面扫描」双证。
 *
 * 为什么这些用例不需要数据库：全部走**匿名**请求（不会触达用户/会话表），
 * 且用的是 `buildApp()` 真装配（不是自建 Fastify）—— 真钩子、真路由、真错误页。
 * 存储根目录指到临时目录（`onReady` 会建它，别写进仓库的 `var/`）。
 */

const keyPair = (() => {
  const pair = generateKeyPairSync('ed25519')
  return {
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  }
})()

const storageRoots: string[] = []

function makeStorageRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'corum-headers-'))
  storageRoots.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of storageRoots) rmSync(dir, { recursive: true, force: true })
})

/** 测试用 `AppConfig`（只有 HTTP 层会读到的段；安全头段可逐项覆盖）。 */
function makeConfig(security: Partial<SecurityHeadersConfig> = {}): AppConfig {
  return {
    service: 'corum-cloud',
    version: '9.9.9',
    nodeEnv: 'test',
    host: '127.0.0.1',
    port: 0,
    logLevel: 'silent',
    databaseUrl: 'postgresql://test@127.0.0.1:5432/test',
    databaseUrlApp: 'postgresql://test@127.0.0.1:5432/test',
    jwt: {
      algorithm: 'EdDSA',
      keyId: 'headers-kid',
      issuer: 'test-iss',
      audience: 'test-aud',
      accessTtlSeconds: 900,
      privateKey: keyPair.privateKey,
      publicKey: keyPair.publicKey,
      verifyKeys: [],
    },
    ipHashSalt: 'x'.repeat(32),
    storage: { driver: 'local', localRoot: makeStorageRoot(), s3: null },
    mail: {
      driver: 'log',
      smtpHost: '127.0.0.1',
      smtpPort: 1025,
      from: 'noreply@test.local',
      uiUrl: 'http://127.0.0.1:8025',
    },
    jobs: { tickIntervalMs: 30_000 },
    rateLimits: DEFAULT_RATE_LIMITS,
    // C.1 的宿主版本基准：本文件不测门禁 ⇒ 不给（null = 该判据降级跳过，与生产未配 env 时一致）
    gate: { profile: DEFAULT_GATE_PROFILE, hostVersion: null },
    retention: {
      deletionGraceDays: 14,
      auditRetentionDays: 365,
      downloadEventsRetentionDays: 90,
    },
    security: { ...DEFAULT_SECURITY_HEADERS, ...security },
    // MK-UP / OPS-2 的新增段（本文件不测；缺省值一处维护在 helpers/config.ts）
    upstream: TEST_UPSTREAM_CONFIG,
    monitoring: TEST_MONITORING_CONFIG,
    // OPS-2①：/readyz 存储探针是真往返（写+删），测试里关掉成功缓存（见 helpers/config.ts）
    readiness: TEST_READINESS_CONFIG,
  }
}

/** 建一个 app、跑 `run`、关掉（pool 归 buildApp 自己关）。 */
async function withApp(
  security: Partial<SecurityHeadersConfig>,
  run: (app: FastifyInstance) => Promise<void>,
): Promise<void> {
  const app = buildApp({ config: makeConfig(security) })
  try {
    await app.ready()
    await run(app)
  } finally {
    await app.close()
  }
}

/** 取单个响应头（light-my-request 的 headers 是小写键）。 */
function headerOf(res: { headers: Record<string, unknown> }, name: string): string | undefined {
  const value = res.headers[name]
  if (value === undefined) return undefined
  return Array.isArray(value) ? value.map(String).join(', ') : String(value)
}

// ───────────────────────── ① http → https 308 ─────────────────────────

describe('SEC-3① http → https 308（按 x-forwarded-proto 判定）', () => {
  it('x-forwarded-proto: http ⇒ 308 到 https，Location 保留 path 与 query', async () => {
    await withApp({}, async (app) => {
      const res = await app.inject({
        method: 'GET',
        url: '/login?notice=reset&next=%2Faccount',
        headers: { host: 'app.example.com', [FORWARDED_PROTO_HEADER]: 'http' },
      })
      expect(res.statusCode).toBe(HTTPS_REDIRECT_STATUS_CODE)
      expect(headerOf(res, 'location')).toBe(
        'https://app.example.com/login?notice=reset&next=%2Faccount',
      )
    })
  })

  it('API 面同样 308（转发的方法与体保留语义由 308 本身保证，未被业务处理）', async () => {
    await withApp({}, async (app) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'a@b.test', password: 'x' },
        headers: {
          host: 'app.example.com',
          [FORWARDED_PROTO_HEADER]: 'http',
          'content-type': 'application/json',
        },
      })
      expect(res.statusCode).toBe(HTTPS_REDIRECT_STATUS_CODE)
      expect(headerOf(res, 'location')).toBe('https://app.example.com/api/v1/auth/login')
      // 没有被业务层处理（真处理会是 400/401 的信封，不是 308 空体）
      expect(res.body).toBe('')
    })
  })

  it('x-forwarded-proto: https ⇒ 不重定向', async () => {
    await withApp({}, async (app) => {
      const res = await app.inject({
        method: 'GET',
        url: '/login',
        headers: { host: 'app.example.com', [FORWARDED_PROTO_HEADER]: 'https' },
      })
      expect(res.statusCode).toBe(200)
      expect(headerOf(res, 'location')).toBeUndefined()
    })
  })

  it('没有该头 ⇒ 视为直连（dev / 内网），不重定向', async () => {
    await withApp({}, async (app) => {
      const res = await app.inject({ method: 'GET', url: '/healthz' })
      expect(res.statusCode).toBe(200)
      expect(headerOf(res, 'location')).toBeUndefined()
    })
  })

  it('多值头取左值（https, http ⇒ 视为 https，不跳；避免反代追加造成死循环）', async () => {
    await withApp({}, async (app) => {
      const res = await app.inject({
        method: 'GET',
        url: '/healthz',
        headers: { host: 'app.example.com', [FORWARDED_PROTO_HEADER]: 'https, http' },
      })
      expect(res.statusCode).toBe(200)
    })
  })

  it('未识别的协议值（ftp）不跳转（不猜）', async () => {
    await withApp({}, async (app) => {
      const res = await app.inject({
        method: 'GET',
        url: '/healthz',
        headers: { host: 'app.example.com', [FORWARDED_PROTO_HEADER]: 'ftp' },
      })
      expect(res.statusCode).toBe(200)
    })
  })

  it('ws ⇒ 308（WebSocket 的明文协议同等对待）', async () => {
    await withApp({}, async (app) => {
      const res = await app.inject({
        method: 'GET',
        url: '/healthz',
        headers: { host: 'app.example.com', [FORWARDED_PROTO_HEADER]: 'ws' },
      })
      expect(res.statusCode).toBe(HTTPS_REDIRECT_STATUS_CODE)
      expect(headerOf(res, 'location')).toBe('https://app.example.com/healthz')
    })
  })

  it('Host 的 :80 在 https 目标里被丢掉，其它端口原样保留', async () => {
    await withApp({}, async (app) => {
      const defaultPort = await app.inject({
        method: 'GET',
        url: '/login',
        headers: { host: 'app.example.com:80', [FORWARDED_PROTO_HEADER]: 'http' },
      })
      expect(headerOf(defaultPort, 'location')).toBe('https://app.example.com/login')

      const customPort = await app.inject({
        method: 'GET',
        url: '/login',
        headers: { host: 'app.example.com:8443', [FORWARDED_PROTO_HEADER]: 'http' },
      })
      expect(headerOf(customPort, 'location')).toBe('https://app.example.com:8443/login')
    })
  })

  it('Host 形状不合法（含路径/空白）⇒ 不跳转（location 注入面）', async () => {
    await withApp({}, async (app) => {
      const res = await app.inject({
        method: 'GET',
        url: '/healthz',
        headers: { host: 'app.example.com/evil', [FORWARDED_PROTO_HEADER]: 'http' },
      })
      expect(res.statusCode).toBe(200)
      expect(headerOf(res, 'location')).toBeUndefined()
    })
  })

  it('SECURITY_ENFORCE_HTTPS=false ⇒ 由反代强制，服务端不跳（口径可配）', async () => {
    await withApp({ enforceHttps: false }, async (app) => {
      const res = await app.inject({
        method: 'GET',
        url: '/login',
        headers: { host: 'app.example.com', [FORWARDED_PROTO_HEADER]: 'http' },
      })
      expect(res.statusCode).toBe(200)
      expect(headerOf(res, 'location')).toBeUndefined()
    })
  })
})

// ───────────────────────── ② HSTS ─────────────────────────

describe('SEC-3② HSTS（只在 https 有效的响应上下发）', () => {
  it('x-forwarded-proto: https ⇒ Strict-Transport-Security: max-age=31536000', async () => {
    await withApp({}, async (app) => {
      const res = await app.inject({
        method: 'GET',
        url: '/healthz',
        headers: { host: 'app.example.com', [FORWARDED_PROTO_HEADER]: 'https' },
      })
      expect(headerOf(res, HSTS_HEADER)).toBe(`max-age=${DEFAULT_HSTS_MAX_AGE_SECONDS}`)
      expect(DEFAULT_HSTS_MAX_AGE_SECONDS).toBe(31_536_000)
    })
  })

  it('明文直连（无该头）不下发 HSTS（RFC 6797 §8.1：UA 也会忽略）', async () => {
    await withApp({}, async (app) => {
      const res = await app.inject({ method: 'GET', url: '/healthz' })
      expect(headerOf(res, HSTS_HEADER)).toBeUndefined()
    })
  })

  it('includeSubDomains 开关生效', async () => {
    await withApp({ hstsIncludeSubDomains: true, hstsMaxAgeSeconds: 600 }, async (app) => {
      const res = await app.inject({
        method: 'GET',
        url: '/healthz',
        headers: { [FORWARDED_PROTO_HEADER]: 'https' },
      })
      expect(headerOf(res, HSTS_HEADER)).toBe('max-age=600; includeSubDomains')
    })
  })

  it('buildHstsHeaderValue 与配置一致（纯函数）', () => {
    expect(buildHstsHeaderValue({ ...DEFAULT_SECURITY_HEADERS, hstsMaxAgeSeconds: 0 })).toBe(
      'max-age=0',
    )
  })
})

// ───────────────────────── ③ CORS ─────────────────────────

describe('SEC-3③ CORS（默认全拒；白名单精确回显；禁 *）', () => {
  it('默认：任何 Origin 都不回 access-control-allow-origin（不是 *）', async () => {
    await withApp({}, async (app) => {
      const res = await app.inject({
        method: 'GET',
        url: '/healthz',
        headers: { origin: 'https://evil.example' },
      })
      expect(res.statusCode).toBe(200)
      expect(headerOf(res, CORS_ALLOW_ORIGIN_HEADER)).toBeUndefined()
      expect(headerOf(res, CORS_ALLOW_CREDENTIALS_HEADER)).toBeUndefined()
    })
  })

  it('白名单命中 ⇒ 精确回显该 origin + Vary: origin（永不发 *）', async () => {
    await withApp({ corsAllowedOrigins: ['https://ops.example.test'] }, async (app) => {
      const res = await app.inject({
        method: 'GET',
        url: '/healthz',
        headers: { origin: 'https://ops.example.test' },
      })
      expect(headerOf(res, CORS_ALLOW_ORIGIN_HEADER)).toBe('https://ops.example.test')
      expect(headerOf(res, 'vary')).toContain('origin')
    })
  })

  it('白名单外的 origin ⇒ 不加头（浏览器侧被同源策略挡住）', async () => {
    await withApp({ corsAllowedOrigins: ['https://ops.example.test'] }, async (app) => {
      const res = await app.inject({
        method: 'GET',
        url: '/healthz',
        headers: { origin: 'https://evil.example' },
      })
      expect(headerOf(res, CORS_ALLOW_ORIGIN_HEADER)).toBeUndefined()
    })
  })

  it('预检 OPTIONS（白名单命中）⇒ 204 + allow-methods', async () => {
    await withApp({ corsAllowedOrigins: ['https://ops.example.test'] }, async (app) => {
      const res = await app.inject({
        method: 'OPTIONS',
        url: '/api/v1/me',
        headers: { origin: 'https://ops.example.test' },
      })
      expect(res.statusCode).toBe(204)
      expect(headerOf(res, CORS_ALLOW_ORIGIN_HEADER)).toBe('https://ops.example.test')
      expect(headerOf(res, CORS_ALLOW_METHODS_HEADER)).toContain('PATCH')
    })
  })

  it('预检 OPTIONS（白名单为空）⇒ 不放行（现象仍是 404，与"没有 CORS 面"一致）', async () => {
    await withApp({}, async (app) => {
      const res = await app.inject({
        method: 'OPTIONS',
        url: '/api/v1/me',
        headers: { origin: 'https://evil.example' },
      })
      expect(res.statusCode).not.toBe(204)
      expect(headerOf(res, CORS_ALLOW_ORIGIN_HEADER)).toBeUndefined()
    })
  })

  it('CORS_ALLOWED_ORIGINS=* ⇒ 启动期炸（不是静默放行，也不是静默忽略）', () => {
    expect(() => resolveSecurityHeadersConfig({ CORS_ALLOWED_ORIGINS: '*' })).toThrowError(
      /不接受 \*/,
    )
  })

  it('白名单条目形状不合法（带路径 / 尾斜杠 / 通配子域）⇒ 启动期炸', () => {
    for (const bad of ['https://ops.example.test/admin', 'https://ops.example.test/', 'https://*.example.test']) {
      expect(() => resolveSecurityHeadersConfig({ CORS_ALLOWED_ORIGINS: bad })).toThrowError(
        ConfigError,
      )
    }
  })

  it('白名单解析：去空白、去重、大小写归一', () => {
    const config = resolveSecurityHeadersConfig({
      CORS_ALLOWED_ORIGINS: ' https://Ops.Example.Test , https://ops.example.test,https://b.test:8443 ',
    })
    expect(config.corsAllowedOrigins).toEqual([
      'https://ops.example.test',
      'https://b.test:8443',
    ])
  })

  it('缺省 env ⇒ 与 DEFAULT_SECURITY_HEADERS 完全一致', () => {
    expect(resolveSecurityHeadersConfig({})).toEqual(DEFAULT_SECURITY_HEADERS)
  })
})

// ───────────────────────── ④ 页面 CSP ─────────────────────────

describe('SEC-3④ admin / 网页面 CSP + 无内联未签名脚本', () => {
  /** 匿名可达的页面（含错误页与 admin 的鉴权失败页：它们同样是被浏览器渲染的 HTML）。 */
  const PAGES = [
    '/login',
    '/register',
    '/forgot',
    '/reset-password',
    '/reset',
    '/terms',
    '/privacy',
    '/error/unknown_code',
    '/admin',
  ] as const

  it('每个 HTML 响应都带 CSP，且以 default-src \'self\' 打头', async () => {
    await withApp({}, async (app) => {
      for (const url of PAGES) {
        const res = await app.inject({ method: 'GET', url })
        expect(res.headers['content-type'], `${url} 应是 HTML`).toMatch(/text\/html/)
        const csp = headerOf(res, CSP_HEADER)
        expect(csp, `${url} 缺 CSP`).toBeDefined()
        expect(csp).toBe(HTML_CONTENT_SECURITY_POLICY)
        expect(csp?.startsWith("default-src 'self'")).toBe(true)
        // script-src 必须**没有** 'unsafe-inline' / 'unsafe-eval'（内联脚本一律不许）
        expect(csp).toContain("script-src 'self'")
        expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/)
        expect(csp).not.toMatch(/script-src[^;]*unsafe-eval/)
      }
    })
  })

  it('JSON 响应不带 CSP（CSP 只对文档有意义）', async () => {
    await withApp({}, async (app) => {
      const res = await app.inject({ method: 'GET', url: '/healthz' })
      expect(res.headers['content-type']).toMatch(/application\/json/)
      expect(headerOf(res, CSP_HEADER)).toBeUndefined()
    })
  })

  it('页面原文里没有 <script>、没有内联事件处理属性、没有外域资源', async () => {
    await withApp({}, async (app) => {
      for (const url of PAGES) {
        const res = await app.inject({ method: 'GET', url })
        expect(res.body, `${url} 含 <script`).not.toContain('<script')
        expect(res.body, `${url} 含 javascript: URL`).not.toContain('javascript:')
        expect(res.body, `${url} 含内联事件处理`).not.toMatch(/\son[a-z]{3,}\s*=/i)
        expect(res.body, `${url} 引了外域资源`).not.toMatch(/\ssrc=["']https?:/i)
      }
    })
  })

  it('模板源码里也没有 <script>（注释行除外）', () => {
    const roots = [
      new URL('../src/web/', import.meta.url),
      new URL('../src/domains/auth/templates.ts', import.meta.url),
    ]
    const offenders: string[] = []
    for (const root of roots) {
      const files = root.pathname.endsWith('.ts')
        ? [root.pathname]
        : readdirSync(root, { recursive: true, encoding: 'utf8' })
            .filter((name) => name.endsWith('.ts'))
            .map((name) => join(root.pathname, name))
      for (const file of files) {
        const lines = readFileSync(file, 'utf8').split('\n')
        for (const [index, line] of lines.entries()) {
          const trimmed = line.trim()
          // 注释里的 `<script` 是文档（"零 <script>" 的口径说明），不是产出物
          if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) {
            continue
          }
          if (line.includes('<script')) offenders.push(`${file}:${index + 1}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it('nosniff / referrer-policy 在**所有**响应上下发（含错误信封与 404）', async () => {
    await withApp({}, async (app) => {
      const health = await app.inject({ method: 'GET', url: '/healthz' })
      const missing = await app.inject({ method: 'GET', url: '/api/v1/definitely-not-a-route' })
      for (const res of [health, missing]) {
        expect(headerOf(res, 'x-content-type-options')).toBe('nosniff')
        expect(headerOf(res, 'referrer-policy')).toBe('no-referrer')
      }
      expect(missing.statusCode).toBe(404)
    })
  })
})

// ───────────────────────── 纯函数 / 配置面 ─────────────────────────

describe('SEC-3 装配面（纯函数与 env 解析）', () => {
  /** 最小 Fastify 之外的可测面：用真 app 的 `inject` 之外，还验一次钩子的独立性。 */
  it('forwardedProtoOf / isHttpsEffective / httpsRedirectTarget 的判定矩阵', () => {
    const make = (headers: Record<string, string>, protocol = 'http') =>
      ({ headers, protocol, url: '/p?q=1' }) as never
    expect(forwardedProtoOf(make({ [FORWARDED_PROTO_HEADER]: 'http' }))).toBe('http')
    expect(forwardedProtoOf(make({ [FORWARDED_PROTO_HEADER]: 'HTTPS' }))).toBe('https')
    expect(forwardedProtoOf(make({}))).toBeNull()
    expect(isHttpsEffective(make({ [FORWARDED_PROTO_HEADER]: 'https' }))).toBe(true)
    expect(isHttpsEffective(make({ [FORWARDED_PROTO_HEADER]: 'http' }))).toBe(false)
    // 没有该头时看真实传输（TLS 直连的部署形态）
    expect(isHttpsEffective(make({}, 'https'))).toBe(true)
    expect(isHttpsEffective(make({}, 'http'))).toBe(false)
    expect(httpsRedirectTarget(make({ host: 'a.test', [FORWARDED_PROTO_HEADER]: 'http' }))).toBe(
      'https://a.test/p?q=1',
    )
    expect(httpsRedirectTarget(make({ host: 'a.test' }))).toBeNull()
  })

  it('HSTS_MAX_AGE_SECONDS / SECURITY_ENFORCE_HTTPS 走 env（并校验类型）', () => {
    expect(
      resolveSecurityHeadersConfig({ HSTS_MAX_AGE_SECONDS: '86400', SECURITY_ENFORCE_HTTPS: 'false' }),
    ).toEqual({
      enforceHttps: false,
      hstsMaxAgeSeconds: 86_400,
      hstsIncludeSubDomains: false,
      corsAllowedOrigins: [],
    })
    expect(() => resolveSecurityHeadersConfig({ HSTS_MAX_AGE_SECONDS: 'soon' })).toThrowError(
      ConfigError,
    )
    expect(() => resolveSecurityHeadersConfig({ SECURITY_ENFORCE_HTTPS: 'maybe' })).toThrowError(
      ConfigError,
    )
  })

  it('loadConfig 把安全头段挂进 AppConfig.security（不做第二份真值）', () => {
    const config = loadConfig({
      DATABASE_URL: 'postgresql://corum@127.0.0.1:5433/corum_dev',
      JWT_KEY_ID: 'kids-1',
      JWT_PRIVATE_KEY: keyPair.privateKey,
      JWT_PUBLIC_KEY: keyPair.publicKey,
      JWT_ISSUER: 'iss',
      JWT_AUDIENCE: 'aud',
      IP_HASH_SALT: 'y'.repeat(32),
      CORS_ALLOWED_ORIGINS: 'https://ops.example.test',
      HSTS_MAX_AGE_SECONDS: '3600',
    })
    expect(config.security.corsAllowedOrigins).toEqual(['https://ops.example.test'])
    expect(config.security.hstsMaxAgeSeconds).toBe(3600)
    expect(config.security.enforceHttps).toBe(true)
    expect(config.jwt.verifyKeys).toEqual([])
  })

  it('installSecurityHeaders 直接装在裸 Fastify 上也成立（钩子不依赖业务装配）', async () => {
    const { default: Fastify } = await import('fastify')
    const app = Fastify({ logger: false })
    installSecurityHeaders(app, { ...DEFAULT_SECURITY_HEADERS, corsAllowedOrigins: ['https://a.test'] })
    app.get('/x', async () => ({ ok: true }))
    const res = await app.inject({
      method: 'GET',
      url: '/x',
      headers: { origin: 'https://a.test', [FORWARDED_PROTO_HEADER]: 'https' },
    })
    expect(headerOf(res, HSTS_HEADER)).toBe('max-age=31536000')
    expect(headerOf(res, CORS_ALLOW_ORIGIN_HEADER)).toBe('https://a.test')
    await app.close()
  })
})