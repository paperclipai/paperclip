// Local preview of the Rational Functionalism rebuild.
// Serves this worktree's UI on 127.0.0.1:5180 and sends /api to the
// Veto workspace on :3200, so the preview shows real data without
// touching what :3200 or the public site serve.
import { defineConfig } from "vite";
import base from "./vite.config";
import { createApiProxy } from "./src/lib/vite-api-proxy";

export default defineConfig((env) => {
  const config = (base as (e: typeof env) => Record<string, any>)(env);
  return {
    ...config,
    server: {
      ...config.server,
      host: "127.0.0.1",
      port: 5180,
      strictPort: true,
      proxy: createApiProxy("http://127.0.0.1:3200"),
    },
  };
});
