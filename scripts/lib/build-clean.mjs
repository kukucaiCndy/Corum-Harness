/**
 * build-clean.mjs —— `build-all.mjs --clean` 的**缓存残留发现**判据（纯函数）。
 *
 * ## 为什么需要它（2026-12-03 实测事故）
 *
 * `--clean` 的契约是「删光全部构建中间产物，从零重建」。但原先只删两处：
 * 每个包的 `lib/`，以及**包根上**的 `*.tsbuildinfo`。于是把
 * `"tsBuildInfoFile": ".cache/tsconfig.tsbuildinfo"` 写进 tsconfig 的包（本仓 4 个：
 * `corum-ui-base` / `corum-rpc-client` / `corum-ide-ui` / `corum-ide-integrations-pages-ui`，
 * 目的是不让缓存混进 `files: ["lib"]` 的 npm 产物）在 `--clean` 后**仍留着缓存**：
 *
 *     $ tsc -b --verbose
 *     11:39:28 PM - Project 'tsconfig.json' is up to date because newest input
 *                  'src/css-modules.d.ts' is older than output '.cache/tsconfig.tsbuildinfo'
 *
 * `tsc -b` 于是 exit 0 但**零产出**，紧接着 `tsdown` 报
 * `[UNRESOLVED_ENTRY] Cannot resolve entry module lib/types/index.js`，26 个包级联红、
 * 整条打包链在第一步就死——而且**连着两趟都红**（缓存删不掉，永远不会自愈）。
 *
 * ## 判据（两条腿，缺一不可）
 *
 * 1. **tsconfig 声明的真实位置**：读包根所有 `tsconfig*.json` 的
 *    `compilerOptions.tsBuildInfoFile`，按该 tsconfig 所在目录解析成绝对路径
 *    （`.cache/…` 这种子目录形态只有这条腿能命中，且它解释了「为什么会残留」）。
 * 2. **递归兜底**：`packages/<组>/<包>/**` 下任何 `*.tsbuildinfo`（不含 `node_modules/`）。
 *    用于 extends 继承出来的路径、以及将来任何新写法——判据写成「不管你怎么放，
 *    都不许留下缓存」，而不是「枚举已知的三种写法」。
 *
 * 只做**发现**，不做删除：删除仍在 `build-all.mjs` 里（它要累计字节数与条数）。
 *
 * @module scripts/lib/build-clean
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/** 包根上的 tsconfig 变体：`tsconfig.json` / `tsconfig.spec.json` / `tsconfig.host.json` … */
const TSCONFIG_RE = /^tsconfig(?:\.[A-Za-z0-9_-]+)*\.json$/

/**
 * 读一个 tsconfig 声明的 `tsBuildInfoFile`（绝对路径）。
 *
 * 不引入 JSONC 解析器：tsconfig 允许注释与尾逗号，而这里只要一个字符串字段，
 * 正则足够且零依赖（新增依赖会破坏「打包脚本不引运行时依赖」的约定）。
 *
 * @param {string} tsconfigPath - tsconfig 的绝对路径。
 * @returns {string | undefined} 解析后的绝对路径；没声明则为 `undefined`。
 */
export function declaredBuildInfoFile(tsconfigPath) {
  let raw
  try {
    raw = readFileSync(tsconfigPath, 'utf8')
  } catch {
    return undefined
  }
  const match = raw.match(/"tsBuildInfoFile"\s*:\s*"([^"]+)"/)
  if (match === null) return undefined
  return resolve(dirname(tsconfigPath), match[1])
}

/**
 * 列出一个包目录里**所有**残留的 tsbuildinfo 缓存文件，并给出「删完之后可能变空的父目录」。
 *
 * @param {string} pkgDir - 包目录（绝对路径）。
 * @returns {{ files: string[], parents: string[] }} `files` 去重有序；`parents` 是这些文件的
 *   父目录（已去掉包根本身和去重），供调用方在删除后清理空目录（`.cache/` 就是这种）。
 */
export function collectStaleBuildInfo(pkgDir) {
  /** @type {Set<string>} */
  const files = new Set()

  // ① tsconfig 声明的位置。
  let topLevel = []
  try {
    topLevel = readdirSync(pkgDir)
  } catch {
    return { files: [], parents: [] }
  }
  for (const name of topLevel) {
    if (!TSCONFIG_RE.test(name)) continue
    const declared = declaredBuildInfoFile(join(pkgDir, name))
    if (declared !== undefined) files.add(declared)
  }

  // ② 递归兜底（`node_modules` 是依赖，不是本包的缓存）。
  const walk = (dir) => {
    let items
    try {
      items = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of items) {
      if (item.name === 'node_modules') continue
      const full = join(dir, item.name)
      if (item.isDirectory()) {
        walk(full)
        continue
      }
      if (!item.isFile()) continue
      if (item.name.endsWith('.tsbuildinfo')) files.add(full)
    }
  }
  walk(pkgDir)

  /** 只保留真实存在的文件，且父目录不是包根。 */
  const present = [...files].filter((path) => {
    try {
      return statSync(path).isFile()
    } catch {
      return false
    }
  }).sort()
  const parents = [...new Set(present.map((path) => dirname(path)))]
    .filter((parent) => parent !== resolve(pkgDir))
    .sort()

  return { files: present, parents }
}
