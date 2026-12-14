import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const BACKEND = process.env.BACKEND_URL ?? "http://localhost:3000";
// Local only: with DEV_BEARER set, the dev proxy signs every /api call with that live-agent token,
// so the UI runs against a local backend without a Discord app. Never set in production.
const DEV_BEARER = process.env.DEV_BEARER;

// Dev: Vite serves the app on :5173 and proxies /api to the Effect backend.
// Prod: `vite build` emits ./dist, which the Effect server serves.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: BACKEND,
        changeOrigin: true,
        ...(DEV_BEARER ? { headers: { authorization: `Bearer ${DEV_BEARER}` } } : {}),
      },
    },
  },
  build: {
    outDir: "dist",
  },
});
