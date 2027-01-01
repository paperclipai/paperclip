// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Agent, CompanySecret } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentAccessSection } from "./AgentAccessSection";
import { agentsApi } from "../../api/agents";

const mocks = vi.hoisted(() => ({
  pushToast: vi.fn(),
}));

vi.mock("../../context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: mocks.pushToast }),
}));

vi.mock("../../api/agents", () => ({
  agentsApi: {
    list: vi.fn(),
    get: vi.fn(),
    update: vi.fn(),
  },
}));

vi.mock("../../components/AgentAvatar", () => ({
  AgentAvatar: ({ agent }: { agent: { name: string } }) => <span data-testid={`avatar-${agent.name}`} />,
}));

function makeAgent(overrides: Partial<Agent> & { id: string; name: string }): Agent {
  return {
    companyId: "company-1",
    role: "engineer",
    title: null,
    icon: null,
    status: "active",
    adapterType: "claude_local",
    adapterConfig: {},
    ...overrides,
  } as unknown as Agent;
}

const secret = {
  id: "secret-openai",
  companyId: "company-1",
  name: "OPENAI_API_KEY",
  key: "openai-api-key",
} as unknown as CompanySecret;

async function flushUi() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  valueSetter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("AgentAccessSection", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    document.body.innerHTML = "";
  });

  async function renderSection(agents: Agent[]) {
    vi.mocked(agentsApi.list).mockResolvedValue(agents);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AgentAccessSection companyId="company-1" reference={{ kind: "company", secret }} />
        </QueryClientProvider>,
      );
    });
    await flushUi();
    return queryClient;
  }

  function findButton(label: string): HTMLButtonElement | undefined {
    return Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === label,
    );
  }

  function findCheckbox(ariaLabel: string): HTMLElement | null {
    return document.body.querySelector(`[role="checkbox"][aria-label="${ariaLabel}"]`);
  }

  it("displays a filterable checkbox list of eligible agents and grants access to multiple agents at once", async () => {
    const existing = makeAgent({
      id: "agent-existing",
      name: "AlreadyHas",
      adapterConfig: { env: { OPENAI_API_KEY: { type: "secret_ref", secretId: secret.id } } },
    });
    const terminated = makeAgent({ id: "agent-gone", name: "Terminated", status: "terminated" });
    const alpha = makeAgent({ id: "agent-alpha", name: "Alpha", title: "Backend engineer" });
    const beta = makeAgent({ id: "agent-beta", name: "Beta", title: "Frontend designer" });
    const gamma = makeAgent({ id: "agent-gamma", name: "Gamma", title: "QA specialist" });

    vi.mocked(agentsApi.get).mockImplementation(async (id) => {
      return [existing, terminated, alpha, beta, gamma].find((a) => a.id === id)! as never;
    });
    vi.mocked(agentsApi.update).mockImplementation(async (id, payload) => {
      const target = [existing, terminated, alpha, beta, gamma].find((a) => a.id === id)!;
      return { ...target, adapterConfig: payload.adapterConfig ?? {} } as never;
    });

    await renderSection([existing, terminated, gamma, alpha, beta]);

    const addBtn = findButton("Add agent");
    expect(addBtn).toBeDefined();
    await act(async () => {
      addBtn!.click();
    });
    await flushUi();

    // Only eligible (non-terminated, not already granted) agents appear.
    expect(findCheckbox("Select Alpha")).not.toBeNull();
    expect(findCheckbox("Select Beta")).not.toBeNull();
    expect(findCheckbox("Select Gamma")).not.toBeNull();
    expect(findCheckbox("Select AlreadyHas")).toBeNull();
    expect(findCheckbox("Select Terminated")).toBeNull();

    // Give access is disabled with no selection.
    expect(findButton("Give access")?.disabled).toBe(true);

    // Check Alpha, then filter to "designer" (matches Beta by title) and check Beta.
    await act(async () => {
      findCheckbox("Select Alpha")!.click();
    });
    expect(findButton("Give access")?.disabled).toBe(false);

    const filterInput = document.body.querySelector('input[placeholder="Filter agents"]') as HTMLInputElement;
    expect(filterInput).not.toBeNull();
    await act(async () => {
      setInputValue(filterInput, "designer");
    });
    expect(findCheckbox("Select Alpha")).toBeNull();
    expect(findCheckbox("Select Beta")).not.toBeNull();
    expect(findCheckbox("Select Gamma")).toBeNull();

    await act(async () => {
      findCheckbox("Select Beta")!.click();
    });

    // Selection count preserves Alpha (hidden by filter) + Beta.
    const giveAccessBtn = findButton("Give access (2)");
    expect(giveAccessBtn).toBeDefined();
    expect(giveAccessBtn!.disabled).toBe(false);

    // Non-matching filter shows empty message.
    await act(async () => {
      setInputValue(filterInput, "zzzzz");
    });
    expect(document.body.textContent).toContain("No matches.");

    // Customize env var name and submit.
    const envInput = document.body.querySelector("#agent-access-env-key") as HTMLInputElement;
    await act(async () => {
      setInputValue(envInput, "CUSTOM_OPENAI_KEY");
    });

    await act(async () => {
      giveAccessBtn!.click();
    });
    await flushUi();

    expect(agentsApi.update).toHaveBeenCalledTimes(2);
    expect(agentsApi.update).toHaveBeenCalledWith(
      "agent-alpha",
      {
        adapterConfig: { env: { CUSTOM_OPENAI_KEY: { type: "secret_ref", secretId: secret.id } } },
        replaceAdapterConfig: true,
      },
      "company-1",
    );
    expect(agentsApi.update).toHaveBeenCalledWith(
      "agent-beta",
      {
        adapterConfig: { env: { CUSTOM_OPENAI_KEY: { type: "secret_ref", secretId: secret.id } } },
        replaceAdapterConfig: true,
      },
      "company-1",
    );
    expect(mocks.pushToast).toHaveBeenCalledWith({
      title: "Access granted",
      body: "2 agents now receive CUSTOM_OPENAI_KEY",
      tone: "success",
    });
  });

  it("keeps popover open with failed agents selected and displays inline error on partial failure", async () => {
    const alpha = makeAgent({ id: "agent-alpha", name: "Alpha" });
    const beta = makeAgent({
      id: "agent-beta",
      name: "Beta",
      adapterConfig: { env: { OPENAI_API_KEY: { type: "plain", value: "existing" } } },
    });

    vi.mocked(agentsApi.get).mockImplementation(async (id) => (id === "agent-alpha" ? alpha : beta) as never);
    vi.mocked(agentsApi.update).mockImplementation(async (id, payload) => ({
      ...(id === "agent-alpha" ? alpha : beta),
      adapterConfig: payload.adapterConfig ?? {},
    }) as never);

    await renderSection([alpha, beta]);

    await act(async () => {
      findButton("Add agent")!.click();
    });
    await flushUi();

    await act(async () => {
      findCheckbox("Select Alpha")!.click();
      findCheckbox("Select Beta")!.click();
    });

    await act(async () => {
      findButton("Give access (2)")!.click();
    });
    await flushUi();

    // Popover stays open, Alpha is unchecked, Beta remains checked, error is displayed inline.
    expect(findCheckbox("Select Alpha")?.getAttribute("data-state")).toBe("unchecked");
    expect(findCheckbox("Select Beta")?.getAttribute("data-state")).toBe("checked");
    const alert = document.body.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Beta already has an env var named OPENAI_API_KEY.");
    expect(mocks.pushToast).toHaveBeenCalledWith({
      title: "Access partially granted",
      body: "1 agent granted OPENAI_API_KEY; 1 failed.",
      tone: "info",
    });
  });

  it("shows an empty message when every agent already has access", async () => {
    const only = makeAgent({
      id: "agent-1",
      name: "OnlyAgent",
      adapterConfig: { env: { OPENAI_API_KEY: { type: "secret_ref", secretId: secret.id } } },
    });

    await renderSection([only]);

    await act(async () => {
      findButton("Add agent")!.click();
    });
    await flushUi();

    expect(document.body.textContent).toContain("Every agent already has access.");
    expect(findButton("Give access")?.disabled).toBe(true);
  });

  it("keeps picker opening, filtering, and selection linear on a large company roster", async () => {
    const TOTAL_AGENTS = 300;
    const EXISTING_COUNT = 100;
    const MAX_ID_READS = TOTAL_AGENTS * 25;
    const MAX_NAME_READS = TOTAL_AGENTS * 15;
    let idReads = 0;
    let nameReads = 0;

    const agents = Array.from({ length: TOTAL_AGENTS }, (_, index) => {
      const padded = String(index).padStart(3, "0");
      const rawId = `agent-${padded}`;
      const rawName = `Agent ${padded}`;
      const hasAccess = index < EXISTING_COUNT;
      const base = makeAgent({
        id: rawId,
        name: rawName,
        title: hasAccess ? "Existing access" : `Team ${index % 10}`,
        adapterConfig: hasAccess
          ? { env: { OPENAI_API_KEY: { type: "secret_ref", secretId: secret.id } } }
          : {},
      });
      Object.defineProperty(base, "id", {
        enumerable: true,
        get() {
          idReads += 1;
          if (idReads > MAX_ID_READS) {
            throw new Error(`read agent.id ${idReads} times; linear limit is ${MAX_ID_READS}`);
          }
          return rawId;
        },
      });
      Object.defineProperty(base, "name", {
        enumerable: true,
        get() {
          nameReads += 1;
          if (nameReads > MAX_NAME_READS) {
            throw new Error(`read agent.name ${nameReads} times; linear limit is ${MAX_NAME_READS}`);
          }
          return rawName;
        },
      });
      return base;
    });

    await renderSection(agents);

    await act(async () => {
      findButton("Add agent")!.click();
    });
    await flushUi();

    const filterInput = document.body.querySelector('input[placeholder="Filter agents"]') as HTMLInputElement;
    expect(filterInput).not.toBeNull();

    // Filter down to a single agent, check it, then switch filter and check another.
    await act(async () => {
      setInputValue(filterInput, "Agent 150");
    });
    expect(findCheckbox("Select Agent 150")).not.toBeNull();
    expect(findCheckbox("Select Agent 050")).toBeNull();
    await act(async () => {
      findCheckbox("Select Agent 150")!.click();
    });

    await act(async () => {
      setInputValue(filterInput, "Agent 245");
    });
    await act(async () => {
      findCheckbox("Select Agent 245")!.click();
    });

    // Clear filter and toggle one more selection.
    await act(async () => {
      setInputValue(filterInput, "");
    });
    await act(async () => {
      findCheckbox("Select Agent 200")!.click();
    });

    expect(findButton("Give access (3)")?.disabled).toBe(false);
    expect(idReads).toBeGreaterThanOrEqual(TOTAL_AGENTS);
    expect(idReads).toBeLessThanOrEqual(MAX_ID_READS);
    expect(nameReads).toBeGreaterThanOrEqual(TOTAL_AGENTS);
    expect(nameReads).toBeLessThanOrEqual(MAX_NAME_READS);
  });
});
