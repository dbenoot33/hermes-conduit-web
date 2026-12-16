/**
 * The website build (src/renderer/web): the renderer as a plain web page over
 * a real Hermes gateway (`?host=`, default same origin). `pnpm build:web`
 * writes it to out/web — same shape as the demo build.
 */
import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { version } from './package.json'

export default defineConfig({
  root: resolve(__dirname, 'src/renderer/web'),
  base: './',
  resolve: {
    alias: {
      '@shared': resolve(__dirname, 'src/shared'),
      '@': resolve(__dirname, 'src/vendor/hermes-ui'),
    },
  },
  plugins: [react()],
  define: { __APP_VERSION__: JSON.stringify(version) },
  server: {
    proxy: {
      '/api': { target: process.env.GATEWAY ?? 'http://127.0.0.1:9119', changeOrigin: true, ws: true },
      '/auth': { target: process.env.GATEWAY ?? 'http://127.0.0.1:9119', changeOrigin: true },
    },
  },
  build: {
    outDir: resolve(__dirname, 'out/web'),
    emptyOutDir: true,
    chunkSizeWarningLimit: 8000,
  },
})
