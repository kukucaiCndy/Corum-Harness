/**
 * 测试专用的最小 Node 模块声明。
 * 本包 `tsconfig.spec.json` 的 `types: []` 未引入 `@types/node`（devDependencies 亦无此包），
 * CSS 守卫读文件只需要这两个签名，不为一份测试改 tsconfig / package.json。
 */
declare module 'node:fs' {
  export function readFileSync(path: string, encoding: 'utf8'): string
}

declare module 'node:url' {
  export function fileURLToPath(url: URL | string): string
}
