// @vitest-environment jsdom

import type { MuseConnection } from "@paperclipai/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MuseRunnerConnection } from "./MuseRunnerConnection";

const { connection, pair, attestStop, attestDetectorCleanup } = vi.hoisted(() => ({
  connection: vi.fn(), pair: vi.fn(), attestStop: vi.fn(), attestDetectorCleanup: vi.fn(),
}));
vi.mock("@/api/museInvitations", () => ({ museInvitationsApi: { connection, pair, attestStop, attestDetectorCleanup } }));
vi.mock("@/api/companies-query", () => ({ useAccountIdentity: () => ({ userId: "user", settled: true, failed: false }) }));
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
    return Array.from(host.querySelectorAll("button")).find(button => button.textContent === text)!;
  }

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

  it("directs operators to the detector when there is no assignment to pick up", async () => {
    expect(host.textContent).not.toContain("request or safety notice");
    const binding = {
      ...snapshot.binding!, status: "ready", credentialState: "active",
      lastReceiverContactAt: new Date(Date.now() - 341_000).toISOString(),
      cleanup: { ...snapshot.binding!.cleanup, pending: false, attestationEligible: false },
    } satisfies NonNullable<MuseConnection["binding"]>;
    connection.mockResolvedValue({ ...snapshot, agentStatus: "idle", binding });
    await act(async () => button("Refresh").click());
    await vi.waitFor(() => expect(host.textContent).toContain("Queued requests stay in Paperclip"));
    expect(host.textContent).toContain("last run");
    expect(host.textContent).toContain("Offer task in Muse");
    expect(host.textContent).not.toContain("request or safety notice");

    connection.mockResolvedValue({ ...snapshot, agentStatus: "idle", binding: { ...binding, clientVersion: "10" } });
    await act(async () => button("Refresh").click());
    await vi.waitFor(() => expect(host.textContent).toContain("v10 waits for detector checks"));
    expect(host.textContent).not.toContain("Offer task in Muse");
    expect(host.querySelector('a[href$="#testing-the-v11-candidate"]')?.textContent).toContain("v11");

    connection.mockResolvedValue({ ...snapshot, agentStatus: "running", binding: { ...binding, liveAssignments: 1 } });
    await act(async () => button("Refresh").click());
    await vi.waitFor(() => expect(host.textContent).toContain("request or safety notice"));
    expect(host.textContent).not.toContain("Offer task in Muse");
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
      lastReceiverContactAt: new Date(Date.now() - 686_000).toISOString(), liveAssignments: 1,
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
    expect(host.textContent).not.toMatch(/Offer task in Muse|v11 test/);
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
    pair.mockResolvedValue({ bindingId: nextBindingId, generation: 2, revision: 2, setupInstruction: "test setup", expiresAt });
    connection.mockResolvedValue(pending);
    await act(async () => button(action).click());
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
    connection.mockResolvedValue({ ...pending, canConfigureConnection: false });
    await act(async () => button("Refresh").click());
    await vi.waitFor(() => expect(button("Repair connection").disabled).toBe(true));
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
