import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['lib/types/index.js', 'lib/types/artifact-snapshots.js', 'lib/types/office-prewarm.js'],
  format: 'esm',
  outDir: 'lib',
  clean: false,
  dts: false,
  sourcemap: true,
  deps: {
    skipNodeModulesBundle: true,
    neverBundle: [/^@deepseek-ai\/dsh-/],
  },
})
