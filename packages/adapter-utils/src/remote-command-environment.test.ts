import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runChildProcess } from "./server-utils.js";
import {
  SERVER_ENVIRONMENT_MARKER_KEY,
  markServerEnvironment,
  ownRemoteCommandEnvironment,
  setRemoteCommandEnvironmentReporter,
  withRemoteCommandAdapter,
} from "./remote-command-environment.js";
import { buildSshSpawnTarget, runSshCommand } from "./ssh.js";

const report = vi.fn();

beforeEach(() => {
  markServerEnvironment();
  vi.stubEnv("EXAMPLE_SERVER_ONLY", "made-up-server-value");
  vi.stubEnv("EXAMPLE_SHARED", "same-value");
  report.mockReset();
  setRemoteCommandEnvironmentReporter(report);
});
afterEach(() => {
  vi.unstubAllEnvs();
  delete process.env[SERVER_ENVIRONMENT_MARKER_KEY];
});

const sshSpec = { host: "example.test", port: 22, username: "example", remoteCwd: "/work", remoteWorkspacePath: "/work",
  privateKey: null, knownHosts: null, strictHostKeyChecking: false } as never;

describe("a copied server environment on a remote command", () => {
  it("throws in tests and names the adapter and call without names or values", () => {
    const copied = { ...process.env, EXAMPLE_RUN_ONLY: "run" };
    const attempt = () => withRemoteCommandAdapter("example_local", () => ownRemoteCommandEnvironment(copied, "sandbox command"));
    expect(attempt).toThrow("The sandbox command for example_local was given a copy of the server's environment.");
    expect(attempt).not.toThrow(/EXAMPLE_|made-up/);
  });

  it.each([
    ["command", () => runSshCommand(sshSpec, "true", { env: { ...process.env } as never })],
    ["launch", () => buildSshSpawnTarget({ spec: sshSpec, command: "example", args: [], env: { ...process.env } as never })],
  ])("stops an SSH %s", async (_name, run) => {
    await expect((async () => run())()).rejects.toThrow("was given a copy of the server's environment");
  });

  it("removes the copied entries in production, keeps the run's own, and reports each adapter and call once", () => {
    const copied = { ...process.env, EXAMPLE_RUN_ONLY: "run", HOME: "/sandbox/home" };
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VITEST", "");
    const send = () => withRemoteCommandAdapter("production_example", () => ownRemoteCommandEnvironment(copied, "ssh command"));
    expect(send()).toMatchObject({ EXAMPLE_RUN_ONLY: "run", HOME: "/sandbox/home" });
    expect(send()).not.toHaveProperty("EXAMPLE_SERVER_ONLY");
    expect(send()).not.toHaveProperty(SERVER_ENVIRONMENT_MARKER_KEY);
    expect(report.mock.calls).toEqual([[{ adapter: "production_example", call: "ssh command" }]]);
  });

  it("leaves the run's own environment alone even when a value equals the server's", () => {
    const own = { EXAMPLE_SHARED: "same-value" };
    expect(ownRemoteCommandEnvironment(own, "sandbox command")).toBe(own);
    expect(report).not.toHaveBeenCalled();
  });

  it("does not hand the marker to a local agent process", async () => {
    const result = await runChildProcess("marker-run", process.execPath, ["-e", "console.log(Object.keys(process.env).join())"], {
      cwd: process.cwd(), env: { ...process.env } as Record<string, string>, timeoutSec: 20, graceSec: 1, onLog: async () => {},
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("EXAMPLE_SERVER_ONLY");
    expect(result.stdout).not.toContain(SERVER_ENVIRONMENT_MARKER_KEY);
  });
});
