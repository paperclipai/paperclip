import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detachInflightGets } from "./client";
import { heartbeatsApi } from "./heartbeats";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function logResponse(runId: string, content: string, nextOffset?: number): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      runId,
      store: "local_file",
      logRef: `${runId}.ndjson`,
      content,
      ...(nextOffset !== undefined ? { nextOffset } : {}),
    }),
  } as unknown as Response;
}

const fetchMock = vi.fn();

beforeEach(() => {
  detachInflightGets();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  detachInflightGets();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("heartbeatsApi.log in-flight coalescing", () => {
  it("coalesces concurrent identical log requests into a single fetch including offset=0 alignStartToRecord", async () => {
    const pending = createDeferred<Response>();
    fetchMock.mockReturnValueOnce(pending.promise);

    const p1 = heartbeatsApi.log("run-coalesce", 0, 256000);
    const p2 = heartbeatsApi.log("run-coalesce", 0, 256000);
    const p3 = heartbeatsApi.log("run-coalesce", 0, 256000, { alignStartToRecord: true });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/heartbeat-runs/run-coalesce/log?offset=0&limitBytes=256000");

    pending.resolve(logResponse("run-coalesce", "line-1\n", 7));
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toEqual({
      runId: "run-coalesce",
      store: "local_file",
      logRef: "run-coalesce.ndjson",
      content: "line-1\n",
      nextOffset: 7,
    });
    expect(r2).toEqual(r1);
    expect(r3).toEqual(r1);
  });

  it("rejects only the aborted subscriber while keeping the shared fetch alive for remaining subscribers", async () => {
    const pending = createDeferred<Response>();
    let sharedSignal: AbortSignal | undefined;
    fetchMock.mockImplementationOnce((_url: string, init?: RequestInit) => {
      sharedSignal = init?.signal ?? undefined;
      return pending.promise;
    });

    const c1 = new AbortController();
    const c2 = new AbortController();

    const p1 = heartbeatsApi.log("run-partial-abort", 0, 256000, { signal: c1.signal });
    const p2 = heartbeatsApi.log("run-partial-abort", 0, 256000, { signal: c2.signal });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    c1.abort();

    await expect(p1).rejects.toMatchObject({ name: "AbortError" });
    expect(sharedSignal?.aborted).toBe(false);

    pending.resolve(logResponse("run-partial-abort", "survived\n", 9));
    await expect(p2).resolves.toMatchObject({ content: "survived\n", nextOffset: 9 });
  });

  it("aborts the shared fetch only after all subscribers abort and allows a fresh request afterward", async () => {
    const pending = createDeferred<Response>();
    let sharedSignal: AbortSignal | undefined;
    fetchMock.mockImplementationOnce((_url: string, init?: RequestInit) => {
      sharedSignal = init?.signal ?? undefined;
      return pending.promise;
    });

    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = heartbeatsApi.log("run-all-abort", 0, 256000, { signal: c1.signal });
    const p2 = heartbeatsApi.log("run-all-abort", 0, 256000, { signal: c2.signal });

    c1.abort();
    await expect(p1).rejects.toMatchObject({ name: "AbortError" });
    expect(sharedSignal?.aborted).toBe(false);

    c2.abort();
    await expect(p2).rejects.toMatchObject({ name: "AbortError" });
    expect(sharedSignal?.aborted).toBe(true);

    fetchMock.mockResolvedValueOnce(logResponse("run-all-abort", "fresh-after-abort\n", 18));
    await expect(heartbeatsApi.log("run-all-abort", 0, 256000)).resolves.toMatchObject({
      content: "fresh-after-abort\n",
      nextOffset: 18,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects immediately without fetching when given an already-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      heartbeatsApi.log("run-pre-aborted", 0, 256000, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("triggers a fresh fetch after the previous in-flight request settles", async () => {
    fetchMock
      .mockResolvedValueOnce(logResponse("run-settle", "chunk-1\n", 8))
      .mockResolvedValueOnce(logResponse("run-settle", "chunk-2\n", 16));

    const first = await heartbeatsApi.log("run-settle", 0, 256000);
    const second = await heartbeatsApi.log("run-settle", 0, 256000);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(first.content).toBe("chunk-1\n");
    expect(second.content).toBe("chunk-2\n");
  });

  it("does not join a previous account's in-flight log fetch after detachInflightGets", async () => {
    const previousAccount = createDeferred<Response>();
    const currentAccount = createDeferred<Response>();
    fetchMock
      .mockReturnValueOnce(previousAccount.promise)
      .mockReturnValueOnce(currentAccount.promise);

    const pPrevious = heartbeatsApi.log("run-account-switch", 0, 256000);
    detachInflightGets();
    const pCurrent = heartbeatsApi.log("run-account-switch", 0, 256000);

    expect(fetchMock).toHaveBeenCalledTimes(2);

    previousAccount.resolve(logResponse("run-account-switch", "prev-account\n", 13));
    currentAccount.resolve(logResponse("run-account-switch", "curr-account\n", 13));

    expect((await pPrevious).content).toBe("prev-account\n");
    expect((await pCurrent).content).toBe("curr-account\n");
  });

  it("does not coalesce requests with different runId, offset, limitBytes, or non-zero alignStartToRecord", async () => {
    fetchMock.mockImplementation(() => createDeferred<Response>().promise);

    const controllers = Array.from({ length: 5 }, () => new AbortController());
    const promises = [
      heartbeatsApi.log("run-diff-a", 0, 256000, { signal: controllers[0]!.signal }),
      heartbeatsApi.log("run-diff-b", 0, 256000, { signal: controllers[1]!.signal }),
      heartbeatsApi.log("run-diff-a", 100, 256000, { signal: controllers[2]!.signal }),
      heartbeatsApi.log("run-diff-a", 0, 64000, { signal: controllers[3]!.signal }),
      heartbeatsApi.log("run-diff-a", 100, 256000, { signal: controllers[4]!.signal, alignStartToRecord: true }),
    ];

    expect(fetchMock).toHaveBeenCalledTimes(5);

    for (const c of controllers) c.abort();
    await Promise.allSettled(promises);
  });
});
