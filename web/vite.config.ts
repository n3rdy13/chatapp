import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In development the API runs separately (npm run dev in ../server) and is proxied here.
const api = 'http://localhost:8787';
const apiPaths = ['/auth', '/me', '/characters', '/chats', '/messages', '/memories', '/health'];

export default defineConfig({
  plugins: [react()],
  server: { proxy: Object.fromEntries(apiPaths.map((p) => [p, api])) },
});
