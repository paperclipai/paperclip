import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setHostProcessRestriction } from "./host-process-policy.js";
import { buildInvocationEnvForLogs, runChildProcess } from "./server-utils.js";
import {
  SERVER_ENVIRONMENT_MARKER_KEY,
  markServerEnvironment,
  ownRemoteCommandEnvironment,
  REMOTE_SETUP_SERVER_SETTINGS,
  remoteSetupEnvironment,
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

  it("drops a run setting that equals the server's value only when the marker is present, and reports it once", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VITEST", "");
    const own = { EXAMPLE_SHARED: "same-value", EXAMPLE_RUN_ONLY: "run" };
    const send = (env: NodeJS.ProcessEnv) => withRemoteCommandAdapter("equal_value_example", () => ownRemoteCommandEnvironment(env, "sandbox command"));
    expect(send(own)).toEqual(own);
    expect(report).not.toHaveBeenCalled();
    for (let turn = 0; turn < 2; turn += 1) expect(send({ ...process.env, ...own })).toEqual({ EXAMPLE_RUN_ONLY: "run" });
    expect(report.mock.calls).toEqual([[{ adapter: "equal_value_example", call: "sandbox command" }]]);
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

describe("server network settings for remote setup commands", () => {
  beforeEach(() => {
    for (const name of REMOTE_SETUP_SERVER_SETTINGS) vi.stubEnv(name, "https://server.example");
  });

  it("adds only the fixed list", async () => {
    expect(await remoteSetupEnvironment({ EXAMPLE_RUN_ONLY: "run" })).toEqual({ EXAMPLE_RUN_ONLY: "run",
      HTTP_PROXY: "https://server.example", HTTPS_PROXY: "https://server.example", ALL_PROXY: "https://server.example", NO_PROXY: "https://server.example",
      http_proxy: "https://server.example", https_proxy: "https://server.example", all_proxy: "https://server.example", no_proxy: "https://server.example",
      NPM_CONFIG_REGISTRY: "https://server.example", npm_config_registry: "https://server.example" });
  });

  it("keeps a name that the run sets, in either letter case", async () => {
    const result = await remoteSetupEnvironment({ https_proxy: "https://run.example", NO_PROXY: "", npm_config_registry: "https://run.example" });
    expect(result).toMatchObject({ https_proxy: "https://run.example", NO_PROXY: "", npm_config_registry: "https://run.example" });
    for (const name of ["HTTPS_PROXY", "no_proxy", "NPM_CONFIG_REGISTRY"]) expect(result).not.toHaveProperty(name);
  });

  it("adds nothing when only managed sandboxes are allowed", async () => {
    const restore = setHostProcessRestriction(() => true);
    try {
      expect(await remoteSetupEnvironment({ EXAMPLE_RUN_ONLY: "run" })).toEqual({ EXAMPLE_RUN_ONLY: "run" });
    } finally {
      restore();
    }
  });

  it.each(["https://user:example@registry.example", "https://user@registry.example", "https://:example@registry.example", "not a url"])("leaves out the registry %s", async (registry) => {
    vi.stubEnv("NPM_CONFIG_REGISTRY", registry);
    vi.stubEnv("npm_config_registry", registry);
    const result = await remoteSetupEnvironment({});
    expect(result).not.toHaveProperty("NPM_CONFIG_REGISTRY");
    expect(result).not.toHaveProperty("npm_config_registry");
    expect(result).toHaveProperty("HTTPS_PROXY");
  });
});

it("hides configuration and header settings in the recorded environment", () => {
  expect(buildInvocationEnvForLogs({ OPENCODE_CONFIG_CONTENT: "example", ANTHROPIC_CUSTOM_HEADERS: "X-Example: example", EXAMPLE: "shown" }))
    .toEqual({ OPENCODE_CONFIG_CONTENT: "[REDACTED]", ANTHROPIC_CUSTOM_HEADERS: "[REDACTED]", EXAMPLE: "shown" });
});
