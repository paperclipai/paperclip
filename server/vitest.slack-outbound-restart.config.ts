import base from "./vitest.config.js";
import { defineConfig } from "vitest/config";

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ["src/__tests__/helpers/slack-outbound-restart.ts"],
  },
});
