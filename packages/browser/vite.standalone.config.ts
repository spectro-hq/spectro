import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const generatedProtocol = fileURLToPath(
  new URL('../../.local/standalone-validators/protocol.mjs', import.meta.url),
);

export default defineConfig({
  plugins: [
    {
      name: 'spectro-standalone-protocol',
      enforce: 'pre',
      resolveId(source) {
        return source === '@spectro/protocol' ? generatedProtocol : undefined;
      },
    },
  ],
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
