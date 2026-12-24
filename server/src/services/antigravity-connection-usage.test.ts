import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { access, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../errors.js";
import {
  AntigravityRuntimeUnavailableError,
  AntigravityUsageError,
  readAntigravityUsage,
} from "../vendor/paperclip-runner/index.js";
import { probeAiConnectionUsage } from "./ai-connection-usage.js";
import {
  ANTIGRAVITY_USAGE_NEGATIVE_TTL_MS,
  ANTIGRAVITY_USAGE_SUCCESS_TTL_MS,
  AntigravityUsageProbeError,
  createAntigravityUsageProbeGuard,
  parseAntigravityUsageReport,
  probeAntigravityConnectionUsage,
  resetAntigravityUsageProbeGuard,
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
  resetAntigravityUsageProbeGuard();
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
      [new AntigravityUsageError("rate_limited"), "error", "rate_limited"],
      [new AntigravityUsageError("provider_unavailable"), "error", "provider_unavailable"],
      [new AntigravityUsageError("invalid_response"), "error", "invalid_response"],
      [new AntigravityRuntimeUnavailableError(), "error", "provider_unavailable"],
      [new Error("secret-token-leaked-in-exception"), "error", "provider_unavailable"],
    ] as const;

    for (const [thrown, expectedStatus, expectedCode] of cases) {
      resetAntigravityUsageProbeGuard();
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

  it("caches successful probes within TTL, respects credential and cacheKey changes, and evicts LRU entries", async () => {
    let clock = 1_000_000;
    const guard = createAntigravityUsageProbeGuard({
      now: () => clock,
      maxCacheEntries: 2,
    });
    const runUsage = vi.fn(async () => WIRE_REPORT);

    const first = await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage,
      probeContext: { cacheKey: "c1:conn1:grant1:v1:hash1", actorKey: "c1:user1" },
    });
    first.limits[0]!.label = "mutated-by-caller";

    const second = await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage,
      probeContext: { cacheKey: "c1:conn1:grant1:v1:hash1", actorKey: "c1:user1" },
    });
    expect(runUsage).toHaveBeenCalledTimes(1);
    expect(second.limits[0]!.label).toBe("Gemini Models · Five Hour Limit Remaining");

    await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage,
      probeContext: { cacheKey: "c1:conn1:grant1:v2:hash2", actorKey: "c1:user1" },
    });
    expect(runUsage).toHaveBeenCalledTimes(2);

    await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage,
      probeContext: { cacheKey: "c1:conn1:grant1:v1:hash1", actorKey: "c1:user1" },
    });
    expect(runUsage).toHaveBeenCalledTimes(2);

    await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage,
      probeContext: { cacheKey: "c1:conn2:grant2:v1:hash3", actorKey: "c1:user1" },
    });
    expect(runUsage).toHaveBeenCalledTimes(3);

    await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage,
      probeContext: { cacheKey: "c1:conn1:grant1:v2:hash2", actorKey: "c1:user1" },
    });
    expect(runUsage).toHaveBeenCalledTimes(4);

    clock += ANTIGRAVITY_USAGE_SUCCESS_TTL_MS + 1;
    await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage,
      probeContext: { cacheKey: "c1:conn1:grant1:v2:hash2", actorKey: "c1:user2" },
    });
    expect(runUsage).toHaveBeenCalledTimes(5);
  });

  it("caps cache expiry at resetsAt when an exhausted quota resets before successTtlMs", async () => {
    let clock = Date.parse("2026-12-24T00:00:00.000Z");
    const resetAt = clock + 10_000;
    const guard = createAntigravityUsageProbeGuard({
      now: () => clock,
      successTtlMs: ANTIGRAVITY_USAGE_SUCCESS_TTL_MS,
      maxActorSpawnsPerWindow: 10,
    });
    const runUsage = vi
      .fn()
      .mockResolvedValueOnce({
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
                    remaining_fraction: 0,
                    reset_time: new Date(resetAt).toISOString(),
                  },
                ],
              },
            ],
          },
        },
      })
      .mockResolvedValueOnce({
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
                    reset_time: new Date(resetAt + 5 * 3600_000).toISOString(),
                  },
                ],
              },
            ],
          },
        },
      });

    const first = await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage,
      probeContext: { cacheKey: "exhausted-reset-key", actorKey: "c1:user1" },
    });
    expect(first.limits[0]?.limitReached).toBe(true);
    expect(first.limits[0]?.remainingPercent).toBe(0);
    expect(runUsage).toHaveBeenCalledTimes(1);

    clock = resetAt - 1;
    const cachedBeforeReset = await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage,
      probeContext: { cacheKey: "exhausted-reset-key", actorKey: "c1:user1" },
    });
    expect(cachedBeforeReset.limits[0]?.limitReached).toBe(true);
    expect(runUsage).toHaveBeenCalledTimes(1);

    clock = resetAt;
    const replenished = await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage,
      probeContext: { cacheKey: "exhausted-reset-key", actorKey: "c1:user1" },
    });
    expect(runUsage).toHaveBeenCalledTimes(2);
    expect(replenished.limits[0]?.limitReached).toBe(false);
    expect(replenished.limits[0]?.remainingPercent).toBe(100);
  });

  it("caps cache expiry at the earliest future reset across mixed limits while keeping full TTL for past or distant resets", async () => {
    let clock = Date.parse("2026-12-24T01:00:00.000Z");
    const guard = createAntigravityUsageProbeGuard({
      now: () => clock,
      successTtlMs: ANTIGRAVITY_USAGE_SUCCESS_TTL_MS,
      maxActorSpawnsPerWindow: 10,
    });
    const buildReport = (resetTimes: Array<string | null>) => ({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: resetTimes.map((resetTime, index) => ({
                id: `bucket-${index}`,
                name: `Bucket ${index}`,
                window: "5h",
                remaining_fraction: 0.5,
                reset_time: resetTime,
              })),
            },
          ],
        },
      },
    });

    const mixedRunner = vi.fn(async () =>
      buildReport([
        null,
        "invalid-reset-time",
        new Date(clock - 5_000).toISOString(),
        new Date(clock).toISOString(),
        new Date(clock + 45_000).toISOString(),
        new Date(clock + 15_000).toISOString(),
      ]),
    );
    await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage: mixedRunner,
      probeContext: { cacheKey: "mixed-resets-key", actorKey: "c1:user1" },
    });
    expect(mixedRunner).toHaveBeenCalledTimes(1);

    clock += 14_999;
    await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage: mixedRunner,
      probeContext: { cacheKey: "mixed-resets-key", actorKey: "c1:user1" },
    });
    expect(mixedRunner).toHaveBeenCalledTimes(1);

    clock += 1;
    await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage: mixedRunner,
      probeContext: { cacheKey: "mixed-resets-key", actorKey: "c1:user1" },
    });
    expect(mixedRunner).toHaveBeenCalledTimes(2);

    const pastOnlyRunner = vi.fn(async () =>
      buildReport([
        null,
        new Date(clock - 10_000).toISOString(),
        new Date(clock).toISOString(),
      ]),
    );
    await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage: pastOnlyRunner,
      probeContext: { cacheKey: "past-only-key", actorKey: "c1:user1" },
    });
    expect(pastOnlyRunner).toHaveBeenCalledTimes(1);

    clock += ANTIGRAVITY_USAGE_SUCCESS_TTL_MS - 1;
    await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage: pastOnlyRunner,
      probeContext: { cacheKey: "past-only-key", actorKey: "c1:user1" },
    });
    expect(pastOnlyRunner).toHaveBeenCalledTimes(1);

    clock += 1;
    await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage: pastOnlyRunner,
      probeContext: { cacheKey: "past-only-key", actorKey: "c1:user1" },
    });
    expect(pastOnlyRunner).toHaveBeenCalledTimes(2);

    const distantRunner = vi.fn(async () =>
      buildReport([
        new Date(clock + ANTIGRAVITY_USAGE_SUCCESS_TTL_MS + 30_000).toISOString(),
      ]),
    );
    await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage: distantRunner,
      probeContext: { cacheKey: "distant-reset-key", actorKey: "c1:user1" },
    });
    expect(distantRunner).toHaveBeenCalledTimes(1);

    clock += ANTIGRAVITY_USAGE_SUCCESS_TTL_MS - 1;
    await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage: distantRunner,
      probeContext: { cacheKey: "distant-reset-key", actorKey: "c1:user1" },
    });
    expect(distantRunner).toHaveBeenCalledTimes(1);

    clock += 1;
    await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage: distantRunner,
      probeContext: { cacheKey: "distant-reset-key", actorKey: "c1:user1" },
    });
    expect(distantRunner).toHaveBeenCalledTimes(2);
  });

  it("negatively caches deterministic auth failures within negative TTL without caching transient failures", async () => {
    let clock = 2_000_000;
    const guard = createAntigravityUsageProbeGuard({
      now: () => clock,
      maxActorSpawnsPerWindow: 10,
    });
    const authRunner = vi.fn(async () => {
      throw new AntigravityUsageError("authentication_required");
    });

    await expect(
      probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
        guard,
        runUsage: authRunner,
        probeContext: { cacheKey: "auth-fail-key", actorKey: "c1:u1" },
      }),
    ).rejects.toMatchObject({ name: "AntigravityUsageProbeError", code: "authentication_required" });

    await expect(
      probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
        guard,
        runUsage: authRunner,
        probeContext: { cacheKey: "auth-fail-key", actorKey: "c1:u1" },
      }),
    ).rejects.toMatchObject({ name: "AntigravityUsageProbeError", code: "authentication_required" });
    expect(authRunner).toHaveBeenCalledTimes(1);

    clock += ANTIGRAVITY_USAGE_NEGATIVE_TTL_MS + 1;
    await expect(
      probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
        guard,
        runUsage: authRunner,
        probeContext: { cacheKey: "auth-fail-key", actorKey: "c1:u1" },
      }),
    ).rejects.toMatchObject({ name: "AntigravityUsageProbeError", code: "authentication_required" });
    expect(authRunner).toHaveBeenCalledTimes(2);

    const transientRunner = vi.fn(async () => {
      throw new AntigravityUsageError("provider_unavailable");
    });
    await expect(
      probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
        guard,
        runUsage: transientRunner,
        probeContext: { cacheKey: "transient-fail-key", actorKey: "c1:u1" },
      }),
    ).rejects.toMatchObject({ name: "AntigravityUsageProbeError", code: "provider_unavailable" });
    await expect(
      probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
        guard,
        runUsage: transientRunner,
        probeContext: { cacheKey: "transient-fail-key", actorKey: "c1:u1" },
      }),
    ).rejects.toMatchObject({ name: "AntigravityUsageProbeError", code: "provider_unavailable" });
    expect(transientRunner).toHaveBeenCalledTimes(2);
  });

  it("coalesces concurrent probes for the same cacheKey into a single runner spawn", async () => {
    const guard = createAntigravityUsageProbeGuard({
      maxConcurrentProbes: 1,
      maxActorSpawnsPerWindow: 1,
    });
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const runUsage = vi.fn(async () => {
      await gate;
      return WIRE_REPORT;
    });

    const p1 = probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage,
      probeContext: { cacheKey: "shared-key", actorKey: "c1:user1" },
    });
    const p2 = probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage,
      probeContext: { cacheKey: "shared-key", actorKey: "c1:user1" },
    });

    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(runUsage).toHaveBeenCalledTimes(1);
    expect(r1).toEqual(r2);
    expect(r1).not.toBe(r2);
  });

  it("rate-limits excess uncached spawns per actor with HttpError 429 and rethrows from probeAiConnectionUsage", async () => {
    let clock = 3_000_000;
    const guard = createAntigravityUsageProbeGuard({
      now: () => clock,
      actorWindowMs: 60_000,
      maxActorSpawnsPerWindow: 2,
    });
    const runUsage = vi.fn(async () => WIRE_REPORT);

    await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage,
      probeContext: { cacheKey: "k1", actorKey: "c1:alice" },
    });
    await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage,
      probeContext: { cacheKey: "k2", actorKey: "c1:alice" },
    });

    const rateLimitError = await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage,
      probeContext: { cacheKey: "k3", actorKey: "c1:alice" },
    }).catch(error => error);
    expect(rateLimitError).toBeInstanceOf(HttpError);
    expect((rateLimitError as HttpError).status).toBe(429);
    expect(runUsage).toHaveBeenCalledTimes(2);

    await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage,
      probeContext: { cacheKey: "k3", actorKey: "c1:bob" },
    });
    expect(runUsage).toHaveBeenCalledTimes(3);

    clock += 60_001;
    await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage,
      probeContext: { cacheKey: "k4", actorKey: "c1:alice" },
    });
    expect(runUsage).toHaveBeenCalledTimes(4);

    resetAntigravityUsageProbeGuard();
    const defaultRunner = vi.fn(async () => WIRE_REPORT);
    for (let index = 0; index < 4; index += 1) {
      const ok = await probeAiConnectionUsage(
        { provider: "google", method: "subscription" },
        VALID_CREDENTIAL,
        {
          antigravityUsage: defaultRunner,
          probeContext: { cacheKey: `default-k-${index}`, actorKey: "c1:spammer" },
        },
      );
      expect(ok.status).toBe("ok");
    }
    const fifth = await probeAiConnectionUsage(
      { provider: "google", method: "subscription" },
      VALID_CREDENTIAL,
      {
        antigravityUsage: defaultRunner,
        probeContext: { cacheKey: "default-k-4", actorKey: "c1:spammer" },
      },
    ).catch(error => error);
    expect(fifth).toBeInstanceOf(HttpError);
    expect((fifth as HttpError).status).toBe(429);
    expect(defaultRunner).toHaveBeenCalledTimes(4);
  });

  it("caps global concurrent probes with HttpError 429 and releases slots on completion and failure", async () => {
    const guard = createAntigravityUsageProbeGuard({
      maxConcurrentProbes: 2,
      maxActorSpawnsPerWindow: 4,
    });
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });

    const firstRunner = vi.fn(async () => {
      await firstGate;
      return WIRE_REPORT;
    });
    const secondRunner = vi.fn(async () => {
      await secondGate;
      throw new AntigravityUsageError("provider_unavailable");
    });
    const thirdRunner = vi.fn(async () => WIRE_REPORT);

    const p1 = probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage: firstRunner,
      probeContext: { cacheKey: "conn-1", actorKey: "c1:u1" },
    });
    const p2 = probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage: secondRunner,
      probeContext: { cacheKey: "conn-2", actorKey: "c1:u2" },
    });

    const saturated = await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage: thirdRunner,
      probeContext: { cacheKey: "conn-3", actorKey: "c1:u3" },
    }).catch(error => error);
    expect(saturated).toBeInstanceOf(HttpError);
    expect((saturated as HttpError).status).toBe(429);
    expect(thirdRunner).not.toHaveBeenCalled();

    releaseFirst();
    releaseSecond();
    await expect(p1).resolves.toMatchObject({ source: "antigravity_cli_usage" });
    await expect(p2).rejects.toMatchObject({
      name: "AntigravityUsageProbeError",
      code: "provider_unavailable",
    });

    const afterRelease = await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage: thirdRunner,
      probeContext: { cacheKey: "conn-3", actorKey: "c1:u3" },
    });
    expect(afterRelease.source).toBe("antigravity_cli_usage");
    expect(thirdRunner).toHaveBeenCalledTimes(1);
  });

  it("does not poison inFlight or leak activeProbes when runUsage throws synchronously", async () => {
    const guard = createAntigravityUsageProbeGuard({
      maxConcurrentProbes: 1,
      maxActorSpawnsPerWindow: 4,
    });
    let attempts = 0;
    const runUsage = vi.fn((): Promise<Record<string, unknown>> => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("synchronous-runner-failure");
      }
      return Promise.resolve(WIRE_REPORT);
    });

    const firstError = await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage,
      probeContext: { cacheKey: "sync-throw-key", actorKey: "c1:u1" },
    }).catch(error => error);
    expect(firstError).toBeInstanceOf(AntigravityUsageProbeError);
    expect((firstError as AntigravityUsageProbeError).code).toBe("provider_unavailable");
    expect(runUsage).toHaveBeenCalledTimes(1);

    const recovered = await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage,
      probeContext: { cacheKey: "sync-throw-key", actorKey: "c1:u1" },
    });
    expect(recovered.source).toBe("antigravity_cli_usage");
    expect(runUsage).toHaveBeenCalledTimes(2);

    const nextKey = await probeAntigravityConnectionUsage(VALID_CREDENTIAL, {
      guard,
      runUsage,
      probeContext: { cacheKey: "after-sync-throw-key", actorKey: "c1:u1" },
    });
    expect(nextKey.source).toBe("antigravity_cli_usage");
    expect(runUsage).toHaveBeenCalledTimes(3);
  });
});
