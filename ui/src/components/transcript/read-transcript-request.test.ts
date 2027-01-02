// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyError, describeError } from "@/api/errors";
import { createConnectivityStore } from "@/lib/connectivity";
import { fetchCachedTerminalRunRead, runLogPageQueryKey } from "@/lib/heartbeat-run-cache";
import { createAppQueryClient, shouldReportQueryError } from "@/lib/query-client";
import { readTranscriptRequest, TRANSCRIPT_REQUEST_TIMEOUT_MS } from "./read-transcript-request";

const never = <T,>() => new Promise<T>(() => undefined);

describe("readTranscriptRequest", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects a read that outlives the limit with a transient timeout, not a Sentry event", async () => {
    const result = readTranscriptRequest(never, new AbortController().signal);
    const settled = result.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(TRANSCRIPT_REQUEST_TIMEOUT_MS);
    const error = await settled;

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Run history took too long to load. Retry to load it.");
    expect(classifyError(error)).toBe("transient");
    expect(shouldReportQueryError(error)).toBe(false);
    expect(describeError(error).title).toBe("Request timed out");
  });

  it("aborts the underlying request when it times out", async () => {
    let requestSignal: AbortSignal | undefined;
    const result = readTranscriptRequest((signal) => {
      requestSignal = signal;
      return never();
    }, new AbortController().signal);
    const settled = result.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(TRANSCRIPT_REQUEST_TIMEOUT_MS);
    await settled;

    expect(requestSignal?.aborted).toBe(true);
  });

  it("keeps a real read failure reportable", async () => {
    const failure = new Error("Log store returned malformed content");
    await expect(readTranscriptRequest(() => Promise.reject(failure), new AbortController().signal)).rejects.toBe(failure);
    expect(shouldReportQueryError(failure)).toBe(true);
  });

  it("does not report a timed-out cached run log page to Sentry", async () => {
    const reportError = vi.fn();
    const connectivity = createConnectivityStore({ probe: async () => ({ reachable: true }), browserOnline: true });
    const client = createAppQueryClient({ connectivity, reportError });
    const failure = new Error("Log store returned malformed content");
    await expect(
      fetchCachedTerminalRunRead(client, runLogPageQueryKey("run-1", "log-ref", 1024, 0, 1), new AbortController().signal, () =>
        Promise.reject(failure),
      ),
    ).rejects.toBe(failure);
    expect(reportError).toHaveBeenCalledTimes(1);
    reportError.mockClear();

    const queryKey = runLogPageQueryKey("run-1", "log-ref", 1024, 0, 256_000);
    const read = fetchCachedTerminalRunRead(client, queryKey, new AbortController().signal, (signal) =>
      readTranscriptRequest(never, signal),
    ).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(TRANSCRIPT_REQUEST_TIMEOUT_MS);

    expect(classifyError(await read)).toBe("transient");
    expect(reportError).not.toHaveBeenCalled();
    expect(connectivity.getSnapshot().status).toBe("online");
    client.clear();
  });
});
