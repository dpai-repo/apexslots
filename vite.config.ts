import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // Relative base so the build works from any GitHub Pages path/subpath.
  base: './',
  // Dev: proxy the authoritative game server (see server/server.ts, port 3001)
  server: {
    port: 5173,
    proxy: {
      '/socket.io': { target: 'http://localhost:3001', ws: true },
    },
  },
  build: { chunkSizeWarningLimit: 1200 },
});
