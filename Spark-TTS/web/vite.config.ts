import { defineConfig } from "vite";

// In development, Vite forwards /api/* to the API service.
// API_URL must point at wherever the API is running (default: this laptop).
const apiUrl = process.env.API_URL ?? "http://localhost:8000";

export default defineConfig({
  server: {
    port: 5173,
    proxy: { "/api": apiUrl },
  },
});
