import { defineConfig } from 'tsdown'

/** Build the package root and the settings-backed skill-sources plugin entry. */
export default defineConfig([
  {
    entry: ['lib/types/index.js', 'lib/types/sources.js'],
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
  },
])
