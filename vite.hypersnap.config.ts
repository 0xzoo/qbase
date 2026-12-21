import path from 'path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react-swc'

/**
 * The /hypersnap page, built on its own after the app (`yarn build`).
 *
 * A recovery phrase may be typed into that page, so its script graph is kept
 * to what it needs: its own code, React, and the signing parts of viem. Built
 * as a second input of the app it would share the app's vendor chunks and
 * load charting and token SDK code it never calls. Output lands beside the
 * app in dist/client, under its own asset folder; the asset layer serves
 * the document with a strict Content-Security-Policy (public/_headers).
 */
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist/client',
    emptyOutDir: false,
    assetsDir: 'hypersnap-assets',
    rollupOptions: {
      input: path.resolve(__dirname, 'hypersnap.html'),
    },
  },
})
