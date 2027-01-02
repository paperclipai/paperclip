// @vitest-environment jsdom

import type { MuseConnection } from "@paperclipai/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MuseRunnerConnection } from "./MuseRunnerConnection";

const { connection, pair, attestStop, attestDetectorCleanup, reconcileReads } = vi.hoisted(() => ({
  connection: vi.fn(), pair: vi.fn(), attestStop: vi.fn(), attestDetectorCleanup: vi.fn(), reconcileReads: vi.fn(),
}));
vi.mock("@/api/museInvitations", () => ({ museInvitationsApi: { connection, pair, attestStop, attestDetectorCleanup, reconcileReads } }));
vi.mock("@/api/companies-query", () => ({ useAccountIdentity: () => ({ userId: "user", settled: true, current: true, failed: false }) }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompany: { issuePrefix: "QA" } }) }));

const bindingId = "10000000-0000-4000-8000-000000000001";
const hookScriptBase = `~/hooks/scripts/paperclip-muse-${bindingId}`;
const observedAt = "2026-12-29T15:00:00.000Z";
const sha256 = "a".repeat(64);
const snapshot: MuseConnection = {
  enabled: true, publicOrigin: "https://paperclip.example", agentStatus: "paused",
  agentLifecycleState: "ready", canConfigureConnection: true, usage: null, cost: null,
  binding: {
    id: bindingId, generation: 1, revision: 2, status: "revoked", credentialState: "revoked",
    refreshExpiresAt: null, paired: true, receiverDetected: true, backgroundReplyVerified: true,
    pairingExpiresAt: null, challengeExpiresAt: null, lastReceiverContactAt: null, lastWorkerActivityAt: null,
    lastVerifiedReplyAt: null, receiverContactTrust: "public_untrusted", contactPersistenceLagMs: 30_000,
    clientVersion: "11", qualification: null, liveAssignments: 0, uncertainOperations: 0, pendingInputs: 0,
    cleanup: { pending: true, detectorRemoved: false, workerQuiescenceReported: false, expiresAt: null,
      attestationEligible: true, hookScript: `${hookScriptBase}.sh` },
    stop: { status: "none", nativeEffectsUnknown: false, boundary: null, bindingRevision: null },
  },
};
const readReviewBoundary = {
  bindingId, generation: 1, assignmentId: "10000000-0000-4000-8000-000000000002",
  runId: "10000000-0000-4000-8000-000000000003", turnId: "turn",
  assignmentRevision: 3, stopNonce: "10000000-0000-4000-8000-000000000004", operationBoundary: "operation",
};
const readReviewConnection = {
  ...snapshot,
  binding: {
    ...snapshot.binding!, status: "ready", credentialState: "active",
    stop: { status: "operator_attested", nativeEffectsUnknown: true, boundary: readReviewBoundary, bindingRevision: 2 },
  },
  readReview: { reviewId: `sha256:${"a".repeat(64)}`, documentReads: 2, wakeCommentReads: 1 },
} satisfies MuseConnection;

describe("Muse connection settings", () => {
  let host: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    connection.mockReset().mockResolvedValue(snapshot);
    pair.mockReset();
    attestStop.mockReset();
    attestDetectorCleanup.mockReset().mockResolvedValue(undefined);
    reconcileReads.mockReset().mockResolvedValue(undefined);
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(["muse-binding", "company", "user", "agent"], snapshot);
    await act(async () => root.render(<QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/QA/agents/agent/runtime"]}>
        <MuseRunnerConnection companyId="company" agentId="agent" />
      </MemoryRouter>
    </QueryClientProvider>));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    queryClient.clear();
    host.remove();
    vi.unstubAllGlobals();
  });

  function button(text: string) {
    return Array.from(document.querySelectorAll("button")).find(button => button.textContent === text)!;
  }

  it.each([false, true])("explains termination and keeps Muse connection evidence with live=%s", async live => {
    const terminal = { ...snapshot, agentStatus: "terminated", agentLifecycleState: "cleaning_up",
      canConfigureConnection: false,
      binding: live ? { ...snapshot.binding!, status: "ready", credentialState: "active",
        cleanup: { ...snapshot.binding!.cleanup, pending: false, attestationEligible: false } } : snapshot.binding,
    } satisfies MuseConnection;
    connection.mockResolvedValue(terminal);
    await act(async () => queryClient.invalidateQueries({ queryKey: ["muse-binding"] }));
    await vi.waitFor(() => expect(host.textContent).toContain("Paperclip is cleaning up this agent"));
    expect(host.textContent).toContain("Background reply verified");
    expect(host.textContent).not.toContain("Resolve this agent’s setup or approval blocker");
    expect(button("Connect Muse")).toBeUndefined();
    expect(button("Repair connection")).toBeUndefined();
    expect(host.textContent?.includes("remove its paperclip-wake scheduled task")).toBe(!live);
    if (live) expect(button("Disconnect").disabled).toBe(false);
    else expect(button("Record detector removal observation").disabled).toBe(false);
    expect(button("Refresh").disabled).toBe(false);
    expect(pair).not.toHaveBeenCalled();
  });

  function input(label: string) {
    return host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  }

  function change(label: string, value: string) {
    const element = input(label);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function checkbox() {
    return host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  }

  async function openObservation() {
    await act(async () => button("Record detector removal observation").click());
    await act(async () => {
      change("Registered Muse hook ID", "muse-test-hook");
      change("Detector removal observation SHA-256", sha256);
      change("Detector removal observed at (UTC)", observedAt);
    });
  }

  it("explains original Todo and chat offers on v11 and safe recovery on v10 after 25 minutes without contact", async () => {
    expect(host.textContent).not.toContain("request or safety notice");
    const binding = {
      ...snapshot.binding!, status: "ready", credentialState: "active",
      lastReceiverContactAt: new Date(Date.now() - 25 * 60_000).toISOString(),
      cleanup: { ...snapshot.binding!.cleanup, pending: false, attestationEligible: false },
    } satisfies NonNullable<MuseConnection["binding"]>;
    connection.mockResolvedValue({ ...snapshot, agentStatus: "idle", binding });
    const recovery = () => host.querySelector<HTMLAnchorElement>('a[href$="#when-background-checks-stop"]');
    connection.mockResolvedValueOnce({ ...snapshot, agentStatus: "idle",
      binding: { ...binding, lastReceiverContactAt: new Date(Date.now() - 341_000).toISOString() } });
    await act(async () => button("Refresh").click());
    await vi.waitFor(() => expect(host.textContent).toContain("Muse is probably asleep"));
    expect(recovery()).toBeNull();
    await act(async () => button("Refresh").click());
    await vi.waitFor(() => expect(host.textContent).toContain("last run"));
    expect(host.textContent).toContain("Queued requests stay in Paperclip");
    expect(host.textContent).toContain("company owner who connected Muse");
    expect(host.textContent).toContain("Offer task in Muse on the queued Todo");
    expect(host.textContent).toContain("when they created it");
    expect(host.textContent).toContain("Later assignments");
    expect(host.textContent).toContain("Offer message in Muse");
    expect(host.textContent).toContain("a single original text message they sent directly to this agent");
    expect(host.textContent).toContain("Edits, attachments, resets and combined requests don’t qualify");
    expect(host.textContent).toContain("keep the original request queued");
    expect(host.textContent).toContain("Don’t resend it");
    expect(recovery()?.href).toBe("https://github.com/paperclipai/paperclip/blob/master/doc/muse-personal-agent.md#when-background-checks-stop");
    expect(button("Offer task in Muse")).toBeUndefined();
    expect(host.textContent).not.toContain("request or safety notice");

    connection.mockResolvedValue({ ...snapshot, agentStatus: "idle", binding: { ...binding, clientVersion: "10" } });
    await act(async () => button("Refresh").click());
    await vi.waitFor(() => expect(host.textContent).toContain("v10 waits for detector checks"));
    expect(host.textContent).not.toMatch(/Offer task in Muse|Offer message in Muse|Later assignments/);
    expect(host.textContent).toContain("Keep the original request queued");
    expect(recovery()).not.toBeNull();
    expect(host.querySelector('a[href$="#testing-the-v11-candidate"]')?.textContent).toContain("v11");

    connection.mockResolvedValue({ ...snapshot, agentStatus: "idle", binding: { ...binding, lastReceiverContactAt: new Date().toISOString() } });
    await act(async () => button("Refresh").click());
    await vi.waitFor(() => expect(recovery()).toBeNull());
    expect(host.textContent).not.toContain("Offer task in Muse");

    connection.mockResolvedValue({ ...snapshot, agentStatus: "running", binding: { ...binding, liveAssignments: 1 } });
    await act(async () => button("Refresh").click());
    await vi.waitFor(() => expect(host.textContent).toContain("request or safety notice"));
    expect(host.textContent).not.toContain("Offer task in Muse");
    expect(recovery()).toBeNull();
    expect(pair).not.toHaveBeenCalled();
    expect(attestStop).not.toHaveBeenCalled();
  });

  it("requires independent worker confirmation and keeps unresolved effects visible after attestation", async () => {
    const boundary = {
      bindingId, generation: 1, assignmentId: "10000000-0000-4000-8000-000000000002",
      runId: "10000000-0000-4000-8000-000000000003", turnId: "turn",
      assignmentRevision: 3, stopNonce: "10000000-0000-4000-8000-000000000004", operationBoundary: "operation",
    };
    const binding: NonNullable<MuseConnection["binding"]> = {
      ...snapshot.binding!, status: "ready", credentialState: "active",
      lastReceiverContactAt: new Date(Date.now() - 25 * 60_000).toISOString(), liveAssignments: 1,
      cleanup: { ...snapshot.binding!.cleanup, pending: false, attestationEligible: false },
      stop: { status: "worker_reported", nativeEffectsUnknown: true, boundary, bindingRevision: 2 },
    };
    connection.mockResolvedValue({ ...snapshot, agentStatus: "idle", binding });
    attestStop.mockImplementation(async () => {
      connection.mockResolvedValue({
        ...snapshot, agentStatus: "idle",
        binding: { ...binding, revision: 3, stop: { ...binding.stop, status: "operator_attested", bindingRevision: 3 } },
      });
    });
    await act(async () => button("Refresh").click());
    await vi.waitFor(() => expect(button("Attest this worker stopped")).toBeDefined());
    expect(host.textContent).toContain("blocked until an operator confirms");
    expect(host.textContent).toContain("hasn’t checked in recently");
    expect(host.textContent).not.toMatch(/Offer task in Muse|v11 test|Recovery options/);
    expect(host.textContent).not.toMatch(/check that the Paperclip detector is enabled|request or safety notice/);
    expect(attestStop).not.toHaveBeenCalled();
    const checkRun = () => {
      const run = host.querySelector(`a[href="/QA/agents/agent/runs/${boundary.runId}"]`);
      expect(run?.textContent).toBe(boundary.runId);
      expect(host.textContent).toContain(boundary.assignmentId);
    };
    checkRun();

    await act(async () => button("Attest this worker stopped").click());
    expect(host.textContent).toContain(boundary.runId);
    expect(button("Confirm worker stopped").disabled).toBe(true);
    await act(async () => checkbox().click());
    await act(async () => button("Confirm worker stopped").click());
    expect(attestStop).toHaveBeenCalledExactlyOnceWith("company", "agent", { boundary, expectedRevision: 2, workerStopped: true });
    await vi.waitFor(() => expect(host.textContent).toContain("An operator attested that this assignment’s Muse worker stopped."));
    expect(host.textContent).toContain("New Muse assignments stay blocked after worker confirmation");
    expect(host.textContent).not.toMatch(/check that the Paperclip detector is enabled|request or safety notice/);
    expect(button("Attest this worker stopped")).toBeUndefined();
    checkRun();

    connection.mockResolvedValue(snapshot);
    await act(async () => button("Refresh").click());
    await vi.waitFor(() => expect(host.textContent).not.toContain(boundary.runId));
    expect(host.textContent).not.toContain(boundary.assignmentId);
    expect(pair).not.toHaveBeenCalled();
  });

  it.each([
    { ...readReviewConnection, readReview: undefined },
    { ...readReviewConnection, binding: { ...readReviewConnection.binding,
      stop: { ...readReviewConnection.binding.stop, status: "worker_reported" as const } } },
    { ...readReviewConnection, binding: { ...readReviewConnection.binding,
      stop: { ...readReviewConnection.binding.stop, bindingRevision: null } } },
  ])("keeps interrupted reads unavailable without a valid review scope (%#)", async unavailable => {
    connection.mockResolvedValue(unavailable);
    await act(async () => button("Refresh").click());
    await vi.waitFor(() => expect(host.textContent).toContain("New Muse assignments stay blocked after worker confirmation"));
    expect(button("Review interrupted reads")).toBeUndefined();
    expect(reconcileReads).not.toHaveBeenCalled();
  });

  it("closes interrupted Muse reads only after reviewing the exact counts and confirming", async () => {
    connection.mockResolvedValue(readReviewConnection);
    await act(async () => button("Refresh").click());
    await vi.waitFor(() => expect(button("Review interrupted reads")).toBeDefined());
    await act(async () => button("Review interrupted reads").click());
    const review = host.querySelector('section[aria-label="Review interrupted Muse reads"]');
    expect(Array.from(review!.querySelectorAll("dd"), count => count.textContent)).toEqual(["2", "1"]);
    expect(review?.textContent).toContain("Eligible queued work can start after confirmation");
    expect(review?.textContent).toContain("leave the read results unknown and close the review without resending these reads");
    expect(reconcileReads).not.toHaveBeenCalled();

    reconcileReads.mockImplementation(async () => {
      connection.mockResolvedValue({ ...readReviewConnection, readReview: undefined,
        binding: { ...readReviewConnection.binding, stop: { ...readReviewConnection.binding.stop, nativeEffectsUnknown: false } } });
    });
    await act(async () => button("Close read review").click());
    expect(reconcileReads).toHaveBeenCalledExactlyOnceWith("company", "agent", {
      boundary: readReviewBoundary, expectedRevision: 2, reviewId: readReviewConnection.readReview.reviewId, confirm: true,
    });
    await vi.waitFor(() => expect(host.textContent).not.toContain("New Muse assignments stay blocked after worker confirmation"));
    expect(button("Review interrupted reads")).toBeUndefined();
    expect(attestStop).not.toHaveBeenCalled();
  });

  it("requires a new interrupted read review after a change or failed submission", async () => {
    connection.mockResolvedValue(readReviewConnection);
    await act(async () => button("Refresh").click());
    await vi.waitFor(() => expect(button("Review interrupted reads")).toBeDefined());
    await act(async () => button("Review interrupted reads").click());
    const changedReview = { ...readReviewConnection.readReview, reviewId: `sha256:${"b".repeat(64)}`, documentReads: 3 };
    connection.mockResolvedValue({ ...readReviewConnection, readReview: changedReview });
    await act(async () => button("Refresh").click());
    await vi.waitFor(() => expect(button("Close read review")).toBeUndefined());
    expect(reconcileReads).not.toHaveBeenCalled();

    await act(async () => button("Review interrupted reads").click());
    expect(host.querySelector('section[aria-label="Review interrupted Muse reads"] dd')?.textContent).toBe("3");
    const previousReads = connection.mock.calls.length;
    reconcileReads.mockRejectedValue(new Error("The interrupted reads changed."));
    await act(async () => button("Close read review").click());
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t close the Muse read review"));
    expect(connection.mock.calls.length).toBeGreaterThan(previousReads);
    expect(reconcileReads).toHaveBeenCalledExactlyOnceWith("company", "agent", {
      boundary: readReviewBoundary, expectedRevision: 2, reviewId: changedReview.reviewId, confirm: true,
    });
    expect(button("Close read review")).toBeUndefined();
  });

  it("distinguishes OAuth issuance from client registration and waits for detector contact before testing", async () => {
    const grant: MuseConnection = {
      ...snapshot, agentStatus: "idle",
      binding: {
        ...snapshot.binding!, status: "connected", credentialState: "active", clientVersion: null,
        receiverDetected: false, backgroundReplyVerified: false, lastWorkerActivityAt: observedAt,
        cleanup: { ...snapshot.binding!.cleanup, pending: false, attestationEligible: false },
      },
    };
    async function refresh(binding: NonNullable<MuseConnection["binding"]>) {
      connection.mockResolvedValue({ ...grant, binding });
      await act(async () => button("Refresh").click());
    }

    await refresh({ ...grant.binding!, credentialState: "pending" });
    await vi.waitFor(() => expect(host.textContent).toContain("Waiting for Muse to finish authorization"));
    expect(host.textContent).not.toContain("Secure Vault");
    expect(button("Test background reply").disabled).toBe(true);

    await refresh(grant.binding!);
    await vi.waitFor(() => expect(host.textContent).toContain("Secure Vault"));
    expect(host.textContent).toContain("Last authorization or worker activity");
    expect(host.textContent).toContain("fresh setup prompt");
    expect(host.textContent).not.toContain("Authenticated worker activity");
    expect(button("Test background reply").disabled).toBe(true);

    const registered = { ...grant.binding!, clientVersion: "11" };
    await refresh(registered);
    await vi.waitFor(() => expect(host.textContent).toContain("first detector check"));
    expect(host.textContent).not.toContain("Secure Vault");
    expect(button("Test background reply").disabled).toBe(true);

    await refresh({ ...registered, receiverDetected: true, lastReceiverContactAt: new Date().toISOString() });
    await vi.waitFor(() => expect(button("Test background reply").disabled).toBe(false));
    expect(host.textContent).not.toContain("Muse is connected");
  });

  const live: MuseConnection = {
    ...snapshot, agentStatus: "running",
    binding: { ...snapshot.binding!, status: "ready", credentialState: "active", liveAssignments: 1,
      lastReceiverContactAt: new Date(0).toISOString(), cleanup: { ...snapshot.binding!.cleanup, pending: false } },
  };

  async function reviewRepair(current = live, label = "Repair connection") {
    connection.mockResolvedValue(current);
    await act(async () => button("Refresh").click());
    await vi.waitFor(() => expect(button(label)).toBeDefined());
    await act(async () => { button(label).focus(); button(label).click(); });
    expect(pair).not.toHaveBeenCalled();
    return document.querySelector('[role="alertdialog"]')!;
  }

  it("lets a busy v11 operator check Muse or cancel without replacing access", async () => {
    const panel = await reviewRepair();
    expect(panel.textContent).toContain("1 live assignment");
    expect(panel.textContent).toContain("v11");
    expect(panel.textContent).toContain("v10");
    expect(panel.textContent).toContain("authorize");
    expect(panel.textContent).toContain("Stop");
    expect(panel.querySelector('a[href="https://muse.ai"]')?.textContent).toBe("Open Muse");
    await act(async () => button("Cancel").click());
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    await vi.waitFor(() => expect(document.activeElement).toBe(button("Repair connection")));
    expect(host.querySelector('a[href="/QA/chats/agent"]')?.textContent).toBe("Open chat");
    expect(pair).not.toHaveBeenCalled();
    expect(attestStop).not.toHaveBeenCalled();
  });

  it("refreshes the reviewed connection before replacing an idle v10 grant", async () => {
    const idle = { ...live, agentStatus: "idle", binding: { ...live.binding!, clientVersion: "10", liveAssignments: 0 } };
    const panel = await reviewRepair(idle);
    expect(panel.textContent).toContain("No live assignments");
    expect(panel.textContent).not.toContain("v11");
    connection.mockResolvedValue(live);
    await act(async () => button("Replace connection").click());
    await vi.waitFor(() => expect(host.textContent).toContain("Review the connection again"));
    expect(pair).not.toHaveBeenCalled();
    expect(button("Replace connection")).toBeUndefined();
  });

  it("explains why a refresh invalidated the review even if the original client returns", async () => {
    await reviewRepair();
    connection.mockResolvedValue({ ...live, binding: { ...live.binding!, clientVersion: "10" } });
    await act(async () => queryClient.invalidateQueries({ queryKey: ["muse-binding"] }));
    await vi.waitFor(() => expect(button("Replace connection")).toBeUndefined());
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("Muse status changed");
    connection.mockResolvedValue(live);
    await act(async () => queryClient.invalidateQueries({ queryKey: ["muse-binding"] }));
    expect(button("Replace connection")).toBeUndefined();
    await act(async () => button("Back").click());
    await vi.waitFor(() => expect(document.activeElement).toBe(button("Repair connection")));
    await act(async () => button("Repair connection").click());
    expect(button("Replace connection")).toBeDefined();
    await act(async () => button("Cancel").click());
    expect(pair).not.toHaveBeenCalled();
  });

  it("keeps the review open for new questions but invalidates it for uncertain operations", async () => {
    const panel = await reviewRepair();
    const pending = { ...live, binding: { ...live.binding!, pendingInputs: 1 } };
    connection.mockResolvedValue(pending);
    await act(async () => queryClient.invalidateQueries({ queryKey: ["muse-binding"] }));
    await vi.waitFor(() => expect(host.textContent).toContain("Pending answers1"));
    expect(button("Replace connection")).toBeDefined();
    connection.mockResolvedValue({ ...pending, binding: { ...pending.binding, uncertainOperations: 1 } });
    await act(async () => queryClient.invalidateQueries({ queryKey: ["muse-binding"] }));
    await vi.waitFor(() => expect(panel.textContent).toContain("Muse status changed"));
    expect(button("Replace connection")).toBeUndefined();
    await act(async () => button("Back").click());
    await act(async () => button("Repair connection").click());
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("1 uncertain operation");
    expect(pair).not.toHaveBeenCalled();
  });

  it("keeps the original connection if the final status check fails", async () => {
    await reviewRepair();
    connection.mockRejectedValue(new Error("Connection unavailable"));
    await act(async () => button("Replace connection").click());
    await vi.waitFor(() => expect(host.textContent).toContain("Connection updates paused"));
    expect(button("Repair connection").disabled).toBe(true);
    expect(pair).not.toHaveBeenCalled();
  });

  it("does not replace a connection after leaving Runtime during the status check", async () => {
    await reviewRepair();
    let finish!: (data: MuseConnection) => void;
    connection.mockReturnValueOnce(new Promise<MuseConnection>(resolve => { finish = resolve; }));
    await act(async () => button("Replace connection").click());
    expect(pair).not.toHaveBeenCalled();
    await act(async () => root.render(null));
    await act(async () => finish(live));
    expect(pair).not.toHaveBeenCalled();
  });

  it("keeps the grant on an expired connection until the operator confirms", async () => {
    await reviewRepair({ ...live, binding: { ...live.binding!, credentialState: "expired" } }, "Reconnect Muse");
    pair.mockRejectedValueOnce(new Error("Connection changed"));
    await act(async () => button("Replace connection").click());
    await vi.waitFor(() => expect(pair).toHaveBeenCalledExactlyOnceWith("company", "agent",
      { replaceBindingId: bindingId, expectedRevision: 2 }));
    expect(button("Replace connection")).toBeUndefined();
  });

  it.each(["Connect Muse", "Repair connection"])("shows the scope before copying and hides the prompt on a failed refresh for %s", async action => {
    if (action === "Repair connection") {
      connection.mockResolvedValue({ ...snapshot, agentStatus: "idle",
        binding: { ...snapshot.binding!, status: "ready", credentialState: "active" } });
      await act(async () => button("Refresh").click());
      await vi.waitFor(() => expect(button(action)).toBeDefined());
    }
    const nextBindingId = "10000000-0000-4000-8000-000000000005";
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const pending: MuseConnection = {
      ...snapshot, agentStatus: "idle",
      binding: {
        ...snapshot.binding!, id: nextBindingId, generation: 2, status: "pairing", credentialState: "pending", paired: false,
        receiverDetected: false, backgroundReplyVerified: false, clientVersion: null, pairingExpiresAt: expiresAt,
        cleanup: { ...snapshot.binding!.cleanup, pending: false, attestationEligible: false },
      },
    };
    pair.mockImplementation(async () => {
      connection.mockResolvedValue(pending);
      return { bindingId: nextBindingId, generation: 2, revision: 2, setupInstruction: "test setup", expiresAt };
    });
    await act(async () => button(action).click());
    if (action === "Repair connection") {
      expect(pair).not.toHaveBeenCalled();
      await act(async () => button("Replace connection").click());
    }
    await vi.waitFor(() => expect(button("Copy setup prompt")).toBeDefined());
    expect(pair).toHaveBeenCalledExactlyOnceWith("company", "agent",
      action === "Repair connection" ? { replaceBindingId: bindingId, expectedRevision: 2 } : {});
    const scope = Array.from(host.querySelectorAll("p")).find(p => p.textContent?.includes("Always allow"));
    expect(scope?.textContent).toMatch(/may cover a parent domain and all its subdomains/);
    expect(scope?.textContent).toMatch(/accept tasks assigned to this agent in this company without asking again/);
    expect(scope?.textContent).toContain("Muse tool permissions and Paperclip approvals still apply");
    expect(scope?.compareDocumentPosition(button("Copy setup prompt"))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

    connection.mockRejectedValueOnce(new Error("Connection unavailable"));
    await act(async () => button("Refresh").click());
    await vi.waitFor(() => expect(host.textContent).toContain("Connection updates paused"));
    expect(button("Copy setup prompt")).toBeUndefined();
    expect(host.textContent).not.toContain("Always allow");

    await act(async () => button("Refresh").click());
    await vi.waitFor(() => expect(button("Copy setup prompt")).toBeDefined());
    connection.mockResolvedValue({ ...pending, agentStatus: "paused", agentLifecycleState: "paused", canConfigureConnection: false });
    await act(async () => button("Refresh").click());
    await vi.waitFor(() => expect(host.textContent).toContain("Resume this agent in Paperclip"));
    expect(button("Repair connection")).toBeUndefined();
    expect(button("Copy setup prompt")).toBeUndefined();
    expect(pair).toHaveBeenCalledTimes(1);
  });

  it("submits the canonical path with the suffix left empty", async () => {
    await openObservation();
    expect(host.textContent).toContain(`${hookScriptBase}.sh`);
    await act(async () => checkbox().click());
    await act(async () => button("Confirm detector observation").click());
    expect(attestDetectorCleanup).toHaveBeenCalledExactlyOnceWith("company", "agent", {
      bindingId, generation: 1, expectedRevision: 2, qualificationId: null,
      hookScript: `${hookScriptBase}.sh`, detectorRemoved: true,
      observation: { method: "hooks.list", includeDisabled: true, outcome: "exact_hook_absent",
        hookId: "muse-test-hook", observedAt, sha256 },
    });
  });

  it("requires a new confirmation for a suffixed detector and submits the displayed path", async () => {
    await openObservation();
    await act(async () => checkbox().click());
    expect(button("Confirm detector observation").disabled).toBe(false);
    for (const value of ["../muse.sh", "0", "02", "-2", "1234567890"]) {
      await act(async () => change("Detector script suffix", value));
      expect(input("Detector script suffix").getAttribute("aria-invalid")).toBe("true");
      expect(checkbox().checked).toBe(false);
      expect(button("Confirm detector observation").disabled).toBe(true);
    }
    await act(async () => change("Detector script suffix", "2"));
    expect(host.textContent).toContain(`${hookScriptBase}-2.sh`);
    expect(button("Confirm detector observation").disabled).toBe(true);
    await act(async () => checkbox().click());
    await act(async () => button("Confirm detector observation").click());
    expect(attestDetectorCleanup).toHaveBeenCalledExactlyOnceWith("company", "agent", expect.objectContaining({
      bindingId, generation: 1, expectedRevision: 2, qualificationId: null, hookScript: `${hookScriptBase}-2.sh`,
    }));
  });

  it("does not submit a suffixed observation after the binding revision changes", async () => {
    await openObservation();
    await act(async () => change("Detector script suffix", "2"));
    await act(async () => checkbox().click());
    connection.mockResolvedValue({ ...snapshot, binding: { ...snapshot.binding!, revision: 3 } });
    await act(async () => button("Confirm detector observation").click());
    await vi.waitFor(() => expect(host.textContent).not.toContain("Confirm detector observation"));
    expect(attestDetectorCleanup).not.toHaveBeenCalled();
  });
});
