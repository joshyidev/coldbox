import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    // `npm run dev -w web` serves the UI with hot reload and forwards API
    // calls to a server started separately on the default port.
    proxy: { "/api": "http://127.0.0.1:8443" },
  },
});
