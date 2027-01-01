import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTenantSessionRecoveryCoordinator,
  tenantSessionRecovery,
} from "@/lib/tenant-session-recovery";
import { isIntentionalAbortReason } from "@/lib/intentional-abort";
import { api, detachInflightGet } from "./client";
import { budgetsApi } from "./budgets";
import { costsApi } from "./costs";
import { toolsApi } from "./tools";
import { museInvitationsApi } from "./museInvitations";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

function errorResponse(body: unknown, status = 401) {
  return { ok: false, status, json: async () => body } as unknown as Response;
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("tenant-session recovery", () => {
  it("loads anonymous Dot consent despite concurrent protected background probes", async () => {
    const reload = vi.fn();
    const requestId = `pcmcp_request_${"a".repeat(43)}`;
    const recovery = createTenantSessionRecoveryCoordinator(reload, () => `/dot-connect/${requestId}`);
    vi.spyOn(tenantSessionRecovery, "recoverIfNeeded").mockImplementation(recovery.recoverIfNeeded);
    fetchMock.mockImplementation((url: string) => Promise.resolve(
      url.includes("/dot-mcp/requests/")
        ? jsonResponse({ id: requestId, agentConnection: true })
        : errorResponse({ error: "tenant_session_required" }),
    ));

    const background = api.get("/health");
    const consent = api.get(`/dot-mcp/requests/${requestId}`);
    await expect(background).rejects.toMatchObject({ status: 401 });
    await expect(consent).resolves.toEqual({ id: requestId, agentConnection: true });
    expect(reload).not.toHaveBeenCalled();
  });

  it("keeps concurrent failures pending and schedules one top-level reload", async () => {
    const reload = vi.fn();
    const recovery = createTenantSessionRecoveryCoordinator(reload);
    vi.spyOn(tenantSessionRecovery, "recoverIfNeeded").mockImplementation(recovery.recoverIfNeeded);
    fetchMock.mockResolvedValue(errorResponse({ error: "tenant_session_required" }));

    const first = api.post("/tenant-session-a", { value: 1 });
    const second = api.post("/tenant-session-b", { value: 2 });

    await vi.waitFor(() => {
      expect(tenantSessionRecovery.recoverIfNeeded).toHaveBeenCalledTimes(2);
      expect(reload).toHaveBeenCalledTimes(1);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    let settled = false;
    void Promise.all([first, second]).then(
      () => { settled = true; },
      () => { settled = true; },
    );
    await Promise.resolve();
    expect(settled).toBe(false);
  });

  it("preserves ApiError handling for an unrelated 401", async () => {
    fetchMock.mockResolvedValue(errorResponse({ error: "unauthorized" }));

    await expect(api.get("/ordinary-401")).rejects.toMatchObject({
      name: "ApiError",
      status: 401,
      code: "unauthorized",
      message: "Your session has ended. Sign in again to continue.",
    });

    fetchMock.mockResolvedValue(jsonResponse({ recovered: true }));
    await expect(api.get("/ordinary-401")).resolves.toEqual({ recovered: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("in-tab GET coalescing", () => {
  it("keeps fresh validation reads separate from older and concurrent requests", async () => {
    const old = deferred<Response>();
    fetchMock.mockReturnValueOnce(old.promise).mockResolvedValue(jsonResponse({ title: "Current C" }));
    const stale = api.get("/fresh-validation");
    const first = api.get("/fresh-validation", { cache: "no-store", fresh: true });
    const second = api.get("/fresh-validation", { cache: "no-store", fresh: true });
    const joined = api.get("/fresh-validation");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ cache: "no-store" });
    await expect(first).resolves.toEqual({ title: "Current C" });
    await expect(second).resolves.toEqual({ title: "Current C" });
    old.resolve(jsonResponse({ title: "Old A" }));
    await expect(stale).resolves.toEqual({ title: "Old A" });
    await expect(joined).resolves.toEqual({ title: "Old A" });
  });

  it("times out a caller without cancelling another and starts a fresh fetch on retry", async () => {
    vi.useFakeTimers();
    const first = deferred<Response>();
    fetchMock.mockReturnValueOnce(first.promise);
    const survivorController = new AbortController();
    const survivor = api.get("/deadline-shared", { signal: survivorController.signal });
    const timed = api.get("/deadline-shared", { timeoutMs: 100 }).catch(error => error);
    const sharedSignal = fetchMock.mock.calls[0][1].signal as AbortSignal;
    await vi.advanceTimersByTimeAsync(100);
    expect(await timed).toMatchObject({ status: 408, body: { error: "TIMEOUT" } });
    expect(sharedSignal.aborted).toBe(false);
    fetchMock.mockResolvedValueOnce(jsonResponse({ fresh: true }));
    await expect(api.get("/deadline-shared", { timeoutMs: 100 })).resolves.toEqual({ fresh: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    survivorController.abort();
    await expect(survivor).rejects.toMatchObject({ name: "AbortError" });
    expect(sharedSignal.aborted).toBe(true);
    first.resolve(jsonResponse({ stale: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds response-body reads and aborts the last caller's fetch", async () => {
    vi.useFakeTimers();
    const body = deferred<unknown>();
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: () => body.promise });
    const result = api.get("/deadline-body", { timeoutMs: 100 }).catch(error => error);
    const signal = fetchMock.mock.calls[0][1].signal as AbortSignal;
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toMatchObject({ status: 408 });
    expect(signal.aborted).toBe(true);
    body.resolve({ tooLate: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears a successful or cancelled caller's deadline", async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));
    await expect(api.get("/deadline-success", { timeoutMs: 100 })).resolves.toEqual({ ok: true });
    expect(vi.getTimerCount()).toBe(0);
    const controller = new AbortController();
    fetchMock.mockReturnValueOnce(deferred<Response>().promise);
    const result = api.get("/deadline-cancel", { signal: controller.signal, timeoutMs: 100 });
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shares one underlying fetch for identical in-flight GETs", async () => {
    const d = deferred<Response>();
    fetchMock.mockReturnValue(d.promise);

    const p1 = api.get("/coalesce-a");
    const p2 = api.get("/coalesce-a");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    d.resolve(jsonResponse({ value: 1 }));
    expect(await p1).toEqual({ value: 1 });
    expect(await p2).toEqual({ value: 1 });
  });

  it("issues a fresh fetch after the previous one settles", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ value: "x" }));
    await api.get("/coalesce-b");
    await api.get("/coalesce-b");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not coalesce different paths", async () => {
    fetchMock.mockReturnValue(deferred<Response>().promise);
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = api.get("/path-1", { signal: c1.signal });
    const p2 = api.get("/path-2", { signal: c2.signal });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Clean up the never-settling shared entries so the module map does not leak.
    c1.abort();
    c2.abort();
    await expect(p1).rejects.toMatchObject({ name: "AbortError" });
    await expect(p2).rejects.toMatchObject({ name: "AbortError" });
  });

  it("stops later callers joining a detached in-flight GET", async () => {
    // A GET issued under one account's session must not answer a caller that
    // runs after the account changed.
    const first = deferred<Response>();
    fetchMock.mockReturnValueOnce(first.promise);
    const previousAccount = api.get("/detach-me");

    detachInflightGet("/detach-me");

    const second = deferred<Response>();
    fetchMock.mockReturnValueOnce(second.promise);
    const currentAccount = api.get("/detach-me");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Each caller gets its own response, not the other's.
    first.resolve(jsonResponse({ companies: ["previous"] }));
    second.resolve(jsonResponse({ companies: ["current"] }));
    expect(await previousAccount).toEqual({ companies: ["previous"] });
    expect(await currentAccount).toEqual({ companies: ["current"] });
  });

  it("never coalesces mutations", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ ok: true }));
    await Promise.all([api.post("/mutate", { a: 1 }), api.post("/mutate", { a: 1 })]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("per-caller abort semantics", () => {
  it("aborting one caller rejects only that caller, not the shared fetch", async () => {
    const d = deferred<Response>();
    let sharedSignal: AbortSignal | undefined;
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      sharedSignal = init.signal ?? undefined;
      return d.promise;
    });

    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = api.get("/abort-a", { signal: c1.signal });
    const p2 = api.get("/abort-a", { signal: c2.signal });

    c1.abort();
    await expect(p1).rejects.toMatchObject({ name: "AbortError" });
    // The shared fetch is still alive because caller 2 has not aborted.
    expect(sharedSignal?.aborted).toBe(false);

    d.resolve(jsonResponse({ value: 2 }));
    expect(await p2).toEqual({ value: 2 });
  });

  it("aborts the shared fetch after all callers cancel and permits a fresh request", async () => {
    const d = deferred<Response>();
    let sharedSignal: AbortSignal | undefined;
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      sharedSignal = init.signal ?? undefined;
      return d.promise;
    });

    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = api.get("/abort-b", { signal: c1.signal });
    const p2 = api.get("/abort-b", { signal: c2.signal });

    c1.abort();
    c2.abort();
    await expect(p1).rejects.toMatchObject({ name: "AbortError" });
    await expect(p2).rejects.toMatchObject({ name: "AbortError" });
    expect(sharedSignal?.aborted).toBe(true);

    fetchMock.mockResolvedValueOnce(jsonResponse({ value: "fresh" }));
    const fresh = api.get("/abort-b");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await fresh).toEqual({ value: "fresh" });
  });

  it("marks the shared fetch's cancellation, whether every caller aborted or timed out", async () => {
    vi.useFakeTimers();
    fetchMock.mockReturnValue(deferred<Response>().promise);
    const controller = new AbortController();
    const aborted = api.get("/intentional-abort", { signal: controller.signal });
    const timed = api.get("/intentional-timeout", { timeoutMs: 100 }).catch(error => error);
    const [abortedSignal, timedSignal] = fetchMock.mock.calls.map(([, init]) => init.signal as AbortSignal);

    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(100);
    expect(await timed).toMatchObject({ status: 408 });

    expect(abortedSignal.reason).toMatchObject({ name: "AbortError" });
    expect(isIntentionalAbortReason(abortedSignal.reason)).toBe(true);
    expect(isIntentionalAbortReason(timedSignal.reason)).toBe(true);
    expect(isIntentionalAbortReason(controller.signal.reason)).toBe(false);
  });

  it("rejects immediately if the caller signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(api.get("/already-aborted", { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("request timeouts for mutations", () => {
  it("times out a stalled POST with a transient 408 and clears its timer on settle or abort", async () => {
    vi.useFakeTimers();
    fetchMock.mockReturnValueOnce(deferred<Response>().promise);
    const stalled = api.post("/stalled-post", { ok: true }, { timeoutMs: 100 }).catch((error) => error);
    const signal = fetchMock.mock.calls[0][1].signal as AbortSignal;
    expect(signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(100);
    expect(await stalled).toMatchObject({ status: 408, body: { error: "TIMEOUT" } });
    expect(signal.aborted).toBe(true);
    expect(isIntentionalAbortReason(signal.reason)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));
    await expect(api.post("/fast-post", { ok: true }, { timeoutMs: 100 })).resolves.toEqual({ ok: true });
    expect(vi.getTimerCount()).toBe(0);

    const caller = new AbortController();
    fetchMock.mockReturnValueOnce(deferred<Response>().promise);
    const aborted = api.post("/aborted-post", { ok: true }, { signal: caller.signal, timeoutMs: 100 });
    caller.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("times out a DELETE called with timeout-only options without treating options as a body", async () => {
    vi.useFakeTimers();
    fetchMock.mockReturnValueOnce(deferred<Response>().promise);
    const stalled = api.delete("/stalled-delete", { timeoutMs: 100 }).catch((error) => error);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/stalled-delete");
    expect(init.body).toBeUndefined();
    const signal = init.signal as AbortSignal;
    expect(signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(100);
    expect(await stalled).toMatchObject({ status: 408, body: { error: "TIMEOUT" } });
    expect(signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});


describe("managed-account request isolation", () => {
  it("does not share a previous viewing user's pending account response", async () => {
    const previous = deferred<Response>();
    const current = deferred<Response>();
    fetchMock.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise);
    const previousUser = toolsApi.listAggregatorApps("shared-gateway");
    const currentUser = toolsApi.listAggregatorApps("shared-gateway");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.every(([, options]) => options.cache === "no-store")).toBe(true);
    current.resolve(jsonResponse({ apps: ["current-user-account"] }));
    previous.resolve(jsonResponse({ apps: ["previous-user-account"] }));
    expect(await currentUser).toEqual({ apps: ["current-user-account"] });
    expect(await previousUser).toEqual({ apps: ["previous-user-account"] });
  });

  it("forwards AbortSignal through costsApi, budgetsApi.overview (with scope filters), and toolsApi.listAggregatorApps", async () => {
    fetchMock.mockImplementation(() => deferred<Response>().promise);

    const c1 = new AbortController();
    const p1 = costsApi.byProject("company-1", "2026-06-01", "2026-06-30", { signal: c1.signal });
    const c2 = new AbortController();
    const p2 = budgetsApi.overview("company-1", {
      scopeType: "agent",
      scopeId: "11111111-1111-4111-8111-111111111111",
      signal: c2.signal,
    });
    const c3 = new AbortController();
    const p3 = toolsApi.listAggregatorApps("gateway-1", { signal: c3.signal });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[1]![0]).toBe(
      "/api/companies/company-1/budgets/overview?scopeType=agent&scopeId=11111111-1111-4111-8111-111111111111",
    );

    const signals = fetchMock.mock.calls.map(([, init]) => init.signal as AbortSignal);
    expect(signals.every((s) => !s.aborted)).toBe(true);

    c1.abort();
    c2.abort();
    c3.abort();

    await expect(p1).rejects.toMatchObject({ name: "AbortError" });
    await expect(p2).rejects.toMatchObject({ name: "AbortError" });
    await expect(p3).rejects.toMatchObject({ name: "AbortError" });
    expect(signals.every((s) => s.aborted)).toBe(true);
  });
});

describe("Muse operator request isolation", () => {
  it.each([
    ["invitation resume", () => museInvitationsApi.resume("company")],
    ["connection evidence", () => museInvitationsApi.connection("company", "agent")],
  ] as const)("does not join the previous operator's %s request", async (_name, read) => {
    const previous = deferred<Response>();
    const current = deferred<Response>();
    fetchMock.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise);
    const previousOperator = read();
    const currentOperator = read();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.every(([, options]) => options.cache === "no-store")).toBe(true);
    current.resolve(jsonResponse({ operator: "current" }));
    previous.resolve(jsonResponse({ operator: "previous" }));
    expect(await currentOperator).toEqual({ operator: "current" });
    expect(await previousOperator).toEqual({ operator: "previous" });
  });
});
