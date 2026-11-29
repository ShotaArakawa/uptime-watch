import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    // npm run dev:api のとき、/api を wrangler dev(localhost:8787)に中継して同じオリジンで動かす
    proxy: { "/api": "http://localhost:8787" },
  },
});
