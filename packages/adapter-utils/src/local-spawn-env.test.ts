import { randomUUID } from "node:crypto";
import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import {
  BASELINE_LOCAL_SPAWN_ENV_KEYS,
  documentedLocalSpawnHostEnvNames,
  filterHostEnvForLocalSpawn,
  mergeLocalSpawnEnv,
  resolveLocalSpawnHostEnvAllowlist,
  runChildProcess,
} from "./server-utils.js";
import { SERVER_ENVIRONMENT_MARKER_KEY } from "./remote-command-environment.js";

/**
 * A-1 (PAP-60): default-deny host environment allowlist for local adapter
 * spawns. Representative host secret names and injection variables are seeded
 * into the parent env by name only — synthetic values, never real secrets;
 * only the NAMES are asserted.
 */
const HOST_SECRET_CANARIES: Record<string, string> = {
  HOST_SECRET_CANARY: "host-secret-canary-value",
  GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_synthetic-canary",
  OPENAI_API_KEY: "sk-synthetic-canary",
  AWS_SECRET_ACCESS_KEY: "aws-synthetic-canary",
};
const HOST_INJECTION_CANARIES: Record<string, string> = {
  NODE_OPTIONS: "--require=/synthetic/canary.cjs",
  BASH_ENV: "/synthetic/bashrc",
  DATABASE_URL: "postgres://operator:host-password@host/private",
};

function seedCanaries(): () => void {
  const saved = new Map<string, string | undefined>();
  const seed: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    TMPDIR: os.tmpdir(),
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TERM: "xterm-256color",
    ...HOST_SECRET_CANARIES,
    ...HOST_INJECTION_CANARIES,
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

describe("local-spawn-env baseline", () => {
  it("documents the reviewed safe baseline", () => {
    expect([...BASELINE_LOCAL_SPAWN_ENV_KEYS]).toEqual([
      "PATH",
      "TMPDIR",
      "TMP",
      "TEMP",
      "PATHEXT",
      "LANG",
      "LC_ALL",
      "LC_CTYPE",
      "TERM",
    ]);
  });

  it("resolves baseline plus adapter extras, de-duplicated", () => {
    expect(resolveLocalSpawnHostEnvAllowlist(["HOME"])).toEqual([
      ...BASELINE_LOCAL_SPAWN_ENV_KEYS,
      "HOME",
    ]);
    expect(resolveLocalSpawnHostEnvAllowlist(["PATH", "HOME"])).toEqual([
      ...BASELINE_LOCAL_SPAWN_ENV_KEYS,
      "HOME",
    ]);
  });
});

describe("filterHostEnvForLocalSpawn", () => {
  it("keeps only allowlisted names and drops host secrets and canaries", () => {
    const hostEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      TMPDIR: "/tmp",
      LANG: "C.UTF-8",
      HOME: "/home/operator",
      ...HOST_SECRET_CANARIES,
      ...HOST_INJECTION_CANARIES,
    };
    const filtered = filterHostEnvForLocalSpawn(hostEnv, resolveLocalSpawnHostEnvAllowlist(["HOME"]));
    // The filtered names are a subset of the documented allowlist (a host may
    // not carry every baseline name, e.g. PATHEXT on Linux).
    const documented = new Set(documentedLocalSpawnHostEnvNames(["HOME"]));
    for (const key of Object.keys(filtered)) expect(documented.has(key)).toBe(true);
    expect(filtered.HOME).toBe("/home/operator");
    expect(filtered.PATH).toBe("/usr/bin:/bin");
    for (const canary of [...Object.keys(HOST_SECRET_CANARIES), ...Object.keys(HOST_INJECTION_CANARIES)]) {
      expect(filtered[canary]).toBeUndefined();
    }
  });

  it("is default-deny: an empty allowlist inherits nothing", () => {
    const filtered = filterHostEnvForLocalSpawn(
      { PATH: "/usr/bin", OPENAI_API_KEY: "sk-synthetic", HOST_SECRET_CANARY: "x" },
      [],
    );
    expect(filtered).toEqual({});
  });
});

describe("mergeLocalSpawnEnv", () => {
  it("overlays the run env on the filtered host env", () => {
    const merged = mergeLocalSpawnEnv({
      hostEnv: { PATH: "/usr/bin", HOST_SECRET_CANARY: "x", HOME: "/home/operator" },
      runEnv: { PAPERCLIP_API_KEY: "run-token", OPENAI_API_KEY: "bound-key", HOME: "/controlled/home" },
      hostEnvAllowlist: ["HOME"],
    });
    expect(merged).toEqual({
      PATH: "/usr/bin",
      HOME: "/controlled/home",
      PAPERCLIP_API_KEY: "run-token",
      OPENAI_API_KEY: "bound-key",
    });
  });

  it("strips nesting, service-manager and server-marker vars from both sides", () => {
    const merged = mergeLocalSpawnEnv({
      hostEnv: {
        PATH: "/usr/bin",
        CLAUDECODE: "1",
        CLAUDE_CODE_ENTRYPOINT: "cli",
        NOTIFY_SOCKET: "/run/systemd/notify",
        LISTEN_FDS: "1",
        LISTEN_PID: "12345",
        LISTEN_FDNAMES: "systemd",
        [SERVER_ENVIRONMENT_MARKER_KEY]: "server-marker",
      },
      runEnv: {
        CLAUDE_CODE_SESSION: "leaked",
        [SERVER_ENVIRONMENT_MARKER_KEY]: "leaked-again",
        PAPERCLIP_RUN_ID: "run-1",
      },
    });
    expect(merged).toEqual({ PATH: "/usr/bin", PAPERCLIP_RUN_ID: "run-1" });
  });
});

describe("runChildProcess default-deny integration", () => {
  const restorations: Array<() => void> = [];
  afterEach(() => {
    while (restorations.length > 0) restorations.pop()!();
  });

  it.each([
    ["baseline only (generic local adapter)", [] as readonly string[]],
    ["baseline + HOME (opencode/codex/claude/pi local)", ["HOME"] as readonly string[]],
  ])("child env names diff against the documented allowlist (%s)", async (_label, extraKeys) => {
    restorations.push(seedCanaries());

    const runEnv: Record<string, string> = {
      PAPERCLIP_AGENT_ID: "agent-1",
      PAPERCLIP_COMPANY_ID: "company-1",
      PAPERCLIP_API_URL: "http://127.0.0.1:3100",
      PAPERCLIP_RUN_ID: "run-allowlist",
      PAPERCLIP_API_KEY: "run-token",
    };
    const result = await runChildProcess(
      randomUUID(),
      process.execPath,
      ["-e", "process.stdout.write(JSON.stringify(Object.keys(process.env).sort()))"],
      {
        cwd: process.cwd(),
        env: runEnv,
        hostEnvAllowlist: extraKeys,
        timeoutSec: 30,
        graceSec: 1,
        onLog: async () => {},
      },
    );
    expect(result.exitCode).toBe(0);
    const childNames = JSON.parse(result.stdout) as string[];

    // The security property: every child env name is either the documented
    // host allowlist or a Paperclip-authored run var. Nothing else survives.
    const allowed = new Set([...documentedLocalSpawnHostEnvNames(extraKeys), ...Object.keys(runEnv)]);
    const unexpected = childNames.filter((name) => !allowed.has(name));
    expect(unexpected).toEqual([]);

    // Baseline names the seeded host carries must survive the filter.
    for (const name of ["PATH", "TMPDIR", "LANG", "LC_ALL", "TERM"]) {
      expect(childNames).toContain(name);
    }
    // The four acceptance canaries (names only) must be absent.
    for (const canary of Object.keys(HOST_SECRET_CANARIES)) {
      expect(childNames).not.toContain(canary);
    }
    for (const canary of Object.keys(HOST_INJECTION_CANARIES)) {
      expect(childNames).not.toContain(canary);
    }
  });

  it("passes agent bindings and Paperclip runtime vars through the filter", async () => {
    restorations.push(seedCanaries());

    const result = await runChildProcess(
      randomUUID(),
      process.execPath,
      [
        "-e",
        "process.stdout.write(JSON.stringify({ keys: Object.keys(process.env).sort(), key: process.env.OPENAI_API_KEY, agent: process.env.PAPERCLIP_AGENT_ID }))",
      ],
      {
        cwd: process.cwd(),
        env: {
          PAPERCLIP_AGENT_ID: "agent-1",
          PAPERCLIP_COMPANY_ID: "company-1",
          PAPERCLIP_API_URL: "http://127.0.0.1:3100",
          PAPERCLIP_RUN_ID: "run-bindings",
          PAPERCLIP_API_KEY: "run-token",
          // The agent's configured binding shares a name with a host canary:
          // the binding value must win.
          OPENAI_API_KEY: "bound-provider-key",
        },
        hostEnvAllowlist: ["HOME"],
        timeoutSec: 30,
        graceSec: 1,
        onLog: async () => {},
      },
    );
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout) as { keys: string[]; key: string; agent: string };
    expect(parsed.keys).not.toContain("HOST_SECRET_CANARY");
    expect(parsed.key).toBe("bound-provider-key");
    expect(parsed.agent).toBe("agent-1");
  });
});