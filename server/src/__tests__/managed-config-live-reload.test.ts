import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyLiveManagedInstanceConfig,
  getManagedInstanceConfig,
  MANAGED_CONFIG_ENV_KEY,
  prepareLiveManagedInstanceConfig,
  resetLiveManagedInstanceConfigForTests,
} from "../services/managed-config.js";
import { getHiddenSettings, HIDDEN_SETTINGS_ENV_KEY } from "../services/settings-visibility.js";
import {
  getResolvedCloudTrialInferenceEnabled,
  resetResolvedCloudTrialInferenceEnabledForTests,
} from "../services/cloud-onboarding-state.js";
import {
  instanceSettingsService as createRealInstanceSettingsService,
  registerManagedConfigRefreshWork,
} from "../services/instance-settings.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { installDatabaseWorkSignals } from "../../../packages/db/src/work-signals.js";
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
  instanceSettingsService: (db: never) => ({
    ...createRealInstanceSettingsService(db),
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
      enableTeams: false,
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
    resetResolvedCloudTrialInferenceEnabledForTests();
    vi.unstubAllEnvs();
  });

  it("updates features and visibleExperimentalSettings in memory and invalidates hidden settings cache", () => {
    vi.stubEnv(HIDDEN_SETTINGS_ENV_KEY, "instance.experimental");
    vi.stubEnv(MANAGED_CONFIG_ENV_KEY, makeDoc());

    const beforeHidden = getHiddenSettings();
    expect(beforeHidden.has("instance.experimental.enableThreeColumnDecisionInbox")).toBe(true);
    expect(beforeHidden.has("instance.experimental.enableDecisionPrioritization")).toBe(false);

    const updatedRaw = makeDoc({
      features: { enableTeams: true },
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
    expect(active?.features.enableTeams).toBe(true);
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
      dbOverrides: {
        transaction?: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown>;
        execute?: ReturnType<typeof vi.fn>;
        storedExperimental?: Record<string, unknown>;
      } = {},
    ) {
      const execute = dbOverrides.execute ?? vi.fn(async () => []);
      const storedExperimental = dbOverrides.storedExperimental ?? {};
      const makeSelect = () => vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(async () => [{ experimental: storedExperimental }]),
        })),
      }));
      const txHandle = {
        select: makeSelect(),
        execute,
      };
      const mockDb = {
        select: makeSelect(),
        transaction: dbOverrides.transaction ?? vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(txHandle)),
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
        features: { enableTeams: true },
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
      expect(getManagedInstanceConfig()?.features.enableTeams).toBe(true);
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
      const nextDoc = makeDoc({ features: { enableTeams: true } });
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

      expect(getManagedInstanceConfig()?.features.enableTeams).toBe(false);
    });

    it("invalidates connector runtimes on connector-flag live reload and skips invalidation for unrelated flags", async () => {
      const executedSql: string[] = [];
      const execute = vi.fn(async (query: { queryChunks?: unknown[] }) => {
        const text = (query?.queryChunks ?? [])
          .map((chunk) => {
            if (typeof chunk === "string") return chunk;
            if (chunk && typeof chunk === "object" && "value" in chunk && Array.isArray(chunk.value)) {
              return chunk.value.join("");
            }
            return "";
          })
          .join("");
        executedSql.push(text);
        return [];
      });
      const app = createApp({ type: "none" }, { execute });

      const unrelatedDoc = makeDoc({ features: { enableTeams: true } });
      const unrelatedBody = JSON.stringify({ serialized: unrelatedDoc });
      await request(app)
        .put("/api/instance/managed-config")
        .set("content-type", "application/json")
        .set("x-paperclip-cloud-control", signAssertion(unrelatedBody))
        .send(unrelatedBody)
        .expect(200);
      expect(executedSql.some((stmt) => stmt.includes("paperclip_invalidate_connector_company"))).toBe(false);
      expect(executedSql.some((stmt) => stmt.includes("paperclip_plugin_availability"))).toBe(true);

      executedSql.length = 0;
      const connectorDoc = makeDoc({ features: { enableTeams: true, enableMicrosoftTeamsBot: true } });
      const connectorBody = JSON.stringify({ serialized: connectorDoc });
      await request(app)
        .put("/api/instance/managed-config")
        .set("content-type", "application/json")
        .set("x-paperclip-cloud-control", signAssertion(connectorBody))
        .send(connectorBody)
        .expect(200);
      expect(executedSql.filter((stmt) => stmt.includes("paperclip_invalidate_connector_company"))).toHaveLength(1);
    });

    it("does not expose new flags before commit and preserves state if COMMIT fails", async () => {
      const app = createApp();
      const enableTrialDoc = makeDoc({ features: { enableTeams: false, enableCloudTrialInference: true } });
      const enableBody = JSON.stringify({ serialized: enableTrialDoc });
      await request(app)
        .put("/api/instance/managed-config")
        .set("content-type", "application/json")
        .set("x-paperclip-cloud-control", signAssertion(enableBody))
        .send(enableBody)
        .expect(200);
      expect(getResolvedCloudTrialInferenceEnabled()).toBe(true);

      let observedPreCommitTeams: boolean | undefined;
      let observedPreCommitTeamsBot: boolean | undefined;
      let observedPreCommitTrial: boolean | null | undefined;
      const failingCommitApp = createApp(
        { type: "none" },
        {
          transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
            await fn({
              select: vi.fn(() => ({
                from: vi.fn(() => ({
                  where: vi.fn(async () => [{ experimental: {} }]),
                })),
              })),
              execute: vi.fn(async () => []),
            });
            // Simulate a concurrent reader while the audit transaction is still uncommitted.
            observedPreCommitTeams = getManagedInstanceConfig()?.features.enableTeams;
            observedPreCommitTeamsBot = getManagedInstanceConfig()?.features.enableMicrosoftTeamsBot;
            observedPreCommitTrial = getResolvedCloudTrialInferenceEnabled();
            throw new Error("commit_failed");
          }),
        },
      );
      const nextDoc = makeDoc({
        features: { enableTeams: true, enableMicrosoftTeamsBot: true, enableCloudTrialInference: false },
      });
      const nextBody = JSON.stringify({ serialized: nextDoc });
      await request(failingCommitApp)
        .put("/api/instance/managed-config")
        .set("content-type", "application/json")
        .set("x-paperclip-cloud-control", signAssertion(nextBody))
        .send(nextBody)
        .expect(500);

      expect(observedPreCommitTeams).toBe(false);
      expect(observedPreCommitTeamsBot).toBeUndefined();
      expect(observedPreCommitTrial).toBe(true);
      expect(getManagedInstanceConfig()?.features.enableTeams).toBe(false);
      expect(getManagedInstanceConfig()?.features.enableCloudTrialInference).toBe(true);
      expect(getResolvedCloudTrialInferenceEnabled()).toBe(true);
    });

    it("retries pending connector invalidation and worker wakes if the post-activation transaction fails", async () => {
      const executedSql: string[] = [];
      let failPostActivationTx = true;
      let txIndex = 0;
      const app = createApp(
        { type: "none" },
        {
          transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
            txIndex += 1;
            const current = txIndex;
            const tx = {
              select: vi.fn(() => ({
                from: vi.fn(() => ({
                  where: vi.fn(async () => [{ experimental: {} }]),
                })),
              })),
              execute: vi.fn(async (query: { queryChunks?: unknown[] }) => {
                const text = (query?.queryChunks ?? [])
                  .map((chunk) => {
                    if (typeof chunk === "string") return chunk;
                    if (chunk && typeof chunk === "object" && "value" in chunk && Array.isArray(chunk.value)) {
                      return chunk.value.join("");
                    }
                    return "";
                  })
                  .join("");
                executedSql.push(text);
                return [];
              }),
            };
            const result = await fn(tx);
            if (failPostActivationTx && current === 2) {
              throw new Error("notify_tx_failed");
            }
            return result;
          }),
        },
      );

      const connectorBody = JSON.stringify({
        serialized: makeDoc({ features: { enableTeams: false, enableMicrosoftTeamsBot: true } }),
      });
      await request(app)
        .put("/api/instance/managed-config")
        .set("content-type", "application/json")
        .set("x-paperclip-cloud-control", signAssertion(connectorBody))
        .send(connectorBody)
        .expect(500);

      // Tx 1 committed, so the overlay is active and pending side effects remain armed for retry.
      expect(getManagedInstanceConfig()?.features.enableMicrosoftTeamsBot).toBe(true);

      executedSql.length = 0;
      failPostActivationTx = false;
      await request(app)
        .put("/api/instance/managed-config")
        .set("content-type", "application/json")
        .set("x-paperclip-cloud-control", signAssertion(connectorBody))
        .send(connectorBody)
        .expect(200);
      expect(executedSql.filter((stmt) => stmt.includes("paperclip_invalidate_connector_company"))).toHaveLength(1);
      expect(executedSql.some((stmt) => stmt.includes("paperclip_plugin_availability"))).toBe(true);

      // Once the retry succeeds, a subsequent identical payload does not re-invalidate connectors.
      executedSql.length = 0;
      await request(app)
        .put("/api/instance/managed-config")
        .set("content-type", "application/json")
        .set("x-paperclip-cloud-control", signAssertion(connectorBody))
        .send(connectorBody)
        .expect(200);
      expect(executedSql.some((stmt) => stmt.includes("paperclip_invalidate_connector_company"))).toBe(false);
    });

    it("automatically retries failed post-activation refreshes through the delivery-work coordinator without another PUT", async () => {
      const executedSql: string[] = [];
      let txAttempts = 0;
      const fakeDb = {
        select: vi.fn(),
        insert: vi.fn(),
        update: vi.fn(),
        transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
          txAttempts += 1;
          const attempt = txAttempts;
          const tx = {
            select: vi.fn(() => ({
              from: vi.fn(() => ({
                where: vi.fn(async () => [{ experimental: {} }]),
              })),
            })),
            execute: vi.fn(async (query: { queryChunks?: unknown[] }) => {
              const text = (query?.queryChunks ?? [])
                .map((chunk) => {
                  if (typeof chunk === "string") return chunk;
                  if (chunk && typeof chunk === "object" && "value" in chunk && Array.isArray(chunk.value)) {
                    return chunk.value.join("");
                  }
                  return "";
                })
                .join("");
              executedSql.push(text);
              return [];
            }),
          };
          const result = await fn(tx);
          // Tx 1 (audit) succeeds; Tx 2 (inline post-activation) and Tx 3 (first worker retry) fail; Tx 4 succeeds.
          if (attempt === 2 || attempt === 3) {
            throw new Error("db_temporarily_unavailable");
          }
          return result;
        }),
      };

      const workerErrors: unknown[] = [];
      const coordinatorOwner = installDatabaseWorkSignals({
        execute: vi.fn(async () => []),
        transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({ execute: vi.fn(async () => [{ xid: "1" }]) })),
      });
      const coordinator = createDeliveryWorkCoordinator({
        owner: coordinatorOwner,
        canRun: () => true,
        onError: (err) => { workerErrors.push(err); },
      });
      const refreshWork = registerManagedConfigRefreshWork(coordinator, fakeDb as never, { retryMs: 25 });
      try {
        await refreshWork.ready;
        const svc = createRealInstanceSettingsService(fakeDb as never);
        const prepared = prepareLiveManagedInstanceConfig(
          makeDoc({ features: { enableTeams: false, enableMicrosoftTeamsBot: true } }),
        );
        expect(prepared.ok).toBe(true);
        if (!prepared.ok) throw new Error("expected prepared live config");

        await expect(svc.applyLiveManagedConfig(prepared)).rejects.toThrow("db_temporarily_unavailable");
        expect(getManagedInstanceConfig()?.features.enableMicrosoftTeamsBot).toBe(true);

        // No second PUT is sent: the coordinator retries automatically until Tx 4 commits.
        await vi.waitFor(() => {
          expect(txAttempts).toBe(4);
          expect(executedSql.filter((stmt) => stmt.includes("paperclip_invalidate_connector_company")).length).toBeGreaterThanOrEqual(3);
        }, { timeout: 5_000 });
        expect(workerErrors.length).toBeGreaterThanOrEqual(1);
        expect(await svc.flushPendingLiveManagedConfigSideEffects()).toBe(false);
      } finally {
        await refreshWork.stop();
        await coordinator.stop();
      }
    });

    it("serializes concurrent updateExperimental writes with live managed-config reload so hiding a toggle cannot race", async () => {
      process.env[MANAGED_CONFIG_ENV_KEY] = makeDoc({
        features: { enableTeams: false, enableMicrosoftTeamsBot: false },
        visibleExperimentalSettings: ["enableMicrosoftTeamsBot"],
      });
      resetLiveManagedInstanceConfigForTests();

      const storedRow = {
        id: "00000000-0000-0000-0000-000000000001",
        singletonKey: "default",
        defaultEnvironmentId: null,
        general: {},
        experimental: { enableMicrosoftTeamsBot: false } as Record<string, unknown>,
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
        updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      };
      const order: string[] = [];
      let enteredBeforeCommit!: () => void;
      let releaseBeforeCommit!: () => void;
      const beforeCommitEntered = new Promise<void>((resolve) => { enteredBeforeCommit = resolve; });
      const holdBeforeCommit = new Promise<void>((resolve) => { releaseBeforeCommit = resolve; });

      const fakeDb = {
        select: vi.fn(() => ({
          from: vi.fn(() => ({
            where: vi.fn(async () => [storedRow]),
          })),
        })),
        insert: vi.fn(),
        update: vi.fn(),
        transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
          const tx = {
            select: vi.fn(() => ({
              from: vi.fn(() => ({
                where: vi.fn(() => {
                  const rows = Promise.resolve([storedRow]);
                  return Object.assign(rows, {
                    for: vi.fn(async () => [storedRow]),
                  });
                }),
              })),
            })),
            execute: vi.fn(async () => []),
            update: vi.fn(() => ({
              set: vi.fn((values: { experimental: Record<string, unknown> }) => ({
                where: vi.fn(() => ({
                  returning: vi.fn(async () => {
                    order.push("update_experimental_tx");
                    storedRow.experimental = { ...values.experimental };
                    return [storedRow];
                  }),
                })),
              })),
            })),
          };
          return fn(tx);
        }),
      };

      const svc = createRealInstanceSettingsService(fakeDb as never);
      const prepared = prepareLiveManagedInstanceConfig(
        makeDoc({
          features: { enableTeams: false, enableMicrosoftTeamsBot: false },
          visibleExperimentalSettings: [],
        }),
      );
      expect(prepared.ok).toBe(true);
      if (!prepared.ok) throw new Error("expected prepared live config");

      const reloadPromise = svc.applyLiveManagedConfig(prepared, {
        beforeCommit: async () => {
          order.push("reload_before_commit");
          enteredBeforeCommit();
          await holdBeforeCommit;
        },
        afterCommit: () => {
          order.push("reload_activated");
        },
      });
      await beforeCommitEntered;

      const patchPromise = svc.updateExperimental({ enableMicrosoftTeamsBot: true });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(order).toEqual(["reload_before_commit"]);

      releaseBeforeCommit();
      await Promise.all([reloadPromise, patchPromise]);

      expect(order).toEqual(["reload_before_commit", "reload_activated", "update_experimental_tx"]);
      const effective = await svc.getExperimentalReadOnly(fakeDb as never);
      expect(effective.enableMicrosoftTeamsBot).toBe(false);
    });

    it("serializes overlapping live managed-config reloads so a failed commit cannot clobber a queued update", async () => {
      let releaseFirstCommit!: () => void;
      let firstEnteredTx!: () => void;
      const firstInsideTx = new Promise<void>((resolve) => { firstEnteredTx = resolve; });
      const holdFirstCommit = new Promise<void>((resolve) => { releaseFirstCommit = resolve; });
      let txCount = 0;

      const app = createApp(
        { type: "none" },
        {
          transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
            txCount += 1;
            const current = txCount;
            const tx = {
              select: vi.fn(() => ({
                from: vi.fn(() => ({
                  where: vi.fn(async () => [{ experimental: {} }]),
                })),
              })),
              execute: vi.fn(async () => []),
            };
            const result = await fn(tx);
            if (current === 1) {
              firstEnteredTx();
              await holdFirstCommit;
              throw new Error("first_commit_failed");
            }
            return result;
          }),
        },
      );

      const firstBody = JSON.stringify({ serialized: makeDoc({ features: { enableTeams: true } }) });
      const secondBody = JSON.stringify({
        serialized: makeDoc({ features: { enableTeams: false, enableMicrosoftTeamsBot: true } }),
      });

      const firstReq = Promise.resolve(
        request(app)
          .put("/api/instance/managed-config")
          .set("content-type", "application/json")
          .set("x-paperclip-cloud-control", signAssertion(firstBody))
          .send(firstBody),
      );
      await firstInsideTx;

      const secondReq = Promise.resolve(
        request(app)
          .put("/api/instance/managed-config")
          .set("content-type", "application/json")
          .set("x-paperclip-cloud-control", signAssertion(secondBody))
          .send(secondBody),
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(txCount).toBe(1);
      releaseFirstCommit();

      const [firstRes, secondRes] = await Promise.all([firstReq, secondReq]);
      expect(txCount).toBe(3);
      expect(firstRes.status).toBe(500);
      expect(secondRes.status).toBe(200);
      expect(getManagedInstanceConfig()?.features.enableTeams).toBe(false);
      expect(getManagedInstanceConfig()?.features.enableMicrosoftTeamsBot).toBe(true);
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
      expect(before.enableTeams).toBe(false);

      const nextDoc = makeDoc({ features: { enableTeams: true } });
      const body = JSON.stringify({ serialized: nextDoc });
      const token = signAssertion(body);
      await request(createApp())
        .put("/api/instance/managed-config")
        .set("content-type", "application/json")
        .set("x-paperclip-cloud-control", token)
        .send(body)
        .expect(200);

      const after = await existingSvc.getExperimentalReadOnly(fakeDb as never);
      expect(after.enableTeams).toBe(true);
      expect(after.managedKeys?.enableTeams).toBeDefined();

      await expect(existingSvc.updateExperimental({ enableTeams: false })).rejects.toThrow(
        /cannot be disabled on this instance/,
      );
    });
  });
});
