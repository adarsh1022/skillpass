import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Dev proxy: the browser talks to one origin (no CORS); /svc/<name>/... -> that service.
const services = { workflow: 4001, certificate: 4002, verification: 4003, notification: 4004 };

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: Object.fromEntries(
      Object.entries(services).map(([name, port]) => [
        `/svc/${name}`,
        { target: `http://localhost:${port}`, changeOrigin: true, rewrite: (p: string) => p.replace(`/svc/${name}`, '') },
      ]),
    ),
  },
});
