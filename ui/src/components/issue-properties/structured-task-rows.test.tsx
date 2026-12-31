// @vitest-environment jsdom

import { act as reactAct, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../api/client";
import { issuesApi } from "../../api/issues";
import { queryKeys } from "../../lib/queryKeys";
import {
  formatLeaseRemaining,
  IssueChannelRow,
  IssueClaimLeaseRow,
  IssueKvLabelsRow,
  IssueProfileAttributionRow,
  IssueResultSchemaRow,
  type KvLabelMutationPayload,
} from "./structured-task-rows";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function act(callback: () => void | Promise<void>) {
  if (typeof reactAct === "function") {
    await reactAct(callback);
    return;
  }
  let result: void | Promise<void> = undefined;
  flushSync(() => {
    result = callback();
  });
  await result;
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function setNativeInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

async function renderWithQuery(node: ReactNode, queryClient = new QueryClient()) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => {
    root!.render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>);
  });
  return { container, queryClient };
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (root) {
    await act(() => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

describe("Unset task rows on standard tasks", () => {
  it("renders nothing for Channel, Key-values, Lease, and Result schema when unset (even when canEdit is true)", async () => {
    const fixedNow = new Date("2026-12-01T15:00:00.000Z").getTime();
    const { container: dom } = await renderWithQuery(
      <>
        <IssueChannelRow issue={{ channelPath: null }} />
        <IssueKvLabelsRow issue={{ id: "issue-standard", kvLabels: {} }} canEdit={true} />
        <IssueKvLabelsRow issue={{ id: "issue-standard-undef", kvLabels: undefined }} canEdit={true} />
        <IssueClaimLeaseRow
          issue={{
            status: "todo",
            claimEpoch: 0,
            claimAttemptCount: 0,
            claimHolderProfile: null,
            claimHolderAgentId: null,
            claimHolderUserId: null,
            claimLeasedAt: null,
            claimLeaseExpiresAt: null,
          }}
          nowMs={fixedNow}
        />
        <IssueResultSchemaRow
          issue={{
            id: "issue-standard",
            status: "todo",
            resultSchemaRef: null,
            description: "Ordinary manual board task",
            schemaBlocks: [],
          }}
        />
      </>,
    );
    expect(dom.innerHTML).toBe("");
  });
});

describe("IssueChannelRow", () => {
  it("renders nothing when channelPath is absent (regardless of scope)", async () => {
    const { container: dom } = await renderWithQuery(
      <IssueChannelRow issue={{ channelPath: null }} />,
    );
    expect(dom.textContent).toBe("");
  });

  it("renders only the single #channelPath badge without a redundant scope badge", async () => {
    const { container: dom } = await renderWithQuery(
      <IssueChannelRow issue={{ channelPath: "build/auth" }} />,
    );
    const badge = dom.querySelector('[data-testid="issue-channel-provenance"]');
    expect(badge?.textContent).toBe("build/auth");
    expect(dom.querySelectorAll('[data-slot="badge"]')).toHaveLength(1);
    expect(dom.textContent).not.toContain("channel");
  });
});

describe("IssueKvLabelsRow", () => {
  it("renders the Key-values label and supports inline add, click-to-edit value, and remove with CAS preconditions", async () => {
    const calls: KvLabelMutationPayload[] = [];
    const { container: dom } = await renderWithQuery(
      <IssueKvLabelsRow
        issue={{
          id: "issue-1",
          kvLabels: {
            role: "worker",
            env: "staging",
            "paperclip.internal": "1",
          },
        }}
        onUpdateKvLabels={(payload) => {
          calls.push(payload);
        }}
      />,
    );

    expect(dom.querySelector('[data-property-label="Key-values"]')?.textContent).toBe("Key-values");
    expect(dom.textContent).toContain("role=worker");
    expect(dom.textContent).toContain("env=staging");
    expect(dom.textContent).toContain("paperclip.internal=1");
    expect(dom.querySelector('[aria-label="Remove paperclip.internal key-value"]')).toBeNull();

    // Edit `role` value
    const editRoleBtn = dom.querySelector(
      '[aria-label="Edit role key-value"]',
    ) as HTMLButtonElement;
    await act(() => {
      editRoleBtn.click();
    });

    const editInput = dom.querySelector(
      '[aria-label="Value for role"]',
    ) as HTMLInputElement;
    expect(editInput.value).toBe("worker");
    await act(() => {
      setNativeInputValue(editInput, "reviewer");
    });
    const saveRoleBtn = dom.querySelector('[aria-label="Save role"]') as HTMLButtonElement;
    await act(async () => {
      saveRoleBtn.click();
    });
    expect(calls[0]).toEqual({
      set: { role: "reviewer" },
      ifMatch: { role: "worker" },
    });
    expect(dom.textContent).toContain("role=reviewer");

    // Remove `env`
    const removeEnvBtn = dom.querySelector(
      '[aria-label="Remove env key-value"]',
    ) as HTMLButtonElement;
    await act(async () => {
      removeEnvBtn.click();
    });
    expect(calls[1]).toEqual({
      delete: ["env"],
      ifMatch: { env: "staging" },
    });
    expect(dom.textContent).not.toContain("env=staging");

    // Add `step=verify` via key=value auto-split
    const addBtn = dom.querySelector(
      '[aria-label="Add key-value"]',
    ) as HTMLButtonElement;
    await act(() => {
      addBtn.click();
    });
    const keyInput = dom.querySelector('[aria-label="Key"]') as HTMLInputElement;
    await act(() => {
      setNativeInputValue(keyInput, "step=verify");
    });
    const saveNewBtn = Array.from(dom.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Save",
    )!;
    await act(async () => {
      saveNewBtn.click();
    });
    expect(calls[2]).toEqual({
      set: { step: "verify" },
      ifMatch: { step: null },
    });
    expect(dom.textContent).toContain("step=verify");
  });

  it("hides completely when the last key-value is deleted and renders read-only pills when canEdit is false", async () => {
    const singleRender = await renderWithQuery(
      <IssueKvLabelsRow
        issue={{ id: "issue-single", kvLabels: { tier: "canary" } }}
        onUpdateKvLabels={() => undefined}
      />,
    );
    expect(singleRender.container.textContent).toContain("tier=canary");

    const removeTierBtn = singleRender.container.querySelector(
      '[aria-label="Remove tier key-value"]',
    ) as HTMLButtonElement;
    await act(async () => {
      removeTierBtn.click();
    });
    expect(singleRender.container.innerHTML).toBe("");

    await act(() => {
      root?.unmount();
    });
    root = null;
    container?.remove();

    const readOnlyRender = await renderWithQuery(
      <IssueKvLabelsRow
        issue={{ id: "issue-ro", kvLabels: { tier: "canary" } }}
        canEdit={false}
      />,
    );
    expect(readOnlyRender.container.textContent).toContain("tier=canary");
    expect(readOnlyRender.container.querySelector("button")).toBeNull();
  });

  it("calls issuesApi.updateKvLabels by default, updates detail cache, and rolls back with conflict alert on 409", async () => {
    const qc = new QueryClient();
    qc.setQueryData(queryKeys.issues.detail("issue-default-api"), {
      id: "issue-default-api",
      kvLabels: { role: "worker" },
    });

    const spy = vi
      .spyOn(issuesApi, "updateKvLabels")
      .mockResolvedValueOnce({
        id: "issue-default-api",
        kvLabels: { role: "lead", server_tag: "synced" },
        cursor: "cur-2",
      })
      .mockRejectedValueOnce(new ApiError("Conflict", 409, { code: "kv_label_conflict" }));

    const { container: dom } = await renderWithQuery(
      <IssueKvLabelsRow
        issue={{ id: "issue-default-api", kvLabels: { role: "worker" } }}
      />,
      qc,
    );

    const editRoleBtn = dom.querySelector(
      '[aria-label="Edit role key-value"]',
    ) as HTMLButtonElement;
    await act(() => {
      editRoleBtn.click();
    });
    const editInput = dom.querySelector(
      '[aria-label="Value for role"]',
    ) as HTMLInputElement;
    await act(() => {
      setNativeInputValue(editInput, "lead");
    });
    const saveRoleBtn = dom.querySelector('[aria-label="Save role"]') as HTMLButtonElement;
    await act(async () => {
      saveRoleBtn.click();
    });

    expect(spy).toHaveBeenNthCalledWith(1, "issue-default-api", {
      set: { role: "lead" },
      ifMatch: { role: "worker" },
    });
    expect(qc.getQueryData(queryKeys.issues.detail("issue-default-api"))).toEqual({
      id: "issue-default-api",
      kvLabels: { role: "lead", server_tag: "synced" },
    });
    expect(dom.textContent).toContain("role=lead");
    expect(dom.textContent).toContain("server_tag=synced");

    // Trigger 409 conflict and verify rollback + alert message
    const editAgainBtn = dom.querySelector(
      '[aria-label="Edit role key-value"]',
    ) as HTMLButtonElement;
    await act(() => {
      editAgainBtn.click();
    });
    const conflictInput = dom.querySelector(
      '[aria-label="Value for role"]',
    ) as HTMLInputElement;
    await act(() => {
      setNativeInputValue(conflictInput, "stale");
    });
    const saveConflictBtn = dom.querySelector('[aria-label="Save role"]') as HTMLButtonElement;
    await act(async () => {
      saveConflictBtn.click();
    });

    expect(spy).toHaveBeenNthCalledWith(2, "issue-default-api", {
      set: { role: "stale" },
      ifMatch: { role: "lead" },
    });
    expect(dom.querySelector('[role="alert"]')?.textContent).toBe(
      "Key-value changed concurrently. Refresh and retry.",
    );
    const cancelBtn = dom.querySelector(
      '[aria-label="Cancel editing role"]',
    ) as HTMLButtonElement;
    await act(() => {
      cancelBtn.click();
    });
    expect(dom.textContent).toContain("role=lead");
  });
});

describe("IssueClaimLeaseRow", () => {
  const fixedNow = new Date("2026-12-01T15:00:00.000Z").getTime();

  it("hides when no lease fields are present", async () => {
    const { container: dom } = await renderWithQuery(
      <IssueClaimLeaseRow
        issue={{
          status: "todo",
          claimEpoch: 0,
          claimAttemptCount: 0,
          claimHolderProfile: null,
          claimHolderAgentId: null,
          claimHolderUserId: null,
          claimLeasedAt: null,
          claimLeaseExpiresAt: null,
        }}
        nowMs={fixedNow}
      />,
    );
    expect(dom.textContent).toBe("");
    expect(formatLeaseRemaining(14 * 60_000)).toBe("14m left");
  });

  it("renders active lease with inline status dot on the same text flow (no flex-wrap separating dot and text)", async () => {
    const { container: dom } = await renderWithQuery(
      <IssueClaimLeaseRow
        issue={{
          status: "in_progress",
          claimEpoch: 2,
          claimAttemptCount: 1,
          claimHolderProfile: "worker-1",
          claimLeaseExpiresAt: new Date(fixedNow + 14 * 60_000).toISOString(),
        }}
        nowMs={fixedNow}
      />,
    );
    const leaseEl = dom.querySelector('[data-testid="issue-claim-lease"]') as HTMLElement;
    expect(leaseEl?.getAttribute("data-lease-state")).toBe("active");
    expect(leaseEl?.textContent).toBe("Claimed by worker-1 · epoch 2 · 14m left");
    expect(leaseEl?.className).not.toContain("flex-wrap");
    const dotEl = leaseEl?.querySelector(".status-fill") as HTMLElement;
    expect(dotEl).not.toBeNull();
    expect(dotEl.className).toContain("inline-block");
  });

  it("renders expired lease state with inline status dot, holder, and attempt count", async () => {
    const { container: dom } = await renderWithQuery(
      <IssueClaimLeaseRow
        issue={{
          status: "todo",
          claimEpoch: 3,
          claimAttemptCount: 3,
          claimHolderProfile: "scanner-2",
          claimLeaseExpiresAt: new Date(fixedNow - 5 * 60_000).toISOString(),
        }}
        nowMs={fixedNow}
      />,
    );
    const leaseEl = dom.querySelector('[data-testid="issue-claim-lease"]') as HTMLElement;
    expect(leaseEl?.getAttribute("data-lease-state")).toBe("expired");
    expect(leaseEl?.textContent).toBe("Expired · scanner-2 · attempt 3");
    expect(leaseEl?.className).not.toContain("flex-wrap");
    const dotEl = leaseEl?.querySelector(".status-fill") as HTMLElement;
    expect(dotEl).not.toBeNull();
    expect(dotEl.className).toContain("inline-block");
  });

  it("hides the lease row when a claim was released or requeued and only prior attempts remain", async () => {
    const { container: dom } = await renderWithQuery(
      <IssueClaimLeaseRow
        issue={{
          status: "todo",
          claimEpoch: 2,
          claimAttemptCount: 2,
          claimHolderProfile: null,
          claimHolderAgentId: null,
          claimHolderUserId: null,
          claimLeasedAt: null,
          claimLeaseExpiresAt: null,
        }}
        nowMs={fixedNow}
      />,
    );
    expect(dom.querySelector('[data-testid="issue-claim-lease"]')).toBeNull();
    expect(dom.textContent).toBe("");
  });

  it("ticks the countdown and flips to expired when the deadline passes without external re-renders", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(fixedNow);
      const { container: dom } = await renderWithQuery(
        <IssueClaimLeaseRow
          issue={{
            status: "in_progress",
            claimEpoch: 1,
            claimAttemptCount: 1,
            claimHolderProfile: "worker-live",
            claimLeaseExpiresAt: new Date(fixedNow + 2_000).toISOString(),
          }}
        />,
      );
      expect(
        dom.querySelector('[data-testid="issue-claim-lease"]')?.getAttribute("data-lease-state"),
      ).toBe("active");
      expect(dom.textContent).toContain("2s left");

      await act(() => {
        vi.advanceTimersByTime(2_100);
      });

      const expiredEl = dom.querySelector('[data-testid="issue-claim-lease"]');
      expect(expiredEl?.getAttribute("data-lease-state")).toBe("expired");
      expect(expiredEl?.textContent).toBe("Expired · worker-live · attempt 1");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("IssueResultSchemaRow and IssueProfileAttributionRow", () => {
  it("unwraps InfiniteData and identifier-keyed recent comment caches and reacts to cache updates", async () => {
    const qc = new QueryClient();
    qc.setQueryData(queryKeys.issues.comments("issue-res-1"), {
      pages: [
        [
          {
            id: "c1",
            body: '```json schema=test-report@1\n{"passed":true,"total":12}\n```',
          },
        ],
      ],
      pageParams: [null],
    });
    qc.setQueryData([...queryKeys.issues.comments("PAP-777"), "recent"], [
      {
        id: "c-ident",
        body: '```json schema=git-commit@1\n{"sha":"1234567","message":"fix"}\n```',
      },
    ]);

    const { container: dom } = await renderWithQuery(
      <>
        <IssueResultSchemaRow
          issue={{
            id: "issue-res-1",
            status: "done",
            resultSchemaRef: "test-report@1",
            description: null,
            schemaBlocks: [],
          }}
        />
        <IssueResultSchemaRow
          issue={{
            id: "issue-res-ident",
            identifier: "PAP-777",
            status: "done",
            resultSchemaRef: "git-commit@1",
            description: null,
            schemaBlocks: [],
          }}
        />
        <IssueResultSchemaRow
          issue={{
            id: "issue-res-missing",
            status: "done",
            resultSchemaRef: "finding@1",
            description: "No structured block here",
            schemaBlocks: [],
          }}
        />
      </>,
      qc,
    );

    expect(dom.textContent).toContain("test-report@1");
    expect(dom.textContent).toContain("git-commit@1");
    expect(dom.textContent).toContain("finding@1");
    expect(dom.textContent).toContain("Missing block");

    await act(() => {
      qc.setQueryData(queryKeys.issues.comments("issue-res-missing"), {
        pages: [
          [
            {
              id: "c-late",
              body: '```json schema=finding@1\n{"severity":"low","title":"Resolved"}\n```',
            },
          ],
        ],
        pageParams: [null],
      });
    });

    expect(dom.textContent).not.toContain("Missing block");
  });

  it("formats createdByProfile with via human user or (profile) badge instead of local-board", async () => {
    const { container: dom } = await renderWithQuery(
      <>
        <IssueProfileAttributionRow
          createdByProfile="lead"
          createdByUserId="user-ada"
          resolvedHumanLabel="Ada"
        />
        <IssueProfileAttributionRow
          createdByProfile="triage-bot"
          createdByUserId="local-board"
          resolvedHumanLabel="Board"
        />
      </>,
    );

    const rows = dom.querySelectorAll('[data-testid="issue-created-by-profile"]');
    expect(rows[0]?.textContent).toContain("lead");
    expect(rows[0]?.textContent).toContain("via Ada");
    expect(rows[1]?.textContent).toContain("triage-bot");
    expect(rows[1]?.textContent).toContain("(profile)");
    expect(dom.textContent).not.toContain("local-board");
  });
});
