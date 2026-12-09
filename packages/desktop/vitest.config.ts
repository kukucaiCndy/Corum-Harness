import { defineConfig } from 'vitest/config'

/**
 * desktop 包的 vitest 配置：**只收 renderer 侧的 `.spec.tsx`**。
 *
 * 为什么要配置而不是在 npm script 里写 glob：
 * - 本包既有的 `node --test tests/*.test.mjs` 是宿主/脚本侧用例（Node 22 起 `node --test`
 *   自己认 glob，Windows 的 cmd 不展开也不受影响）；
 * - 「请求打开内置浏览器面板 → 编辑器区显示 BrowserPanel」这类**真渲染**判据必须跑在
 *   jsdom + React DOM 上（node --test 处理不了 TSX），所以走 vitest；
 * - 若用 `vitest run tests/*.spec.tsx`，Windows 的 cmd 不展开 glob，vitest 收到的字面量
 *   过滤器匹配不到任何文件 ⇒ `No test files found` 直接 exit 1（实测）。把筛选收进配置的
 *   `include`，`vitest run` 本身就不依赖 shell 展开，三平台一致。
 *
 * `include` 刻意**不收 `.test.mjs`**：那批文件由 `node --test` 跑，vitest 收进去会报
 * "No test suite found"（它们用的是 `node:test`，不是 vitest 的 API）。
 */
export default defineConfig({
  test: {
    include: ['tests/**/*.spec.tsx'],
  },
})
