import { defineConfig } from "vite";

export default defineConfig({
  server: {
    host: "localhost",
    strictPort: true,
    proxy: { "/api": "http://127.0.0.1:8080" },
  },
});
