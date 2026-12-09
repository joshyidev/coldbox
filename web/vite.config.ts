import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import app from "../package.json" with { type: "json" };

export default defineConfig({
  plugins: [react()],
  // The app's version, from the package.json at the top of the repository,
  // written into the build for the Settings page.
  define: { __APP_VERSION__: JSON.stringify(app.version) },
  server: {
    // `npm run dev -w web` serves the UI with hot reload and forwards API
    // calls to a server started separately on the default port.
    proxy: { "/api": "http://127.0.0.1:8443" },
  },
});
