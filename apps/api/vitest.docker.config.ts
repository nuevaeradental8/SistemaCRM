import { defineConfig } from 'vitest/config';

// Tests contra el Mongo de docker-compose.dev.yml (usuarios y roles reales). Sin replica set en memoria.
export default defineConfig({
  test: { include: ['test/**/*.docker.spec.ts'], testTimeout: 30_000 },
});
