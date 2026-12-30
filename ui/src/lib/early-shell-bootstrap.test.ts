// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { authApi } from "@/api/auth";
import { healthApi } from "@/api/health";
import { OUTAGE_SIMULATOR_STORAGE_KEY } from "@/api/client";
import { DEVICE_STORAGE_KEYS } from "./device-storage";
import { EARLY_SHELL_BOOTSTRAP_FRESH_MS } from "./early-shell-bootstrap";
import {
  EARLY_HEALTH_BOOTSTRAP_GLOBAL,
  EARLY_SESSION_BOOTSTRAP_GLOBAL,
} from "./issue-detail-preload-events";

function setEarlyGlobal(key: string, value: unknown) {
  (window as unknown as Record<string, unknown>)[key] = value;
}

function clearEarlyGlobals() {
  delete (window as unknown as Record<string, unknown>)[EARLY_HEALTH_BOOTSTRAP_GLOBAL];
  delete (window as unknown as Record<string, unknown>)[EARLY_SESSION_BOOTSTRAP_GLOBAL];
}

afterEach(() => {
  clearEarlyGlobals();
  window.localStorage.removeItem(DEVICE_STORAGE_KEYS.localOperatorToken);
  window.localStorage.removeItem(OUTAGE_SIMULATOR_STORAGE_KEY);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("early shell bootstrap adoption", () => {
  it("adopts a fresh early /api/health payload once and hits the network on subsequent calls", async () => {
    const health = { status: "ok" as const, deploymentMode: "authenticated" as const, bootstrapStatus: "ready" as const };
    setEarlyGlobal(EARLY_HEALTH_BOOTSTRAP_GLOBAL, {
      startedAt: Date.now(),
      promise: Promise.resolve(health),
    });
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ ...health, version: "fresh" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(healthApi.get()).resolves.toEqual(health);
    expect(fetchMock).not.toHaveBeenCalled();

    await expect(healthApi.get()).resolves.toEqual({ ...health, version: "fresh" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to network /api/health when early entry is stale, null, requires local operator sign-in, or a local operator token is present", async () => {
    const freshHealth = { status: "ok" as const, deploymentMode: "local_trusted" as const };
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(Response.json(freshHealth)));
    vi.stubGlobal("fetch", fetchMock);

    setEarlyGlobal(EARLY_HEALTH_BOOTSTRAP_GLOBAL, {
      startedAt: Date.now() - EARLY_SHELL_BOOTSTRAP_FRESH_MS - 1,
      promise: Promise.resolve({ status: "ok", deploymentMode: "authenticated" }),
    });
    await expect(healthApi.get()).resolves.toEqual(freshHealth);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    setEarlyGlobal(EARLY_HEALTH_BOOTSTRAP_GLOBAL, {
      startedAt: Date.now(),
      promise: Promise.resolve({ status: "ok", localOperatorSignInRequired: true }),
    });
    await expect(healthApi.get()).resolves.toEqual(freshHealth);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    window.localStorage.setItem(DEVICE_STORAGE_KEYS.localOperatorToken, "op-token");
    setEarlyGlobal(EARLY_HEALTH_BOOTSTRAP_GLOBAL, {
      startedAt: Date.now(),
      promise: Promise.resolve({ status: "ok", deploymentMode: "authenticated" }),
    });
    await expect(healthApi.get()).resolves.toEqual(freshHealth);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("adopts a fresh early /api/auth/get-session payload once with boardBootstrap and hits the network on subsequent calls", async () => {
    const session = {
      session: { id: "s1", userId: "u1" },
      user: { id: "u1", email: "user@example.com", name: "User", image: null },
      boardBootstrap: {
        userId: "u1",
        companies: [],
        boardAccess: { userId: "u1", isInstanceAdmin: false, companyIds: ["c1"] },
        workspacePreference: { userId: "u1", coordinatorWorkspaceEnabled: true, timeZone: null, submitWithModEnter: null, updatedAt: null },
      },
    };
    setEarlyGlobal(EARLY_SESSION_BOOTSTRAP_GLOBAL, {
      startedAt: Date.now(),
      promise: Promise.resolve(session),
    });
    const fetchMock = vi.fn().mockResolvedValue(Response.json(session));
    vi.stubGlobal("fetch", fetchMock);

    await expect(authApi.getSession()).resolves.toEqual(session);
    expect(fetchMock).not.toHaveBeenCalled();

    await expect(authApi.getSession()).resolves.toEqual(session);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to network /api/auth/get-session when early payload is null (e.g. unauthenticated 401) or stale", async () => {
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      })),
    );
    vi.stubGlobal("fetch", fetchMock);

    setEarlyGlobal(EARLY_SESSION_BOOTSTRAP_GLOBAL, {
      startedAt: Date.now(),
      promise: Promise.resolve(null),
    });
    await expect(authApi.getSession()).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    setEarlyGlobal(EARLY_SESSION_BOOTSTRAP_GLOBAL, {
      startedAt: Date.now() - EARLY_SHELL_BOOTSTRAP_FRESH_MS - 1,
      promise: Promise.resolve({
        session: { id: "s1", userId: "u1" },
        user: { id: "u1", email: "user@example.com", name: "User", image: null },
      }),
    });
    await expect(authApi.getSession()).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("skips early adoption while a dev/QA simulated outage is active", async () => {
    window.localStorage.setItem(OUTAGE_SIMULATOR_STORAGE_KEY, "503:tenant_app_unavailable");
    setEarlyGlobal(EARLY_HEALTH_BOOTSTRAP_GLOBAL, {
      startedAt: Date.now(),
      promise: Promise.resolve({ status: "ok", deploymentMode: "authenticated" }),
    });
    setEarlyGlobal(EARLY_SESSION_BOOTSTRAP_GLOBAL, {
      startedAt: Date.now(),
      promise: Promise.resolve({
        session: { id: "s1", userId: "u1" },
        user: { id: "u1", email: "user@example.com", name: "User", image: null },
      }),
    });

    await expect(healthApi.get()).rejects.toThrow();
    await expect(authApi.getSession()).rejects.toThrow();
  });

  it("falls back to network if an early promise stalls past the freshness deadline", async () => {
    vi.useFakeTimers();
    const freshHealth = { status: "ok" as const, deploymentMode: "local_trusted" as const };
    const fetchMock = vi.fn().mockResolvedValue(Response.json(freshHealth));
    vi.stubGlobal("fetch", fetchMock);

    setEarlyGlobal(EARLY_HEALTH_BOOTSTRAP_GLOBAL, {
      startedAt: Date.now(),
      promise: new Promise(() => {}),
    });

    const pending = healthApi.get();
    await vi.advanceTimersByTimeAsync(EARLY_SHELL_BOOTSTRAP_FRESH_MS);
    await expect(pending).resolves.toEqual(freshHealth);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
