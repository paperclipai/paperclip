export interface StagedIssueFile {
  id: string;
  file: File;
  kind: "document" | "attachment";
  documentKey?: string;
  title?: string | null;
}

const DATABASE_NAME = "paperclip:issue-draft-files";
const DELETE_WAIT_MS = 1_000;
/**
 * Present while a requested deletion of the store is unconfirmed, for example
 * because the page closed first. The next open deletes the store before it
 * reads or writes, so files staged after the cleanup are never deleted by a
 * retry: IndexedDB runs that open after the deletion.
 */
export const STAGED_FILES_PENDING_DELETE_KEY = "paperclip:browser-data-pending-delete";

let database: Promise<IDBDatabase> | undefined;

function pendingDelete(): boolean {
  try { return typeof localStorage !== "undefined" && localStorage.getItem(STAGED_FILES_PENDING_DELETE_KEY) !== null; } catch { return false; }
}

function setPendingDelete(pending: boolean) {
  try {
    if (pending) localStorage.setItem(STAGED_FILES_PENDING_DELETE_KEY, "1");
    else localStorage.removeItem(STAGED_FILES_PENDING_DELETE_KEY);
  } catch { /* Storage unavailable: nothing to retry. */ }
}

/** Queues a deletion of the store. The marker is removed whenever it succeeds, even late. */
function requestDelete(): IDBOpenDBRequest {
  setPendingDelete(true);
  const request = indexedDB.deleteDatabase(DATABASE_NAME);
  request.addEventListener("success", () => setPendingDelete(false));
  return request;
}

function openDatabase(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    if (pendingDelete()) requestDelete();
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("files");
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("Draft file storage is blocked"));
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); database = undefined; };
      resolve(db);
    };
  }).catch((error) => { database = undefined; throw error; });
  return database;
}

export async function readStagedIssueFiles(key: string): Promise<StagedIssueFile[]> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("files", "readonly");
    const request = transaction.objectStore("files").get(key);
    transaction.oncomplete = () => resolve(request.result ?? []);
    transaction.onabort = () => reject(transaction.error);
    transaction.onerror = () => reject(transaction.error);
  });
}

export async function writeStagedIssueFiles(key: string, files: StagedIssueFile[], removedIds: string[]): Promise<void> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("files", "readwrite");
    const store = transaction.objectStore("files");
    const request = store.get(key);
    request.onsuccess = () => {
      const removed = new Set(removedIds);
      const saved = (request.result ?? []) as StagedIssueFile[];
      const merged = new Map(saved.filter(file => !removed.has(file.id)).map(file => [file.id, file]));
      for (const file of files) merged.set(file.id, file);
      if (merged.size) store.put([...merged.values()], key);
      else store.delete(key);
    };
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
    transaction.onerror = () => reject(transaction.error);
  });
}

export async function clearStagedIssueFiles(key: string): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("files", "readwrite");
    transaction.objectStore("files").delete(key);
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
    transaction.onerror = () => reject(transaction.error);
  });
}

/**
 * Deletes every staged draft file in this browser. Sign-out calls it. Other
 * tabs close their connection on `versionchange`, so a blocked delete still
 * finishes once they do. Waits at most one second and never throws. Resolves
 * true only when the browser confirmed the deletion; otherwise the pending
 * marker makes the next open finish it first.
 */
export async function deleteStagedIssueFileStore(): Promise<boolean> {
  // Written before the first await: callers record the new owner right after
  // calling this, and a page closed in between must still delete the store.
  if (typeof indexedDB !== "undefined") setPendingDelete(true);
  const open = database;
  database = undefined;
  try { (await open)?.close(); } catch { /* The store never opened. */ }
  if (typeof indexedDB === "undefined") return true;
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), DELETE_WAIT_MS);
    const done = (deleted: boolean) => { clearTimeout(timer); resolve(deleted); };
    try {
      const request = requestDelete();
      request.addEventListener("success", () => done(true));
      request.addEventListener("error", () => done(false));
      request.addEventListener("blocked", () => done(false));
    } catch {
      done(false);
    }
  });
}
