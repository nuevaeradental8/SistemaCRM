import { defineConfig, mergeConfig } from 'vitest/config';
import base from './vitest.config';

// Solo el test contra la homologación real de ARCA (pnpm test:arca).
export default mergeConfig(base, defineConfig({ test: { include: ['test/homologacion.arca.spec.ts'], exclude: [] } }));
