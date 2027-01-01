// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { SecretProposalView } from "@paperclipai/shared";
import { ToastProvider } from "@/context/ToastContext";
import { secretsApi } from "@/api/secrets";
import {
  CompanySuggestedSecretsCard,
  SuggestedSecretsApprovalCard,
  TaskSuggestedSecretsCard,
} from "./SuggestedSecretsApprovalCard";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const baseSecretProposal: SecretProposalView = {
  id: "prop-xai-1",
  companyId: "company-1",
  kind: "secret",
  status: "pending",
  justification: "Needed to run xAI Grok queries for the research workflow.",
  proposedName: "XAI_API_KEY",
  proposedKey: "XAI_API_KEY",
  proposedDescription: "xAI API key for Grok search.",
  valueFingerprintSha256: "abcdef0123456789abcdef0123456789",
  valueLength: 44,
  secretId: null,
  secretName: null,
  secretProposalId: null,
  secretProposalName: null,
  targetType: null,
  target: null,
  configPath: null,
  proposedBy: { id: "agent-1", name: "Antigravity", icon: "sparkles" },
  responsibleUser: { id: "user-1", name: "Dotta", image: null },
  originIssue: { id: "issue-1", key: "PAP-16279", title: "Chat with Antigravity" },
  originRunId: "run-1",
  expiresAt: "2099-12-31T23:59:59.000Z",
  createdAt: "2026-12-31T16:30:00.000Z",
  resolvedByUserId: null,
  resolvedAt: null,
  resolutionReason: null,
  createdSecretId: null,
  appliedBindingConfigPath: null,
  viewerCanApprove: true,
  approveBlockReason: null,
};

const secondSecretProposal: SecretProposalView = {
  ...baseSecretProposal,
  id: "prop-scrape-2",
  proposedName: "SCRAPECREATORS_API_KEY",
  proposedKey: "SCRAPECREATORS_API_KEY",
  proposedDescription: "ScrapeCreators key for creator metrics.",
  justification: "Needed to pull creator profile analytics.",
  valueFingerprintSha256: "99887766554433221100aabbccddeeff",
  valueLength: 36,
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function renderWithProviders(ui: ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  root = createRoot(container);
  act(() => {
    root!.render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ToastProvider>{ui}</ToastProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  return { host: container, queryClient };
}

function findButton(host: HTMLElement, matcher: RegExp): HTMLButtonElement | undefined {
  return Array.from(host.querySelectorAll("button")).find((btn) =>
    matcher.test(btn.textContent ?? ""),
  );
}

function findLink(host: HTMLElement, matcher: RegExp): HTMLAnchorElement | undefined {
  return Array.from(host.querySelectorAll("a")).find((anchor) =>
    matcher.test(anchor.textContent ?? ""),
  );
}

async function waitForCondition(predicate: () => void, timeoutMs = 2000) {
  const started = Date.now();
  let lastError: unknown;
  while (Date.now() - started < timeoutMs) {
    try {
      predicate();
      return;
    } catch (err) {
      lastError = err;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    }
  }
  throw lastError;
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
  vi.restoreAllMocks();
});

describe("SuggestedSecretsApprovalCard", () => {
  it("renders single pending secret with only essentials (name, description, Reject/Approve) and no noisy chrome", () => {
    const onApprove = vi.fn();
    const onReject = vi.fn();

    const { host } = renderWithProviders(
      <SuggestedSecretsApprovalCard
        proposals={[
          {
            ...baseSecretProposal,
            proposedKey: "xai_api_key",
          },
        ]}
        companyPrefix="PAP"
        onApprove={onApprove}
        onReject={onReject}
      />,
    );

    expect(host.textContent).toContain("XAI_API_KEY");
    expect(host.textContent).toContain("Suggested by");
    expect(host.textContent).toContain("Antigravity");
    expect(host.textContent).toContain("Reason given by the agent");
    expect(host.textContent).toContain("xAI API key for Grok search.");

    // Stripped chrome must not appear on the inline card
    expect(host.textContent).not.toContain("xai_api_key");
    expect(host.textContent).not.toContain("Company secret");
    expect(host.textContent).not.toContain("Pending approval");
    expect(host.textContent).not.toContain("Value hidden");
    expect(host.textContent).not.toContain("sha256:");
    expect(host.textContent).not.toContain("44 bytes");
    expect(host.textContent).not.toContain("Scope: Company-wide");
    expect(host.textContent).not.toContain("Recommended by");
    expect(host.textContent).not.toContain("Approving saves the secret immediately");
    expect(host.textContent).not.toContain("raw secret values are never exposed");

    const approveBtn = findButton(host, /^\s*Approve\s*$/i);
    expect(approveBtn).toBeDefined();
    act(() => {
      approveBtn!.click();
    });
    expect(onApprove).toHaveBeenCalledWith(
      { ...baseSecretProposal, proposedKey: "xai_api_key" },
      {},
    );
  });

  it("falls back to justification when proposedDescription is absent", () => {
    const { host } = renderWithProviders(
      <SuggestedSecretsApprovalCard
        proposals={[
          {
            ...baseSecretProposal,
            proposedDescription: null,
          },
        ]}
        companyPrefix="PAP"
        onApprove={vi.fn()}
        onReject={vi.fn()}
      />,
    );

    expect(host.textContent).toContain("Needed to run xAI Grok queries");
    expect(host.textContent).toContain("Reason given by the agent");
    expect(host.textContent).toContain("Antigravity");
  });

  it("requires a non-empty reason when rejecting a secret proposal", () => {
    const onReject = vi.fn();

    const { host } = renderWithProviders(
      <SuggestedSecretsApprovalCard
        proposals={[baseSecretProposal]}
        companyPrefix="PAP"
        onApprove={vi.fn()}
        onReject={onReject}
      />,
    );

    act(() => {
      findButton(host, /^\s*Reject\s*$/i)!.click();
    });
    act(() => {
      findButton(host, /Confirm reject/i)!.click();
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Add a short reason");
    expect(onReject).not.toHaveBeenCalled();

    const textarea = host.querySelector("textarea") as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();
    const nativeValueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    act(() => {
      nativeValueSetter?.call(textarea, "Use the managed xAI connection instead.");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => {
      findButton(host, /Confirm reject/i)!.click();
    });

    expect(onReject).toHaveBeenCalledWith(
      baseSecretProposal,
      "Use the managed xAI connection instead.",
    );
  });

  it("renders multiple pending secrets with Approve all action", () => {
    const onApproveAll = vi.fn();

    const { host } = renderWithProviders(
      <SuggestedSecretsApprovalCard
        proposals={[baseSecretProposal, secondSecretProposal]}
        companyPrefix="PAP"
        onApprove={vi.fn()}
        onReject={vi.fn()}
        onApproveAll={onApproveAll}
      />,
    );

    expect(host.textContent).toContain("2 suggested secrets");
    const approveAllBtn = findButton(host, /Approve all \(2\)/i);
    expect(approveAllBtn).toBeDefined();
    act(() => {
      approveAllBtn!.click();
    });
    expect(onApproveAll).toHaveBeenCalledWith([baseSecretProposal, secondSecretProposal]);
  });

  it("shows loading state while approving and disables actions on that item", () => {
    const { host } = renderWithProviders(
      <SuggestedSecretsApprovalCard
        proposals={[baseSecretProposal]}
        companyPrefix="PAP"
        approvingIds={[baseSecretProposal.id]}
        onApprove={vi.fn()}
        onReject={vi.fn()}
      />,
    );

    const approvingBtn = findButton(host, /Approving/i);
    expect(approvingBtn?.disabled).toBe(true);
    const rejectBtn = findButton(host, /Reject/i);
    expect(rejectBtn?.disabled).toBe(true);
  });

  it("shows permission-denied notice and hides approve/reject buttons when viewerCanApprove is false", () => {
    const { host } = renderWithProviders(
      <SuggestedSecretsApprovalCard
        proposals={[
          {
            ...baseSecretProposal,
            viewerCanApprove: false,
            approveBlockReason: "Company admin access required",
          },
        ]}
        companyPrefix="PAP"
        onApprove={vi.fn()}
        onReject={vi.fn()}
      />,
    );

    expect(host.textContent).toContain("Company admin access required");
    expect(findButton(host, /Approve/i)).toBeUndefined();
    expect(findButton(host, /Reject/i)).toBeUndefined();
  });

  it("renders approved, rejected, and error states clearly", () => {
    const { host } = renderWithProviders(
      <SuggestedSecretsApprovalCard
        proposals={[
          {
            ...baseSecretProposal,
            status: "approved",
            resolvedAt: "2026-12-31T16:35:00.000Z",
            createdSecretId: "secret-1",
          },
          {
            ...secondSecretProposal,
            status: "rejected",
            resolvedAt: "2026-12-31T16:36:00.000Z",
            resolutionReason: "Not needed for this task",
          },
        ]}
        companyPrefix="PAP"
        errorsById={{ [baseSecretProposal.id]: "Duplicate secret key" }}
      />,
    );

    expect(host.textContent).toContain("Saved to Company Secrets");
    const secretsLink = findLink(host, /Company Secrets/i);
    expect(secretsLink?.getAttribute("href")).toBe("/PAP/company/settings/secrets?secret=secret-1");
    expect(host.textContent).toContain("Rejected");
    expect(host.textContent).toContain("Not needed for this task");
    expect(host.textContent).toContain("Duplicate secret key");
  });

  it("links approved-secret receipts to the Secrets tab (with deep-link when createdSecretId is present) and never ?tab=proposals", () => {
    const { host } = renderWithProviders(
      <SuggestedSecretsApprovalCard
        proposals={[
          {
            ...baseSecretProposal,
            id: "prop-with-id",
            status: "approved",
            resolvedAt: "2026-12-31T16:35:00.000Z",
            createdSecretId: "secret-abc/1",
          },
          {
            ...secondSecretProposal,
            id: "prop-without-id",
            status: "approved",
            resolvedAt: "2026-12-31T16:36:00.000Z",
            createdSecretId: null,
          },
        ]}
        companyPrefix="PAP"
      />,
    );

    const links = Array.from(host.querySelectorAll("a")).filter((a) =>
      /Company Secrets/i.test(a.textContent ?? ""),
    );
    expect(links).toHaveLength(2);
    expect(links[0]?.getAttribute("href")).toBe(
      "/PAP/company/settings/secrets?secret=secret-abc%2F1",
    );
    expect(links[1]?.getAttribute("href")).toBe("/PAP/company/settings/secrets");
    for (const link of links) {
      expect(link.getAttribute("href")).not.toContain("tab=proposals");
    }
  });

  it("loads task-associated proposals via TaskSuggestedSecretsCard and approves inline", async () => {
    const listSpy = vi
      .spyOn(secretsApi, "listProposals")
      .mockResolvedValueOnce([baseSecretProposal])
      .mockResolvedValue([]);
    const approveSpy = vi.spyOn(secretsApi, "approveProposal").mockResolvedValue({
      ...baseSecretProposal,
      status: "approved",
      resolvedAt: "2026-12-31T16:40:00.000Z",
      createdSecretId: "secret-created-99",
    });
    const onPendingIds = vi.fn();

    const { host } = renderWithProviders(
      <TaskSuggestedSecretsCard
        companyId="company-1"
        companyPrefix="PAP"
        issueId="issue-1"
        onPendingProposalIdsChange={onPendingIds}
      />,
    );

    await waitForCondition(() => {
      expect(host.querySelector('[data-testid="suggested-secret-item-prop-xai-1"]')).toBeTruthy();
    });
    expect(listSpy).toHaveBeenCalledWith("company-1", "pending", {
      originIssueId: "issue-1",
      limit: 50,
    });
    expect(onPendingIds).toHaveBeenCalledWith(["prop-xai-1"]);

    act(() => {
      findButton(host, /^\s*Approve\s*$/i)!.click();
    });

    await waitForCondition(() => {
      expect(approveSpy).toHaveBeenCalledWith("company-1", "prop-xai-1", {});
      expect(host.textContent).toContain("Saved to Company Secrets");
      expect(findLink(host, /Company Secrets/i)?.getAttribute("href")).toBe(
        "/PAP/company/settings/secrets?secret=secret-created-99",
      );
    });
  });

  it("loads company-wide pending proposals via CompanySuggestedSecretsCard with per-item provenance and no fallback link", async () => {
    const otherTaskProposal: SecretProposalView = {
      ...secondSecretProposal,
      proposedBy: { id: "agent-2", name: "Codex Coder", icon: "code" },
      responsibleUser: { id: "user-2", name: "Alex Rivera", image: null },
      originIssue: { id: "issue-2", key: "PAP-16301", title: "Automate preview deployments" },
    };
    const listSpy = vi
      .spyOn(secretsApi, "listProposals")
      .mockResolvedValue([baseSecretProposal, otherTaskProposal]);

    const { host } = renderWithProviders(
      <CompanySuggestedSecretsCard companyId="company-1" companyPrefix="PAP" />,
    );

    await waitForCondition(() => {
      expect(host.querySelector('[data-testid="suggested-secret-item-prop-xai-1"]')).toBeTruthy();
    });
    expect(listSpy).toHaveBeenCalledWith("company-1", "pending");
    expect(host.textContent).toContain("Dotta");
    expect(host.textContent).toContain("Alex Rivera");
    expect(findLink(host, /PAP-16279.*Chat with Antigravity/i)).toBeDefined();
    expect(findLink(host, /PAP-16301.*Automate preview deployments/i)).toBeDefined();
    expect(findLink(host, /Company Secrets/i)).toBeUndefined();
  });

  it("renders a visible error and retry button when loading proposals fails", async () => {
    const listSpy = vi
      .spyOn(secretsApi, "listProposals")
      .mockRejectedValueOnce(new Error("Proposals service unavailable"))
      .mockResolvedValueOnce([baseSecretProposal]);

    const { host } = renderWithProviders(
      <TaskSuggestedSecretsCard companyId="company-1" issueId="issue-1" />,
    );

    await waitForCondition(() => {
      expect(host.querySelector('[data-testid="suggested-secrets-approval-error"]')).toBeTruthy();
      expect(host.textContent).toContain("Could not load suggested secrets");
    });

    act(() => {
      findButton(host, /Retry/i)!.click();
    });

    await waitForCondition(() => {
      expect(host.querySelector('[data-testid="suggested-secret-item-prop-xai-1"]')).toBeTruthy();
    });
    expect(listSpy).toHaveBeenCalledTimes(2);
  });

  it("renders self-access env var notice and Approve & grant button when selfEnvVarName is set", () => {
    const onApprove = vi.fn();
    const selfAccessProposal: SecretProposalView = {
      ...baseSecretProposal,
      id: "prop-self-env-1",
      selfEnvVarName: "XAI_API_KEY",
    };

    const { host } = renderWithProviders(
      <SuggestedSecretsApprovalCard
        proposals={[selfAccessProposal]}
        companyPrefix="PAP"
        onApprove={onApprove}
        onReject={vi.fn()}
      />,
    );

    const notice = host.querySelector('[data-testid="suggested-secret-self-access-prop-self-env-1"]');
    expect(notice?.textContent).toContain("Approving will also grant Antigravity access as environment variable XAI_API_KEY");
    const approveBtn = findButton(host, /Approve & grant/i);
    expect(approveBtn).toBeDefined();

    act(() => {
      approveBtn!.click();
    });
    expect(onApprove).toHaveBeenCalledWith(selfAccessProposal, {});
  });

  it("shows granted env var in the approved receipt for self-access secret proposals", () => {
    const approvedSelfAccess: SecretProposalView = {
      ...baseSecretProposal,
      id: "prop-self-env-approved",
      status: "approved",
      selfEnvVarName: "XAI_API_KEY",
      createdSecretId: "secret-self-99",
      appliedBindingConfigPath: "env.XAI_API_KEY",
      viewerCanApprove: false,
    };

    const { host } = renderWithProviders(
      <SuggestedSecretsApprovalCard
        proposals={[approvedSelfAccess]}
        companyPrefix="PAP"
      />,
    );

    const resolution = host.querySelector('[data-testid="suggested-secret-resolution-prop-self-env-approved"]');
    expect(resolution?.textContent).toContain("Saved to Company Secrets");
    expect(resolution?.textContent).toContain("granted as XAI_API_KEY");
    expect(host.querySelector('[data-testid="suggested-secret-self-access-prop-self-env-approved"]')).toBeNull();
  });
});
