import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb, environments, companies, instanceSettings, type Db } from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { readRegistrationMode } from "../services/registration-settings.js";
import { createStatementCensus } from "./helpers/statement-census.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { INSTANCE_SETTINGS_CACHE_TTL_MS, INSTANCE_SETTINGS_CHANGED_TOPIC, invalidateInstanceSettingsCache, readThroughInstanceSettings } from "../services/instance-settings-cache.js";
import { DATABASE_WORK_CHANNEL, enableDatabaseWorkNotifications, receiveDatabaseWorkNotification } from "@paperclipai/db/work-signals";
import { fillUnsetInstanceDefault } from "../services/managed-instance-default.js";

const support = await getEmbeddedPostgresTestSupport();

async function waitUntil(check: () => Promise<boolean>, timeoutMs: number) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return Date.now() - started;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`condition not met within ${timeoutMs} ms`);
}

(support.supported ? describe : describe.skip)("instance settings read-through cache", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let otherProcess: Db;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("instance-settings-cache-");
    db = createDb(database.connectionString);
    otherProcess = createDb(database.connectionString);
    await db.insert(companies).values({ name: "Settings cache", issuePrefix: "SCC" });
  }, 90_000);

  afterAll(async () => {
    await Promise.all([db?.$client.end({ timeout: 0 }), otherProcess?.$client.end({ timeout: 0 })]);
    await database?.cleanup();
  }, 60_000);

  beforeEach(async () => {
    await db.delete(instanceSettings);
    invalidateInstanceSettingsCache();
  });

  it("reads registration without seeding rows and preserves it across independent settings writes", async () => {
    expect(await readRegistrationMode(db)).toBe("open");
    expect(await db.select().from(instanceSettings)).toEqual([]);
    const settings = instanceSettingsService(db, { registration: { locked: false } });
    const other = instanceSettingsService(otherProcess);
    await other.updateGeneral({ censorUsernameInLogs: true });
    const stale = await other.getGeneral();
    const result = await settings.updateGeneral({ registrationMode: "invite" });
    expect(result.general).toMatchObject({ censorUsernameInLogs: true, registration: { mode: "invite", locked: false } });
    expect(await readRegistrationMode(otherProcess)).toBe("invite");
    await other.updateGeneral({ ...stale, feedbackDataSharingPreference: "allowed" });
    expect(await readRegistrationMode(db)).toBe("invite");
    await settings.updateGeneral({ registrationMode: "disabled", censorUsernameInLogs: false });
    expect(await readRegistrationMode(otherProcess)).toBe("disabled");
    expect((await settings.get()).general).toMatchObject({
      feedbackDataSharingPreference: "allowed", censorUsernameInLogs: false,
      registration: { mode: "disabled", locked: false },
    });
    await settings.updateGeneral({ registrationMode: "open" });
    expect(await readRegistrationMode(otherProcess)).toBe("open");
  });

  it("overlays operator registration policy without persisting it and rejects locked writes", async () => {
    const settings = instanceSettingsService(db, { registration: { locked: false } });
    await settings.updateGeneral({ registrationMode: "invite" });
    const locked = instanceSettingsService(db, { registration: { locked: true, mode: "disabled" } });
    expect((await locked.getGeneral()).registration).toEqual({ mode: "disabled", locked: true });
    await expect(locked.updateGeneral({ registrationMode: "open" })).rejects.toThrow(/managed/);
    await expect(instanceSettingsService(db).updateGeneral({ registrationMode: "open" })).rejects.toThrow(/managed/);
    await locked.updateGeneral({ censorUsernameInLogs: true });
    expect(await readRegistrationMode(otherProcess)).toBe("invite");
  });

  it("keeps an uncommitted mode private and rolls it back with the general patch", async () => {
    const registration = { locked: false } as const;
    await instanceSettingsService(db, { registration }).updateGeneral({ registrationMode: "disabled" });
    await expect(db.transaction(async (tx) => {
      const settings = instanceSettingsService(tx, { registration });
      await settings.updateGeneral({ registrationMode: "open", censorUsernameInLogs: true });
      expect((await settings.getGeneral()).registration?.mode).toBe("open");
      expect(await readRegistrationMode(otherProcess)).toBe("disabled");
      throw new Error("audit failed");
    })).rejects.toThrow("audit failed");
    expect(await readRegistrationMode(otherProcess)).toBe("disabled");
    expect((await instanceSettingsService(db).getGeneral()).censorUsernameInLogs).toBe(false);
  });

  it("never turns damaged registration data into public signup", async () => {
    await db.insert(instanceSettings).values({ singletonKey: "registration:v1", general: { registrationMode: "unknown" } });
    await expect(readRegistrationMode(db)).rejects.toThrow();
  });

  it("serves repeated hot reads from one statement", async () => {
    const census = createStatementCensus(db);
    try {
      const settings = instanceSettingsService(db);
      await settings.get();
      const measured = await census.measure(async () => {
        for (let index = 0; index < 50; index++) {
          await Promise.all([settings.getGeneral(), settings.getExperimental(), instanceSettingsService(db).get()]);
        }
      });
      expect(measured.statements).toBe(0);
      invalidateInstanceSettingsCache();
      const concurrent = await census.measure(() => Promise.all(Array.from({ length: 20 }, () => settings.getExperimental())));
      expect(concurrent.statements).toBe(1);
    } finally {
      census.uninstall();
    }
  });

  it("reads its own writes in this process at once", async () => {
    const settings = instanceSettingsService(db);
    expect((await settings.getExperimental()).enableIsolatedWorkspaces).toBe(false);
    await settings.updateExperimental({ enableIsolatedWorkspaces: true });
    expect((await instanceSettingsService(db).getExperimental()).enableIsolatedWorkspaces).toBe(true);
    expect((await settings.getGeneral()).censorUsernameInLogs).toBe(false);
    await settings.updateGeneral({ censorUsernameInLogs: true });
    expect((await settings.getGeneral()).censorUsernameInLogs).toBe(true);
  });

  it("sees a default environment committed in a caller's transaction once it commits", async () => {
    const settings = instanceSettingsService(db);
    expect((await settings.get()).defaultEnvironmentId).toBeNull();
    const [environment] = await db.insert(environments).values({
      name: "Managed Sandbox", driver: "sandbox", status: "active", config: {},
    }).returning({ id: environments.id });
    expect((await fillUnsetInstanceDefault(db, environment!.id)).filled).toBe(true);
    expect((await settings.get()).defaultEnvironmentId).toBe(environment!.id);
  });

  it("takes a change made by another process within the cache bound", async () => {
    const settings = instanceSettingsService(db);
    expect((await settings.getExperimental()).enableIsolatedWorkspaces).toBe(false);
    const changedAt = Date.now();
    await otherProcess.update(instanceSettings)
      .set({ experimental: sql`coalesce(${instanceSettings.experimental}, '{}'::jsonb) || '{"enableIsolatedWorkspaces":true}'::jsonb` })
      .where(eq(instanceSettings.singletonKey, "default"));
    await waitUntil(async () => (await settings.getExperimental()).enableIsolatedWorkspaces === true,
      INSTANCE_SETTINGS_CACHE_TTL_MS + 1_000);
    expect(Date.now() - changedAt).toBeLessThanOrEqual(INSTANCE_SETTINGS_CACHE_TTL_MS + 500);
  });

  it("never shares cached rows with callers that mutate them", async () => {
    const settings = instanceSettingsService(db);
    const first = await settings.get();
    (first.experimental as unknown as Record<string, unknown>).enableIsolatedWorkspaces = true;
    expect((await settings.get()).experimental.enableIsolatedWorkspaces).toBe(false);
  });

  it("reads inside a transaction bypass the cache", async () => {
    const settings = instanceSettingsService(db);
    expect((await settings.getExperimental()).enableIsolatedWorkspaces).toBe(false);
    await db.transaction(async tx => {
      await tx.update(instanceSettings).set({ experimental: { enableIsolatedWorkspaces: true } })
        .where(eq(instanceSettings.singletonKey, "default"));
      const inside = instanceSettingsService(tx as unknown as Db);
      expect((await inside.getExperimental()).enableIsolatedWorkspaces).toBe(true);
      const census = createStatementCensus(db);
      try {
        const reads = await census.measure(async () => { await inside.getExperimental(); await inside.getGeneral(); });
        expect(reads.statements).toBe(2);
      } finally {
        census.uninstall();
      }
      throw new Error("rollback");
    }).catch(() => undefined);
    expect((await settings.getExperimental()).enableIsolatedWorkspaces).toBe(false);
  });

  it("never stores a read that started before an invalidation", async () => {
    const owner = {};
    let resolveFirst!: (value: string) => void;
    const first = readThroughInstanceSettings(owner, () => new Promise<string>(resolve => { resolveFirst = resolve; }));
    invalidateInstanceSettingsCache();
    resolveFirst("before the write");
    expect(await first).toBe("before the write");
    let loads = 0;
    expect(await readThroughInstanceSettings(owner, async () => { loads += 1; return "after the write"; })).toBe("after the write");
    expect(await readThroughInstanceSettings(owner, async () => { loads += 1; return "unexpected"; })).toBe("after the write");
    expect(loads).toBe(1);
  });

  it("drops the cached row when another process announces a settings change", async () => {
    const settings = instanceSettingsService(db);
    await settings.getExperimental();
    const census = createStatementCensus(db);
    try {
      const cached = await census.measure(() => settings.getExperimental());
      expect(cached.statements).toBe(0);
      receiveDatabaseWorkNotification(db, JSON.stringify({ version: 1, origin: "another-process", topic: INSTANCE_SETTINGS_CHANGED_TOPIC }));
      const refreshed = await census.measure(() => settings.getExperimental());
      expect(refreshed.statements).toBe(1);
    } finally {
      census.uninstall();
    }
  });

  it("announces a settings change before the other wakes of the same write", async () => {
    const payloads: string[] = [];
    const listener = await otherProcess.$client.listen(DATABASE_WORK_CHANNEL, payload => { payloads.push(payload); });
    enableDatabaseWorkNotifications(db);
    try {
      await instanceSettingsService(db).updateExperimental({ enableStatusCards: true });
      await waitUntil(async () => payloads.length > 1, 5_000);
      const topics = payloads.map(payload => (JSON.parse(payload) as { topic: string }).topic);
      expect(topics[0]).toBe(INSTANCE_SETTINGS_CHANGED_TOPIC);
      expect(topics).toContain("status-card-evaluation");
      payloads.length = 0;
      await instanceSettingsService(db).updateGeneral({ censorUsernameInLogs: true });
      await waitUntil(async () => payloads.length > 0, 5_000);
      expect(payloads.map(payload => (JSON.parse(payload) as { topic: string }).topic)).toEqual([INSTANCE_SETTINGS_CHANGED_TOPIC]);
    } finally {
      await listener.unlisten();
    }
  });

  it("avoids structuredClone on hot read views while preserving defensive cloning by default", async () => {
    const settings = instanceSettingsService(db);
    await settings.getGeneral();
    const cloneSpy = vi.spyOn(globalThis, "structuredClone");
    try {
      const general = await settings.getGeneral();
      const experimental = await settings.getExperimental();
      const full = await settings.get();
      const originalCreatedAt = full.createdAt.getTime();
      const originalUpdatedAt = full.updatedAt.getTime();
      full.createdAt.setTime(0);
      full.updatedAt.setTime(0);
      const secondFull = await settings.get();
      expect(typeof general.censorUsernameInLogs).toBe("boolean");
      expect(typeof experimental.enableIsolatedWorkspaces).toBe("boolean");
      expect(secondFull.createdAt.getTime()).toBe(originalCreatedAt);
      expect(secondFull.updatedAt.getTime()).toBe(originalUpdatedAt);
      expect(cloneSpy).not.toHaveBeenCalled();

      const owner = {};
      const first = await readThroughInstanceSettings(owner, async () => ({ nested: { a: 1 } }));
      first.nested.a = 99;
      const second = await readThroughInstanceSettings(owner, async () => ({ nested: { a: 2 } }));
      expect(second.nested.a).toBe(1);
      expect(cloneSpy).toHaveBeenCalled();
    } finally {
      cloneSpy.mockRestore();
    }
  });
});
