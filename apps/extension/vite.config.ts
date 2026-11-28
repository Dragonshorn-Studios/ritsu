import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  publicDir: 'public',
  build: {
    outDir: 'dist/_bundle',
    emptyOutDir: true,
    target: 'chrome105',
    minify: true,
    chunkSizeWarningLimit: 1000,
    // The entry points are set by scripts/build.mjs, which bundles the popup
    // and the background script one at a time: each must be a complete file of
    // its own, because a background script cannot import chunks.
  },
});
