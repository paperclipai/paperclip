// @vitest-environment jsdom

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
    localStorage.clear();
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

  it("records the pending marker before its first await, so a page closed right after still deletes", async () => {
    const store = await import("./staged-issue-files");
    await store.writeStagedIssueFiles("draft-a", [stagedFile("one")], []);

    const deleting = store.deleteStagedIssueFileStore();
    expect(localStorage.getItem(store.STAGED_FILES_PENDING_DELETE_KEY)).not.toBeNull();
    await expect(deleting).resolves.toBe(true);
    expect(localStorage.getItem(store.STAGED_FILES_PENDING_DELETE_KEY)).toBeNull();
  });

  it("finishes the delete once another tab closes its connection", async () => {
    const store = await import("./staged-issue-files");
    await store.writeStagedIssueFiles("draft-a", [stagedFile("one")], []);
    const other = await openFromAnotherTab(factory, true);

    await expect(store.deleteStagedIssueFileStore()).resolves.toBe(true);
    expect((await factory.databases()).map(db => db.name)).not.toContain(DATABASE_NAME);
    other.close();
  });

  it("clears the pending marker when a blocked delete completes late", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const store = await import("./staged-issue-files");
    const other = await openFromAnotherTab(factory, false);

    const result = store.deleteStagedIssueFileStore();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toBe(false);
    expect(localStorage.getItem(store.STAGED_FILES_PENDING_DELETE_KEY)).toBe("1");

    // The queued delete completes once the other tab lets go.
    vi.useRealTimers();
    other.close();
    await vi.waitFor(() => expect(localStorage.getItem(store.STAGED_FILES_PENDING_DELETE_KEY)).toBeNull());
    expect((await factory.databases()).map(db => db.name)).not.toContain(DATABASE_NAME);
  });

  it("finishes an unconfirmed delete before the next page reads, and keeps files staged afterwards", async () => {
    // An earlier page staged a file, asked for the deletion, and closed first.
    const earlier = await import("./staged-issue-files");
    await earlier.writeStagedIssueFiles("draft-a", [stagedFile("old")], []);
    localStorage.setItem(earlier.STAGED_FILES_PENDING_DELETE_KEY, "1");
    vi.resetModules();

    const next = await import("./staged-issue-files");
    expect(await next.readStagedIssueFiles("draft-a")).toEqual([]);
    expect(localStorage.getItem(next.STAGED_FILES_PENDING_DELETE_KEY)).toBeNull();

    await next.writeStagedIssueFiles("draft-b", [stagedFile("new")], []);
    vi.resetModules();
    const later = await import("./staged-issue-files");
    expect(await later.readStagedIssueFiles("draft-b")).toHaveLength(1);
  });

  it("reports success when the browser has no IndexedDB", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const store = await import("./staged-issue-files");
    await expect(store.deleteStagedIssueFileStore()).resolves.toBe(true);
  });
});
