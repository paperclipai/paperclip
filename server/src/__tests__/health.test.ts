import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import type { Db } from "@paperclipai/db";
import { healthRoutes } from "../routes/health.js";
import * as devServerStatus from "../dev-server-status.js";
import { serverVersion } from "../version.js";
import { currentControllerBootId } from "../services/controller-process-identity.js";

const mockReadPersistedDevServerStatus = vi.hoisted(() => vi.fn());
const testServerInfo = {
  processStartedAt: "2026-06-26T00:00:00.000Z",
  git: {
    available: true,
    fullSha: "0123456789abcdef0123456789abcdef01234567",
    shortSha: "0123456",
    branchName: "master",
    subject: "Add server info debug view",
    committedAt: "2026-06-25T23:00:00.000Z",
    localChanges: {
      available: true,
      hasLocalChanges: false,
      stagedFileCount: 0,
      unstagedFileCount: 0,
      untrackedFileCount: 0,
    },
  },
} as const;

function createHealthyDb(): Db {
  return {
    execute: vi.fn().mockResolvedValue([{ "?column?": 1 }]),
  } as unknown as Db;
}

vi.mock("../dev-server-status.js", () => ({
  readPersistedDevServerStatus: mockReadPersistedDevServerStatus,
  toDevServerHealthStatus: vi.fn(),
}));

function createApp(
  db?: Db,
  serverInfo: NonNullable<Parameters<typeof healthRoutes>[1]>["serverInfo"] = testServerInfo,
  databaseBackupHealth?: NonNullable<Parameters<typeof healthRoutes>[1]>["databaseBackupHealth"],
  runtimeEnv?: NonNullable<Parameters<typeof healthRoutes>[1]>["runtimeEnv"],
) {
  const app = express();
  app.use(
    "/health",
    healthRoutes(db, {
      deploymentMode: "local_trusted",
      deploymentExposure: "private",
      authReady: true,
      companyDeletionEnabled: true,
      serverInfo,
      databaseBackupHealth,
      runtimeEnv,
    }),
  );
  return app;
}

describe("GET /health", () => {
  it("exposes only valid deployment model preferences to the onboarding client", async () => {
    const app = createApp(undefined, testServerInfo, undefined, {
      PAPERCLIP_ONBOARDING_MODELS: '{"example_local":["preferred","compatible"]}',
    });
    const res = await request(app).get("/health");
    expect(res.body.onboardingModels).toEqual({ example_local: ["preferred", "compatible"] });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockReadPersistedDevServerStatus.mockReturnValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  it("returns 200 with status ok", async () => {
    const app = createApp();
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: "ok",
      version: serverVersion,
      serverVersion: serverVersion,
      commit: testServerInfo.git.fullSha,
      serverInfo: testServerInfo,
      processRole: "all",
      bootId: currentControllerBootId(),
      pid: process.pid,
    });
  }, 15_000);

  it("keeps the self-hosted health response byte-identical and omits cloud", async () => {
    const app = createApp(undefined, testServerInfo, undefined, {});

    const res = await request(app).get("/health");

    const baseline = {
      status: "ok",
      version: serverVersion,
      serverVersion,
      commit: testServerInfo.git.fullSha,
      serverInfo: testServerInfo,
      processRole: "all",
      bootId: currentControllerBootId(),
      pid: process.pid,
    };
    expect(res.text).toBe(JSON.stringify(baseline));
    expect(Object.prototype.hasOwnProperty.call(res.body, "cloud")).toBe(false);
  });

  it("exposes public stack metadata on cloud-simulated health", async () => {
    const app = createApp(undefined, testServerInfo, undefined, {
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token",
      PAPERCLIP_CLOUD_STACK_ID: "stack-1",
      PAPERCLIP_STACK_SLUG: "acme",
      PAPERCLIP_CLOUD_ACCOUNT_GROUP_ID: "account-group-1",
      PAPERCLIP_PRIMARY_HOST: "acme.paperclip.app",
      PAPERCLIP_CLOUD_API_ORIGIN: "https://app.paperclip.app",
    });

    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.body.cloud).toEqual({
      managed: true,
      managedBy: "paperclip-cloud",
      stackSlug: "acme",
      cloudBaseUrl: "https://app.paperclip.app",
    });
    expect(res.body.auth).toEqual({
      externalSignInUrl: "https://app.paperclip.app/v1/stacks/acme/entry-redirect",
      externalSignOutUrl: "/cloud/logout",
      providerLabel: "Paperclip Cloud",
    });
    expect(res.body.features).toEqual({
      companyCreation: {
        mode: "external",
        externalUrl: "https://app.paperclip.app/stacks/new",
      },
      organizationPortfolioUrl: "https://app.paperclip.app/orgs?manage=1",
      companyRenameRenumbersPrefix: true,
      managedByLabel: "Paperclip Cloud",
      managedRuntime: true,
      managedOAuthBroker: true,
      trialInferenceAvailable: true,
    });
    expect(res.body.connectorPolicy).toEqual({
      yieldCustomerOAuthToAggregators: true,
    });
  });

  it("exposes top-level availableHarnesses on both self-hosted and managed deployments", async () => {
    const selfHostedEnv: Record<string, string | undefined> = {
      PAPERCLIP_AVAILABLE_HARNESSES: '["codex_local","claude_local"]',
    };
    const selfHostedApp = createApp(undefined, testServerInfo, undefined, selfHostedEnv);
    const selfHostedRes = await request(selfHostedApp).get("/health");
    expect(selfHostedRes.body.availableHarnesses).toEqual(["codex_local", "claude_local"]);
    expect(selfHostedRes.body.cloud).toBeUndefined();
  });

  it("marks companyCreation unavailable and externalSignInUrl null when managed host lacks origin metadata", async () => {
    const app = createApp(undefined, testServerInfo, undefined, {
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token",
    });
    const res = await request(app).get("/health");
    expect(res.body.auth).toEqual({
      externalSignInUrl: null,
      externalSignOutUrl: "/cloud/logout",
      providerLabel: "Paperclip Cloud",
    });
    expect(res.body.features?.companyCreation).toMatchObject({
      mode: "unavailable",
      externalUrl: null,
    });
    expect(res.body.features?.organizationPortfolioUrl).toBeNull();
  });

  it("lets a non-Cloud host configure auth, features, and connectorPolicy via PAPERCLIP_HOST_HEALTH_CONFIG", async () => {
    const app = createApp(undefined, testServerInfo, undefined, {
      PAPERCLIP_HOST_HEALTH_CONFIG: JSON.stringify({
        auth: {
          externalSignInUrl: "https://auth.acme.example/sign-in",
          externalSignOutUrl: "/acme/logout",
          providerLabel: "Acme Workspace",
        },
        features: {
          companyCreation: {
            mode: "external",
            externalUrl: "https://portal.acme.example/orgs/new",
          },
          organizationPortfolioUrl: "https://portal.acme.example/orgs",
          companyRenameRenumbersPrefix: true,
          managedByLabel: "Acme Workspace",
          managedRuntime: true,
          managedOAuthBroker: false,
          trialInferenceAvailable: false,
        },
        connectorPolicy: {
          yieldCustomerOAuthToAggregators: true,
          yieldOverrides: { linear: "native" },
        },
      }),
    });

    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.cloud).toBeUndefined();
    expect(res.body.auth).toEqual({
      externalSignInUrl: "https://auth.acme.example/sign-in",
      externalSignOutUrl: "/acme/logout",
      providerLabel: "Acme Workspace",
    });
    expect(res.body.features).toEqual({
      companyCreation: {
        mode: "external",
        externalUrl: "https://portal.acme.example/orgs/new",
      },
      organizationPortfolioUrl: "https://portal.acme.example/orgs",
      companyRenameRenumbersPrefix: true,
      managedByLabel: "Acme Workspace",
      managedRuntime: true,
      managedOAuthBroker: false,
      trialInferenceAvailable: false,
    });
    expect(res.body.connectorPolicy).toEqual({
      yieldCustomerOAuthToAggregators: true,
      yieldOverrides: { linear: "native" },
    });
  });

  it("prefers explicit PAPERCLIP_HOST_HEALTH_CONFIG over legacy Cloud fallback while refusing local companyCreation when forbidden", async () => {
    const app = createApp(undefined, testServerInfo, undefined, {
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token",
      PAPERCLIP_STACK_SLUG: "acme",
      PAPERCLIP_CLOUD_API_ORIGIN: "https://app.paperclip.app",
      PAPERCLIP_HOST_HEALTH_CONFIG: JSON.stringify({
        auth: {
          externalSignInUrl: "https://sso.acme.example/login",
          externalSignOutUrl: "/sso/logout",
          providerLabel: "Acme SSO",
        },
        features: {
          companyCreation: { mode: "local" },
          managedByLabel: "Acme IT",
        },
      }),
    });

    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.auth).toEqual({
      externalSignInUrl: "https://sso.acme.example/login",
      externalSignOutUrl: "/sso/logout",
      providerLabel: "Acme SSO",
    });
    expect(res.body.features).toMatchObject({
      // POST /api/companies still returns 403 cloud_managed when isCloudManagedInstance() is true,
      // so /health never advertises companyCreation.mode = "local".
      companyCreation: { mode: "external", externalUrl: "https://app.paperclip.app/stacks/new" },
      managedByLabel: "Acme IT",
      organizationPortfolioUrl: "https://app.paperclip.app/orgs?manage=1",
    });
    expect(res.body.cloud).toEqual({
      managed: true,
      managedBy: "paperclip-cloud",
      stackSlug: "acme",
      cloudBaseUrl: "https://app.paperclip.app",
    });
  });

  it("publishes deployment harness policy and reflects configuration updates", async () => {
    const env = {
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token",
      PAPERCLIP_PRIMARY_HOST: "example.paperclip.app",
      PAPERCLIP_AVAILABLE_HARNESSES: '["gemini_local","plugin:example"]',
    };
    const app = createApp(undefined, testServerInfo, undefined, env);
    const first = await request(app).get("/health");
    expect(first.body.availableHarnesses).toEqual(["gemini_local", "plugin:example"]);
    expect(first.body.cloud.availableHarnesses).toEqual(["gemini_local", "plugin:example"]);
    env.PAPERCLIP_AVAILABLE_HARNESSES = "[]";
    const second = await request(app).get("/health");
    expect(second.body.availableHarnesses).toEqual([]);
    expect(second.body.cloud.availableHarnesses).toEqual([]);
    env.PAPERCLIP_AVAILABLE_HARNESSES = "invalid";
    const third = await request(app).get("/health");
    expect(third.body.availableHarnesses).toEqual([]);
    expect(third.body.cloud.availableHarnesses).toEqual([]);
  });

  it("publishes deployment native connector yield overrides when configured", async () => {
    const env: Record<string, string | undefined> = {
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token",
      PAPERCLIP_PRIMARY_HOST: "example.paperclip.app",
      PAPERCLIP_NATIVE_CONNECTOR_YIELD_OVERRIDES: '{"box":"native","slack":"yield"}',
    };
    const app = createApp(undefined, testServerInfo, undefined, env);
    const configured = await request(app).get("/health");
    expect(configured.body.connectorPolicy).toEqual({
      yieldCustomerOAuthToAggregators: true,
      yieldOverrides: { box: "native", slack: "yield" },
    });
    expect(configured.body.cloud.nativeConnectorYieldOverrides).toEqual({
      box: "native",
      slack: "yield",
    });
    delete env.PAPERCLIP_NATIVE_CONNECTOR_YIELD_OVERRIDES;
    const cleared = await request(app).get("/health");
    expect(cleared.body.connectorPolicy).toEqual({ yieldCustomerOAuthToAggregators: true });
    expect(cleared.body.cloud.nativeConnectorYieldOverrides).toBeUndefined();
    env.PAPERCLIP_NATIVE_CONNECTOR_YIELD_OVERRIDES = "invalid";
    const invalid = await request(app).get("/health");
    expect(invalid.body.connectorPolicy).toEqual({ yieldCustomerOAuthToAggregators: true });
    expect(invalid.body.cloud.nativeConnectorYieldOverrides).toBeUndefined();
  });

  it("lists operator-hidden settings and drops unknown keys", async () => {
    const app = createApp(undefined, testServerInfo, undefined, {
      PAPERCLIP_HIDDEN_SETTINGS: "instance.plugins,instance.adapters,instance.bogus",
    });

    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.body.hiddenSettings).toEqual(["instance.plugins", "instance.adapters"]);
  });

  it("omits hiddenSettings entirely when nothing is hidden", async () => {
    const app = createApp(undefined, testServerInfo, undefined, {});

    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(Object.prototype.hasOwnProperty.call(res.body, "hiddenSettings")).toBe(false);
  });

  it("reveals experiments only via PAPERCLIP_VISIBLE_EXPERIMENTAL_SETTINGS while retaining other hidden settings restrictions", async () => {
    const env: Record<string, string | undefined> = {
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token",
      PAPERCLIP_PRIMARY_HOST: "team.paperclip.app",
      PAPERCLIP_HIDDEN_SETTINGS: "instance.plugins,instance.experimental,instance.experimental.*",
    };
    const app = createApp(undefined, testServerInfo, undefined, env);
    const production = await request(app).get("/health");
    expect(production.body.hiddenSettings).toContain("instance.experimental");
    expect(production.body.hiddenSettings).toContain("instance.experimental.enableChatConnectors");
    expect(production.body.hiddenSettings).toContain("instance.experimental.enableMicrosoftTeamsBot");

    env.PAPERCLIP_PRIMARY_HOST = "team.staging.paperclip.app";
    const stagingHostnameOnly = await request(app).get("/health");
    expect(stagingHostnameOnly.body.hiddenSettings).toEqual(production.body.hiddenSettings);

    env.PAPERCLIP_VISIBLE_EXPERIMENTAL_SETTINGS = "enableChatConnectors,enableMicrosoftTeamsBot";
    const configured = await request(app).get("/health");
    expect(configured.body.hiddenSettings).toContain("instance.plugins");
    expect(configured.body.hiddenSettings).toContain("instance.experimental.enableManagedSandboxOnly");
    expect(configured.body.hiddenSettings).toContain("instance.experimental.enableOwnerInstanceAdmin");
    expect(configured.body.hiddenSettings).not.toContain("instance.experimental");
    expect(configured.body.hiddenSettings).not.toContain("instance.experimental.enableChatConnectors");
    expect(configured.body.hiddenSettings).not.toContain("instance.experimental.enableMicrosoftTeamsBot");

    env.PAPERCLIP_PRIMARY_HOST = "self-hosted.example.com";
    expect((await request(app).get("/health")).body.hiddenSettings).toEqual(configured.body.hiddenSettings);

    delete env.PAPERCLIP_VISIBLE_EXPERIMENTAL_SETTINGS;
    env.PAPERCLIP_PRIMARY_HOST = "team.paperclip.app";
    expect((await request(app).get("/health")).body.hiddenSettings).toEqual(production.body.hiddenSettings);
  });

  it("publishes concrete wildcard restrictions to the UI and refreshes changed exceptions", async () => {
    const env = { PAPERCLIP_HIDDEN_SETTINGS: "instance.plugins,instance.experimental.*,!instance.experimental.enableEnvironments" };
    const app = createApp(undefined, testServerInfo, undefined, env);
    const first = await request(app).get("/health");
    expect(first.status).toBe(200);
    expect(first.body.hiddenSettings).toContain("instance.plugins");
    expect(first.body.hiddenSettings).toContain("instance.experimental.enablePaperclipNotebook");
    expect(first.body.hiddenSettings).not.toContain("instance.experimental.enableEnvironments");
    expect(first.body.hiddenSettings.some((key: string) => key.includes("*") || key.startsWith("!"))).toBe(false);

    env.PAPERCLIP_HIDDEN_SETTINGS = "instance.experimental.*,!instance.experimental.enablePaperclipNotebook";
    const second = await request(app).get("/health");
    expect(second.body.hiddenSettings).toContain("instance.experimental.enableEnvironments");
    expect(second.body.hiddenSettings).not.toContain("instance.experimental.enablePaperclipNotebook");
  });

  it("returns 200 when the database probe succeeds", async () => {
    const db = {
      execute: vi.fn().mockResolvedValue([{ "?column?": 1 }]),
    } as unknown as Db;
    const app = createApp(db);

    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(db.execute).toHaveBeenCalledTimes(1);
    expect(res.body).toMatchObject({
      status: "ok",
      version: serverVersion,
      serverInfo: testServerInfo,
    });
  });

  it("returns 503 when the database probe fails", async () => {
    const db = {
      execute: vi.fn().mockRejectedValue(new Error("connect ECONNREFUSED")),
    } as unknown as Db;
    const app = createApp(db);

    const res = await request(app).get("/health");

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      status: "unhealthy",
      version: serverVersion,
      serverVersion,
      commit: testServerInfo.git.fullSha,
      error: "database_unreachable",
      serverInfo: testServerInfo,
      processRole: "all",
      bootId: currentControllerBootId(),
      pid: process.pid,
    });
  });

  it("returns safe server info fallbacks when git metadata is unavailable", async () => {
    const app = createApp(undefined, {
      processStartedAt: "2026-06-26T00:00:00.000Z",
      git: {
        available: false,
        unavailableReason: "git_unavailable",
      },
    });

    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.body.serverInfo).toEqual({
      processStartedAt: "2026-06-26T00:00:00.000Z",
      git: {
        available: false,
        unavailableReason: "git_unavailable",
      },
    });
    // With no git metadata baked in, the exposed commit is null (not omitted).
    expect(res.body.commit).toBeNull();
  });

  it("surfaces a stale database backup warning in full health details", async () => {
    const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-health-backups-"));
    const backupFile = path.join(backupDir, "paperclip-20260705-031702.sql.gz");
    fs.writeFileSync(backupFile, "backup");
    fs.utimesSync(
      backupFile,
      new Date("2026-07-05T03:17:02.000Z"),
      new Date("2026-07-05T03:17:02.000Z"),
    );
    const app = createApp(createHealthyDb(), testServerInfo, {
      enabled: true,
      backupDir,
      maxAgeHours: 26,
      now: new Date("2026-07-06T13:00:00.000Z"),
    });

    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.body.databaseBackup).toMatchObject({
      status: "warning",
      backupDir,
      maxAgeHours: 26,
      latestBackup: {
        name: "paperclip-20260705-031702.sql.gz",
        ageHours: 33.7,
      },
      warnings: [
        {
          code: "database_backup_stale",
        },
      ],
    });
    expect(res.body.warnings).toEqual(res.body.databaseBackup.warnings);
  });

  it("surfaces database backup failure markers in full health details", async () => {
    const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-health-backups-"));
    const backupFile = path.join(backupDir, "paperclip-20260706-031702.sql.gz");
    const alertFile = path.join(backupDir, "db-backup-to-s3.failure");
    fs.writeFileSync(backupFile, "backup");
    fs.writeFileSync(alertFile, "db-backup-to-s3 failed at 2026-07-06T03:17:00.000Z exit=1\n");
    const app = createApp(createHealthyDb(), testServerInfo, {
      enabled: true,
      backupDir,
      maxAgeHours: 26,
      alertFile,
      now: new Date("2026-07-06T04:00:00.000Z"),
    });

    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.body.databaseBackup).toMatchObject({
      status: "warning",
      lastFailure: {
        path: alertFile,
        message: "db-backup-to-s3 failed at 2026-07-06T03:17:00.000Z exit=1",
      },
      warnings: [
        {
          code: "database_backup_last_failure",
          message: "db-backup-to-s3 failed at 2026-07-06T03:17:00.000Z exit=1",
        },
      ],
    });
  });

  it("finds conventional database backup failure markers without an explicit alert file", async () => {
    const backupRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-health-backups-root-"));
    const backupDir = path.join(backupRoot, "backups");
    fs.mkdirSync(backupDir);
    const backupFile = path.join(backupDir, "paperclip-20260706-031702.sql.gz");
    const alertFile = path.join(backupRoot, "db-backup-to-s3.failure");
    fs.writeFileSync(backupFile, "backup");
    fs.writeFileSync(alertFile, "db-backup-to-s3 failed beside backups\n");
    const app = createApp(createHealthyDb(), testServerInfo, {
      enabled: true,
      backupDir,
      maxAgeHours: 26,
      now: new Date("2026-07-06T04:00:00.000Z"),
    });

    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.body.databaseBackup).toMatchObject({
      status: "warning",
      lastFailure: {
        path: alertFile,
        message: "db-backup-to-s3 failed beside backups",
      },
      warnings: [
        {
          code: "database_backup_last_failure",
          message: "db-backup-to-s3 failed beside backups",
        },
      ],
    });
  });

  it("surfaces redacted database backup warnings for anonymous authenticated probes", async () => {
    const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-health-redacted-backups-"));
    const backupFile = path.join(backupDir, "paperclip-20260705-031702.sql.gz");
    fs.writeFileSync(backupFile, "backup");
    fs.utimesSync(
      backupFile,
      new Date("2026-07-05T03:17:02.000Z"),
      new Date("2026-07-05T03:17:02.000Z"),
    );
    const { healthRoutes } = await import("../routes/health.js");
    const db = {
      execute: vi.fn().mockResolvedValue([{ "?column?": 1 }]),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn().mockResolvedValue([{ count: 1 }]),
        })),
      })),
    } as unknown as Db;
    const app = express();
    app.use((req, _res, next) => {
      (req as any).actor = { type: "none", source: "none" };
      next();
    });
    app.use(
      "/health",
      healthRoutes(db, {
        deploymentMode: "authenticated",
        deploymentExposure: "public",
        authReady: true,
        companyDeletionEnabled: false,
        serverInfo: testServerInfo,
        databaseBackupHealth: {
          enabled: true,
          backupDir,
          maxAgeHours: 26,
          now: new Date("2026-07-06T13:00:00.000Z"),
        },
      }),
    );

    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: "ok",
      deploymentMode: "authenticated",
      deploymentExposure: "public",
      localAiLoginSupported: false,
      hostedGoogleAiLoginSupported: true,
      commit: testServerInfo.git.fullSha,
      bootstrapStatus: "ready",
      bootstrapInviteActive: false,
      databaseBackup: {
        enabled: true,
        status: "warning",
        warnings: [
          {
            code: "database_backup_stale",
            message: "Latest database backup is stale.",
          },
        ],
      },
      warnings: [
        {
          code: "database_backup_stale",
          message: "Latest database backup is stale.",
        },
      ],
    });
  });

  it("redacts detailed metadata for anonymous requests in authenticated mode", async () => {
    const devServerStatus = await import("../dev-server-status.js");
    vi.spyOn(devServerStatus, "readPersistedDevServerStatus").mockReturnValue(null);
    const { healthRoutes } = await import("../routes/health.js");
    const db = {
      execute: vi.fn().mockResolvedValue([{ "?column?": 1 }]),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn().mockResolvedValue([{ count: 1 }]),
        })),
      })),
    } as unknown as Db;
    const app = express();
    app.use((req, _res, next) => {
      (req as any).actor = { type: "none", source: "none" };
      next();
    });
    app.use(
      "/health",
      healthRoutes(db, {
        deploymentMode: "authenticated",
        deploymentExposure: "public",
        authReady: true,
        companyDeletionEnabled: false,
        serverInfo: testServerInfo,
      }),
    );

    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: "ok",
      deploymentMode: "authenticated",
      deploymentExposure: "public",
      localAiLoginSupported: false,
      hostedGoogleAiLoginSupported: true,
      commit: testServerInfo.git.fullSha,
      bootstrapStatus: "ready",
      bootstrapInviteActive: false,
    });
    expect(res.body.serverInfo).toBeUndefined();
  });

  it.each([true, false, undefined])("handles redacted feature flag %s", async (authDisableSignUp) => {
    const devServerStatus = await import("../dev-server-status.js");
    vi.spyOn(devServerStatus, "readPersistedDevServerStatus").mockReturnValue(null);
    const { healthRoutes } = await import("../routes/health.js");
    const db = {
      execute: vi.fn().mockResolvedValue([{ "?column?": 1 }]),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn().mockResolvedValue([{ count: 1 }]),
        })),
      })),
    } as unknown as Db;
    const app = express();
    app.use((req, _res, next) => {
      (req as any).actor = { type: "none", source: "none" };
      next();
    });
    app.use(
      "/health",
      healthRoutes(db, {
        deploymentMode: "authenticated",
        deploymentExposure: "public",
        authReady: true,
        authDisableSignUp,
        companyDeletionEnabled: false,
        serverInfo: testServerInfo,
      }),
    );

    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    if (typeof authDisableSignUp === "boolean") {
      expect(res.body.features).toEqual({ authDisableSignUp });
    } else {
      expect(res.body).not.toHaveProperty("features");
    }
    expect(res.body.serverInfo).toBeUndefined();
  });

  it("redacts detailed metadata when authenticated mode is reached without auth middleware", async () => {
    const devServerStatus = await import("../dev-server-status.js");
    vi.spyOn(devServerStatus, "readPersistedDevServerStatus").mockReturnValue(null);
    const { healthRoutes } = await import("../routes/health.js");
    const db = {
      execute: vi.fn().mockResolvedValue([{ "?column?": 1 }]),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn().mockResolvedValue([{ count: 1 }]),
        })),
      })),
    } as unknown as Db;
    const app = express();
    app.use(
      "/health",
      healthRoutes(db, {
        deploymentMode: "authenticated",
        deploymentExposure: "public",
        authReady: true,
        companyDeletionEnabled: false,
        serverInfo: testServerInfo,
      }),
    );

    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: "ok",
      deploymentMode: "authenticated",
      deploymentExposure: "public",
      localAiLoginSupported: false,
      hostedGoogleAiLoginSupported: true,
      commit: testServerInfo.git.fullSha,
      bootstrapStatus: "ready",
      bootstrapInviteActive: false,
    });
    expect(res.body.serverInfo).toBeUndefined();
  });

  it("keeps detailed metadata for authenticated requests in authenticated mode", async () => {
    const devServerStatus = await import("../dev-server-status.js");
    vi.spyOn(devServerStatus, "readPersistedDevServerStatus").mockReturnValue(null);
    const { healthRoutes } = await import("../routes/health.js");
    const db = {
      execute: vi.fn().mockResolvedValue([{ "?column?": 1 }]),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn().mockResolvedValue([{ count: 1 }]),
        })),
      })),
    } as unknown as Db;
    const app = express();
    app.use((req, _res, next) => {
      (req as any).actor = { type: "board", userId: "user-1", source: "session" };
      next();
    });
    app.use(
      "/health",
      healthRoutes(db, {
        deploymentMode: "authenticated",
        deploymentExposure: "public",
        authReady: true,
        companyDeletionEnabled: false,
        serverInfo: testServerInfo,
      }),
    );

    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: "ok",
      version: serverVersion,
      serverVersion,
      deploymentMode: "authenticated",
      deploymentExposure: "public",
      authReady: true,
      bootstrapStatus: "ready",
      bootstrapInviteActive: false,
      features: {
        companyDeletionEnabled: false,
      },
      serverInfo: testServerInfo,
    });
  });

  it("reports bootstrap_pending in authenticated mode when no instance admin exists", async () => {
    const { healthRoutes } = await import("../routes/health.js");
    const db = {
      execute: vi.fn().mockResolvedValue([{ "?column?": 1 }]),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn().mockResolvedValue([{ count: 0 }]),
        })),
      })),
    } as unknown as Db;
    const app = express();
    app.use((req, _res, next) => {
      (req as any).actor = { type: "none", source: "none" };
      next();
    });
    app.use(
      "/health",
      healthRoutes(db, {
        deploymentMode: "authenticated",
        deploymentExposure: "public",
        authReady: true,
        companyDeletionEnabled: false,
        serverInfo: testServerInfo,
      }),
    );

    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: "ok",
      bootstrapStatus: "bootstrap_pending",
      bootstrapInviteActive: false,
    });
  });

  it("reports bootstrapStatus ready for cloud-managed instances regardless of instance admin count", async () => {
    vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "test-tenant-server-token");
    const { healthRoutes } = await import("../routes/health.js");
    const db = {
      execute: vi.fn().mockResolvedValue([{ "?column?": 1 }]),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn().mockResolvedValue([{ count: 0 }]),
        })),
      })),
    } as unknown as Db;
    const app = express();
    app.use((req, _res, next) => {
      (req as any).actor = { type: "none", source: "none" };
      next();
    });
    app.use(
      "/health",
      healthRoutes(db, {
        deploymentMode: "authenticated",
        deploymentExposure: "public",
        authReady: true,
        companyDeletionEnabled: false,
        serverInfo: testServerInfo,
      }),
    );

    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: "ok",
      bootstrapStatus: "ready",
      bootstrapInviteActive: false,
    });
  });

  it("omits version and serverVersion on 503 database outages for unauthenticated callers in authenticated mode", async () => {
    const { healthRoutes } = await import("../routes/health.js");
    const failingDb = {
      execute: vi.fn().mockRejectedValue(new Error("connect ECONNREFUSED")),
    } as unknown as Db;

    const anonApp = express();
    anonApp.use((req, _res, next) => {
      (req as any).actor = { type: "none", source: "none" };
      next();
    });
    anonApp.use(
      "/health",
      healthRoutes(failingDb, {
        deploymentMode: "authenticated",
        deploymentExposure: "public",
        authReady: true,
        companyDeletionEnabled: false,
        serverInfo: testServerInfo,
      }),
    );

    const anonRes = await request(anonApp).get("/health").expect(503);
    expect(anonRes.body).toEqual({
      status: "unhealthy",
      commit: testServerInfo.git.fullSha,
      error: "database_unreachable",
    });
    expect(anonRes.body.version).toBeUndefined();
    expect(anonRes.body.serverVersion).toBeUndefined();
    expect(anonRes.body.serverInfo).toBeUndefined();
    expect(anonRes.body.bootId).toBeUndefined();
    expect(anonRes.body.processRole).toBeUndefined();
    expect(anonRes.body.pid).toBeUndefined();

    const boardApp = express();
    boardApp.use((req, _res, next) => {
      (req as any).actor = { type: "board", userId: "user-1", source: "session" };
      next();
    });
    boardApp.use(
      "/health",
      healthRoutes(failingDb, {
        deploymentMode: "authenticated",
        deploymentExposure: "public",
        authReady: true,
        companyDeletionEnabled: false,
        serverInfo: testServerInfo,
      }),
    );

    const boardRes = await request(boardApp).get("/health").expect(503);
    expect(boardRes.body).toEqual({
      status: "unhealthy",
      version: serverVersion,
      serverVersion,
      commit: testServerInfo.git.fullSha,
      error: "database_unreachable",
      serverInfo: testServerInfo,
      processRole: "all",
      bootId: currentControllerBootId(),
      pid: process.pid,
    });
  });

  it("exposes bootId, processRole, and pid when exposeFullDetails is true and omits them when redacted", async () => {
    const defaultApp = createApp(undefined, testServerInfo, undefined, {});
    const defaultRes = await request(defaultApp).get("/health");
    expect(defaultRes.status).toBe(200);
    expect(defaultRes.body).toMatchObject({
      bootId: currentControllerBootId(),
      processRole: "all",
      pid: process.pid,
    });

    const workerApp = createApp(createHealthyDb(), testServerInfo, undefined, {
      PAPERCLIP_PROCESS_ROLE: "worker",
    });
    const workerRes = await request(workerApp).get("/health");
    expect(workerRes.status).toBe(200);
    expect(workerRes.body).toMatchObject({
      bootId: currentControllerBootId(),
      processRole: "worker",
      pid: process.pid,
    });

    const invalidRoleApp = createApp(undefined, testServerInfo, undefined, {
      PAPERCLIP_PROCESS_ROLE: "unknown-role",
    });
    const invalidRoleRes = await request(invalidRoleApp).get("/health");
    expect(invalidRoleRes.status).toBe(200);
    expect(invalidRoleRes.body.processRole).toBe("all");

    const anonNoDbApp = express();
    anonNoDbApp.use((req, _res, next) => {
      (req as any).actor = { type: "none", source: "none" };
      next();
    });
    anonNoDbApp.use(
      "/health",
      healthRoutes(undefined, {
        deploymentMode: "authenticated",
        deploymentExposure: "public",
        authReady: true,
        companyDeletionEnabled: false,
        serverInfo: testServerInfo,
        runtimeEnv: { PAPERCLIP_PROCESS_ROLE: "web" },
      }),
    );
    const anonNoDbRes = await request(anonNoDbApp).get("/health");
    expect(anonNoDbRes.status).toBe(200);
    expect(anonNoDbRes.body.bootId).toBeUndefined();
    expect(anonNoDbRes.body.processRole).toBeUndefined();
    expect(anonNoDbRes.body.pid).toBeUndefined();
  });

  it("always exposes features.interactiveDecisionViewsEnabled as true on full-detail health", async () => {
    const db = {
      execute: vi.fn().mockResolvedValue([{ "?column?": 1 }]),
    } as unknown as Db;

    const res = await request(createApp(db)).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.features).toEqual({
      companyDeletionEnabled: true,
      interactiveDecisionViewsEnabled: true,
    });
  });
});
