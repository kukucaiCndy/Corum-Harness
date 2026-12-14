#!/usr/bin/env node
/**
 * 生成应用图标资产（默认写 `packages/desktop/assets/`）。
 *
 * 几何**唯一来源** = 设计稿 `doc/UXDesign/design.lib.pen` → `Y0VhR2`「BRAND · 标识 v3 · 定案」
 * → `card · App 图标`（#L9ZfJI）：
 *   · 暗面图标节点 #BJOwB：边长 200、fill `$mark-ink` #0E0E1C、cornerRadius 46（= 23% 边长，macOS 口径）
 *   · 标识 #RQ9hi：132×132（= 66% 边长，四周留白 17%）
 *   · 三条同轴弧带：外径 1 / 0.7984 / 0.597 × S，内径比 0.8527 / 0.8155 / 0.7534，
 *     开口 71° 居右（startAngle 35.5° + sweep 289°，径向切刀）
 *   · caret `M7 6l13 14-13 14`（viewBox 26×40，盒 0.3995S × 0.4625S 起、0.0606S × 0.0911S），
 *     线宽 = 7.2 × S / 320（px）
 *   · 方点 `$mark-pink` #F5276C —— 标识里**唯一**的彩色
 *   · S ≤ 20 不画 caret（图标阶梯：16 / 20 px 只有环带 + 方点）
 *
 * 画布口径：macOS 模板 —— 1024 画布内图标体 824（四周各留 100），圆角仍按图标体边长的 23%。
 * 三平台共用同一母版（mac / win / linux 视觉一致）。
 *
 * 产物：
 *   icon.png          512（dock dev 图标 + linux 打包图标）
 *   icon.icns         macOS（iconutil；非 darwin 跳过）
 *   icon.ico          Windows（PNG-in-ICO：16/32/48/64/128/256）
 *   tray-icon.png     16（菜单栏 template 图标：透明底单色标识，无 caret）
 *   tray-icon@2x.png  32（同上，Retina）
 *
 * 用法：node scripts/gen-app-icons.mjs [--out <dir>] [--only png,icns,ico,tray]
 * 依赖 sharp（本仓未声明为直接依赖，按「dev 工具」解析：先常规解析，再扫 .pnpm 物化目录）。
 */
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

/** 解析 sharp：常规依赖 → `node_modules/.pnpm/sharp@<版本>/node_modules/sharp`。 */
function loadSharp() {
  try { return require('sharp') } catch { /* 继续找物化目录 */ }
  const pnpmDir = join(repoRoot, 'node_modules/.pnpm')
  const hit = readdirSync(pnpmDir).find((d) => d.startsWith('sharp@'))
  if (hit !== undefined) {
    try { return require(join(pnpmDir, hit, 'node_modules/sharp')) } catch { /* 落到下面报错 */ }
  }
  process.stderr.write('[gen-app-icons] 需要 sharp：pnpm add -D -w sharp（或在含 sharp 的工作区里跑）\n')
  process.exit(1)
}

// ── 设计常量（改动前请先改设计稿）───────────────────────────────────────────
const INK = '#0E0E1C'
const CREAM = '#F2EFE5'
const PINK = '#F5276C'
const BANDS = [
  { offset: 0, size: 1, inner: 0.8527 },
  { offset: 0.1008, size: 0.7984, inner: 0.8155 },
  { offset: 0.2015, size: 0.597, inner: 0.7534 },
]
const START_DEG = 35.5
const SWEEP_DEG = 289
const CARET_PATH = 'M7 6l13 14-13 14'
const CARET_BOX = { x: 0.3995, y: 0.4625, w: 0.0606, h: 0.0911 }
/** 标识占图标体边长 66%（四周留白 17%）；圆角 = 23% 边长。 */
const MARK_RATIO = 0.66
const RADIUS_RATIO = 0.23
/** macOS 模板：1024 画布内图标体 824。 */
const BODY_RATIO = 824 / 1024
/** S ≤ 20 不画 caret。 */
const CARET_MIN_SIZE = 20

const n = (v) => String(Number(v.toFixed(4)))
const polar = (cx, cy, r, deg) => {
  const rad = (deg * Math.PI) / 180
  return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)]
}
/** 一条弧带（环形扇区）：外弧顺时针 → 径向切 → 内弧逆时针 → 闭合。 */
function bandPath(cx, cy, outer, inner) {
  const end = START_DEG + SWEEP_DEG
  const [x0, y0] = polar(cx, cy, outer, START_DEG)
  const [x1, y1] = polar(cx, cy, outer, end)
  const [x2, y2] = polar(cx, cy, inner, end)
  const [x3, y3] = polar(cx, cy, inner, START_DEG)
  return `M${n(x0)} ${n(y0)}A${n(outer)} ${n(outer)} 0 1 1 ${n(x1)} ${n(y1)}L${n(x2)} ${n(y2)}A${n(inner)} ${n(inner)} 0 1 0 ${n(x3)} ${n(y3)}Z`
}

/**
 * 标识内部标记（边长 s 的坐标系，原点左上）。
 * @param {number} s - 标识边长（px）
 * @param {string} bandColor - 环带 + caret 颜色
 * @param {string} dotColor - 方点颜色
 * @param {boolean} withCaret - 是否画 caret（S > 20）
 */
function markInner(s, bandColor, dotColor, withCaret) {
  let parts = ''
  for (const band of BANDS) {
    const outer = (band.size * s) / 2
    const cx = band.offset * s + outer
    parts += `<path d="${bandPath(cx, cx, outer, outer * band.inner)}" fill="${bandColor}"/>`
  }
  if (withCaret) {
    const box = { x: CARET_BOX.x * s, y: CARET_BOX.y * s, w: CARET_BOX.w * s, h: CARET_BOX.h * s }
    // 线宽以**节点 px** 计（7.2 × S / 320），换算进 caret 自己的 viewBox 单位。
    const strokePx = (7.2 * s) / 320
    const strokeUnits = strokePx / (box.w / 26)
    parts += `<svg x="${n(box.x)}" y="${n(box.y)}" width="${n(box.w)}" height="${n(box.h)}" viewBox="0 0 26 40"><path d="${CARET_PATH}" stroke="${bandColor}" stroke-width="${n(strokeUnits)}" fill="none"/></svg>`
  }
  const dot = 0.0834 * s
  parts += `<rect x="${n(0.5095 * s)}" y="${n(0.4665 * s)}" width="${n(dot)}" height="${n(dot)}" rx="${n(0.07 * dot)}" fill="${dotColor}"/>`
  return parts
}

/** 应用图标（暗面：石墨底 + 米白环 + 粉点），canvas 见方。 */
function appIconSvg(canvas) {
  const body = canvas * BODY_RATIO
  const offset = (canvas - body) / 2
  const radius = body * RADIUS_RATIO
  const mark = body * MARK_RATIO
  const markOffset = offset + (body - mark) / 2
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${canvas}" height="${canvas}" viewBox="0 0 ${canvas} ${canvas}">`
    + `<rect x="${n(offset)}" y="${n(offset)}" width="${n(body)}" height="${n(body)}" rx="${n(radius)}" fill="${INK}"/>`
    + `<svg x="${n(markOffset)}" y="${n(markOffset)}" width="${n(mark)}" height="${n(mark)}" viewBox="0 0 ${n(mark)} ${n(mark)}">${markInner(mark, CREAM, PINK, true)}</svg>`
    + '</svg>'
}

/** 托盘 / 标题栏用：透明底单色标识（template 只取 alpha，颜色给黑）。 */
function traySvg(size, logicalSize) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">`
    + markInner(size, '#000000', '#000000', logicalSize > CARET_MIN_SIZE)
    + '</svg>'
}

/** PNG-in-ICO 容器（Vista+ 支持；与既有 icon.ico 同形态）。 */
function buildIco(entries) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(entries.length, 4)
  const dir = Buffer.alloc(16 * entries.length)
  let offset = 6 + 16 * entries.length
  entries.forEach((entry, i) => {
    const at = i * 16
    const dim = entry.size >= 256 ? 0 : entry.size
    dir.writeUInt8(dim, at)
    dir.writeUInt8(dim, at + 1)
    dir.writeUInt8(0, at + 2)
    dir.writeUInt8(0, at + 3)
    dir.writeUInt16LE(1, at + 4)
    dir.writeUInt16LE(32, at + 6)
    dir.writeUInt32LE(entry.png.length, at + 8)
    dir.writeUInt32LE(offset, at + 12)
    offset += entry.png.length
  })
  return Buffer.concat([header, dir, ...entries.map((e) => e.png)])
}

const args = process.argv.slice(2)
const outArg = args.indexOf('--out')
const outDir = resolve(outArg >= 0 ? args[outArg + 1] : join(repoRoot, 'packages/desktop/assets'))
const onlyArg = args.indexOf('--only')
const only = onlyArg >= 0 ? new Set(args[onlyArg + 1].split(',')) : null
const want = (kind) => only === null || only.has(kind)

const sharp = loadSharp()
mkdirSync(outDir, { recursive: true })
const written = []

/** 渲染 SVG → PNG buffer。 */
const renderPng = async (svg) => sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer()

if (want('png')) {
  const png = await renderPng(appIconSvg(512))
  writeFileSync(join(outDir, 'icon.png'), png)
  written.push('icon.png (512)')
}

if (want('ico')) {
  const sizes = [16, 32, 48, 64, 128, 256]
  const entries = []
  for (const size of sizes) entries.push({ size, png: await renderPng(appIconSvg(size)) })
  writeFileSync(join(outDir, 'icon.ico'), buildIco(entries))
  written.push(`icon.ico (${sizes.join('/')})`)
}

if (want('icns')) {
  if (process.platform !== 'darwin') {
    process.stderr.write('[gen-app-icons] 跳过 icon.icns：iconutil 只在 macOS 上有\n')
  } else {
    // iconutil 只认 `.iconset` 后缀的目录（否则报 Invalid Iconset）。
    const setDir = `${mkdtempSync(join(tmpdir(), 'corum-iconset-'))}.iconset`
    mkdirSync(setDir, { recursive: true })
    const specs = [
      ['icon_16x16.png', 16], ['icon_16x16@2x.png', 32],
      ['icon_32x32.png', 32], ['icon_32x32@2x.png', 64],
      ['icon_128x128.png', 128], ['icon_128x128@2x.png', 256],
      ['icon_256x256.png', 256], ['icon_256x256@2x.png', 512],
      ['icon_512x512.png', 512], ['icon_512x512@2x.png', 1024],
    ]
    try {
      for (const [name, size] of specs) writeFileSync(join(setDir, name), await renderPng(appIconSvg(size)))
      execFileSync('iconutil', ['-c', 'icns', '-o', join(outDir, 'icon.icns'), setDir], { stdio: 'inherit' })
      written.push('icon.icns (16→1024)')
    } finally {
      rmSync(setDir, { recursive: true, force: true })
    }
  }
}

if (want('tray')) {
  // 逻辑尺寸 16pt（设计稿图标阶梯：16 px = 托盘 / favicon，S ≤ 20 不画 caret）。
  const TRAY_PT = 16
  writeFileSync(join(outDir, 'tray-icon.png'), await renderPng(traySvg(TRAY_PT, TRAY_PT)))
  writeFileSync(join(outDir, 'tray-icon@2x.png'), await renderPng(traySvg(TRAY_PT * 2, TRAY_PT)))
  written.push(`tray-icon.png (${TRAY_PT}) + tray-icon@2x.png (${TRAY_PT * 2})`)
}

// ── 自检：把写出来的文件**读回来**核对（生成完不许「写完就算」）─────────────────
/** ICO 容器头 → 尺寸清单（PNG-in-ICO）。 */
function readIcoSizes(file) {
  const buf = readFileSync(file)
  const count = buf.readUInt16LE(4)
  const sizes = []
  for (let i = 0; i < count; i++) {
    const at = 6 + i * 16
    sizes.push(buf.readUInt8(at) === 0 ? 256 : buf.readUInt8(at))
  }
  return sizes
}

for (const name of ['icon.png', 'tray-icon.png', 'tray-icon@2x.png']) {
  const file = join(outDir, name)
  if (!existsSync(file)) continue
  const meta = await sharp(file).metadata()
  process.stdout.write(`  ${name}: ${meta.format} ${meta.width}x${meta.height} alpha=${meta.hasAlpha === true}\n`)
}
if (existsSync(join(outDir, 'icon.ico'))) {
  process.stdout.write(`  icon.ico: ${readIcoSizes(join(outDir, 'icon.ico')).join('/')}\n`)
}
if (existsSync(join(outDir, 'icon.icns'))) {
  if (process.platform === 'darwin') {
    // 反解回 iconset 核对：写进去的每个尺寸都能被 macOS 读出来才算数。
    const probe = `${mkdtempSync(join(tmpdir(), 'corum-icns-probe-'))}.iconset`
    mkdirSync(probe, { recursive: true })
    try {
      execFileSync('iconutil', ['-c', 'iconset', '-o', probe, join(outDir, 'icon.icns')], { stdio: 'ignore' })
      const sizes = []
      for (const f of readdirSync(probe).sort()) sizes.push((await sharp(join(probe, f)).metadata()).width)
      process.stdout.write(`  icon.icns: ${sizes.join('/')}\n`)
    } finally {
      rmSync(probe, { recursive: true, force: true })
    }
  } else {
    process.stdout.write('  icon.icns: (非 darwin，未反解校验)\n')
  }
}
process.stdout.write(`[gen-app-icons] 写入 ${outDir}\n`)
for (const line of written) process.stdout.write(`  + ${line}\n`)
