/**
 * @corum/corum-ui-questions test config.
 *
 * 2026-12-01：加入组件渲染测试（`question-card-render.spec.tsx`）后需要两点：
 *   ① `include` 要覆盖 `.tsx`（默认只收 `.spec.ts`，组件测试文件会被静默跳过）；
 *   ② `QuestionCard.tsx` 直接 `import css from './QuestionCard.module.css'`——Node
 *      不认 `.css` 扩展名，必须走 Vite 的转换链（测试只关心 DOM 结构，不关心样式）。
 *
 * 与姊妹包 corum-ui-chat 的 vitest.config.ts 同口径（`pool: 'forks'`）。
 */
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.spec.ts', 'tests/**/*.spec.tsx'],
    pool: 'forks',
  },
})
