// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { InboxDismissal } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { list, dismiss } = vi.hoisted(() => ({ list: vi.fn(), dismiss: vi.fn() }));
vi.mock("../api/inboxDismissals", () => ({ inboxDismissalsApi: { list, dismiss, snooze: vi.fn(), restore: vi.fn() } }));
import { ApiError } from "../api/client";
import { useInboxDismissals } from "./useInboxBadge";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const saved = [{ id: "d-1", companyId: "company-1", userId: "user-1", itemKey: "approval:a-1", dismissedAt: new Date(1_000) }] as unknown as InboxDismissal[];
type Result = ReturnType<typeof useInboxDismissals>;

describe("useInboxDismissals fallback", () => {
  let root: Root;
  let client: QueryClient;
  let latest: Result | null = null;
  beforeEach(() => {
    list.mockReset();
    dismiss.mockReset();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(document.createElement("div"));
  });
  afterEach(async () => { await act(async () => root.unmount()); client.clear(); });

  async function render(fallback: InboxDismissal[] | null) {
    function Probe() { latest = useInboxDismissals("company-1", { fallback }); return null; }
    await act(async () => root.render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>));
  }

  it("stands in while the read is pending and yields to the server answer", async () => {
    let resolve!: (value: InboxDismissal[]) => void;
    list.mockReturnValue(new Promise(r => { resolve = r; }));
    await render(saved);
    expect(latest).toMatchObject({ isLoading: false, hasServerData: false });
    expect(latest!.dismissedAtByKey.get("approval:a-1")).toBe(1_000);
    await act(async () => resolve([]));
    await vi.waitFor(() => expect(latest).toMatchObject({ isLoading: false, hasServerData: true }));
    expect(latest!.dismissedAtByKey.size).toBe(0);
  });

  it("keeps the saved list after a transient failure and drops it after a refusal", async () => {
    list.mockRejectedValue(new ApiError("Busy", 503, null));
    await render(saved);
    await vi.waitFor(() => expect(latest!.error).toBeTruthy());
    expect(latest!.dismissedAtByKey.get("approval:a-1")).toBe(1_000);
    list.mockRejectedValue(new ApiError("No access", 403, null));
    await act(async () => { await client.refetchQueries(); });
    await vi.waitFor(() => expect(latest!.dismissedAtByKey.size).toBe(0));
  });

  it("keeps the other saved dismissals when one item is dismissed before the read answers, and after a failed dismissal", async () => {
    list.mockReturnValue(new Promise(() => {}));
    let fail!: (error: unknown) => void;
    dismiss.mockReturnValue(new Promise((_resolve, reject) => { fail = reject; }));
    await render(saved);
    await act(async () => { latest!.dismiss("join:j-1"); });
    await vi.waitFor(() => expect(latest!.dismissedAtByKey.has("join:j-1")).toBe(true));
    expect(latest!.dismissedAtByKey.get("approval:a-1")).toBe(1_000);
    await act(async () => fail(new ApiError("Busy", 503, null)));
    await vi.waitFor(() => expect(latest!.dismissedAtByKey.has("join:j-1")).toBe(false));
    expect(latest!.dismissedAtByKey.get("approval:a-1")).toBe(1_000);
  });

  it("shows a snoozed conversation again when its snooze ends, without a remount or a new answer", async () => {
    const snooze = {
      id: "d-2", companyId: "company-1", userId: "user-1", itemKey: "dm:user-2", kind: "snooze",
      dismissedAt: new Date(), snoozedUntil: new Date(Date.now() + 200),
    } as unknown as InboxDismissal;
    list.mockResolvedValue([snooze]);
    await render(null);
    await vi.waitFor(() => expect(latest).toMatchObject({ hasServerData: true }));
    expect(latest!.dismissedAtByKey.get("dm:user-2")).toBe(Number.POSITIVE_INFINITY);
    await vi.waitFor(() => expect(latest!.dismissedAtByKey.has("dm:user-2")).toBe(false), { timeout: 2_000 });
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("waits as before without a saved list", async () => {
    list.mockReturnValue(new Promise(() => {}));
    await render(null);
    expect(latest).toMatchObject({ isLoading: true, hasServerData: false });
  });
});
