import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
const mocks = vi.hoisted(() => ({
  accounts: vi.fn(),
  credential: vi.fn(),
  refresh: vi.fn(),
  codex: vi.fn(),
  claude: vi.fn(),
  adapters: vi.fn(),
}));
vi.mock("../services/ai-connections.js", () => ({
  aiConnectionService: () => ({
    quotaAccounts: mocks.accounts,
    credential: mocks.credential,
    refreshQuotaCredential: mocks.refresh,
  }),
}));
vi.mock("../adapters/registry.js", () => ({
  listServerAdapters: mocks.adapters,
}));
vi.mock("@paperclipai/adapter-codex-local/server", () => ({
  fetchCodexQuota: mocks.codex,
}));
vi.mock("@paperclipai/adapter-claude-local/server", () => ({
  fetchClaudeQuota: mocks.claude,
}));
import { fetchCompanyQuotaWindows } from "../services/quota-windows.js";
import { idleWorkSnapshot } from "../services/task-admission.js";

let revision = 1;
const db = {
  select: () => ({
    from: () => ({
      leftJoin: () => ({
      leftJoin: () => ({
      where: async () => [
        {
          id: "secret",
          updatedAt: new Date(0),
          latestVersion: revision,
          status: "active",
        },
      ],
      }),
      }),
    }),
  }),
} as unknown as Db;
const account = (id: string, provider = "openai", status = "connected") => ({
  connection: { id, updatedAt: new Date(0) },
  grant: {
    id,
    updatedAt: new Date(0),
    credentialSecretRefs: [{ secretId: "secret" }],
  },
  summary: { provider, name: id, status },
});
describe("connected account quotas", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    revision = 1;
    mocks.refresh.mockRejectedValue(new Error("authentication_required"));
    mocks.credential.mockResolvedValue(
      JSON.stringify({
        tokens: { access_token: "private-token", account_id: "actual-account" },
      }),
    );
    mocks.codex.mockResolvedValue([
      { label: "5h", usedPercent: 0.5, resetsAt: null, valueLabel: null },
    ]);
  });
  afterEach(() => vi.useRealTimers());
  it("uses the selected account without invoking a local CLI or fallback login", async () => {
    mocks.accounts.mockResolvedValue([account("remote-codex")]);
    const result = await fetchCompanyQuotaWindows(db, "company-1", "user-1");
    expect(mocks.accounts).toHaveBeenCalledWith("company-1", "user-1");
    expect(mocks.codex).toHaveBeenCalledWith("private-token", "actual-account", expect.any(AbortSignal));
    expect(mocks.adapters).not.toHaveBeenCalled();
    expect(result[0]).toMatchObject({
      ok: true,
      accountLabel: "remote-codex",
      source: "managed-connection",
    });
    expect(result[0].capturedAt).toBeDefined();
    expect(JSON.stringify(result)).not.toContain("private-token");
  });
  it("deduplicates account requests and invalidates on credential revision", async () => {
    mocks.accounts.mockResolvedValue([account("cached-codex")]);
    const [a, b] = await Promise.all([
      fetchCompanyQuotaWindows(db, "company-2", "user-2"),
      fetchCompanyQuotaWindows(db, "company-2", "user-2"),
    ]);
    expect(mocks.codex).toHaveBeenCalledTimes(1);
    expect(a[0].capturedAt).toBe(b[0].capturedAt);
    revision++;
    const next = await fetchCompanyQuotaWindows(db, "company-2", "user-2");
    expect(mocks.codex).toHaveBeenCalledTimes(2);
    expect(next[0].accountKey).not.toBe(a[0].accountKey);
  });
  it("keeps two accounts for the same provider separate", async () => {
    mocks.accounts.mockResolvedValue([account("first"), account("second")]);
    const result = await fetchCompanyQuotaWindows(db, "company-3", "user-3");
    expect(result).toHaveLength(2);
    expect(result[0].accountKey).not.toBe(result[1].accountKey);
  });
  it("does not expose failures and marks authentication failures for stale-window removal", async () => {
    mocks.accounts.mockResolvedValue([account("expired")]);
    mocks.codex.mockRejectedValue(
      new Error("401 private-token raw provider diagnostics"),
    );
    const [result] = await fetchCompanyQuotaWindows(db, "company-4", "user-4");
    expect(result.errorFamily).toBe("authentication_required");
    expect(result.windows).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("private-token");
  });
  it("does not read revoked credentials or use the server login for an unconnected remote account", async () => {
    mocks.accounts.mockResolvedValue([account("revoked", "openai", "revoked")]);
    const [result] = await fetchCompanyQuotaWindows(db, "company-5", "user-5");
    expect(result.errorFamily).toBe("credentials_unavailable");
    expect(mocks.credential).not.toHaveBeenCalled();
    mocks.accounts.mockResolvedValue([]);
    const empty = await fetchCompanyQuotaWindows(db, "company-5", "user-5");
    expect(
      empty.every((row) => row.errorFamily === "credentials_unavailable"),
    ).toBe(true);
    expect(mocks.adapters).not.toHaveBeenCalled();
  });
  it("uses a managed Claude OAuth credential and keeps failed reads private", async () => {
    mocks.accounts.mockResolvedValue([account("claude-account", "anthropic")]);
    mocks.credential.mockResolvedValue("claude-private-oauth");
    mocks.claude.mockResolvedValue([
      { label: "Weekly", usedPercent: 12, resetsAt: null, valueLabel: null },
    ]);
    const [result] = await fetchCompanyQuotaWindows(db, "company-6", "user-6");
    expect(result.ok).toBe(true);
    expect(mocks.claude).toHaveBeenCalledWith("claude-private-oauth", expect.any(AbortSignal));
    mocks.accounts.mockResolvedValue([account("secret-failure")]);
    mocks.credential.mockRejectedValue(
      new Error("private credential store failure"),
    );
    const [failed] = await fetchCompanyQuotaWindows(db, "company-6", "user-6");
    expect(failed.errorFamily).toBe("provider_unavailable");
    expect(JSON.stringify(failed)).not.toContain("private credential");
  });
  it("reads quota for a verified login without an optional account ID", async () => {
    mocks.accounts.mockResolvedValue([account("missing-identity")]);
    mocks.credential.mockResolvedValue(
      JSON.stringify({ accessToken: "private" }),
    );
    const [result] = await fetchCompanyQuotaWindows(db, "company-7", "user-7");
    expect(result.ok).toBe(true);
    expect(mocks.codex).toHaveBeenCalledWith("private", null, expect.any(AbortSignal));
  });
  it("distinguishes permission errors from revoked credentials", async () => {
    mocks.accounts.mockResolvedValue([account("permission-error")]);
    mocks.codex.mockRejectedValueOnce(new Error("chatgpt wham api returned 403"));
    const [result] = await fetchCompanyQuotaWindows(db, "permission-company", "user");
    expect(result.errorFamily).toBe("permission_denied");
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
  it("refreshes an expired selected credential once before retrying quota", async () => {
    mocks.accounts.mockResolvedValue([account("refresh-account")]);
    mocks.codex.mockRejectedValueOnce(new Error("chatgpt wham api returned 401"));
    mocks.refresh.mockImplementationOnce(async () => {
      const value = JSON.stringify({ tokens: { access_token: "new-token", account_id: "same-account" } });
      revision++;
      mocks.credential.mockResolvedValue(value);
      return value;
    });
    const [result] = await fetchCompanyQuotaWindows(db, "refresh-company", "user");
    expect(result.ok).toBe(true);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(mocks.codex).toHaveBeenLastCalledWith("new-token", "same-account", expect.any(AbortSignal));
    expect(JSON.stringify(result)).not.toContain("new-token");
    const again = await fetchCompanyQuotaWindows(db, "refresh-company", "user");
    expect(again[0]).toEqual(result);
    expect(mocks.codex).toHaveBeenCalledTimes(2); // initial 401 and one refreshed read

  });
  it("does not cache a quota read under a credential revision that changed during resolution", async () => {
    mocks.accounts.mockResolvedValue([account("rotating-during-refresh")]);
    mocks.codex.mockRejectedValueOnce(new Error("401"));
    mocks.refresh.mockResolvedValue(JSON.stringify({ accessToken: "refreshed" }));
    mocks.credential.mockResolvedValueOnce(JSON.stringify({ accessToken: "expired" })).mockImplementationOnce(async () => {
      revision++;
      return JSON.stringify({ accessToken: "changed-again" });
    });
    const [result] = await fetchCompanyQuotaWindows(db, "changing-revision", "user");
    expect(result).toMatchObject({ ok: false, errorFamily: "provider_unavailable" });
    expect(mocks.codex).toHaveBeenCalledTimes(1);
  });

  it("bounds a stalled credential lookup and preserves its account identity", async () => {
    vi.useFakeTimers();
    mocks.accounts.mockResolvedValue([account("stalled")]);
    let finish!: (value: string) => void;
    mocks.credential.mockReturnValue(new Promise<string>(resolve => { finish = resolve; }));
    const pending = fetchCompanyQuotaWindows(db, "company-8", "user-8");
    await vi.advanceTimersByTimeAsync(20_001);
    const [result] = await pending;
    expect(result).toMatchObject({
      ok: false,
      accountLabel: "stalled",
      windows: [],
    });
    expect(result.accountKey).toBeTruthy();
    expect(result.error).not.toContain("timed out");
    finish(JSON.stringify({ accessToken: "fixture" }));
    await vi.advanceTimersByTimeAsync(0);
  });

  it("retains the actual credential refresh after its HTTP quota deadline expires", async () => {
    vi.useFakeTimers();
    const before = idleWorkSnapshot();
    mocks.accounts.mockResolvedValue([account("tracked-refresh")]);
    mocks.codex.mockRejectedValueOnce(new Error("401"));
    let finish!: (value: string) => void;
    mocks.refresh.mockReturnValue(new Promise<string>(resolve => { finish = resolve; }));
    const pending = fetchCompanyQuotaWindows(db, "tracked-company", "tracked-user");
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.refresh).toHaveBeenCalledOnce();
      expect(idleWorkSnapshot().active).toBe(before.active + 1);
      await vi.advanceTimersByTimeAsync(20_001);
      expect((await pending)[0].ok).toBe(false);
      expect(idleWorkSnapshot().active).toBe(before.active + 1);
    } finally {
      finish(JSON.stringify({ accessToken: "fixture" }));
      await vi.advanceTimersByTimeAsync(0);
      await pending;
    }
    expect(idleWorkSnapshot().active).toBe(before.active);
    expect(idleWorkSnapshot().generation).toBe(before.generation + 2);
  });
  it("does not start a provider request when a credential resolves after its deadline", async () => {
    vi.useFakeTimers();
    mocks.accounts.mockResolvedValue([account("late-credential")]);
    let resolveCredential!: (value: string) => void;
    mocks.credential.mockReturnValue(new Promise<string>((resolve) => { resolveCredential = resolve; }));
    const pending = fetchCompanyQuotaWindows(db, "late-company", "late-user");
    await vi.advanceTimersByTimeAsync(20_001);
    expect((await pending)[0].ok).toBe(false);
    resolveCredential(JSON.stringify({ accessToken: "private", accountId: "actual" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.codex).not.toHaveBeenCalled();
  });

  it("cancels an active provider read when the account deadline expires", async () => {
    vi.useFakeTimers();
    mocks.accounts.mockResolvedValue([account("slow-provider")]);
    let signal!: AbortSignal;
    mocks.codex.mockImplementation((_token, _id, abortSignal) => {
      signal = abortSignal;
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    });
    const pending = fetchCompanyQuotaWindows(db, "slow-company", "slow-user");
    await vi.advanceTimersByTimeAsync(20_001);
    expect((await pending)[0].ok).toBe(false);
    expect(signal.aborted).toBe(true);
  });

  it("limits account probes to four concurrent requests and preserves account order for both foreground and stale background refreshes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T03:00:00.000Z"));
    mocks.accounts.mockResolvedValue(
      Array.from({ length: 9 }, (_, i) => account(`parallel-${i}`)),
    );
    mocks.credential.mockResolvedValue(
      JSON.stringify({ accessToken: "private", accountId: "actual" }),
    );
    let active = 0;
    let maximum = 0;
    mocks.codex.mockImplementation(async () => {
      active++;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return [];
    });
    const pending = fetchCompanyQuotaWindows(db, "company-9", "user-9");
    await vi.advanceTimersByTimeAsync(50);
    const results = await pending;
    expect(maximum).toBe(4);
    expect(results.map((row) => row.accountLabel)).toEqual(
      Array.from({ length: 9 }, (_, i) => `parallel-${i}`),
    );

    // Advance into the stale-while-revalidate window (180s-300s): all 9 stale
    // accounts return immediately while their background refreshes stay capped at 4.
    active = 0;
    maximum = 0;
    mocks.codex.mockClear();
    await vi.advanceTimersByTimeAsync(181_000);
    const staleResults = await fetchCompanyQuotaWindows(db, "company-9", "user-9");
    expect(staleResults.map((row) => row.accountLabel)).toEqual(
      Array.from({ length: 9 }, (_, i) => `parallel-${i}`),
    );
    await vi.advanceTimersByTimeAsync(50);
    expect(mocks.codex).toHaveBeenCalledTimes(9);
    expect(maximum).toBe(4);

    // Mixed uncached + stale accounts also share the same 4-probe concurrency cap.
    active = 0;
    maximum = 0;
    mocks.codex.mockClear();
    mocks.accounts.mockResolvedValue([
      ...Array.from({ length: 5 }, (_, i) => account(`parallel-${i}`)),
      ...Array.from({ length: 5 }, (_, i) => account(`mixed-fresh-${i}`)),
    ]);
    await vi.advanceTimersByTimeAsync(181_000);
    const mixedPending = fetchCompanyQuotaWindows(db, "company-9", "user-9");
    await vi.advanceTimersByTimeAsync(50);
    const mixedResults = await mixedPending;
    expect(mixedResults).toHaveLength(10);
    expect(mocks.codex).toHaveBeenCalledTimes(10);
    expect(maximum).toBe(4);
  });

  it("cancels a still-queued background refresh when the stale window expires and runs a foreground probe instead", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T05:00:00.000Z"));
    // Seed 5 accounts so all 5 enter the stale window together; 4 occupy slots, 1 stays queued.
    const accs = Array.from({ length: 5 }, (_, i) => account(`queued-exp-${i}`));
    mocks.accounts.mockResolvedValue(accs);
    mocks.codex.mockResolvedValue([
      { label: "5h", usedPercent: 0.1, resetsAt: null, valueLabel: null },
    ]);
    const seeded = await fetchCompanyQuotaWindows(db, "queued-exp-company", "queued-exp-user");
    expect(seeded).toHaveLength(5);
    expect(mocks.codex).toHaveBeenCalledTimes(5);

    // At 295s (still inside 300s stale window), trigger background refresh for all 5.
    // The first 4 block on deferred promises, leaving the 5th queued.
    const resolvers: Array<(w: Array<{ label: string; usedPercent: number; resetsAt: null; valueLabel: null }>) => void> = [];
    mocks.codex.mockImplementation(() => new Promise((resolve) => { resolvers.push(resolve); }));
    await vi.advanceTimersByTimeAsync(295_000);
    await fetchCompanyQuotaWindows(db, "queued-exp-company", "queued-exp-user");
    await vi.advanceTimersByTimeAsync(0);
    expect(resolvers).toHaveLength(4); // 4 active, 5th still queued

    // Advance past 300s (to 301s) and request the 5th account in foreground:
    // its queued background job is cancelled and a foreground probe runs once a slot frees.
    await vi.advanceTimersByTimeAsync(6_000);
    mocks.accounts.mockResolvedValue([accs[4]!]);
    const fgPending = fetchCompanyQuotaWindows(db, "queued-exp-company", "queued-exp-user");
    await vi.advanceTimersByTimeAsync(0);

    // Finish the 4 active background probes; only 1 probe (the foreground one) should run for accs[4].
    for (const r of resolvers.splice(0, 4)) {
      r([{ label: "5h", usedPercent: 0.2, resetsAt: null, valueLabel: null }]);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(resolvers).toHaveLength(1);
    resolvers[0]!([{ label: "5h", usedPercent: 0.9, resetsAt: null, valueLabel: null }]);
    const fgResult = await fgPending;
    expect(fgResult[0].ok).toBe(true);
    expect(fgResult[0].windows[0]?.usedPercent).toBe(0.9);
    // Total probes after seeding: 4 background + 1 foreground (queued duplicate was cancelled).
    expect(mocks.codex).toHaveBeenCalledTimes(10);
  });

  it("coalesces a queued foreground probe behind separate blockers and bounds foreground queue wait at 20s", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T06:00:00.000Z"));
    const blockers = Array.from({ length: 4 }, (_, i) => account(`fg-blocker-${i}`));
    const target = account("fg-queued-target");
    const resolvers: Array<(w: Array<{ label: string; usedPercent: number; resetsAt: null; valueLabel: null }>) => void> = [];
    mocks.codex.mockImplementation(() => new Promise((resolve) => { resolvers.push(resolve); }));

    // Fill all 4 shared slots from a separate request first.
    mocks.accounts.mockResolvedValue(blockers);
    const blockerCall = fetchCompanyQuotaWindows(db, "fg-blocker-co", "fg-blocker-user");
    await vi.advanceTimersByTimeAsync(0);
    expect(resolvers).toHaveLength(4);

    // Enqueue target in its own foreground request while all 4 slots are busy.
    mocks.accounts.mockResolvedValue([target]);
    const firstTargetCall = fetchCompanyQuotaWindows(db, "fg-queue-co", "fg-queue-user");
    await vi.advanceTimersByTimeAsync(10_000);
    // A second request for target while still queued coalesces onto the same entry.
    const secondTargetCall = fetchCompanyQuotaWindows(db, "fg-queue-co", "fg-queue-user");
    await vi.advanceTimersByTimeAsync(0);
    expect(resolvers).toHaveLength(4); // target still queued

    // Release one blocker at 15s: target starts once and both callers receive the same result.
    await vi.advanceTimersByTimeAsync(5_000);
    resolvers[0]!([{ label: "5h", usedPercent: 0.1, resetsAt: null, valueLabel: null }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(resolvers).toHaveLength(5);
    resolvers[4]!([{ label: "5h", usedPercent: 0.33, resetsAt: null, valueLabel: null }]);
    const [resA, resB] = await Promise.all([firstTargetCall, secondTargetCall]);
    expect(resA[0]?.ok).toBe(true);
    expect(resA[0]?.windows[0]?.usedPercent).toBe(0.33);
    expect(resB[0]?.windows[0]?.usedPercent).toBe(0.33);

    // Release remaining blockers so slots are clear for the saturation timeout test.
    for (const r of resolvers.slice(1, 4)) r([{ label: "5h", usedPercent: 0.1, resetsAt: null, valueLabel: null }]);
    await blockerCall;

    // Saturation timeout: 4 stalled active probes + 4 wave-2 probes + 2 extra queued
    // foreground requests. The extra waiters must time out at 20s rather than waiting
    // behind wave-2 for 40s+, and cancelled waiters never start provider probes.
    mocks.codex.mockClear();
    mocks.codex.mockImplementation((_t, _id, signal: AbortSignal) => new Promise((_res, rej) => {
      signal.addEventListener("abort", () => rej(signal.reason), { once: true });
    }));
    const stalledWave1 = Array.from({ length: 4 }, (_, i) => account(`fg-stall-w1-${i}`));
    const stalledWave2 = Array.from({ length: 4 }, (_, i) => account(`fg-stall-w2-${i}`));
    mocks.accounts.mockResolvedValue(stalledWave1);
    const wave1Call = fetchCompanyQuotaWindows(db, "fg-stall-w1", "fg-stall-user");
    await vi.advanceTimersByTimeAsync(0);
    mocks.accounts.mockResolvedValue(stalledWave2);
    const wave2Call = fetchCompanyQuotaWindows(db, "fg-stall-w2", "fg-stall-user");
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.codex).toHaveBeenCalledTimes(4);

    mocks.accounts.mockResolvedValue([account("fg-waiter-1")]);
    const waiter1 = fetchCompanyQuotaWindows(db, "fg-wait-1", "fg-wait-user");
    mocks.accounts.mockResolvedValue([account("fg-waiter-2")]);
    const waiter2 = fetchCompanyQuotaWindows(db, "fg-wait-2", "fg-wait-user");

    await vi.advanceTimersByTimeAsync(20_001);
    const [[w1], [w2]] = await Promise.all([waiter1, waiter2]);
    expect(w1).toMatchObject({ ok: false, errorFamily: "provider_unavailable", windows: [] });
    expect(w2).toMatchObject({ ok: false, errorFamily: "provider_unavailable", windows: [] });
    // Advance another 20s to let wave2 finish cleanly; cancelled waiters never ran.
    await vi.advanceTimersByTimeAsync(20_001);
    await Promise.all([wave1Call, wave2Call]);
    expect(mocks.codex).toHaveBeenCalledTimes(8); // 4 wave1 + 4 wave2, 0 for cancelled waiters
  });

  it("caches successful quota for 180s fresh, serves stale-while-revalidate up to 300s with coalesced refresh, and blocks after 300s", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T00:00:00.000Z"));
    mocks.accounts.mockResolvedValue([account("swr-codex")]);
    mocks.codex.mockResolvedValueOnce([
      { label: "5h", usedPercent: 0.25, resetsAt: null, valueLabel: null },
    ]);

    const initial = await fetchCompanyQuotaWindows(db, "swr-company", "swr-user");
    expect(initial[0].ok).toBe(true);
    expect(initial[0].windows[0]?.usedPercent).toBe(0.25);
    expect(mocks.codex).toHaveBeenCalledTimes(1);

    // Still fresh at 179s: no provider call.
    await vi.advanceTimersByTimeAsync(179_000);
    const fresh = await fetchCompanyQuotaWindows(db, "swr-company", "swr-user");
    expect(fresh[0].windows[0]?.usedPercent).toBe(0.25);
    expect(mocks.codex).toHaveBeenCalledTimes(1);

    // Between 180s and 300s: return stale immediately and coalesce a single background refresh.
    let resolveRefresh!: (windows: Array<{ label: string; usedPercent: number; resetsAt: null; valueLabel: null }>) => void;
    mocks.codex.mockImplementationOnce(() => new Promise((resolve) => { resolveRefresh = resolve; }));
    await vi.advanceTimersByTimeAsync(2_000); // 181s total
    const [staleA, staleB] = await Promise.all([
      fetchCompanyQuotaWindows(db, "swr-company", "swr-user"),
      fetchCompanyQuotaWindows(db, "swr-company", "swr-user"),
    ]);
    expect(staleA[0].windows[0]?.usedPercent).toBe(0.25);
    expect(staleB[0].windows[0]?.usedPercent).toBe(0.25);
    expect(mocks.codex).toHaveBeenCalledTimes(2);

    resolveRefresh([{ label: "5h", usedPercent: 0.6, resetsAt: null, valueLabel: null }]);
    await vi.advanceTimersByTimeAsync(0);

    const refreshed = await fetchCompanyQuotaWindows(db, "swr-company", "swr-user");
    expect(refreshed[0].windows[0]?.usedPercent).toBe(0.6);
    expect(mocks.codex).toHaveBeenCalledTimes(2);

    // After 300s from the refreshed snapshot: blocks synchronously for a fresh read.
    mocks.codex.mockResolvedValueOnce([
      { label: "5h", usedPercent: 0.85, resetsAt: null, valueLabel: null },
    ]);
    await vi.advanceTimersByTimeAsync(301_000);
    const afterExpiry = await fetchCompanyQuotaWindows(db, "swr-company", "swr-user");
    expect(afterExpiry[0].windows[0]?.usedPercent).toBe(0.85);
    expect(mocks.codex).toHaveBeenCalledTimes(3);
  });

  it("keeps failed quota cache TTL at 30s without stale-while-revalidate", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T01:00:00.000Z"));
    mocks.accounts.mockResolvedValue([account("err-ttl-codex")]);
    mocks.codex.mockRejectedValueOnce(new Error("provider outage"));

    const failed = await fetchCompanyQuotaWindows(db, "err-ttl-company", "err-ttl-user");
    expect(failed[0].ok).toBe(false);
    expect(mocks.codex).toHaveBeenCalledTimes(1);

    // Within 30s: cached error is reused.
    await vi.advanceTimersByTimeAsync(29_000);
    const stillFailed = await fetchCompanyQuotaWindows(db, "err-ttl-company", "err-ttl-user");
    expect(stillFailed[0].ok).toBe(false);
    expect(mocks.codex).toHaveBeenCalledTimes(1);

    // Past 30s: blocks synchronously and retries provider.
    mocks.codex.mockResolvedValueOnce([
      { label: "5h", usedPercent: 0.1, resetsAt: null, valueLabel: null },
    ]);
    await vi.advanceTimersByTimeAsync(2_000);
    const recovered = await fetchCompanyQuotaWindows(db, "err-ttl-company", "err-ttl-user");
    expect(recovered[0].ok).toBe(true);
    expect(recovered[0].windows[0]?.usedPercent).toBe(0.1);
    expect(mocks.codex).toHaveBeenCalledTimes(2);
  });

  it("invalidates cached quota immediately on credential revision change inside the 180s fresh window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T02:00:00.000Z"));
    mocks.accounts.mockResolvedValue([account("rot-codex")]);
    mocks.codex
      .mockResolvedValueOnce([{ label: "5h", usedPercent: 0.2, resetsAt: null, valueLabel: null }])
      .mockResolvedValueOnce([{ label: "5h", usedPercent: 0.7, resetsAt: null, valueLabel: null }]);

    const first = await fetchCompanyQuotaWindows(db, "rot-company", "rot-user");
    expect(first[0].windows[0]?.usedPercent).toBe(0.2);

    await vi.advanceTimersByTimeAsync(60_000); // Well inside 180s fresh window.
    revision++;
    const rotated = await fetchCompanyQuotaWindows(db, "rot-company", "rot-user");
    expect(rotated[0].accountKey).not.toBe(first[0].accountKey);
    expect(rotated[0].windows[0]?.usedPercent).toBe(0.7);
    expect(mocks.codex).toHaveBeenCalledTimes(2);
  });

  it("preserves the last good quota snapshot with 30s backoff on transient background SWR failure, and clears stale windows on credential rejection", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T04:00:00.000Z"));
    mocks.accounts.mockResolvedValue([account("swr-fail-codex")]);
    mocks.codex.mockResolvedValueOnce([
      { label: "5h", usedPercent: 0.4, resetsAt: null, valueLabel: null },
    ]);

    const initial = await fetchCompanyQuotaWindows(db, "swr-fail-company", "swr-fail-user");
    expect(initial[0].ok).toBe(true);
    expect(initial[0].windows[0]?.usedPercent).toBe(0.4);

    // Enter SWR window (180s-300s) and fail the background refresh transiently.
    mocks.codex.mockRejectedValueOnce(new Error("transient provider outage"));
    await vi.advanceTimersByTimeAsync(181_000);
    const stale = await fetchCompanyQuotaWindows(db, "swr-fail-company", "swr-fail-user");
    expect(stale[0].ok).toBe(true);
    expect(stale[0].windows[0]?.usedPercent).toBe(0.4);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.codex).toHaveBeenCalledTimes(2);

    // Within 30s error backoff: serves last good snapshot without immediately re-probing.
    await vi.advanceTimersByTimeAsync(10_000); // 191s total
    const duringBackoff = await fetchCompanyQuotaWindows(db, "swr-fail-company", "swr-fail-user");
    expect(duringBackoff[0].ok).toBe(true);
    expect(duringBackoff[0].windows[0]?.usedPercent).toBe(0.4);
    expect(mocks.codex).toHaveBeenCalledTimes(2);

    // After 30s backoff (still inside 300s stale window): retries in background and recovers.
    mocks.codex.mockResolvedValueOnce([
      { label: "5h", usedPercent: 0.55, resetsAt: null, valueLabel: null },
    ]);
    await vi.advanceTimersByTimeAsync(21_000); // 212s total
    const triggeringRetry = await fetchCompanyQuotaWindows(db, "swr-fail-company", "swr-fail-user");
    expect(triggeringRetry[0].ok).toBe(true);
    expect(triggeringRetry[0].windows[0]?.usedPercent).toBe(0.4);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.codex).toHaveBeenCalledTimes(3);

    const recovered = await fetchCompanyQuotaWindows(db, "swr-fail-company", "swr-fail-user");
    expect(recovered[0].ok).toBe(true);
    expect(recovered[0].windows[0]?.usedPercent).toBe(0.55);

    // On credential rejection (401 -> authentication_required) during SWR, stop serving stale windows.
    mocks.codex.mockRejectedValueOnce(new Error("401 unauthorized"));
    await vi.advanceTimersByTimeAsync(181_000);
    await fetchCompanyQuotaWindows(db, "swr-fail-company", "swr-fail-user");
    await vi.advanceTimersByTimeAsync(0);

    const rejected = await fetchCompanyQuotaWindows(db, "swr-fail-company", "swr-fail-user");
    expect(rejected[0].ok).toBe(false);
    expect(rejected[0].errorFamily).toBe("authentication_required");
    expect(rejected[0].windows).toEqual([]);
  });
});
