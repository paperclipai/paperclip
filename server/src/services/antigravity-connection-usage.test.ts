import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { access, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AntigravityRuntimeUnavailableError,
  AntigravityUsageError,
  readAntigravityUsage,
} from "../vendor/paperclip-runner/index.js";
import { probeAiConnectionUsage } from "./ai-connection-usage.js";
import {
  AntigravityUsageProbeError,
  parseAntigravityUsageReport,
  probeAntigravityConnectionUsage,
} from "./antigravity-connection-usage.js";

const VALID_CREDENTIAL = JSON.stringify({
  client_id: "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com",
  refresh_token: "google-secret-refresh-token-value",
  token_uri: "https://oauth2.googleapis.com/token",
  scopes: [
    "https://www.googleapis.com/auth/cloud-platform",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/aicode",
    "openid",
  ],
  auth_method: "consumer",
});

const WIRE_REPORT = {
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

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  vi.restoreAllMocks();
});

describe("parseAntigravityUsageReport", () => {
  it("maps full Antigravity groups and buckets into AiConnectionUsageLimit entries", () => {
    const observation = parseAntigravityUsageReport(WIRE_REPORT);
    expect(observation.source).toBe("antigravity_cli_usage");
    expect(observation.planType).toBeNull();
    expect(observation.overage).toBeNull();
    expect(observation.limits).toEqual([
      {
        id: "gemini-5h",
        label: "Gemini Models · Five Hour Limit Remaining",
        scope: "Gemini Models",
        windowDurationSeconds: 18000,
        resetsAt: "2026-12-12T16:38:21.000Z",
        usedPercent: 0,
        remainingPercent: 100,
        used: null,
        limit: null,
        remaining: null,
        unit: "percent",
        limitReached: false,
        allowed: null,
      },
      {
        id: "gemini-weekly",
        label: "Gemini Models · Weekly Limit Remaining",
        scope: "Gemini Models",
        windowDurationSeconds: 604800,
        resetInterval: "weekly",
        resetsAt: "2026-12-13T01:55:31.000Z",
        usedPercent: 64,
        remainingPercent: 36,
        used: null,
        limit: null,
        remaining: null,
        unit: "percent",
        limitReached: false,
        allowed: null,
      },
    ]);
  });

  it("handles nullable remaining_fraction, remaining_amount, reset_time, empty informational groups, and exhausted buckets", () => {
    const observation = parseAntigravityUsageReport({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          plan_type: "ai_pro",
          groups: [
            { name: "Account Notice", buckets: [] },
            { name: "Empty Metadata" },
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0,
                  reset_time: null,
                },
                {
                  window: "monthly",
                  remaining_fraction: null,
                  remaining_amount: 42,
                },
              ],
            },
            {
              name: "Other Models",
              buckets: [
                {
                  id: "gemini-5h",
                  window: "daily",
                  remaining_fraction: 0.863,
                  remaining_amount: 0,
                },
                {
                  id: "credit-pool",
                  window: "daily",
                  remaining_fraction: 0.5,
                  remaining_amount: 25,
                  unit: "credits",
                },
              ],
            },
          ],
        },
      },
    });

    expect(observation.planType).toBe("ai_pro");
    expect(observation.limits).toHaveLength(4);
    expect(observation.limits[0]).toMatchObject({
      id: "gemini-5h",
      scope: "Gemini Models",
      usedPercent: 100,
      remainingPercent: 0,
      remaining: null,
      unit: "percent",
      resetsAt: null,
      limitReached: true,
    });
    expect(observation.limits[1]).toMatchObject({
      id: "gemini_models.monthly",
      scope: "Gemini Models",
      windowDurationSeconds: null,
      resetInterval: "monthly",
      usedPercent: null,
      remainingPercent: null,
      remaining: 42,
      unit: null,
      limitReached: false,
    });
    expect(observation.limits[2]).toMatchObject({
      id: "gemini-5h.1",
      scope: "Other Models",
      windowDurationSeconds: 86400,
      resetInterval: "daily",
      usedPercent: 13.7,
      remainingPercent: 86.3,
      remaining: 0,
      unit: null,
      limitReached: false,
    });
    expect(observation.limits[3]).toMatchObject({
      id: "credit-pool",
      scope: "Other Models",
      windowDurationSeconds: 86400,
      resetInterval: "daily",
      usedPercent: 50,
      remainingPercent: 50,
      remaining: 25,
      unit: "credits",
      limitReached: false,
    });
  });

  it("marks limitReached when remaining_fraction is null and remaining_amount is 0", () => {
    const observation = parseAntigravityUsageReport({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Credits",
              buckets: [{ id: "credits-daily", window: "daily", remaining_fraction: null, remaining_amount: 0 }],
            },
          ],
        },
      },
    });
    expect(observation.limits[0]).toMatchObject({
      id: "credits-daily",
      usedPercent: null,
      remaining: 0,
      unit: null,
      limitReached: true,
    });
  });

  it.each([
    null,
    [],
    {},
    { status: "ERROR", command: { name: "usage", data: { groups: [] } } },
    { status: "SUCCESS", command: { name: "other", data: { groups: [] } } },
    { status: "SUCCESS", command: { name: "usage", data: { groups: [{ name: "Empty", buckets: [] }] } } },
    {
      status: "SUCCESS",
      command: {
        name: "usage",
        data: { groups: [{ name: "Bad", buckets: [{ window: "5h", remaining_fraction: 1.5 }] }] },
      },
    },
    {
      status: "SUCCESS",
      command: {
        name: "usage",
        data: { groups: [{ name: "Bad", buckets: [{ window: "5h", remaining_fraction: -0.1 }] }] },
      },
    },
    {
      status: "SUCCESS",
      command: {
        name: "usage",
        data: { groups: [{ name: "Bad", buckets: [{ window: "5h", remaining_fraction: "0.5" }] }] },
      },
    },
  ])("fails closed with invalid_response on malformed payload: %j", payload => {
    expect(() => parseAntigravityUsageReport(payload)).toThrow(AntigravityUsageProbeError);
    try {
      parseAntigravityUsageReport(payload);
    } catch (error) {
      expect((error as AntigravityUsageProbeError).code).toBe("invalid_response");
    }
  });
});

describe("probeAntigravityConnectionUsage and probeAiConnectionUsage google integration", () => {
  it("probes Google subscription usage through fake agy subprocess and never leaks credentials", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "paperclip-server-agy-")));
    tempDirs.push(dir);
    const captureFile = join(dir, "capture.json");
    const fakeBin = join(dir, "fake-agy.cjs");
    await writeFile(
      fakeBin,
      `
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
  args: process.argv.slice(2),
  disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
  forceFileStorage: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,
  browser: process.env.BROWSER,
  home: process.env.HOME,
}));
process.stdout.write(${JSON.stringify(JSON.stringify(WIRE_REPORT))});
`,
      { mode: 0o700 },
    );

    const result = await probeAiConnectionUsage(
      { provider: "google", method: "subscription" },
      VALID_CREDENTIAL,
      {
        antigravityUsage: credential =>
          readAntigravityUsage(credential, {
            openCommand: async () => ({
              spawn: (args, options) =>
                spawn(process.execPath, [fakeBin, ...args], {
                  ...options,
                  stdio: "pipe",
                }) as ChildProcessWithoutNullStreams,
              close: async () => undefined,
            }),
          }),
      },
    );

    expect(result.status).toBe("ok");
    expect(result.source).toBe("antigravity_cli_usage");
    expect(result.limits).toHaveLength(2);
    expect(result.limits[0]).toMatchObject({ id: "gemini-5h", usedPercent: 0, remainingPercent: 100, limitReached: false });
    expect(result.limits[1]).toMatchObject({ id: "gemini-weekly", usedPercent: 64, remainingPercent: 36, limitReached: false });
    expect(JSON.stringify(result)).not.toContain("google-secret-refresh-token-value");

    const captured = JSON.parse(await readFile(captureFile, "utf8")) as Record<string, unknown>;
    expect(captured.args).toEqual(["-p", "/usage", "--output-format", "json"]);
    expect(captured.disableAutoUpdate).toBe("true");
    expect(captured.forceFileStorage).toBe("1");
    expect(captured.browser).toBe("/usr/bin/true");
    await expect(access(dirname(String(captured.home)))).rejects.toThrow();
  });

  it("classifies runner and runtime errors without leaking error messages", async () => {
    const cases = [
      [new AntigravityUsageError("authentication_required"), "unavailable", "authentication_required"],
      [new AntigravityUsageError("unsupported"), "unsupported", "unsupported"],
      [new AntigravityUsageError("provider_unavailable"), "error", "provider_unavailable"],
      [new AntigravityUsageError("invalid_response"), "error", "invalid_response"],
      [new AntigravityRuntimeUnavailableError(), "error", "provider_unavailable"],
      [new Error("secret-token-leaked-in-exception"), "error", "provider_unavailable"],
    ] as const;

    for (const [thrown, expectedStatus, expectedCode] of cases) {
      const result = await probeAiConnectionUsage(
        { provider: "google", method: "subscription" },
        VALID_CREDENTIAL,
        {
          antigravityUsage: async () => {
            throw thrown;
          },
        },
      );
      expect(result).toMatchObject({
        status: expectedStatus,
        errorCode: expectedCode,
        limits: [],
        overage: null,
      });
      expect(JSON.stringify(result)).not.toContain("secret-token-leaked-in-exception");
    }
  });

  it("refuses Google API key and routed Google subscription probes without invoking the CLI runner", async () => {
    const antigravityUsage = vi.fn();
    expect(
      await probeAiConnectionUsage({ provider: "google", method: "api_key" }, "api-key", { antigravityUsage }),
    ).toMatchObject({ status: "unsupported", errorCode: "unsupported", limits: [] });
    expect(
      await probeAiConnectionUsage(
        {
          provider: "google",
          method: "subscription",
          routing: { kind: "boundless", protocol: "chat", auth: "bearer", region: "us", models: [] },
        },
        VALID_CREDENTIAL,
        { antigravityUsage },
      ),
    ).toMatchObject({ status: "unsupported", errorCode: "unsupported", limits: [] });
    expect(antigravityUsage).not.toHaveBeenCalled();
  });

  it("fails closed on invalid credential without calling openCommand", async () => {
    const openCommand = vi.fn();
    const result = await probeAiConnectionUsage(
      { provider: "google", method: "subscription" },
      "not-a-valid-credential",
      {
        antigravityUsage: credential => readAntigravityUsage(credential, { openCommand }),
      },
    );
    expect(result).toMatchObject({ status: "unavailable", errorCode: "authentication_required", limits: [] });
    expect(openCommand).not.toHaveBeenCalled();
  });

  it("propagates AntigravityUsageProbeError directly from probeAntigravityConnectionUsage", async () => {
    await expect(
      probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
        runUsage: async () => ({ status: "SUCCESS", command: { name: "usage", data: { groups: [] } } }),
      }),
    ).rejects.toMatchObject({
      name: "AntigravityUsageProbeError",
      code: "invalid_response",
    });
  });
});
