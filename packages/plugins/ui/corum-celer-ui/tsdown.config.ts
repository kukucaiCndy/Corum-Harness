/**
 * corum-celer-ui build: the standard corum client-plugin bundle
 * (closure-factory artifact over window.__ModuleLoader__, externals resolved
 * through the loader module table, CSS inlined by scripts/inline-css.mjs).
 */
import { definePluginBundle } from '@corum/plugin-build'

export default definePluginBundle({
  id: '@corum/corum-celer-ui',
  client: {
    // 入口是 .tsx（JSX 语法），必须显式指定 —— 缺省是 src/client/index.ts。
    entry: 'src/client/index.tsx',
  },
})
