// Genera los íconos PNG de la PWA a partir de public/icon.svg. Uso: node scripts/icons.mjs
import { chromium } from '@playwright/test';
import { readFileSync } from 'node:fs';

// eslint-disable-next-line security/detect-non-literal-fs-filename -- ruta fija del repo
const svg = readFileSync(new URL('../public/icon.svg', import.meta.url), 'utf8');
const browser = await chromium.launch();
for (const size of [192, 512]) {
  const page = await browser.newPage({ viewport: { width: size, height: size } });
  // Fondo lleno para el ícono "maskable": el diente queda dentro de la zona segura.
  await page.setContent(
    `<body style="margin:0;background:#0E6B74;display:grid;place-items:center;height:100vh">
       <div style="width:80%;height:80%">${svg.replace('<svg ', '<svg width="100%" height="100%" ')}</div></body>`,
  );
  await page.screenshot({ path: new URL(`../public/icon-${size}.png`, import.meta.url).pathname });
}
await browser.close();
console.log('✓ íconos generados');
