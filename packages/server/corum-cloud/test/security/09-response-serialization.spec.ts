import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { buildApp } from '../../src/app.js'
import { DEFAULT_GATE_PROFILE, type AppConfig } from '../../src/config.js'
import { DEFAULT_RATE_LIMITS } from '../../src/http/rate-limit.js'
import { DEFAULT_SECURITY_HEADERS } from '../../src/http/security-headers.js'
import {
  FORBIDDEN_RESPONSE_FIELDS,
  isForbiddenFieldName,
  mayContainForbiddenField,
  normalizeFieldName,
  stripForbiddenResponseFields,
} from '../../src/http/serialize.js'
import { TEST_MONITORING_CONFIG, TEST_READINESS_CONFIG, TEST_UPSTREAM_CONFIG } from '../helpers/config.js'

/**
 * SEC‑5④ 的**兜底层**回归（`src/http/serialize.ts`）。
 *
 * 分工（两条腿互相呼应，不是重复）：
 *  - `test/security/07-response-fields.spec.ts` 是**扫描腿**：把真端点、真数据跑一遍，
 *    递归遍历响应键路径，断言禁列不存在。它测的是「今天的出参」；
 *  - 本文件是**兜底腿**：直接验证 `onSend` 那层守卫真的会剥掉
 *    `password_hash` / `token_hash` / `inner`（含驼峰、嵌套、数组），并且
 *    **不会**误伤二进制与空体响应 —— 即「哪天有人 `return row`，还有没有最后一道网」。
 *
 * 为什么不需要数据库：探针路由只 `return` 一个**形状像 drizzle 行**的假对象，
 * 不触达任何表（与 `test/security-headers.spec.ts` 同一手法）。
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
  const dir = mkdtempSync(join(tmpdir(), 'corum-serialize-'))
  storageRoots.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of storageRoots) rmSync(dir, { recursive: true, force: true })
})

function makeConfig(): AppConfig {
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
      keyId: 'serialize-kid',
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
    security: DEFAULT_SECURITY_HEADERS,
    // MK-UP / OPS-2 的新增段（本文件不测；缺省值一处维护在 ../helpers/config.ts）
    upstream: TEST_UPSTREAM_CONFIG,
    monitoring: TEST_MONITORING_CONFIG,
    // OPS-2①：/readyz 存储探针是真往返（写+删），测试里关掉成功缓存（见 helpers/config.ts）
    readiness: TEST_READINESS_CONFIG,
  }
}

describe('SEC-5④ 出参兜底：键名归一化与禁列判定', () => {
  it('禁列清单是单一事实源，且驼峰/下划线/连字符都归一到同一形态', () => {
    expect([...FORBIDDEN_RESPONSE_FIELDS]).toEqual(['password_hash', 'token_hash', 'inner'])
    expect(normalizeFieldName('passwordHash')).toBe('password_hash')
    expect(normalizeFieldName('Password_Hash')).toBe('password_hash')
    expect(normalizeFieldName('token-hash')).toBe('token_hash')
    expect(normalizeFieldName('inner')).toBe('inner')

    for (const name of ['password_hash', 'passwordHash', 'PASSWORD_HASH', 'token_hash', 'tokenHash', 'inner', 'INNER']) {
      expect(isForbiddenFieldName(name), name).toBe(true)
    }
    for (const name of ['password', 'token_hash_id', 'innerHTML', 'displayName']) {
      expect(isForbiddenFieldName(name), name).toBe(false)
    }
  })

  it('递归剥离：嵌套对象 / 数组元素 / 深层键，其余字段逐个保留', () => {
    const row = {
      id: 'u-1',
      email: 'a@b.test',
      password_hash: '$argon2id$v=19$m=1$c2FsdA$aGFzaA',
      tokens: [{ id: 't-1', tokenHash: 'deadbeef', rotated: false }],
      nested: { user: { inner: { stack: 'SECRET' }, displayName: '张三' } },
    }
    const stripped = stripForbiddenResponseFields(row)
    expect(stripped).toEqual({
      id: 'u-1',
      email: 'a@b.test',
      tokens: [{ id: 't-1', rotated: false }],
      nested: { user: { displayName: '张三' } },
    })
    // 不改原对象（纯函数）
    expect(row.password_hash).toContain('$argon2')
  })

  it('子串预筛：没有禁列词根的响应体不必重新序列化', () => {
    expect(mayContainForbiddenField('{"ok":true,"version":"9.9.9"}')).toBe(false)
    expect(mayContainForbiddenField('{"user":{"password_hash":"x"}}')).toBe(true)
    expect(mayContainForbiddenField('{"details":{"inner":{}}}')).toBe(true)
  })
})

describe('SEC-5④ 出参兜底：装配后的 onSend 守卫', () => {
  it('像 drizzle 行的出参在出站前被剥掉禁列（其余键与形状不变）', async () => {
    const app = buildApp({ config: makeConfig() })
    app.get('/__probe/leak', async () => ({
      user: {
        id: 'u-1',
        email: 'a@b.test',
        password_hash: '$argon2id$v=19$m=1$c2FsdA$aGFzaA',
      },
      sessions: [{ id: 't-1', tokenHash: 'deadbeefdeadbeef' }],
      error: { code: 'boom', inner: { stack: 'SECRET-STACK' } },
      kept: 'value',
    }))
    try {
      await app.ready()
      const res = await app.inject({ method: 'GET', url: '/__probe/leak' })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual({
        user: { id: 'u-1', email: 'a@b.test' },
        sessions: [{ id: 't-1' }],
        error: { code: 'boom' },
        kept: 'value',
      })
      expect(res.body).not.toContain('$argon2')
      expect(res.body).not.toContain('SECRET-STACK')
    } finally {
      await app.close()
    }
  })

  it('二进制响应（octet-stream）与空体 204 原样放行，绝不被 JSON 解析触碰', async () => {
    const app = buildApp({ config: makeConfig() })
    const binary = Buffer.from('password_hash: this-is-a-tarball-byte-sequence', 'utf8')
    app.get('/__probe/binary', async (_request, reply) => {
      return reply.code(200).type('application/octet-stream').send(binary)
    })
    app.delete('/__probe/empty', async (_request, reply) => reply.code(204).send())
    try {
      await app.ready()
      const binaryRes = await app.inject({ method: 'GET', url: '/__probe/binary' })
      expect(binaryRes.statusCode).toBe(200)
      expect(binaryRes.rawPayload.equals(binary)).toBe(true)

      const emptyRes = await app.inject({ method: 'DELETE', url: '/__probe/empty' })
      expect(emptyRes.statusCode).toBe(204)
      expect(emptyRes.body).toBe('')
    } finally {
      await app.close()
    }
  })

  it('健康探针（真实端点）不被这一层改变形状', async () => {
    const app = buildApp({ config: makeConfig() })
    try {
      await app.ready()
      const res = await app.inject({ method: 'GET', url: '/healthz' })
      expect(res.statusCode).toBe(200)
      expect(Object.keys(res.json()).sort()).toEqual([
        'ok',
        'service',
        'uptimeSeconds',
        'version',
      ])
    } finally {
      await app.close()
    }
  })
})