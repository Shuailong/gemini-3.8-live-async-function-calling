import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
  ],
  server: {
    host: '0.0.0.0',
    port: 5179,
    allowedHosts: true,
    proxy: {
      '/ws': {
        target: 'ws://127.0.0.1:8089',
        ws: true,
      },
      '/api': {
        target: 'http://127.0.0.1:8089',
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
