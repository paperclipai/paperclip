import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  buildPosixAgentAmbientEnvSanitizer,
  sanitizeAgentAmbientEnv,
  wrapPosixCommandWithAgentEnvIsolation,
} from "./agent-env-isolation.js";

const execFile = promisify(execFileCallback);

describe("agent ambient environment isolation", () => {
  /** covers: AC-1 (spec: SOL-20046 §Acceptance) */
  it("AC_1 removes every case variant of ambient LANGFUSE names", () => {
    expect(sanitizeAgentAmbientEnv({
      LANGFUSE_SECRET_KEY: "ambient-secret",
      Langfuse_Host: "ambient-host",
      SAFE_VALUE: "visible",
    })).toEqual({ SAFE_VALUE: "visible" });
  });

  /** covers: AC-2 (spec: SOL-20046 §Acceptance) */
  it("AC_2 preserves only explicit scoped LANGFUSE grants", async () => {
    const wrapped = wrapPosixCommandWithAgentEnvIsolation({
      shell: "sh",
      command: process.execPath,
      args: ["-e", "process.stdout.write(JSON.stringify(process.env))"],
      explicitEnvKeys: ["LANGFUSE_PUBLIC_KEY"],
    });
    const { stdout } = await execFile(wrapped.command, wrapped.args, {
      env: {
        PATH: process.env.PATH,
        LANGFUSE_HOST: "ambient-host",
        LANGFUSE_PUBLIC_KEY: "scoped-public",
        LANGFUSE_SECRET_KEY: "ambient-secret",
        Langfuse_Host: "ambient-mixed-case",
      },
    });
    const childEnv = JSON.parse(stdout) as Record<string, string | undefined>;
    expect(Object.keys(childEnv).filter((key) => key.toUpperCase().startsWith("LANGFUSE_")))
      .toEqual(["LANGFUSE_PUBLIC_KEY"]);
    expect(childEnv.LANGFUSE_HOST).toBeUndefined();
    expect(childEnv.LANGFUSE_SECRET_KEY).toBeUndefined();
    expect(childEnv.LANGFUSE_PUBLIC_KEY).toBe("scoped-public");
  });

  /** covers: AC-3 (spec: SOL-20046 §Acceptance) */
  it("AC_3 emits a profile-safe prefix scrub before remote execution", () => {
    const sanitizer = buildPosixAgentAmbientEnvSanitizer();
    expect(sanitizer).toContain("grep -i -e '^LANGFUSE_'");
    expect(sanitizer).toContain('unset "$paperclip_agent_env_name"');
    expect(sanitizer).not.toContain("synthetic-secret");
  });
});
