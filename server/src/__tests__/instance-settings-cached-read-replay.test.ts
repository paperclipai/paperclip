import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { instanceSettingsService } from "../services/instance-settings.js";

function droppedConnectionError(code = "CONNECTION_CLOSED") {
  const cause = Object.assign(new Error(`write ${code} pooled-db-host:5432`), { code });
  return new Error('Failed query: select "id", "singleton_key" from "instance_settings"\nparams: default', { cause });
}

function settingsRow() {
  const now = new Date("2026-12-26T00:00:00.000Z");
  return {
    id: "settings-1",
    singletonKey: "default",
    defaultEnvironmentId: null,
    general: {},
    experimental: {},
    createdAt: now,
    updatedAt: now,
  };
}

type Row = ReturnType<typeof settingsRow>;

function settingsDb(outcomes: Array<Error | Row[]>, options: { transaction?: boolean } = {}) {
  const select = vi.fn(() => ({
    from: () => ({
      where: () => {
        const outcome = outcomes.shift() ?? [];
        return {
          then: <T>(onFulfilled: (value: Row[]) => T, onRejected?: (reason: unknown) => T) =>
            (outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome)).then(
              onFulfilled,
              onRejected,
            ),
        };
      },
    }),
  }));
  const db = {
    select,
    insert: vi.fn(() => {
      throw new Error("insert must not run when the singleton row exists");
    }),
    update: vi.fn(),
    transaction: vi.fn(),
    ...(options.transaction ? { rollback: vi.fn() } : {}),
  };
  return { db: db as unknown as Db, select };
}

describe("instanceSettingsService cached singleton read", () => {
  it("replays the singleton read for getExperimental after a dropped pooled connection", async () => {
    const { db, select } = settingsDb([droppedConnectionError(), [settingsRow()]]);

    await expect(instanceSettingsService(db).getExperimental()).resolves.toBeTruthy();
    expect(select).toHaveBeenCalledTimes(2);
  });

  it("replays the singleton read for getGeneral and get", async () => {
    const general = settingsDb([droppedConnectionError("ECONNRESET"), [settingsRow()]]);
    await expect(instanceSettingsService(general.db).getGeneral()).resolves.toBeTruthy();
    expect(general.select).toHaveBeenCalledTimes(2);

    const full = settingsDb([droppedConnectionError(), [settingsRow()]]);
    await expect(instanceSettingsService(full.db).get()).resolves.toMatchObject({ id: "settings-1" });
    expect(full.select).toHaveBeenCalledTimes(2);
  });

  it("propagates a persistent connection failure after the replay budget", async () => {
    const error = droppedConnectionError();
    const { db, select } = settingsDb([error, error, error, [settingsRow()]]);

    await expect(instanceSettingsService(db).getExperimental()).rejects.toBe(error);
    expect(select).toHaveBeenCalledTimes(3);
  });

  it("does not replay a non-connection failure", async () => {
    const error = new Error('Failed query: select "id" from "instance_settings"', {
      cause: Object.assign(new Error("permission denied for table instance_settings"), { code: "42501" }),
    });
    const { db, select } = settingsDb([error, [settingsRow()]]);

    await expect(instanceSettingsService(db).getExperimental()).rejects.toBe(error);
    expect(select).toHaveBeenCalledTimes(1);
  });

  it("does not replay inside a caller-supplied transaction, whose lost connection cannot recover", async () => {
    const error = droppedConnectionError();
    const { db: tx, select } = settingsDb([error, [settingsRow()]], { transaction: true });
    const { db } = settingsDb([]);

    await expect(instanceSettingsService(db).getExperimental({ db: tx as never })).rejects.toBe(error);
    expect(select).toHaveBeenCalledTimes(1);
  });
});
