import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    outDir: 'dist/standalone',
    emptyOutDir: false,
    target: 'es2022',
    minify: false,
    sourcemap: false,
    lib: {
      entry: 'src/standalone.ts',
      name: 'SpectroBrowser',
      formats: ['es', 'iife'],
      fileName: (format) => (format === 'es' ? 'browser.esm.js' : 'browser.iife.js'),
    },
  },
});
