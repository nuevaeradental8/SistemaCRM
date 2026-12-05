import { defineConfig, devices } from '@playwright/test';

// 12.4.8: los E2E corren en dos perfiles, escritorio (1280 px) y celular (Pixel 7).
// La API corre contra un replica set en memoria (apps/api/test/e2e-server.ts) y la web es el build de producción
// servido por `vite preview` con la CSP estricta.
export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  reporter: process.env.CI ? 'github' : 'list',
  use: { baseURL: 'http://localhost:4173', trace: 'retain-on-failure', locale: 'es-AR', timezoneId: 'America/Argentina/Buenos_Aires' },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    { name: 'mobile', use: { ...devices['Pixel 7'] } },
  ],
  webServer: [
    {
      command: 'pnpm --filter @ned/api e2e:server',
      url: 'http://localhost:3100/api/v1/health',
      reuseExistingServer: !process.env.CI,
      timeout: 180_000,
      // Puerto propio: no choca con la API de `pnpm dev` (3000), que tiene otra base y otras contraseñas.
      env: { APP_URL: 'http://localhost:4173', PORT: '3100' },
    },
    {
      command: 'pnpm build && pnpm preview --port 4173 --strictPort',
      env: { API_URL: 'http://localhost:3100' },
      url: 'http://localhost:4173',
      reuseExistingServer: !process.env.CI,
      timeout: 180_000,
    },
  ],
});
