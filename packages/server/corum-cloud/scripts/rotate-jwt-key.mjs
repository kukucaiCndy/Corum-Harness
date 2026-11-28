#!/usr/bin/env node
/**
 * JWT 密钥轮换（SEC‑7② / SEC‑7④；README §2.1 的 runbook 的可执行形态）。
 *
 * 做一件事：**生成新 Ed25519 密钥对，并把旧公钥保留进「仅验签」集合**——于是轮换瞬间
 * 已经签发的 access token（kid = 旧值）仍然验得过，而新签发的 token 头里 kid 变新值。
 *
 *     node scripts/rotate-jwt-key.mjs                       # 读 .env.local，输出新 env 块到 stdout
 *     node scripts/rotate-jwt-key.mjs --key-id local-2027q1 # 指定新 kid
 *     node scripts/rotate-jwt-key.mjs --out rotate.env      # 落到文件（600 权限），stdout 只留摘要
 *     node scripts/rotate-jwt-key.mjs --env-file .env       # 指定源 env 文件
 *     node scripts/rotate-jwt-key.mjs --dry-run             # 只校验现状、打印将要做什么
 *
 * ## 输出的三行 env 是什么关系
 *
 *   JWT_KEY_ID          = 新 kid（签发侧立刻切到它）
 *   JWT_PRIVATE_KEY     = 新私钥（当前签名钥；**只有这一把私钥**在运行期存在）
 *   JWT_PUBLIC_KEY      = 新公钥（当前验签钥）
 *   JWT_VERIFY_KEYS     = `{"<旧 kid>": "<旧公钥 base64-SPKI-DER>"}` —— **仅验签**
 *
 * 旧**私钥**留在运维自己的备份里（本脚本既不读它也不删它）：运行期不再需要它，
 * 因为旧 token 只需要旧**公钥**来验。这正是「旧私钥保留为仅验签」的落地形态——
 * 泄了旧私钥也只能伪造「旧 kid」的 token，而那批 token 在 TTL 后本就过期，
 * 且把旧 kid 从 `JWT_VERIFY_KEYS` 删掉即可让这类伪造立即失效。
 *
 * ## 之后的第 4 步（脚本不替你做，因为它需要等待）
 *
 * 至少等一个 access TTL（`JWT_ACCESS_TTL_SECONDS`，缺省 900s）——建议 24h——再从
 * `.env.local` 的 `JWT_VERIFY_KEYS` 里删掉旧 kid 那一条并重启。**删早了 = 所有未过期
 * access 全部 401**（refresh 不受影响：它是不透明串，与 JWT 密钥无关）。
 *
 * 退出码：0 成功；1 输入/配置不成立（缺键、形状不对、kid 冲突）；2 用法错误。
 */

import { generateKeyPairSync, createPublicKey } from 'node:crypto'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parse as parseDotenv } from 'dotenv'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(SCRIPT_DIR, '..')

/** PEM → 单行（`\n` 折成字面量两字符），与 README §2 的写法一致。 */
function oneLinePem(pem) {
  return pem.trimEnd().split('\n').join('\\n')
}

/** 公钥 → base64 SPKI DER（`JWT_VERIFY_KEYS` 的条目形态：没有引号与反斜杠）。 */
function publicKeyToBase64Der(publicKeyPem) {
  const key = createPublicKey(publicKeyPem)
  return key.export({ type: 'spki', format: 'der' }).toString('base64')
}

function fail(message) {
  process.stderr.write(`[rotate-jwt-key] 失败：${message}\n`)
  process.exit(1)
}

function usage(message) {
  if (message !== undefined) process.stderr.write(`[rotate-jwt-key] ${message}\n`)
  process.stderr.write(
    [
      '用法：node scripts/rotate-jwt-key.mjs [选项]',
      '  --key-id <kid>      新 kid（缺省 local-<YYYYMMDD>；必须与旧 kid 不同）',
      '  --env-file <path>   读哪个 env 文件（缺省 .env.local，退到 .env）',
      '  --out <path>        把新 env 块写进文件（600 权限），stdout 只留摘要',
      '  --dry-run           只做校验与摘要，不生成密钥对',
      '  --help              本帮助',
    ].join('\n') + '\n',
  )
  process.exit(2)
}

function parseArgs(argv) {
  const args = { keyId: undefined, envFile: undefined, out: undefined, dryRun: false }
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    if (flag === '--help' || flag === '-h') usage()
    else if (flag === '--dry-run') args.dryRun = true
    else if (flag === '--key-id') args.keyId = argv[++i]
    else if (flag === '--env-file') args.envFile = argv[++i]
    else if (flag === '--out') args.out = argv[++i]
    else usage(`未知参数 ${flag}`)
  }
  if (args.keyId !== undefined && args.keyId.trim() === '') usage('--key-id 不能为空')
  return args
}

/** 解析 `JWT_VERIFY_KEYS`（与 `src/config.ts` 的 `parseJwtVerifyKeys` 同一形状）。 */
function readVerifyKeys(raw) {
  if (raw === undefined || raw.trim() === '') return {}
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    fail('现有 JWT_VERIFY_KEYS 不是合法 JSON（形状 {"<kid>":"<base64 SPKI DER 或 PEM>"}）')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail('现有 JWT_VERIFY_KEYS 必须是 JSON 对象')
  }
  return parsed
}

function main() {
  const args = parseArgs(process.argv.slice(2))

  const candidates =
    args.envFile === undefined
      ? [join(PKG_ROOT, '.env.local'), join(PKG_ROOT, '.env')]
      : [resolve(process.cwd(), args.envFile)]
  const envPath = candidates.find((path) => existsSync(path))
  if (envPath === undefined) {
    fail(
      `找不到 env 文件（找过：${candidates.join(', ')}）。用 --env-file 指定，或先 cp .env.example .env.local`,
    )
  }
  const env = parseDotenv(readFileSync(envPath, 'utf8'))

  const oldKeyId = env.JWT_KEY_ID?.trim()
  const oldPublicKey = env.JWT_PUBLIC_KEY
  if (oldKeyId === undefined || oldKeyId === '') fail(`${envPath} 里没有 JWT_KEY_ID`)
  if (oldPublicKey === undefined || oldPublicKey.trim() === '') {
    fail(`${envPath} 里没有 JWT_PUBLIC_KEY（轮换要把它保留为仅验签钥）`)
  }
  // 先证明旧公钥是可解析的 Ed25519：拿一把 RSA 来轮换，旧 token 本来就验不过
  let oldPublicKeyDer
  try {
    const key = createPublicKey(oldPublicKey)
    if (key.asymmetricKeyType !== 'ed25519') {
      fail(`JWT_PUBLIC_KEY 的密钥类型是 ${key.asymmetricKeyType ?? 'unknown'}，必须是 ed25519`)
    }
    oldPublicKeyDer = key.export({ type: 'spki', format: 'der' }).toString('base64')
  } catch (error) {
    fail(`JWT_PUBLIC_KEY 解析失败（${error instanceof Error ? error.message : String(error)}）`)
  }

  const newKeyId =
    args.keyId?.trim() ?? `local-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`
  if (newKeyId === oldKeyId) {
    fail(`新 kid 与旧 kid 相同（${newKeyId}）—— 轮换必须换 kid，否则新旧 token 无法区分`)
  }

  const existing = readVerifyKeys(env.JWT_VERIFY_KEYS)
  if (newKeyId in existing) {
    fail(`新的 kid ${newKeyId} 已经在 JWT_VERIFY_KEYS 里（换一个 kid，别覆盖历史钥）`)
  }
  const previousOldEntry = existing[oldKeyId]
  if (previousOldEntry !== undefined && previousOldEntry !== oldPublicKeyDer) {
    fail(
      `JWT_VERIFY_KEYS 里已有 kid=${oldKeyId}，但公钥与当前 JWT_PUBLIC_KEY 不一致 —— ` +
        '先人工核对（同一个 kid 只能对应一个公钥）',
    )
  }

  // 旧钥进「仅验签」集合；已有条目原样保留（更老的钥还在宽限期里）
  const nextVerifyKeys = { ...existing, [oldKeyId]: oldPublicKeyDer }

  const summary = [
    `源文件        : ${envPath}`,
    `旧 kid        : ${oldKeyId}（轮换后仅验签）`,
    `新 kid        : ${newKeyId}`,
    `保留的旧 kid  : ${Object.keys(nextVerifyKeys).join(', ')}`,
  ].join('\n')

  if (args.dryRun) {
    process.stdout.write(`${summary}\n\n--dry-run：未生成密钥对，未写任何文件。\n`)
    return
  }

  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const newPrivatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const newPublicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()

  const block = [
    '# ── JWT 轮换（scripts/rotate-jwt-key.mjs）────────────────────────────────',
    `# 旧 kid ${oldKeyId} 仍可验签；至少 ${env.JWT_ACCESS_TTL_SECONDS ?? '900'}s（建议 24h）后`,
    '# 从 JWT_VERIFY_KEYS 里删掉它并重启，轮换即收口。',
    `JWT_KEY_ID="${newKeyId}"`,
    `JWT_PRIVATE_KEY="${oneLinePem(newPrivatePem)}"`,
    `JWT_PUBLIC_KEY="${oneLinePem(newPublicPem)}"`,
    `JWT_VERIFY_KEYS='${JSON.stringify(nextVerifyKeys)}'`,
    '',
  ].join('\n')

  if (args.out !== undefined) {
    const outPath = resolve(process.cwd(), args.out)
    writeFileSync(outPath, block, { mode: 0o600 })
    chmodSync(outPath, 0o600)
    process.stdout.write(
      [
        summary,
        `写入          : ${outPath}（权限 600；含私钥，**不要**提交/外发）`,
        '',
        '接下来：把这三行 + JWT_VERIFY_KEYS 合并进 .env.local（或 secret 管理器）后重启服务；',
        '然后 curl 一次鉴权端点，确认旧 token 与新 token 都 200，再等 TTL 后删旧 kid。',
        '',
      ].join('\n'),
    )
    return
  }

  process.stderr.write(
    `[rotate-jwt-key] 注意：下面的输出含**新私钥**，只贴进 .env.local / secret 管理器，不要进日志或工单。\n`,
  )
  process.stdout.write(
    [summary, '', block, '接下来：把新 env 块合并进 .env.local 后重启服务，', '再等 TTL（建议 24h）后删掉旧 kid。', ''].join(
      '\n',
    ),
  )
}

main()