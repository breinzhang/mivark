import { defaultClientConditions, defineConfig, type Plugin } from 'vite';
import { readdirSync, readFileSync } from 'node:fs';
import react from '@vitejs/plugin-react';
// @ts-expect-error type error without @types/node package
import process from 'node:process';
const host = process.env.TAURI_DEV_HOST;

function bundlePdfAssets(): Plugin {
  return {
    name: 'mivark-pdf-assets',
    apply: 'build',
    generateBundle() {
      const root = new URL('./node_modules/pdfjs-dist/', import.meta.url);
      for (const directory of ['cmaps', 'standard_fonts', 'iccs', 'wasm']) {
        const source = new URL(`${directory}/`, root);
        for (const name of readdirSync(source)) {
          this.emitFile({
            type: 'asset',
            fileName: `pdf-assets/${directory}/${name}`,
            source: readFileSync(new URL(name, source)),
          });
        }
      }
      this.emitFile({
        type: 'asset',
        fileName: 'pdf-assets/LICENSE',
        source: readFileSync(new URL('LICENSE', root)),
      });
    },
  };
}

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react(), bundlePdfAssets()],

  // Dev dependencies are shared with module workers. Select the DOM-free
  // Markdown entity decoder for both the dev optimizer and release bundles.
  resolve: { conditions: ['worker', ...defaultClientConditions] },

  // Pre-bundle mermaid at dev-server start: it is dynamically imported only
  // when a mermaid block renders, and discovering it lazily caused >15s cold
  // on-demand bundling that broke the first diagram render in dev/E2E.
  optimizeDeps: {
    // Scan lazy editor/worker imports before serving the first page. Otherwise
    // cold dependency discovery reloads the app and discards in-memory tabs.
    entries: ['index.html', 'src/**/*.{ts,tsx}'],
    include: ['mermaid'],
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: 'ws',
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ['**/src-tauri/**'],
    },
  },
}));
