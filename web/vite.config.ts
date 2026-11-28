import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Dev: proxy API calls to a local OIG API (npm run dev:api in the repo root).
export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/v1': 'http://127.0.0.1:8080', '/health': 'http://127.0.0.1:8080' } },
  preview: { proxy: { '/v1': 'http://127.0.0.1:8080', '/health': 'http://127.0.0.1:8080' } },
  build: { outDir: 'dist', sourcemap: false },
});
