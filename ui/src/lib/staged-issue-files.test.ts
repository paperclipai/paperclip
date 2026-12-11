import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Handler = (() => void) | null;
type FakeRequest = { result?: unknown; error?: unknown; onsuccess: Handler; onerror: Handler; onblocked: Handler; onupgradeneeded?: Handler };

/** A minimal IndexedDB stand-in: enough to open the draft-file store and delete it. */
function fakeIndexedDb(deleteOutcome: "success" | "blocked" | "never") {
  const opened: Array<{ close: ReturnType<typeof vi.fn>; closed: boolean }> = [];
  const deletes: string[] = [];
  const indexedDB = {
    open: vi.fn((name: string) => {
      const db = {
        name,
        closed: false,
        onversionchange: null as Handler,
        close: vi.fn(() => { db.closed = true; }),
        createObjectStore: vi.fn(),
        transaction: vi.fn(() => {
          const transaction = {
            oncomplete: null as Handler, onabort: null as Handler, onerror: null as Handler,
            objectStore: () => ({
              get: () => {
                const request: FakeRequest = { result: undefined, onsuccess: null, onerror: null, onblocked: null };
                queueMicrotask(() => { request.onsuccess?.(); transaction.oncomplete?.(); });
                return request;
              },
            }),
          };
          return transaction;
        }),
      };
      opened.push(db);
      const request: FakeRequest = { result: db, onsuccess: null, onerror: null, onblocked: null, onupgradeneeded: null };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    }),
    deleteDatabase: vi.fn((name: string) => {
      deletes.push(name);
      const request: FakeRequest = { onsuccess: null, onerror: null, onblocked: null };
      if (deleteOutcome !== "never") queueMicrotask(() => (deleteOutcome === "success" ? request.onsuccess : request.onblocked)?.());
      return request;
    }),
  };
  return { indexedDB, opened, deletes };
}

describe("deleteStagedIssueFileStore", () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("closes the open connection, deletes the store, and opens a fresh connection afterwards", async () => {
    const fake = fakeIndexedDb("success");
    vi.stubGlobal("indexedDB", fake.indexedDB);
    const { deleteStagedIssueFileStore, readStagedIssueFiles } = await import("./staged-issue-files");

    await readStagedIssueFiles("draft-a");
    expect(fake.opened).toHaveLength(1);

    await deleteStagedIssueFileStore();
    expect(fake.opened[0]!.close).toHaveBeenCalledOnce();
    expect(fake.deletes).toEqual(["paperclip:issue-draft-files"]);

    await readStagedIssueFiles("draft-a");
    expect(fake.opened).toHaveLength(2);
  });

  it("finishes when another tab blocks the delete", async () => {
    const fake = fakeIndexedDb("blocked");
    vi.stubGlobal("indexedDB", fake.indexedDB);
    const { deleteStagedIssueFileStore } = await import("./staged-issue-files");

    await expect(deleteStagedIssueFileStore()).resolves.toBeUndefined();
    expect(fake.deletes).toEqual(["paperclip:issue-draft-files"]);
  });

  it("stops waiting after one second when the delete never answers", async () => {
    vi.useFakeTimers();
    const fake = fakeIndexedDb("never");
    vi.stubGlobal("indexedDB", fake.indexedDB);
    const { deleteStagedIssueFileStore } = await import("./staged-issue-files");

    let finished = false;
    const pending = deleteStagedIssueFileStore().then(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(999);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(finished).toBe(true);
  });

  it("does nothing when the browser has no IndexedDB", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const { deleteStagedIssueFileStore } = await import("./staged-issue-files");
    await expect(deleteStagedIssueFileStore()).resolves.toBeUndefined();
  });
});
