import { describe, expect, it } from "vitest";
import { buildAgentProcessEnv, sanitizeInheritedPaperclipEnv } from "./server-utils.js";

describe("sanitizeInheritedPaperclipEnv", () => {
  it("drops the host-only Paperclip CLI command pointer", () => {
    expect(sanitizeInheritedPaperclipEnv({
      PAPERCLIPAI_CMD: "node /missing/paperclipai/dist/index.js",
      PAPERCLIP_RUNTIME_API_URL: "http://127.0.0.1:3100",
      PATH: "/usr/bin",
    })).toEqual({
      PAPERCLIP_RUNTIME_API_URL: "http://127.0.0.1:3100",
      PATH: "/usr/bin",
    });
  });

  /** covers: AC-1 (spec: SOL-20046 §Acceptance) */
  it("AC_1 removes ambient LANGFUSE names while preserving unrelated server env", () => {
    const serverEnv = {
      LANGFUSE_HOST: "synthetic-host",
      LANGFUSE_PUBLIC_KEY: "synthetic-public",
      LANGFUSE_SECRET_KEY: "synthetic-secret",
      langfuse_future_key: "synthetic-future",
      SERVER_TRACING_ENABLED: "true",
    };
    expect(sanitizeInheritedPaperclipEnv(serverEnv)).toEqual({ SERVER_TRACING_ENABLED: "true" });
    expect(serverEnv.LANGFUSE_SECRET_KEY).toBe("synthetic-secret");
  });

  /** covers: AC-2 (spec: SOL-20046 §Acceptance) */
  it("AC_2 overlays explicit scoped grants after sanitizing adapter inheritance", () => {
    expect(buildAgentProcessEnv(
      { LANGFUSE_PUBLIC_KEY: "synthetic-scoped-public" },
      {
        LANGFUSE_HOST: "synthetic-host",
        LANGFUSE_PUBLIC_KEY: "synthetic-ambient-public",
        LANGFUSE_SECRET_KEY: "synthetic-secret",
        PATH: "/usr/bin",
      },
    )).toEqual({
      LANGFUSE_PUBLIC_KEY: "synthetic-scoped-public",
      PATH: "/usr/bin",
    });
  });
});
