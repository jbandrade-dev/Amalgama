import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [
    tailwindcss(),
    react(),
  ],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4578',
        changeOrigin: false,
      },
      '/health': {
        target: 'http://127.0.0.1:4578',
        changeOrigin: false,
      },
      '/ws': {
        target: 'ws://127.0.0.1:4578',
        ws: true,
        changeOrigin: false,
      },
    },
  },
});
