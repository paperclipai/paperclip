import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["../../adapter-utils/vitest.isolated-home.ts"],
    exclude: ["dist/**", "node_modules/**"],
  },
});
