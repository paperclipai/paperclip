// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import { verifyMuseRelease } from "@/lib/muse-release-check";
import { queryKeys } from "@/lib/queryKeys";
import { Dialog } from "../ui/dialog";
import { MuseFreshSetup } from "./MuseFreshSetup";

vi.mock("@/lib/muse-release-check", () => ({ verifyMuseRelease: vi.fn(async () => {}) }));

describe("Muse fresh setup", () => {
  let root: Root;
  let client: QueryClient;
  let host: HTMLDivElement;
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const writeText = vi.fn(async (_text: string) => {});
  const button = (text: string) => Array.from(document.querySelectorAll("button")).find(node => node.textContent === text);
  const path = "/companies/company-1/agents/maia/muse-binding";
  beforeEach(() => {
    vi.clearAllMocks();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    client = new QueryClient();
    client.setQueryData(queryKeys.auth.session, { user: { id: "owner" } });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  });
  afterEach(() => {
    flushSync(() => root.unmount());
    host.remove();
    client.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
    else Reflect.deleteProperty(navigator, "clipboard");
  });

  function setup() {
    const review = { id: "proof", companyId: "company-1", companyName: "Acme", operatorId: "owner", agentId: "maia",
      agentName: "Maia", origin: "https://paperclip.example", commit: "abc123def4".repeat(4),
      expiresAt: new Date(Date.now() + 60_000).toISOString(), pendingBindingId: null, pendingRevision: null };
    const connection = { enabled: true, publicOrigin: review.origin, agentStatus: "idle", agentLifecycleState: "preparing",
      canConfigureConnection: true, binding: null, freshSetup: { review, pending: false }, usage: null, cost: null } as const;
    const result = { bindingId: "fresh", generation: 1, revision: 1, assetVersion: 11,
      setupInstruction: "private-v11-prompt", ticket: "private-ticket", expiresAt: review.expiresAt };
    const read = vi.spyOn(api, "get").mockResolvedValue(connection);
    const post = vi.spyOn(api, "post").mockResolvedValue(result);
    const refresh = vi.fn();
    flushSync(() => root.render(<QueryClientProvider client={client}><Dialog open>
      <MuseFreshSetup companyId={review.companyId} operatorId={review.operatorId} agentId={review.agentId}
        companyName={review.companyName} agentName={review.agentName} connection={connection}
        busy={false} onRefresh={refresh} onStandard={vi.fn()} onBack={vi.fn()} onClose={vi.fn()} />
    </Dialog></QueryClientProvider>));
    expect(button("Copy v11 prompt")).toBeUndefined();
    act(() => button("Review v11 access")!.click());
    expect(post).not.toHaveBeenCalled();
    return { review, connection, result, read, post, refresh };
  }

  it("reviews the exact destination and issues once only at Copy without exposing the prompt", async () => {
    const { review, post, read, result } = setup();
    for (const text of ["Acme", "Maia", review.origin, review.commit.slice(0, 10), "Always allow", "assign"]) {
      expect(document.body.textContent).toContain(text);
    }
    const copy = button("Copy v11 prompt")!;
    await act(async () => { copy.click(); copy.click(); });
    expect(verifyMuseRelease).toHaveBeenCalledWith(review.origin);
    expect(read).toHaveBeenCalledWith(path, expect.objectContaining({ fresh: true, cache: "no-store" }));
    expect(post).toHaveBeenCalledExactlyOnceWith(path, { freshSetup: review, confirm: true }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(writeText).toHaveBeenCalledExactlyOnceWith(result.setupInstruction);
    expect(button("Copy v11 prompt")).toBeUndefined();
    const stored = [document.body.innerHTML, JSON.stringify(sessionStorage), JSON.stringify(localStorage),
      JSON.stringify(client.getQueriesData({})), JSON.stringify(client.getMutationCache().getAll().map(m => m.state))];
    expect(stored.join(" ")).not.toMatch(/private-v11-prompt|private-ticket/);
  });

  it.each(["release", "operator", "expiry", "replacement", "origin"] as const)("blocks a changed %s before issuing", async reason => {
    const { review, read, connection, post } = setup();
    const changed = {
      release: { commit: "b".repeat(40) }, operator: { operatorId: "other" }, expiry: { expiresAt: new Date(0).toISOString() },
      replacement: { pendingBindingId: "other", pendingRevision: 2 }, origin: { origin: "https://other.example" },
    }[reason];
    read.mockResolvedValue({ ...connection, freshSetup: { review: { ...review, ...changed }, pending: false } });
    await act(async () => { button("Copy v11 prompt")!.click(); });
    expect(post).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
    expect(button("Copy v11 prompt")).toBeUndefined();
  });

  it("starts the clipboard write during the click and supplies the checked prompt only after issuance", async () => {
    const { post, result } = setup();
    let duringClick = false;
    let startedDuringClick = false;
    vi.stubGlobal("ClipboardItem", class {
      constructor(public data: Record<string, Promise<Blob>>) {}
    });
    const write = vi.fn(async ([item]: Array<{ data: Record<string, Promise<Blob>> }>) => {
      startedDuringClick = duringClick && post.mock.calls.length === 0;
      const blob = await item.data["text/plain"];
      expect(blob.type).toBe("text/plain");
      expect(blob.size).toBe(result.setupInstruction.length);
    });
    Object.assign(navigator.clipboard, { write });
    await act(async () => {
      duringClick = true;
      button("Copy v11 prompt")!.click();
      duringClick = false;
    });
    expect(startedDuringClick).toBe(true);
    expect(write).toHaveBeenCalledOnce();
    expect(writeText).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledOnce();
    expect(document.body.textContent).toContain("v11 prompt copied");
  });

  it("discards the copy button on a hidden review instead of turning it into a v10 action", () => {
    setup();
    const copy = button("Copy v11 prompt")!;
    act(() => window.dispatchEvent(new Event("pagehide")));
    expect(copy.isConnected).toBe(false);
    expect(button("Use v10")).toBeDefined();
  });

  it("requires verified release files and a fresh review after a pin failure", async () => {
    const { post } = setup();
    vi.mocked(verifyMuseRelease).mockRejectedValueOnce(new Error("unverified release"));
    await act(async () => { button("Copy v11 prompt")!.click(); });
    expect(post).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
    expect(button("Copy v11 prompt")).toBeUndefined();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("verify");
  });

  it("distinguishes server refusal from clipboard failure without resending", async () => {
    const { post } = setup();
    post.mockRejectedValueOnce({ status: 403 });
    await act(async () => { button("Copy v11 prompt")!.click(); });
    expect(post).toHaveBeenCalledOnce();
    expect(writeText).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("access");
    expect(document.body.textContent).not.toContain("clipboard permissions");
  });

  it("never previews the secret or retries issuance after a clipboard denial", async () => {
    const { post, result } = setup();
    writeText.mockRejectedValueOnce(new Error("clipboard denied"));
    await act(async () => { button("Copy v11 prompt")!.click(); });
    expect(post).toHaveBeenCalledOnce();
    expect(writeText).toHaveBeenCalledOnce();
    expect(button("Copy v11 prompt")).toBeUndefined();
    expect(document.body.innerHTML).not.toContain(result.setupInstruction);
    expect(document.querySelector("textarea")).toBeNull();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("clipboard permissions");
  });

  it.each(["account", "pagehide", "expired receipt", "wrong version"] as const)("discards the issued prompt on %s", async reason => {
    const { post, result } = setup();
    post.mockImplementation(async () => {
      if (reason === "account") client.setQueryData(queryKeys.auth.session, { user: { id: "other" } });
      if (reason === "pagehide") window.dispatchEvent(new Event("pagehide"));
      if (reason === "expired receipt") return { ...result, expiresAt: new Date(0).toISOString() };
      if (reason === "wrong version") return { ...result, assetVersion: 10 };
      return result;
    });
    await act(async () => { button("Copy v11 prompt")!.click(); });
    expect(post).toHaveBeenCalledOnce();
    expect(writeText).not.toHaveBeenCalled();
    expect(document.body.innerHTML).not.toContain(result.setupInstruction);
  });
});
