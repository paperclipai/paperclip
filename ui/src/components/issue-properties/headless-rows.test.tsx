// @vitest-environment jsdom

import { act as reactAct, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "../../lib/queryKeys";
import {
  formatLeaseRemaining,
  HeadlessChannelScopeRows,
  HeadlessCreatorAttributionRow,
  IssueClaimLeaseRow,
  IssueKvLabelsRow,
  IssueResultSchemaRow,
  type KvLabelMutationPayload,
} from "./headless-rows";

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
  if (root) {
    await act(() => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

describe("HeadlessChannelScopeRows", () => {
  it("renders nothing on an ordinary manual board task", async () => {
    const { container: dom } = await renderWithQuery(
      <HeadlessChannelScopeRows issue={{ channelPath: null, scope: "board" }} />,
    );
    expect(dom.textContent).toBe("");
  });

  it("renders #channelPath badge and non-board scope pill", async () => {
    const { container: dom } = await renderWithQuery(
      <HeadlessChannelScopeRows
        issue={{ channelPath: "build/auth", scope: "channel" }}
      />,
    );
    expect(dom.querySelector('[data-testid="issue-channel-provenance"]')?.textContent).toContain(
      "build/auth",
    );
    expect(dom.textContent).toContain("channel");
  });

  it("renders agent scope pill when channelPath is absent", async () => {
    const { container: dom } = await renderWithQuery(
      <HeadlessChannelScopeRows issue={{ channelPath: null, scope: "agent" }} />,
    );
    expect(dom.querySelector('[data-testid="issue-scope-pill"]')?.textContent).toBe(
      "agent",
    );
  });
});

describe("IssueKvLabelsRow", () => {
  it("supports inline add, click-to-edit value, and remove with CAS preconditions", async () => {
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

    expect(dom.textContent).toContain("role=worker");
    expect(dom.textContent).toContain("env=staging");
    expect(dom.textContent).toContain("paperclip.internal=1");
    expect(dom.querySelector('[aria-label="Remove paperclip.internal label"]')).toBeNull();

    // Edit `role` value
    const editRoleBtn = dom.querySelector(
      '[aria-label="Edit role label"]',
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
      '[aria-label="Remove env label"]',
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
      '[aria-label="Add key-value label"]',
    ) as HTMLButtonElement;
    await act(() => {
      addBtn.click();
    });
    const keyInput = dom.querySelector('[aria-label="Label key"]') as HTMLInputElement;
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

  it("renders read-only pills when canEdit is false and hides empty state", async () => {
    const emptyRender = await renderWithQuery(
      <IssueKvLabelsRow issue={{ id: "issue-empty", kvLabels: {} }} canEdit={false} />,
    );
    expect(emptyRender.container.textContent).toBe("");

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

  it("renders active lease with holder, epoch, and remaining duration", async () => {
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
    const leaseEl = dom.querySelector('[data-testid="issue-claim-lease"]');
    expect(leaseEl?.getAttribute("data-lease-state")).toBe("active");
    expect(leaseEl?.textContent).toBe("Claimed by worker-1 · epoch 2 · 14m left");
  });

  it("renders expired lease state with holder and attempt count", async () => {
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
    const leaseEl = dom.querySelector('[data-testid="issue-claim-lease"]');
    expect(leaseEl?.getAttribute("data-lease-state")).toBe("expired");
    expect(leaseEl?.textContent).toBe("Expired · scanner-2 · attempt 3");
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
      expect(dom.querySelector('[data-testid="issue-claim-lease"]')?.getAttribute("data-lease-state")).toBe(
        "active",
      );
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

describe("IssueResultSchemaRow and HeadlessCreatorAttributionRow", () => {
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
        <HeadlessCreatorAttributionRow
          createdByProfile="lead"
          createdByUserId="user-ada"
          resolvedHumanLabel="Ada"
        />
        <HeadlessCreatorAttributionRow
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
