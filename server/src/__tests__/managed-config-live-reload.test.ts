import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyLiveManagedInstanceConfig,
  getManagedInstanceConfig,
  MANAGED_CONFIG_ENV_KEY,
  resetLiveManagedInstanceConfigForTests,
} from "../services/managed-config.js";
import { getHiddenSettings, HIDDEN_SETTINGS_ENV_KEY } from "../services/settings-visibility.js";
import { instanceSettingsService as createRealInstanceSettingsService } from "../services/instance-settings.js";
import {
  CLOUD_CONTROL_AUDIENCE,
  CLOUD_CONTROL_JWS_TYPE,
  CLOUD_RUNTIME_IDENTITY_ISSUER,
  resetCloudControlReplayFenceForTests,
} from "../services/cloud-runtime-identity.js";
import { cloudControlMiddleware } from "../middleware/cloud-control.js";
import { errorHandler } from "../middleware/error-handler.js";

const mockLogActivity = vi.hoisted(() => vi.fn(async () => undefined));
const mockPublishActivity = vi.hoisted(() => vi.fn());
vi.mock("../services/index.js", () => ({
  companyService: () => ({ getById: vi.fn(), update: vi.fn() }),
  heartbeatService: () => ({
    computeTaskDrain: vi.fn(),
    applyTaskDrain: vi.fn(),
    stopTaskDrain: vi.fn(),
    getTaskDrainStatus: vi.fn(),
    prepareIdleWarmNativeSessionsForSleep: vi.fn(),
    readUpgradeReadiness: vi.fn(),
    resumeQueuedRunsAfterDrain: vi.fn(),
  }),
  instanceSettingsService: () => ({
    listCompanyIds: vi.fn(async () => ["11111111-1111-1111-1111-111111111111"]),
  }),
  logActivity: mockLogActivity,
  publishActivity: mockPublishActivity,
}));

import { instanceSettingsRoutes } from "../routes/instance-settings.js";

function makeDoc(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    v: 1,
    mode: "cloud",
    catalogVersion: "2026.1228.0",
    features: {
      enableRecords: false,
    },
    plugins: {
      autoInstall: ["daytona"],
    },
    environments: [],
    visibleExperimentalSettings: ["enableDecisionPrioritization"],
    ...overrides,
  });
}

describe("live managed-config reload", () => {
  afterEach(() => {
    resetLiveManagedInstanceConfigForTests();
    resetCloudControlReplayFenceForTests();
    vi.unstubAllEnvs();
  });

  it("updates features and visibleExperimentalSettings in memory and invalidates hidden settings cache", () => {
    vi.stubEnv(HIDDEN_SETTINGS_ENV_KEY, "instance.experimental");
    vi.stubEnv(MANAGED_CONFIG_ENV_KEY, makeDoc());

    const beforeHidden = getHiddenSettings();
    expect(beforeHidden.has("instance.experimental.enableThreeColumnDecisionInbox")).toBe(true);
    expect(beforeHidden.has("instance.experimental.enableDecisionPrioritization")).toBe(false);

    const updatedRaw = makeDoc({
      features: { enableRecords: true },
      visibleExperimentalSettings: [
        "enableDecisionPrioritization",
        "enableThreeColumnDecisionInbox",
      ],
    });
    const result = applyLiveManagedInstanceConfig(updatedRaw);
    expect(result.applied).toBe(true);
    if (result.applied) {
      expect(result.liveReloaded).toBe(true);
      expect(result.contentHash).toBe(createHash("sha256").update(updatedRaw, "utf8").digest("hex"));
    }

    const active = getManagedInstanceConfig();
    expect(active?.features.enableRecords).toBe(true);
    expect(active?.visibleExperimentalSettings).toEqual([
      "enableDecisionPrioritization",
      "enableThreeColumnDecisionInbox",
    ]);

    const afterHidden = getHiddenSettings();
    expect(afterHidden.has("instance.experimental.enableThreeColumnDecisionInbox")).toBe(false);
    expect(afterHidden.has("instance.experimental.enableDecisionPrioritization")).toBe(false);
  });

  it("returns restartRequired when plugins or environments change without mutating active overlay", () => {
    vi.stubEnv(MANAGED_CONFIG_ENV_KEY, makeDoc());
    const before = getManagedInstanceConfig();

    const changedPlugins = makeDoc({
      plugins: { autoInstall: ["daytona", "remote-host"] },
    });
    const result = applyLiveManagedInstanceConfig(changedPlugins);
    expect(result).toEqual({
      applied: false,
      liveReloaded: false,
      restartRequired: true,
      reason: "boot_sections_changed",
      changedSections: ["plugins"],
    });
    expect(getManagedInstanceConfig()).toEqual(before);
  });

  it("returns restartRequired on self-hosted instances with no managed config", () => {
    vi.stubEnv(MANAGED_CONFIG_ENV_KEY, "");
    delete process.env[MANAGED_CONFIG_ENV_KEY];
    const result = applyLiveManagedInstanceConfig(makeDoc());
    expect(result).toEqual({
      applied: false,
      liveReloaded: false,
      restartRequired: true,
      reason: "not_managed_instance",
    });
  });

  it("fails closed on malformed managed-config JSON", () => {
    vi.stubEnv(MANAGED_CONFIG_ENV_KEY, makeDoc());
    expect(() => applyLiveManagedInstanceConfig("{not json")).toThrow(/PAPERCLIP_MANAGED_CONFIG/);
  });

  describe("PUT /api/instance/managed-config", () => {
    const keyPair = generateKeyPairSync("ed25519");
    const publicJwk = {
      ...keyPair.publicKey.export({ format: "jwk" }),
      kid: "managed-config-live-test",
      alg: "EdDSA",
      use: "sig",
    };

    function signAssertion(rawBody: string, overrides: Record<string, unknown> = {}) {
      const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const iat = Math.floor(Date.now() / 1000);
      const header = encode({ alg: "EdDSA", typ: CLOUD_CONTROL_JWS_TYPE, kid: publicJwk.kid });
      const payload = encode({
        v: 1,
        iss: CLOUD_RUNTIME_IDENTITY_ISSUER,
        aud: CLOUD_CONTROL_AUDIENCE,
        sub: "stack-live-config-test",
        action: "managed-config:apply",
        requestId: randomUUID(),
        iat,
        exp: iat + 60,
        bodySha256: createHash("sha256").update(rawBody, "utf8").digest("hex"),
        ...overrides,
      });
      const signature = sign(
        null,
        Buffer.from(`${header}.${payload}`, "ascii"),
        keyPair.privateKey,
      ).toString("base64url");
      return `${header}.${payload}.${signature}`;
    }

    function createApp(
      actor: Record<string, unknown> = { type: "none" },
      dbOverrides: { transaction?: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown> } = {},
    ) {
      const mockDb = {
        select: vi.fn(() => ({ from: vi.fn(async () => []) })),
        transaction: dbOverrides.transaction ?? vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({})),
      };
      const app = express();
      app.use(
        express.json({
          verify: (req, _res, buf) => {
            (req as unknown as { rawBody: Buffer }).rawBody = buf;
          },
        }),
      );
      app.use((req, _res, next) => {
        (req as unknown as { actor: Record<string, unknown> }).actor = actor;
        next();
      });
      app.use(cloudControlMiddleware());
      app.use("/api", instanceSettingsRoutes(mockDb as never));
      app.use(errorHandler);
      return app;
    }

    beforeEach(() => {
      vi.stubEnv("PAPERCLIP_CLOUD_RUNTIME_IDENTITY_JWKS", JSON.stringify({ keys: [publicJwk] }));
      vi.stubEnv("PAPERCLIP_CLOUD_STACK_ID", "stack-live-config-test");
      vi.stubEnv(HIDDEN_SETTINGS_ENV_KEY, "instance.experimental");
      vi.stubEnv(MANAGED_CONFIG_ENV_KEY, makeDoc());
      resetCloudControlReplayFenceForTests();
      resetLiveManagedInstanceConfigForTests();
    });

    it("rejects ordinary board/admin callers without a signed cloud_control assertion", async () => {
      const body = JSON.stringify({ serialized: makeDoc() });
      await request(
        createApp({
          type: "board",
          userId: "user-1",
          isInstanceAdmin: true,
          source: "session",
        }),
      )
        .put("/api/instance/managed-config")
        .set("content-type", "application/json")
        .send(body)
        .expect(403);
    });

    it("rejects body-tampered assertions with 401", async () => {
      const body = JSON.stringify({ serialized: makeDoc() });
      const token = signAssertion(body);
      await request(createApp())
        .put("/api/instance/managed-config")
        .set("content-type", "application/json")
        .set("x-paperclip-cloud-control", token)
        .send(body + " ")
        .expect(401);
    });

    it("live-reloads features and visibleExperimentalSettings with a valid body-bound assertion", async () => {
      const nextDoc = makeDoc({
        features: { enableRecords: true },
        visibleExperimentalSettings: ["enableThreeColumnDecisionInbox"],
      });
      const body = JSON.stringify({ serialized: nextDoc });
      const token = signAssertion(body);
      const res = await request(createApp())
        .put("/api/instance/managed-config")
        .set("content-type", "application/json")
        .set("x-paperclip-cloud-control", token)
        .send(body)
        .expect(200);

      expect(res.body).toEqual({
        applied: true,
        liveReloaded: true,
        contentHash: createHash("sha256").update(nextDoc, "utf8").digest("hex"),
      });
      expect(getManagedInstanceConfig()?.features.enableRecords).toBe(true);
      expect(getHiddenSettings().has("instance.experimental.enableThreeColumnDecisionInbox")).toBe(false);

      // Replay of the same single-use assertion is rejected.
      await request(createApp())
        .put("/api/instance/managed-config")
        .set("content-type", "application/json")
        .set("x-paperclip-cloud-control", token)
        .send(body)
        .expect(401);
    });

    it("returns 409 when boot-time sections change", async () => {
      const nextDoc = makeDoc({
        plugins: { autoInstall: ["daytona", "remote-host"] },
      });
      const body = JSON.stringify({ serialized: nextDoc });
      const token = signAssertion(body);
      const res = await request(createApp())
        .put("/api/instance/managed-config")
        .set("content-type", "application/json")
        .set("x-paperclip-cloud-control", token)
        .send(body)
        .expect(409);

      expect(res.body).toEqual({
        applied: false,
        liveReloaded: false,
        restartRequired: true,
        reason: "boot_sections_changed",
        changedSections: ["plugins"],
      });
    });

    it("does not apply live config when the audit transaction fails", async () => {
      const nextDoc = makeDoc({ features: { enableRecords: true } });
      const body = JSON.stringify({ serialized: nextDoc });
      const token = signAssertion(body);
      const app = createApp(
        { type: "none" },
        {
          transaction: vi.fn(async () => {
            throw new Error("audit_write_failed");
          }),
        },
      );

      await request(app)
        .put("/api/instance/managed-config")
        .set("content-type", "application/json")
        .set("x-paperclip-cloud-control", token)
        .send(body)
        .expect(500);

      expect(getManagedInstanceConfig()?.features.enableRecords).toBe(false);
    });

    it("refreshes managed values and write enforcement on an existing instanceSettingsService after live reload", async () => {
      const row = {
        id: "00000000-0000-0000-0000-000000000001",
        singletonKey: "default",
        defaultEnvironmentId: null,
        general: {},
        experimental: {},
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
        updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      };
      const fakeDb = {
        select: vi.fn(() => ({
          from: vi.fn(() => ({
            where: vi.fn(() => Promise.resolve([row])),
          })),
        })),
        insert: vi.fn(),
        update: vi.fn(),
        transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({})),
      };
      const existingSvc = createRealInstanceSettingsService(fakeDb as never);

      const before = await existingSvc.getExperimentalReadOnly(fakeDb as never);
      expect(before.enableRecords).toBe(false);

      const nextDoc = makeDoc({ features: { enableRecords: true } });
      const body = JSON.stringify({ serialized: nextDoc });
      const token = signAssertion(body);
      await request(createApp())
        .put("/api/instance/managed-config")
        .set("content-type", "application/json")
        .set("x-paperclip-cloud-control", token)
        .send(body)
        .expect(200);

      const after = await existingSvc.getExperimentalReadOnly(fakeDb as never);
      expect(after.enableRecords).toBe(true);
      expect(after.managedKeys?.enableRecords).toBeDefined();

      await expect(existingSvc.updateExperimental({ enableRecords: false })).rejects.toThrow(
        /cannot be disabled on this instance/,
      );
    });
  });
});
