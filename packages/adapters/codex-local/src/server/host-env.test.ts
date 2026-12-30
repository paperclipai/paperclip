import { describe, expect, it } from "vitest";
import {
  BASELINE_LOCAL_SPAWN_ENV_KEYS,
  documentedLocalSpawnHostEnvNames,
  mergeLocalSpawnEnv,
} from "@paperclipai/adapter-utils/server-utils";
import {
  CODEX_LOCAL_HOST_ENV_ALLOWLIST,
  CODEX_LOCAL_DOCUMENTED_HOST_ENV_NAMES,
} from "./host-env.js";

/**
 * A-1 (PAP-60) acceptance: `codex_local` must not inherit the host
 * environment. The parent env is seeded with representative host secret names
 * and injection variables (synthetic values; NAMES are asserted) and the
 * child env built by the shared default-deny merge must contain none of them
 * beyond the documented allowlist, the agent bindings, and the Paperclip
 * runtime variables.
 */
const HOST_CANARIES: Record<string, string> = {
  HOST_SECRET_CANARY: "host-secret-canary-value",
  GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_synthetic-canary",
  OPENAI_API_KEY: "sk-synthetic-host-canary",
  AWS_SECRET_ACCESS_KEY: "aws-synthetic-canary",
  NODE_OPTIONS: "--require=/synthetic/canary.cjs",
  DATABASE_URL: "postgres://operator:host-password@host/private",
};

function seedParentEnv(): () => void {
  const saved = new Map<string, string | undefined>();
  const seed: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    TMPDIR: "/tmp",
    LANG: "C.UTF-8",
    ...HOST_CANARIES,
  };
  for (const [key, value] of Object.entries(seed)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

describe("codex_local host env allowlist (A-1 / PAP-60)", () => {
  it("declares the reviewed per-adapter extras on top of the baseline", () => {
    expect([...CODEX_LOCAL_HOST_ENV_ALLOWLIST]).toEqual(["HOME"]);
    expect(CODEX_LOCAL_DOCUMENTED_HOST_ENV_NAMES).toEqual(
      documentedLocalSpawnHostEnvNames(CODEX_LOCAL_HOST_ENV_ALLOWLIST),
    );
    for (const key of BASELINE_LOCAL_SPAWN_ENV_KEYS) {
      expect(CODEX_LOCAL_DOCUMENTED_HOST_ENV_NAMES).toContain(key);
    }
  });

  it("child env from a canary-seeded parent keeps only the allowlist, bindings, and runtime vars", () => {
    const restore = seedParentEnv();
    try {
      const runEnv: Record<string, string> = {
        // Paperclip runtime variables (buildPaperclipEnv + harness token).
        PAPERCLIP_AGENT_ID: "agent-1",
        PAPERCLIP_COMPANY_ID: "company-1",
        PAPERCLIP_API_URL: "http://127.0.0.1:3100",
        PAPERCLIP_RUN_ID: "run-1",
        PAPERCLIP_API_KEY: "run-token",
        // Adapter-managed Codex home (auth/config resolution needs no host env).
        CODEX_HOME: "/managed/codex-home",
        // Agent-configured binding; shares the OPENAI_API_KEY name with the
        // host canary, so the binding value must win.
        OPENAI_API_KEY: "bound-provider-key",
      };
      const childEnv = mergeLocalSpawnEnv({
        hostEnv: process.env,
        runEnv,
        hostEnvAllowlist: CODEX_LOCAL_HOST_ENV_ALLOWLIST,
      });

      // None of the canary names survives from the host...
      for (const canary of Object.keys(HOST_CANARIES)) {
        // OPENAI_API_KEY is the exception: the agent's configured binding
        // shares that name, and the binding value wins over the host canary.
        if (canary === "OPENAI_API_KEY") continue;
        expect(childEnv[canary]).toBeUndefined();
      }
      expect(childEnv.OPENAI_API_KEY).toBe("bound-provider-key");
      // Baseline + adapter extras that the parent carries survive.
      expect(childEnv.PATH).toBe("/usr/bin:/bin");
      expect(childEnv.TMPDIR).toBe("/tmp");
      expect(childEnv.LANG).toBe("C.UTF-8");
      // Every Paperclip runtime var and binding reaches the child unchanged.
      for (const [key, value] of Object.entries(runEnv)) {
        expect(childEnv[key]).toBe(value);
      }
      // No unexpected names: a subset of the documented allowlist ∪ the run env.
      const allowed = new Set([
        ...documentedLocalSpawnHostEnvNames(CODEX_LOCAL_HOST_ENV_ALLOWLIST),
        ...Object.keys(runEnv),
      ]);
      expect(Object.keys(childEnv).filter((key) => !allowed.has(key))).toEqual([]);
    } finally {
      restore();
    }
  });
});