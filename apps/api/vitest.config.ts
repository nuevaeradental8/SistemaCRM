import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    globalSetup: ['./test/global-setup.ts'],
    include: ['src/**/*.spec.ts', 'test/**/*.spec.ts'],
    testTimeout: 30_000,
    hookTimeout: 120_000,
    // Los tests que necesitan el Mongo de docker (roles reales) se corren aparte con `pnpm test:docker`.
    exclude: ['**/node_modules/**', 'test/**/*.docker.spec.ts'],
  },
});
