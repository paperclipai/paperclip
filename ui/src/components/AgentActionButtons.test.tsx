// @vitest-environment jsdom

import { act as reactAct } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@paperclipai/shared";
import { AgentActionButtons } from "./AgentActionButtons";

const agentsApiMocks = vi.hoisted(() => ({
  terminate: vi.fn(),
  restore: vi.fn(),
  remove: vi.fn(),
}));

vi.mock("../api/agents", () => ({
  agentsApi: {
    terminate: agentsApiMocks.terminate,
    restore: agentsApiMocks.restore,
    remove: agentsApiMocks.remove,
  },
}));

vi.mock("../context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: vi.fn() }),
}));

vi.mock("../context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: vi.fn() }),
}));

vi.mock("../lib/clipboard", () => ({
  copyTextToClipboard: vi.fn(async () => undefined),
}));

vi.mock("@/lib/router", () => ({
  useNavigate: () => vi.fn(),
}));

const agent = {
  id: "agent-1",
  companyId: "company-1",
  name: "Test Agent",
  urlKey: "test-agent",
  role: "engineer",
  status: "idle",
  adapterType: "claude_local",
  adapterConfig: {},
  runtimeConfig: {},
  permissions: {},
  pauseReason: null,
} as unknown as Agent;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

function renderButtons(props: {
  workActionsInMenu: boolean;
  agentOverride?: Agent;
  onBeforeNavigate?: () => boolean;
  onTerminateSuccess?: (terminated: Agent) => void;
}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <AgentActionButtons
          agent={props.agentOverride ?? agent}
          companyId={agent.companyId}
          workActionsInMenu={props.workActionsInMenu}
          onBeforeNavigate={props.onBeforeNavigate}
          onTerminateSuccess={props.onTerminateSuccess}
        />
      </QueryClientProvider>,
    );
  });
  return container!;
}

function findButton(text: string, scope: ParentNode = document.body): HTMLButtonElement {
  const button = [...scope.querySelectorAll("button")].find((candidate) =>
    candidate.textContent?.trim() === text,
  );
  if (!button) throw new Error(`No button with text "${text}"`);
  return button;
}

async function click(element: Element | null) {
  if (!element) throw new Error("Expected element to exist");
  await act(() => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

async function openOverflowAndClickTerminate(host: HTMLElement) {
  const trigger = host.querySelector<HTMLButtonElement>(
    `[aria-label="Open actions for ${agent.name}"]`,
  );
  await click(trigger);
  await click(findButton("Terminate"));
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  agentsApiMocks.terminate.mockReset();
  agentsApiMocks.restore.mockReset();
  agentsApiMocks.remove.mockReset();
});

describe.each([{ workActionsInMenu: false }, { workActionsInMenu: true }])(
  "AgentActionButtons terminate confirmation (workActionsInMenu: $workActionsInMenu)",
  ({ workActionsInMenu }) => {
    it("does not call terminate before the user confirms", async () => {
      const host = renderButtons({ workActionsInMenu });

      await openOverflowAndClickTerminate(host);

      expect(agentsApiMocks.terminate).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain(`Terminate ${agent.name}?`);
    });

    it("calls terminate after the user confirms", async () => {
      agentsApiMocks.terminate.mockResolvedValue(agent);
      const host = renderButtons({ workActionsInMenu });

      await openOverflowAndClickTerminate(host);
      await click(findButton("Terminate agent"));

      expect(agentsApiMocks.terminate).toHaveBeenCalledTimes(1);
      expect(agentsApiMocks.terminate).toHaveBeenCalledWith(agent.id, agent.companyId);
    });

    it("does not call terminate when the user cancels", async () => {
      const host = renderButtons({ workActionsInMenu });

      await openOverflowAndClickTerminate(host);
      await click(findButton("Cancel"));

      expect(agentsApiMocks.terminate).not.toHaveBeenCalled();
    });

    it("keeps the navigation guard after confirmation", async () => {
      const host = renderButtons({
        workActionsInMenu,
        onBeforeNavigate: () => false,
        onTerminateSuccess: vi.fn(),
      });

      await openOverflowAndClickTerminate(host);
      await click(findButton("Terminate agent"));

      expect(agentsApiMocks.terminate).not.toHaveBeenCalled();
    });
  },
);

describe("AgentActionButtons terminated agent restore and delete", () => {
  const terminatedAgent = {
    ...agent,
    status: "terminated",
    lifecycleState: "terminated",
  } as unknown as Agent;

  it("calls restore when Restore is clicked for a terminated agent", async () => {
    agentsApiMocks.restore.mockResolvedValue({ ...terminatedAgent, status: "paused", lifecycleState: "preparing" });
    const host = renderButtons({ workActionsInMenu: false, agentOverride: terminatedAgent });

    await click(findButton("Restore", host));

    expect(agentsApiMocks.restore).toHaveBeenCalledWith(terminatedAgent.id, terminatedAgent.companyId);
  });

  it("requires confirmation before permanently deleting a terminated agent", async () => {
    agentsApiMocks.remove.mockResolvedValue({ ok: true });
    const host = renderButtons({ workActionsInMenu: true, agentOverride: terminatedAgent });

    const trigger = host.querySelector<HTMLButtonElement>(`[aria-label="Open actions for ${terminatedAgent.name}"]`);
    await click(trigger);
    await click(findButton("Delete permanently"));

    expect(agentsApiMocks.remove).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(`Permanently delete ${terminatedAgent.name}?`);

    await click(findButton("Delete permanently"));
    expect(agentsApiMocks.remove).toHaveBeenCalledWith(terminatedAgent.id, terminatedAgent.companyId);
  });
});
