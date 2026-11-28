import { execFileSync } from 'node:child_process'
import { createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { SignJWT, decodeProtectedHeader, importPKCS8 } from 'jose'
import { parse as parseDotenv } from 'dotenv'
import { afterAll, describe, expect, it } from 'vitest'

import {
  ConfigError,
  parseJwtVerifyKeys,
  type AppConfig,
  type JwtVerifyKey,
} from '../../src/config.js'
import { createClock } from '../../src/domains/auth/clock.js'
import {
  ACCESS_TOKEN_ALGORITHMS,
  createTokenService,
  type TokenService,
} from '../../src/domains/auth/jwt.js'

/**
 * SEC‑7②（多 kid 并存 / 密钥轮换）的回归用例。
 *
 * 判据来自 `steps/step-08-security-closeout.md` 的 SEC‑7②④ 与 `README.md` §2.1 的轮换
 * runbook：**轮换期间新旧 token 都有效**。这里把 runbook 的五步拆成可断言的单元：
 *
 *  1. 轮换前：签出的 token 头里 kid = 旧值，旧配置验得过；
 *  2. 轮换期：`JWT_KEY_ID` 换新、旧公钥进 `JWT_VERIFY_KEYS` ⇒ **旧 token 仍验得过**，
 *     新签 token 的 kid 变新值且同样验得过（这条就是 SEC‑7② 的核心）；
 *  3. 未知 kid / 无 kid ⇒ 拒（不放行、不回落到"用当前钥再试一次"）；
 *  4. 算法白名单不被绕过（`alg: HS256` / `alg: none` 一律拒）；
 *  5. 轮换收口后（旧 kid 从集合删掉）旧 token 失效 —— 证明"删早了会废掉未过期 access"
 *     这句 runbook 警告是真的，而不是文档修辞；
 *  6. `scripts/rotate-jwt-key.mjs` 端到端：生成新钥并把旧公钥保留进仅验签集合，
 *     它的输出 env 直接喂给真配置解析后，旧 token 仍验得过。
 *
 * 纯离线：不碰数据库、不碰网络（密钥对现生成）。
 */

/**
 * 用例用的固定 UUID（契约 `cloudIdSchema = z.uuid()`：`sub` / `deviceId` 必须是 UUID，
 * 随手写 `'u-1'` 会被 claims 复核拒掉 —— 那是**契约**在说话，不是轮换逻辑）。
 */
const USER_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID_2 = '33333333-3333-4333-8333-333333333333'
const DEVICE_ID = '22222222-2222-4222-8222-222222222222'
const DEVICE_ID_2 = '44444444-4444-4444-8444-444444444444'

/** 用例的「现在」（固定值：过期断言不依赖真实时钟）。 */
const NOW_MS = Date.parse('2026-03-01T00:00:00.000Z')
const clock = createClock(() => NOW_MS)

const PKG_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const ROTATE_SCRIPT = fileURLToPath(new URL('../../scripts/rotate-jwt-key.mjs', import.meta.url))

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'corum-jwt-rotation-'))
  tempDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

interface KeyPairPems {
  privateKey: string
  publicKey: string
}

/** 现生成 Ed25519 密钥对（PEM；PKCS#8 + SPKI）。 */
function makeKeyPair(): KeyPairPems {
  const pair = generateKeyPairSync('ed25519')
  return {
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  }
}

/** 一套 jwt 配置（`TokenServiceOptions.config` 只要 `jwt` 段）。 */
function jwtConfig(
  keyPair: KeyPairPems,
  keyId: string,
  verifyKeys: readonly JwtVerifyKey[] = [],
): AppConfig['jwt'] {
  return {
    algorithm: 'EdDSA',
    keyId,
    issuer: 'corum-rotation-iss',
    audience: 'corum-rotation-aud',
    accessTtlSeconds: 900,
    privateKey: keyPair.privateKey,
    publicKey: keyPair.publicKey,
    verifyKeys,
  }
}

function serviceOf(config: AppConfig['jwt']): TokenService {
  return createTokenService({ config: { jwt: config }, clock })
}

/** 公钥 → base64 SPKI DER（`JWT_VERIFY_KEYS` 的条目形态）。 */
function toBase64Der(publicKeyPem: string): string {
  return createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' }).toString('base64')
}

describe('SEC-7② 多 kid 并存：轮换期新旧 token 都有效', () => {
  it('基线：签出的 token 头里 kid = 当前 JWT_KEY_ID，并能被同一配置验签', async () => {
    const oldPair = makeKeyPair()
    const before = serviceOf(jwtConfig(oldPair, 'kid-2026q1'))

    const signed = await before.sign({ userId: USER_ID, role: 'user', deviceId: DEVICE_ID })
    expect(decodeProtectedHeader(signed.token).kid).toBe('kid-2026q1')
    expect(decodeProtectedHeader(signed.token).alg).toBe(
      ACCESS_TOKEN_ALGORITHMS[0],
    )

    const verified = await before.verify(signed.token)
    expect(verified.ok).toBe(true)
  })

  it('轮换期：旧 kid 的 token 在新配置下**仍验签通过**（SEC-7② 的核心判据）', async () => {
    const oldPair = makeKeyPair()
    const newPair = makeKeyPair()

    // 轮换前签出的 access token（kid = 旧值）
    const oldService = serviceOf(jwtConfig(oldPair, 'kid-2026q1'))
    const oldToken = await oldService.sign({ userId: USER_ID, role: 'user', deviceId: DEVICE_ID })

    // 轮换后：签发钥换成新 kid，旧公钥进「仅验签」集合
    const rotated = serviceOf(
      jwtConfig(newPair, 'kid-2026q2', [{ keyId: 'kid-2026q1', publicKey: oldPair.publicKey }]),
    )
    expect(rotated.verifyKeyIds).toEqual(['kid-2026q2', 'kid-2026q1'])

    const verifiedOld = await rotated.verify(oldToken.token)
    expect(verifiedOld.ok).toBe(true)
    if (verifiedOld.ok) {
      expect(verifiedOld.claims.sub).toBe(USER_ID)
      expect(verifiedOld.claims.deviceId).toBe(DEVICE_ID)
    }

    // 同一实例签出的新 token：kid 变新值，且新配置也验得过
    const newToken = await rotated.sign({ userId: USER_ID_2, role: 'admin', deviceId: DEVICE_ID_2 })
    expect(decodeProtectedHeader(newToken.token).kid).toBe('kid-2026q2')
    const verifiedNew = await rotated.verify(newToken.token)
    expect(verifiedNew.ok).toBe(true)
    if (verifiedNew.ok) expect(verifiedNew.claims.sub).toBe(USER_ID_2)
  })

  it('轮换后**新**钥签的 token 旧配置验不过（证明 kid 选择真的按集合走）', async () => {
    const oldPair = makeKeyPair()
    const newPair = makeKeyPair()
    const oldService = serviceOf(jwtConfig(oldPair, 'kid-2026q1'))
    const newService = serviceOf(jwtConfig(newPair, 'kid-2026q2'))

    const newToken = await newService.sign({ userId: USER_ID_2, role: 'user', deviceId: DEVICE_ID_2 })
    const verified = await oldService.verify(newToken.token)
    expect(verified).toMatchObject({ ok: false, reason: 'invalid' })
  })

  it('未知 kid ⇒ 拒（detail 指出 kid，不放行也不回落到当前钥）', async () => {
    const currentPair = makeKeyPair()
    const service = serviceOf(
      jwtConfig(currentPair, 'kid-2026q2', [
        { keyId: 'kid-2026q1', publicKey: makeKeyPair().publicKey },
      ]),
    )

    // 用**当前私钥**签，但头里把 kid 伪造成集合外的值 —— 验签必须按 kid 查表后拒绝
    const forged = await new SignJWT({ deviceId: DEVICE_ID, role: 'user' })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'kid-ghost', typ: 'JWT' })
      .setIssuer('corum-rotation-iss')
      .setAudience('corum-rotation-aud')
      .setSubject(USER_ID)
      .setJti('jti-ghost')
      .setIssuedAt(NOW_MS / 1000)
      .setExpirationTime(NOW_MS / 1000 + 900)
      .sign(await importPKCS8(currentPair.privateKey, 'EdDSA'))

    const verified = await service.verify(forged)
    expect(verified.ok).toBe(false)
    if (!verified.ok) {
      expect(verified.reason).toBe('invalid')
      expect(verified.detail).toContain('kid-ghost')
    }
  })

  it('没有 kid 头的 token ⇒ 拒', async () => {
    const pair = makeKeyPair()
    const service = serviceOf(jwtConfig(pair, 'kid-2026q1'))
    const headerless = await new SignJWT({ deviceId: DEVICE_ID, role: 'user' })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'JWT' })
      .setIssuer('corum-rotation-iss')
      .setAudience('corum-rotation-aud')
      .setSubject(USER_ID)
      .setJti('jti-1')
      .setIssuedAt(NOW_MS / 1000)
      .setExpirationTime(NOW_MS / 1000 + 900)
      .sign(await importPKCS8(pair.privateKey, 'EdDSA'))

    const verified = await service.verify(headerless)
    expect(verified).toMatchObject({ ok: false, reason: 'invalid' })
    if (!verified.ok) expect(verified.detail).toContain('kid')
  })

  it('alg 白名单不被绕过：HS256（kid 命中也拒）与 alg:none 一律 invalid', async () => {
    const oldPair = makeKeyPair()
    const service = serviceOf(
      jwtConfig(makeKeyPair(), 'kid-2026q2', [
        { keyId: 'kid-2026q1', publicKey: oldPair.publicKey },
      ]),
    )
    const payload = {
      sub: USER_ID,
      iss: 'corum-rotation-iss',
      aud: 'corum-rotation-aud',
      deviceId: DEVICE_ID,
      role: 'admin',
      jti: 'jti-hs',
      iat: NOW_MS / 1000,
      exp: NOW_MS / 1000 + 900,
    }

    // ① 把 Ed25519 公钥当 HS256 密钥用（JWT 最老的 alg 混淆坑）：kid 是集合里真实存在的
    const hs256 = await new SignJWT({ deviceId: DEVICE_ID, role: 'admin' })
      .setProtectedHeader({ alg: 'HS256', kid: 'kid-2026q1', typ: 'JWT' })
      .setSubject(USER_ID)
      .setIssuer('corum-rotation-iss')
      .setAudience('corum-rotation-aud')
      .setJti('jti-hs')
      .setIssuedAt(NOW_MS / 1000)
      .setExpirationTime(NOW_MS / 1000 + 900)
      .sign(randomBytes(32))
    const hsVerified = await service.verify(hs256)
    expect(hsVerified.ok).toBe(false)
    if (!hsVerified.ok) expect(hsVerified.detail).toContain('HS256')

    // ② alg:none（无签名段）
    const b64 = (value: unknown): string =>
      Buffer.from(JSON.stringify(value)).toString('base64url')
    const noneToken = `${b64({ alg: 'none', kid: 'kid-2026q1', typ: 'JWT' })}.${b64(payload)}.`
    const noneVerified = await service.verify(noneToken)
    expect(noneVerified.ok).toBe(false)
    if (!noneVerified.ok) expect(noneVerified.detail).toContain('none')

    // ③ 垃圾串（不是 JWT）⇒ invalid 而不是抛
    expect(await service.verify('not-a-jwt')).toMatchObject({ ok: false, reason: 'invalid' })
  })

  it('过期判定不受多 kid 影响：旧 kid 的过期 token 仍是 expired（不是 invalid）', async () => {
    const oldPair = makeKeyPair()
    const oldService = serviceOf(jwtConfig(oldPair, 'kid-2026q1'))
    const expired = await oldService.sign({
      userId: USER_ID,
      role: 'user',
      deviceId: DEVICE_ID,
      ttlSeconds: -10,
    })
    const rotated = serviceOf(
      jwtConfig(makeKeyPair(), 'kid-2026q2', [
        { keyId: 'kid-2026q1', publicKey: oldPair.publicKey },
      ]),
    )
    const verified = await rotated.verify(expired.token)
    expect(verified).toMatchObject({ ok: false, reason: 'expired' })
  })

  it('轮换收口（旧 kid 从集合删掉）⇒ 旧 token 立即失效（"删早了"的代价）', async () => {
    const oldPair = makeKeyPair()
    const oldToken = await serviceOf(jwtConfig(oldPair, 'kid-2026q1')).sign({
      userId: USER_ID,
      role: 'user',
      deviceId: DEVICE_ID,
    })
    const closeout = serviceOf(jwtConfig(makeKeyPair(), 'kid-2026q2'))
    expect(closeout.verifyKeyIds).toEqual(['kid-2026q2'])
    const verified = await closeout.verify(oldToken.token)
    expect(verified.ok).toBe(false)
    if (!verified.ok) expect(verified.detail).toContain('kid-2026q1')
  })
})

describe('SEC-7② JWT_VERIFY_KEYS 的解析纪律（启动期 fail-loud）', () => {
  it('kid 与当前 JWT_KEY_ID 重名 ⇒ ConfigError（同一 kid 只能一个公钥）', () => {
    const pem = makeKeyPair().publicKey
    expect(() => parseJwtVerifyKeys(JSON.stringify({ 'kid-current': toBase64Der(pem) }), 'kid-current'))
      .toThrowError(/kid=kid-current 重复/)
  })

  it('pem 与 base64-DER 两种形态解析结果一致（都归一化成 SPKI PEM）', () => {
    const pair = makeKeyPair()
    const fromDer = parseJwtVerifyKeys(
      JSON.stringify({ 'kid-old': toBase64Der(pair.publicKey) }),
      'kid-current',
    )
    const fromPem = parseJwtVerifyKeys(
      JSON.stringify({ 'kid-old': pair.publicKey }),
      'kid-current',
    )
    expect(fromDer).toHaveLength(1)
    expect(fromDer[0]?.publicKey).toBe(fromPem[0]?.publicKey)
    expect(fromDer[0]?.publicKey).toContain('BEGIN PUBLIC KEY')
  })

  it('非 Ed25519（RSA 公钥）⇒ ConfigError，且错误信息不含密钥材料', () => {
    const rsaPublic = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .publicKey.export({ type: 'spki', format: 'pem' })
      .toString()
    let message = ''
    try {
      parseJwtVerifyKeys(JSON.stringify({ 'kid-rsa': rsaPublic }), 'kid-current')
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError)
      message = (error as Error).message
    }
    expect(message).toContain('kid-rsa')
    expect(message).toContain('ed25519')
    expect(message).not.toContain('BEGIN PUBLIC KEY')
  })

  it('形状非法：非 JSON / 数组 / 空 kid / 非字符串值统统启动期炸（不静默忽略）', () => {
    const bad = [
      'not json',
      '[]',
      JSON.stringify({ '': 'AAAA' }),
      JSON.stringify({ 'kid-old': 42 }),
      JSON.stringify({ 'kid-old': 'bm90LWEta2V5' }),
    ]
    for (const raw of bad) {
      expect(() => parseJwtVerifyKeys(raw, 'kid-current')).toThrowError(ConfigError)
    }
    // 缺省/空白 ⇒ 空集合（行为与轮换前完全一致）
    expect(parseJwtVerifyKeys(undefined, 'kid-current')).toEqual([])
    expect(parseJwtVerifyKeys('   ', 'kid-current')).toEqual([])
  })
})

describe('SEC-7④ scripts/rotate-jwt-key.mjs（轮换脚本端到端）', () => {
  /** 脚本的 stdout/stderr 在失败用例里也要看得到 ⇒ 统一用 execFileSync 的捕获形态。 */
  function runRotate(args: string[], cwd = PKG_ROOT): string {
    return execFileSync(process.execPath, [ROTATE_SCRIPT, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  }

  it('生成新钥 + 旧公钥进 JWT_VERIFY_KEYS，且旧 token 在新配置下仍验签通过', async () => {
    const dir = makeTempDir()
    const oldPair = makeKeyPair()
    const envPath = join(dir, '.env.local')
    writeFileSync(
      envPath,
      [
        'JWT_KEY_ID="kid-2026q1"',
        `JWT_PRIVATE_KEY="${oneLine(oldPair.privateKey)}"`,
        `JWT_PUBLIC_KEY="${oneLine(oldPair.publicKey)}"`,
        'JWT_ISSUER="corum-rotation-iss"',
        'JWT_AUDIENCE="corum-rotation-aud"',
        '',
      ].join('\n'),
      { mode: 0o600 },
    )

    // 轮换前签一枚旧 token
    const oldToken = await serviceOf(jwtConfig(oldPair, 'kid-2026q1')).sign({
      userId: USER_ID,
      role: 'user',
      deviceId: DEVICE_ID,
    })

    const outPath = join(dir, 'rotate.env')
    const stdout = runRotate(['--env-file', envPath, '--key-id', 'kid-2026q2', '--out', outPath])
    expect(stdout).toContain('旧 kid        : kid-2026q1')
    expect(stdout).toContain('新 kid        : kid-2026q2')
    // 摘要里**不应出现**私钥（私钥只进 --out 那个 600 文件）
    expect(stdout).not.toContain('BEGIN PRIVATE KEY')

    const generated = parseDotenv(readFileSync(outPath, 'utf8'))
    expect(generated.JWT_KEY_ID).toBe('kid-2026q2')
    expect(generated.JWT_PRIVATE_KEY).toContain('BEGIN PRIVATE KEY')
    expect(generated.JWT_PUBLIC_KEY).toContain('BEGIN PUBLIC KEY')
    // 旧 kid 被保留为「仅验签」
    const verifyKeys = parseJwtVerifyKeys(generated.JWT_VERIFY_KEYS, generated.JWT_KEY_ID ?? '')
    expect(verifyKeys.map((key) => key.keyId)).toEqual(['kid-2026q1'])

    // 把脚本产出的 env 直接组装成真配置：旧 token 验得过、新 token 也验得过
    const rotated = serviceOf({
      ...jwtConfig(
        { privateKey: generated.JWT_PRIVATE_KEY ?? '', publicKey: generated.JWT_PUBLIC_KEY ?? '' },
        generated.JWT_KEY_ID ?? '',
        verifyKeys,
      ),
      issuer: 'corum-rotation-iss',
      audience: 'corum-rotation-aud',
    })
    const verifiedOld = await rotated.verify(oldToken.token)
    expect(verifiedOld.ok).toBe(true)

    const newToken = await rotated.sign({ userId: USER_ID_2, role: 'user', deviceId: DEVICE_ID_2 })
    expect(decodeProtectedHeader(newToken.token).kid).toBe('kid-2026q2')
    expect((await rotated.verify(newToken.token)).ok).toBe(true)
  })

  it('已在集合里的更老 kid 被原样保留（连续轮换不会把上一代挤掉）', async () => {
    const dir = makeTempDir()
    const oldest = makeKeyPair()
    const current = makeKeyPair()
    const envPath = join(dir, '.env.local')
    writeFileSync(
      envPath,
      [
        'JWT_KEY_ID="kid-2026q2"',
        `JWT_PRIVATE_KEY="${oneLine(current.privateKey)}"`,
        `JWT_PUBLIC_KEY="${oneLine(current.publicKey)}"`,
        `JWT_VERIFY_KEYS='${JSON.stringify({ 'kid-2026q1': toBase64Der(oldest.publicKey) })}'`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    )
    const outPath = join(dir, 'rotate.env')
    runRotate(['--env-file', envPath, '--key-id', 'kid-2026q3', '--out', outPath])

    const generated = parseDotenv(readFileSync(outPath, 'utf8'))
    const verifyKeys = parseJwtVerifyKeys(generated.JWT_VERIFY_KEYS, generated.JWT_KEY_ID ?? '')
    expect(verifyKeys.map((key) => key.keyId).sort()).toEqual(['kid-2026q1', 'kid-2026q2'])
  })

  it('新 kid 与旧 kid 相同 ⇒ 退出码 1（轮换必须换 kid）', () => {
    const dir = makeTempDir()
    const pair = makeKeyPair()
    const envPath = join(dir, '.env.local')
    writeFileSync(
      envPath,
      [
        'JWT_KEY_ID="kid-same"',
        `JWT_PUBLIC_KEY="${oneLine(pair.publicKey)}"`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    )
    expect(() => runRotate(['--env-file', envPath, '--key-id', 'kid-same'])).toThrowError(
      /新 kid 与旧 kid 相同/,
    )
  })

  it('源 env 缺 JWT_PUBLIC_KEY ⇒ 退出码 1（不能把旧钥丢掉再轮换）', () => {
    const dir = makeTempDir()
    const envPath = join(dir, '.env.local')
    writeFileSync(envPath, 'JWT_KEY_ID="kid-1"\n', { mode: 0o600 })
    expect(() => runRotate(['--env-file', envPath, '--key-id', 'kid-2'])).toThrowError(
      /没有 JWT_PUBLIC_KEY/,
    )
  })

  it('--dry-run 不生成密钥、不写文件', () => {
    const dir = makeTempDir()
    const pair = makeKeyPair()
    const envPath = join(dir, '.env.local')
    writeFileSync(
      envPath,
      [
        'JWT_KEY_ID="kid-2026q1"',
        `JWT_PUBLIC_KEY="${oneLine(pair.publicKey)}"`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    )
    const stdout = runRotate(['--env-file', envPath, '--dry-run'])
    expect(stdout).toContain('--dry-run')
    expect(stdout).not.toContain('BEGIN PRIVATE KEY')
  })
})

/** PEM → 单行（与 README §2 的写法一致：`\n` 折成字面量两字符）。 */
function oneLine(pem: string): string {
  return pem.trimEnd().split('\n').join('\\n')
}
