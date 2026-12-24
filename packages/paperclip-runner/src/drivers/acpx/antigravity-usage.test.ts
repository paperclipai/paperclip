import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { access, chmod, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { antigravityNativeDistributionSpec } from "./antigravity-installation.js";
import { AntigravityRuntimeUnavailableError } from "./antigravity-runtime-unavailable.js";
import {
  AntigravityUsageError,
  MAX_CONCURRENT_ANTIGRAVITY_USAGE_PROBES,
  antigravityUsageArgs,
  readAntigravityUsage,
} from "./antigravity-usage.js";
import { verifyNativeAcpxInstallation } from "./installation-integrity.js";

const VALID_CREDENTIAL = JSON.stringify({
  client_id: "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com",
  refresh_token: "secret-antigravity-refresh-token",
  token_uri: "https://oauth2.googleapis.com/token",
  scopes: [
    "https://www.googleapis.com/auth/cloud-platform",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/aicode",
    "openid",
  ],
  auth_method: "consumer",
});

const SAMPLE_REPORT = {
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "2026-12-12T16:38:21Z",
            },
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.36,
              reset_time: "2026-12-13T01:55:31Z",
            },
          ],
        },
      ],
    },
  },
};

const tempDirs: string[] = [];
const spawnedChildren: ChildProcessWithoutNullStreams[] = [];

afterEach(async () => {
  for (const child of spawnedChildren.splice(0)) {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
      }
    }
  }
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  vi.restoreAllMocks();
});

async function createFakeAgyScript(mode: string, captureFile: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "paperclip-fake-agy-")));
  tempDirs.push(dir);
  const scriptPath = join(dir, "fake-agy.cjs");
  const script = `
const fs = require("node:fs");
const path = require("node:path");
const mode = ${JSON.stringify(mode)};
const captureFile = ${JSON.stringify(captureFile)};
const args = process.argv.slice(2);
const home = process.env.HOME || "";
const geminiDir = path.join(home, ".gemini");
const cliDir = path.join(geminiDir, "antigravity-cli");
const configDir = path.join(geminiDir, "config");
const tokenPath = path.join(cliDir, "antigravity-oauth-token");
const capture = {
  args,
  cwd: process.cwd(),
  home,
  userprofile: process.env.USERPROFILE,
  disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
  forceFileStorage: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,
  browser: process.env.BROWSER,
  envKeys: Object.keys(process.env).sort(),
  homeMode: fs.existsSync(home) ? fs.lstatSync(home).mode & 0o777 : null,
  geminiMode: fs.existsSync(geminiDir) ? fs.lstatSync(geminiDir).mode & 0o777 : null,
  configExists: fs.existsSync(configDir) && fs.lstatSync(configDir).isDirectory(),
  configMode: fs.existsSync(configDir) ? fs.lstatSync(configDir).mode & 0o777 : null,
  tokenMode: fs.existsSync(tokenPath) ? fs.lstatSync(tokenPath).mode & 0o777 : null,
  tokenBody: fs.existsSync(tokenPath) ? fs.readFileSync(tokenPath, "utf8") : null,
  pid: process.pid,
};
fs.writeFileSync(captureFile, JSON.stringify(capture));
if (mode === "ok") {
  process.stdout.write(${JSON.stringify(JSON.stringify(SAMPLE_REPORT))} + "\\n");
  process.exit(0);
}
if (mode === "signed_out") {
  process.stderr.write("Please sign in secret-antigravity-refresh-token\\n");
  process.exit(1);
}
if (mode === "unsupported") {
  process.stderr.write("unexpected argument or api key auth\\n");
  process.exit(2);
}
if (mode === "invalid_json") {
  process.stdout.write("not-json-output\\n");
  process.exit(0);
}
if (mode === "overflow") {
  process.stdout.write("x".repeat(1_000_050));
  process.exit(0);
}
if (mode === "oauth_prompt_hang") {
  process.stderr.write("Authentication ");
  setTimeout(() => {
    process.stderr.write("required. Please visit the URL to log in: https://accounts.google.com/o/oauth2/auth\\nWaiting for authentication (timeout 60s)...\\n");
  }, 20);
  setInterval(() => {}, 1000);
}
if (mode === "hang") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
}
`;
  await writeFile(scriptPath, script, { mode: 0o700 });
  return scriptPath;
}

function fakeOpenCommand(scriptPath: string) {
  const close = vi.fn(async () => undefined);
  const openCommand = vi.fn(async () => ({
    spawn(args: readonly string[], options: Parameters<typeof spawn>[2]) {
      const child = spawn(process.execPath, [scriptPath, ...args], {
        ...options,
        stdio: "pipe",
      }) as ChildProcessWithoutNullStreams;
      spawnedChildren.push(child);
      return child;
    },
    close,
  }));
  return { openCommand, close };
}

describe("antigravityUsageArgs", () => {
  it("selects slash command for 1.5.16 through 1.5.21 and usage subcommand for 1.5.22+", () => {
    expect(antigravityUsageArgs("1.5.15")).toBeNull();
    expect(antigravityUsageArgs("1.4.9")).toBeNull();
    expect(antigravityUsageArgs("1.5.16")).toEqual(["-p", "/usage", "--output-format", "json"]);
    expect(antigravityUsageArgs("1.5.19")).toEqual(["-p", "/usage", "--output-format", "json"]);
    expect(antigravityUsageArgs("1.5.19-4821414830800896")).toEqual(["-p", "/usage", "--output-format", "json"]);
    expect(antigravityUsageArgs("1.5.21")).toEqual(["-p", "/usage", "--output-format", "json"]);
    expect(antigravityUsageArgs("1.5.22")).toEqual(["usage", "--json"]);
    expect(antigravityUsageArgs("1.6.2")).toEqual(["usage", "--json"]);
    expect(antigravityUsageArgs(null)).toEqual(["usage", "--json"]);
  });
});

describe("readAntigravityUsage", () => {
  it("stages an isolated HOME with 0o600 token, sets mandatory env vars, uses 1.5.19 args, and cleans up HOME", async () => {
    const captureDir = await realpath(await mkdtemp(join(tmpdir(), "paperclip-agy-capture-")));
    tempDirs.push(captureDir);
    const captureFile = join(captureDir, "capture.json");
    const scriptPath = await createFakeAgyScript("ok", captureFile);
    const { openCommand, close } = fakeOpenCommand(scriptPath);

    const result = await readAntigravityUsage(VALID_CREDENTIAL, { openCommand });
    expect(result).toEqual(SAMPLE_REPORT);
    expect(openCommand).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);

    const captured = JSON.parse(await readFile(captureFile, "utf8")) as Record<string, unknown>;
    expect(captured.args).toEqual(["-p", "/usage", "--output-format", "json"]);
    expect(captured.disableAutoUpdate).toBe("true");
    expect(captured.forceFileStorage).toBe("1");
    expect(captured.browser).toBe("/usr/bin/true");
    expect(captured.home).toBe(captured.userprofile);
    expect(captured.home).not.toBe(process.env.HOME);
    expect(captured.homeMode).toBe(0o700);
    expect(captured.geminiMode).toBe(0o700);
    expect(captured.configExists).toBe(true);
    expect(captured.configMode).toBe(0o700);
    expect(captured.tokenMode).toBe(0o600);
    expect(JSON.parse(String(captured.tokenBody))).toMatchObject({
      auth_method: "consumer",
      token: {
        refresh_token: "secret-antigravity-refresh-token",
        token_type: "Bearer",
      },
    });
    expect(
      (captured.envKeys as string[]).some(key => /^(?:GOOGLE_|GEMINI_API|ANTIGRAVITY_|PYTHON|NODE_OPTIONS|HTTP_PROXY)/.test(key)),
    ).toBe(false);

    const stagedBaseDir = dirname(String(captured.home));
    await expect(access(String(captured.home))).rejects.toThrow();
    await expect(access(stagedBaseDir)).rejects.toThrow();
  });

  it("invokes usage --json when running against 1.5.22+ CLI versions", async () => {
    const captureDir = await realpath(await mkdtemp(join(tmpdir(), "paperclip-agy-capture-")));
    tempDirs.push(captureDir);
    const captureFile = join(captureDir, "capture.json");
    const scriptPath = await createFakeAgyScript("ok", captureFile);
    const { openCommand } = fakeOpenCommand(scriptPath);

    await readAntigravityUsage(VALID_CREDENTIAL, { version: "1.6.2", openCommand });
    const captured = JSON.parse(await readFile(captureFile, "utf8")) as Record<string, unknown>;
    expect(captured.args).toEqual(["usage", "--json"]);
    expect(captured.disableAutoUpdate).toBe("true");
  });

  it("rejects invalid or missing OAuth credentials before spawning any process", async () => {
    const openCommand = vi.fn();
    for (const bad of ["", "not-json", JSON.stringify({ refresh_token: "x" }), JSON.stringify({ client_id: "bad" })]) {
      await expect(readAntigravityUsage(bad, { openCommand })).rejects.toMatchObject({
        name: "AntigravityUsageError",
        code: "authentication_required",
      });
    }
    expect(openCommand).not.toHaveBeenCalled();
  });

  it("classifies exit code 1 as authentication_required without leaking stderr and cleans up temp HOME", async () => {
    const captureDir = await realpath(await mkdtemp(join(tmpdir(), "paperclip-agy-capture-")));
    tempDirs.push(captureDir);
    const captureFile = join(captureDir, "capture.json");
    const scriptPath = await createFakeAgyScript("signed_out", captureFile);
    const { openCommand, close } = fakeOpenCommand(scriptPath);

    const err = await readAntigravityUsage(VALID_CREDENTIAL, { openCommand }).catch(error => error);
    expect(err).toBeInstanceOf(AntigravityUsageError);
    expect((err as AntigravityUsageError).code).toBe("authentication_required");
    expect(String((err as Error).message)).not.toContain("secret-antigravity-refresh-token");
    expect(close).toHaveBeenCalledTimes(1);

    const captured = JSON.parse(await readFile(captureFile, "utf8")) as Record<string, unknown>;
    await expect(access(dirname(String(captured.home)))).rejects.toThrow();
  });

  it("classifies exit code 2 as unsupported and cleans up temp HOME", async () => {
    const captureDir = await realpath(await mkdtemp(join(tmpdir(), "paperclip-agy-capture-")));
    tempDirs.push(captureDir);
    const captureFile = join(captureDir, "capture.json");
    const scriptPath = await createFakeAgyScript("unsupported", captureFile);
    const { openCommand } = fakeOpenCommand(scriptPath);

    await expect(readAntigravityUsage(VALID_CREDENTIAL, { openCommand })).rejects.toMatchObject({
      name: "AntigravityUsageError",
      code: "unsupported",
    });

    const captured = JSON.parse(await readFile(captureFile, "utf8")) as Record<string, unknown>;
    await expect(access(dirname(String(captured.home)))).rejects.toThrow();
  });

  it("classifies invalid JSON and oversized stdout as invalid_response", async () => {
    for (const mode of ["invalid_json", "overflow"]) {
      const captureDir = await realpath(await mkdtemp(join(tmpdir(), "paperclip-agy-capture-")));
      tempDirs.push(captureDir);
      const captureFile = join(captureDir, "capture.json");
      const scriptPath = await createFakeAgyScript(mode, captureFile);
      const { openCommand } = fakeOpenCommand(scriptPath);

      await expect(readAntigravityUsage(VALID_CREDENTIAL, { openCommand })).rejects.toMatchObject({
        name: "AntigravityUsageError",
        code: "invalid_response",
      });
    }
  });

  it("enforces timeout, kills a hanging subprocess ignoring SIGTERM, and cleans up temp HOME", async () => {
    const captureDir = await realpath(await mkdtemp(join(tmpdir(), "paperclip-agy-capture-")));
    tempDirs.push(captureDir);
    const captureFile = join(captureDir, "capture.json");
    const scriptPath = await createFakeAgyScript("hang", captureFile);
    const { openCommand, close } = fakeOpenCommand(scriptPath);

    await expect(
      readAntigravityUsage(VALID_CREDENTIAL, { openCommand, timeoutMs: 200 }),
    ).rejects.toMatchObject({
      name: "AntigravityUsageError",
      code: "provider_unavailable",
    });
    expect(close).toHaveBeenCalledTimes(1);

    const captured = JSON.parse(await readFile(captureFile, "utf8")) as Record<string, unknown>;
    const pid = Number(captured.pid);
    expect(() => process.kill(pid, 0)).toThrow();
    await expect(access(dirname(String(captured.home)))).rejects.toThrow();
  });

  it("throws AntigravityRuntimeUnavailableError when no verified pinned binary is installed", async () => {
    const emptyHome = await realpath(await mkdtemp(join(tmpdir(), "paperclip-empty-agy-home-")));
    tempDirs.push(emptyHome);
    await chmod(emptyHome, 0o700);
    await expect(
      readAntigravityUsage(VALID_CREDENTIAL, { runtimeHome: emptyHome, environment: {} }),
    ).rejects.toBeInstanceOf(AntigravityRuntimeUnavailableError);
  });

  it("rejects versions below 1.5.16 as unsupported without spawning", async () => {
    const openCommand = vi.fn();
    await expect(
      readAntigravityUsage(VALID_CREDENTIAL, { version: "1.5.15", openCommand }),
    ).rejects.toMatchObject({
      name: "AntigravityUsageError",
      code: "unsupported",
    });
    expect(openCommand).not.toHaveBeenCalled();
  });

  it("fails fast with authentication_required and retires the process when agy prompts for interactive OAuth", async () => {
    const captureDir = await realpath(await mkdtemp(join(tmpdir(), "paperclip-agy-capture-")));
    tempDirs.push(captureDir);
    const captureFile = join(captureDir, "capture.json");
    const scriptPath = await createFakeAgyScript("oauth_prompt_hang", captureFile);
    const { openCommand, close } = fakeOpenCommand(scriptPath);

    const startedAt = Date.now();
    const err = await readAntigravityUsage(VALID_CREDENTIAL, { openCommand, timeoutMs: 10_000 }).catch(error => error);
    const elapsedMs = Date.now() - startedAt;

    expect(err).toBeInstanceOf(AntigravityUsageError);
    expect((err as AntigravityUsageError).code).toBe("authentication_required");
    expect(elapsedMs).toBeLessThan(5_000);
    expect(close).toHaveBeenCalledTimes(1);

    const captured = JSON.parse(await readFile(captureFile, "utf8")) as Record<string, unknown>;
    const pid = Number(captured.pid);
    expect(() => process.kill(pid, 0)).toThrow();
    await expect(access(dirname(String(captured.home)))).rejects.toThrow();
  });

  it("enforces concurrent subprocess cap, rejects excess probes without spawning or creating temp dirs, and releases slots", async () => {
    const captureDir = await realpath(await mkdtemp(join(tmpdir(), "paperclip-agy-capture-")));
    tempDirs.push(captureDir);
    const captureFile = join(captureDir, "capture.json");
    const okScriptPath = await createFakeAgyScript("ok", captureFile);
    const { openCommand: okOpenCommand } = fakeOpenCommand(okScriptPath);

    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    let entered = 0;
    let bothEntered!: () => void;
    const bothEnteredPromise = new Promise<void>(resolve => {
      bothEntered = resolve;
    });

    const blockingOpenCommand = vi.fn(async () => {
      entered += 1;
      const callIndex = entered;
      if (callIndex === MAX_CONCURRENT_ANTIGRAVITY_USAGE_PROBES) {
        bothEntered();
      }
      const gate = callIndex === 1
        ? new Promise<void>(resolve => { releaseFirst = resolve; })
        : new Promise<void>(resolve => { releaseSecond = resolve; });
      await gate;
      if (callIndex === 2) {
        throw new Error("simulated-open-failure");
      }
      return okOpenCommand();
    });

    const firstProbe = readAntigravityUsage(VALID_CREDENTIAL, { openCommand: blockingOpenCommand });
    const secondProbe = readAntigravityUsage(VALID_CREDENTIAL, { openCommand: blockingOpenCommand });
    const secondProbeOutcome = secondProbe.then(
      () => ({ ok: true as const }),
      error => ({ ok: false as const, error }),
    );
    await bothEnteredPromise;

    const realTmp = await realpath(tmpdir());
    const beforeDirs = new Set(
      (await readdir(realTmp)).filter(entry => entry.startsWith("paperclip-antigravity-usage-")),
    );
    const rejectedOpenCommand = vi.fn();

    await expect(
      readAntigravityUsage(VALID_CREDENTIAL, { openCommand: rejectedOpenCommand }),
    ).rejects.toMatchObject({
      name: "AntigravityUsageError",
      code: "rate_limited",
    });
    expect(rejectedOpenCommand).not.toHaveBeenCalled();

    const duringDirs = (await readdir(realTmp)).filter(
      entry => entry.startsWith("paperclip-antigravity-usage-") && !beforeDirs.has(entry),
    );
    expect(duringDirs).toEqual([]);

    releaseFirst();
    releaseSecond();
    await expect(firstProbe).resolves.toEqual(SAMPLE_REPORT);
    const secondResult = await secondProbeOutcome;
    expect(secondResult.ok).toBe(false);
    if (!secondResult.ok) {
      expect(secondResult.error).toBeInstanceOf(Error);
    }

    const afterResult = await readAntigravityUsage(VALID_CREDENTIAL, { openCommand: okOpenCommand });
    expect(afterResult).toEqual(SAMPLE_REPORT);
  });

  it("releases concurrency slots on repeated pre-spawn synchronous throws", async () => {
    const captureDir = await realpath(await mkdtemp(join(tmpdir(), "paperclip-agy-capture-")));
    tempDirs.push(captureDir);
    const captureFile = join(captureDir, "capture.json");
    const okScriptPath = await createFakeAgyScript("ok", captureFile);
    const { openCommand: okOpenCommand } = fakeOpenCommand(okScriptPath);
    const neverCalledOpenCommand = vi.fn();
    const invalidSignal = { aborted: false } as unknown as AbortSignal;

    for (let attempt = 0; attempt < MAX_CONCURRENT_ANTIGRAVITY_USAGE_PROBES + 2; attempt += 1) {
      const err = await readAntigravityUsage(VALID_CREDENTIAL, {
        signal: invalidSignal,
        openCommand: neverCalledOpenCommand,
      }).catch(error => error);
      expect(err).toBeInstanceOf(TypeError);
      expect(err).not.toBeInstanceOf(AntigravityUsageError);
    }
    expect(neverCalledOpenCommand).not.toHaveBeenCalled();

    const validResult = await readAntigravityUsage(VALID_CREDENTIAL, { openCommand: okOpenCommand });
    expect(validResult).toEqual(SAMPLE_REPORT);
  });

  it.skipIf(process.env.PAPERCLIP_TEST_REAL_ANTIGRAVITY_USAGE !== "1")(
    "exercises the real pinned agy binary and fails fast with authentication_required on rejected OAuth credentials",
    async ctx => {
      let available = false;
      try {
        const spec = antigravityNativeDistributionSpec(process.platform, process.arch, []);
        await verifyNativeAcpxInstallation(spec);
        available = true;
      } catch {
        available = false;
      }
      if (!available) {
        ctx.skip();
      }

      const realTmp = await realpath(tmpdir());
      const beforeDirs = new Set(
        (await readdir(realTmp)).filter(entry => entry.startsWith("paperclip-antigravity-usage-")),
      );

      const startedAt = Date.now();
      const err = await readAntigravityUsage(VALID_CREDENTIAL, { timeoutMs: 10_000 }).catch(error => error);
      const elapsedMs = Date.now() - startedAt;

      expect(err).toBeInstanceOf(AntigravityUsageError);
      expect((err as AntigravityUsageError).code).not.toBe("unsupported");
      expect((err as AntigravityUsageError).code).toBe("authentication_required");
      expect(elapsedMs).toBeLessThan(8_000);
      expect(String((err as Error).message)).not.toContain("secret-antigravity-refresh-token");

      const leftoverDirs = (await readdir(realTmp)).filter(
        entry => entry.startsWith("paperclip-antigravity-usage-") && !beforeDirs.has(entry),
      );
      expect(leftoverDirs).toEqual([]);
    },
    20_000,
  );
});
