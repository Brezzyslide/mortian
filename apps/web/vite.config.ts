import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { brand } from '@project/domain';

/** The install manifest, from brand.ts (the only place brand strings live). Served in dev, emitted in builds. */
function manifest(): Plugin {
  const body = JSON.stringify(
    {
      name: brand.name,
      short_name: brand.name,
      description: brand.tagline,
      start_url: '/app/',
      scope: '/app/',
      display: 'standalone',
      background_color: '#f6f3ec',
      theme_color: '#f6f3ec',
      icons: [
        { src: '/app/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/app/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
      ],
    },
    null,
    2,
  );
  return {
    name: 'brand-manifest',
    configureServer(server) {
      server.middlewares.use('/app/manifest.webmanifest', (_req, res) => {
        res.setHeader('Content-Type', 'application/manifest+json');
        res.end(body);
      });
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'manifest.webmanifest', source: body });
    },
  };
}

// Customer app, served under /app/ on the same address as the API. Kept small for low-cost phones.
export default defineConfig({
  base: '/app/',
  plugins: [react(), manifest()],
  build: { target: 'es2019', sourcemap: true },
  server: { proxy: { '/v1': 'http://localhost:3000' } },
  test: { environment: 'jsdom', include: ['src/**/*.test.tsx'], setupFiles: ['src/test-setup.ts'], testTimeout: 30_000 },
});
