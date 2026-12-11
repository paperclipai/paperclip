import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const DATABASE_NAME = "paperclip:issue-draft-files";

function stagedFile(id: string) {
  return { id, kind: "attachment" as const, file: { name: `${id}.txt` } as unknown as File };
}

/** Opens the store the way another tab would, and closes it on `versionchange` like the app does. */
function openFromAnotherTab(factory: IDBFactory, closeOnVersionChange: boolean): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(DATABASE_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("files");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      if (closeOnVersionChange) db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

describe("deleteStagedIssueFileStore", () => {
  let factory: IDBFactory;

  beforeEach(() => {
    vi.resetModules();
    factory = new IDBFactory();
    vi.stubGlobal("indexedDB", factory);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("deletes staged files, and a later write opens a fresh store", async () => {
    const store = await import("./staged-issue-files");
    await store.writeStagedIssueFiles("draft-a", [stagedFile("one")], []);
    expect(await store.readStagedIssueFiles("draft-a")).toHaveLength(1);

    await expect(store.deleteStagedIssueFileStore()).resolves.toBe(true);
    expect((await factory.databases()).map(db => db.name)).not.toContain(DATABASE_NAME);

    expect(await store.readStagedIssueFiles("draft-a")).toEqual([]);
    await store.writeStagedIssueFiles("draft-b", [stagedFile("two")], []);
    expect(await store.readStagedIssueFiles("draft-b")).toHaveLength(1);
  });

  it("finishes the delete once another tab closes its connection", async () => {
    const store = await import("./staged-issue-files");
    await store.writeStagedIssueFiles("draft-a", [stagedFile("one")], []);
    const other = await openFromAnotherTab(factory, true);

    await expect(store.deleteStagedIssueFileStore()).resolves.toBe(true);
    expect((await factory.databases()).map(db => db.name)).not.toContain(DATABASE_NAME);
    other.close();
  });

  it("reports an unconfirmed delete when another tab keeps the store open", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const store = await import("./staged-issue-files");
    const other = await openFromAnotherTab(factory, false);

    const result = store.deleteStagedIssueFileStore();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toBe(false);

    // The queued delete completes once the other tab lets go.
    vi.useRealTimers();
    other.close();
    await vi.waitFor(async () => expect((await factory.databases()).map(db => db.name)).not.toContain(DATABASE_NAME));
    expect(await store.readStagedIssueFiles("draft-a")).toEqual([]);
  });

  it("reports success when the browser has no IndexedDB", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const store = await import("./staged-issue-files");
    await expect(store.deleteStagedIssueFileStore()).resolves.toBe(true);
  });
});
