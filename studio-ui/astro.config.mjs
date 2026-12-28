import { defineConfig } from 'astro/config';
import { fileURLToPath } from 'node:url';

// src/console/abc-service.js is the server's own score code. The browser runs the same file, so a preview here and an edit there
// can never disagree. Only its file and process parts are left out.
const stub = fileURLToPath(new URL('./src/lib/no-server.js', import.meta.url));
const serverOnly = {
  name: 'server-only-parts', enforce: 'pre',
  resolveId(id, from) {
    if (from?.endsWith('/src/console/abc-service.js') && !id.startsWith('/')) return stub;
  },
};
export default defineConfig({
  devToolbar: { enabled: false },
  build: { inlineStylesheets: 'never', assets: 'parts' },
  vite: { plugins: [serverOnly], server: { fs: { allow: ['..'] } }, build: { assetsInlineLimit: 0 } },
});
