// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@paperclipai/shared";
import { agentsApi, type AdapterModel } from "@/api/agents";
import { ComposerRunSettingsPicker } from "./ComposerRunSettingsPicker";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function makeAgent(
  id: string,
  name: string,
  adapterType: Agent["adapterType"],
  adapterConfig: Record<string, unknown> = {},
  extra: Partial<Agent> = {},
): Agent {
  return {
    id,
    name,
    role: "general",
    adapterType,
    adapterConfig,
    runtimeConfig: {},
    ...extra,
  } as unknown as Agent;
}

describe("ComposerRunSettingsPicker assignee harness labels", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let client: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    root = null;
    client.clear();
    container.remove();
    vi.unstubAllGlobals();
  });

  it("shows Antigravity and the right human-readable harness labels in assignee selection", async () => {
    const cases: Array<{
      id: string;
      name: string;
      adapterType: Agent["adapterType"];
      adapterConfig: Record<string, unknown>;
      extra?: Partial<Agent>;
      expectedLabel: string;
    }> = [
      {
        id: "ag",
        name: "Mayer",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx", acpxAgent: "antigravity" },
        expectedLabel: "Antigravity",
      },
      {
        id: "ag-setup",
        name: "Pending AG",
        adapterType: "process",
        adapterConfig: {},
        extra: {
          pauseReason: "setup",
          metadata: {
            setupAdapterPending: true,
            setupAdapterChoice: { adapterType: "paperclip_runner", runnerProvider: "antigravity", runner: "auto" },
          },
        },
        expectedLabel: "Antigravity",
      },
      {
        id: "copilot",
        name: "Copilot Agent",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx", acpxAgent: "copilot" },
        expectedLabel: "GitHub Copilot",
      },
      {
        id: "claude-runner",
        name: "Claude Runner",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx", acpxAgent: "claude" },
        expectedLabel: "Claude Code",
      },
      {
        id: "codex-runner",
        name: "Codex Runner",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "codex" },
        expectedLabel: "Codex",
      },
      {
        id: "opencode-runner",
        name: "OpenCode Runner",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "opencode" },
        expectedLabel: "OpenCode",
      },
      {
        id: "opencode-openrouter",
        name: "OpenRouter Agent",
        adapterType: "opencode_local",
        adapterConfig: { model: "openrouter/deepseek/deepseek-v4" },
        expectedLabel: "OpenCode · OpenRouter",
      },
      {
        id: "pi-runner",
        name: "Pi Runner",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx", acpxAgent: "pi" },
        expectedLabel: "Pi",
      },
      {
        id: "kimi-runner",
        name: "Kimi Runner",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx", acpxAgent: "kimi" },
        expectedLabel: "Kimi Code",
      },
      {
        id: "grok-runner",
        name: "Grok Runner",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx", acpxAgent: "grok" },
        expectedLabel: "Grok Build",
      },
      {
        id: "cursor-runner",
        name: "Cursor Runner",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx", acpxAgent: "cursor" },
        expectedLabel: "Cursor",
      },
      {
        id: "cursor-cloud-runner",
        name: "Cursor Cloud Runner",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "cursor_cloud" },
        expectedLabel: "Cursor Cloud",
      },
      {
        id: "gemini",
        name: "Gemini Agent",
        adapterType: "gemini_local",
        adapterConfig: {},
        expectedLabel: "Gemini CLI",
      },
      {
        id: "hermes",
        name: "Hermes Agent",
        adapterType: "hermes_local",
        adapterConfig: {},
        expectedLabel: "Hermes",
      },
      {
        id: "hermes-gw",
        name: "Hermes GW",
        adapterType: "hermes_gateway",
        adapterConfig: {},
        expectedLabel: "Hermes Gateway",
      },
      {
        id: "openclaw-gw",
        name: "OpenClaw GW",
        adapterType: "openclaw_gateway",
        adapterConfig: {},
        expectedLabel: "OpenClaw Gateway",
      },
      {
        id: "openai-dot",
        name: "Dot Agent",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "openai_dot" },
        expectedLabel: "OpenAI Dot",
      },
      {
        id: "grok-bot",
        name: "Grok Bot Agent",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "grok_bot" },
        expectedLabel: "Grok Bot",
      },
      {
        id: "muse",
        name: "Muse Agent",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "muse" },
        expectedLabel: "Muse",
      },
      {
        id: "claude-managed",
        name: "Managed Claude",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "claude_managed" },
        expectedLabel: "Claude Managed",
      },
      {
        id: "aws-agentcore",
        name: "AgentCore",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "aws_agentcore" },
        expectedLabel: "AWS AgentCore",
      },
      {
        id: "plugin-droid",
        name: "Droid Agent",
        adapterType: "droid_local" as Agent["adapterType"],
        adapterConfig: {},
        expectedLabel: "Droid",
      },
      {
        id: "unknown-runner",
        name: "Unknown Runner",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "future_unknown_provider" },
        expectedLabel: "Paperclip Runner",
      },
    ];

    const agents = new Map(
      cases.map((c) => [c.id, makeAgent(c.id, c.name, c.adapterType, c.adapterConfig, c.extra)]),
    );
    const options = cases.map((c) => ({ id: `agent:${c.id}`, label: c.name }));

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={client}>
          <ComposerRunSettingsPicker
            companyId="company-1"
            assigneeValue="agent:ag"
            currentAssigneeValue="agent:ag"
            options={options}
            agents={agents}
            settings={null}
            onSettingsChange={vi.fn()}
            onAssigneeChange={vi.fn()}
            modelOptionsOverride={[]}
            initialOpen
            initialView="agents"
          />
        </QueryClientProvider>,
      );
    });

    const rows = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[aria-label="Assignees"] [role="option"]'),
    );
    for (const c of cases) {
      const row = rows.find((el) => el.textContent?.includes(c.name));
      expect(row, `expected row for ${c.name}`).toBeDefined();
      const spans = Array.from(row!.querySelectorAll("span"));
      const harnessText = spans[spans.length - 1]?.textContent;
      expect(harnessText, `${c.name} harness label`).toBe(c.expectedLabel);
      expect(row!.textContent).not.toContain("paperclip_runner");
    }

    // Searching by "Antigravity" should match the Antigravity agents.
    const search = document.querySelector<HTMLInputElement>('[aria-label="Search assignees"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "Antigravity");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const matchedNames = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[aria-label="Assignees"] [role="option"]'),
    ).map((el) => el.textContent);
    expect(matchedNames.some((t) => t?.includes("Mayer"))).toBe(true);
    expect(matchedNames.some((t) => t?.includes("Pending AG"))).toBe(true);
    expect(matchedNames).toHaveLength(2);
  });
});

describe("ComposerRunSettingsPicker model caching", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let client: QueryClient;

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    root = null;
    client.clear();
    container.remove();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function flushAsync() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  function optionTexts() {
    return Array.from(
      document.querySelectorAll<HTMLButtonElement>('[aria-label="Models"] [role="option"]'),
    ).map((el) => el.textContent ?? "");
  }

  it("reuses cached models across reloads while still reloading the latest list", async () => {
    const agent = makeAgent("claude-1", "Mira", "claude_local", { model: "claude-sonnet-4-5" });
    const agents = new Map([[agent.id, agent]]);
    const options = [{ id: `agent:${agent.id}`, label: agent.name }];
    const initialModels: AdapterModel[] = [
      { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" },
    ];
    const updatedModels: AdapterModel[] = [
      { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" },
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
    ];
    const spy = vi.spyOn(agentsApi, "adapterModels").mockResolvedValueOnce(initialModels);

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={client}>
          <ComposerRunSettingsPicker
            companyId="company-1"
            assigneeValue={`agent:${agent.id}`}
            currentAssigneeValue={`agent:${agent.id}`}
            options={options}
            agents={agents}
            settings={null}
            onSettingsChange={vi.fn()}
            onAssigneeChange={vi.fn()}
            initialOpen
            initialView="models"
          />
        </QueryClientProvider>,
      );
    });
    await flushAsync();
    expect(optionTexts().some((t) => t.includes("Claude Sonnet 4.5"))).toBe(true);

    // Simulate a fresh page reload (new QueryClient, preserved localStorage).
    await act(async () => {
      root!.unmount();
    });
    client.clear();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    let resolveLatest!: (models: AdapterModel[]) => void;
    spy.mockImplementationOnce(() => new Promise((resolve) => { resolveLatest = resolve; }));

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={client}>
          <ComposerRunSettingsPicker
            companyId="company-1"
            assigneeValue={`agent:${agent.id}`}
            currentAssigneeValue={`agent:${agent.id}`}
            options={options}
            agents={agents}
            settings={null}
            onSettingsChange={vi.fn()}
            onAssigneeChange={vi.fn()}
            initialOpen
            initialView="models"
          />
        </QueryClientProvider>,
      );
    });

    // Cached model is available immediately before the background reload finishes.
    expect(optionTexts().some((t) => t.includes("Claude Sonnet 4.5"))).toBe(true);
    expect(document.body.textContent).not.toContain("Loading models…");
    expect(spy).toHaveBeenCalledTimes(2);

    // Background reload updates the list with the latest models.
    await act(async () => {
      resolveLatest(updatedModels);
    });
    await vi.waitFor(() => {
      expect(optionTexts().some((t) => t.includes("Claude Sonnet 4.6"))).toBe(true);
    });

    // A subsequent reload reuses the newly cached list immediately.
    await act(async () => {
      root!.unmount();
    });
    client.clear();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    spy.mockImplementationOnce(() => new Promise(() => {}));

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={client}>
          <ComposerRunSettingsPicker
            companyId="company-1"
            assigneeValue={`agent:${agent.id}`}
            currentAssigneeValue={`agent:${agent.id}`}
            options={options}
            agents={agents}
            settings={null}
            onSettingsChange={vi.fn()}
            onAssigneeChange={vi.fn()}
            initialOpen
            initialView="models"
          />
        </QueryClientProvider>,
      );
    });
    expect(optionTexts().some((t) => t.includes("Claude Sonnet 4.6"))).toBe(true);
  });

  it("reuses cached native account-bound models while closed and reloads when opened", async () => {
    const agent = makeAgent("ag-1", "Mayer", "paperclip_runner", {
      provider: "acpx",
      acpxAgent: "antigravity",
      model: "gemini-3-pro",
    });
    const agents = new Map([[agent.id, agent]]);
    const options = [{ id: `agent:${agent.id}`, label: agent.name }];
    const spy = vi.spyOn(agentsApi, "adapterModels").mockResolvedValueOnce([
      { id: "gemini-3-pro", label: "Gemini 3 Pro" },
    ]);

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={client}>
          <ComposerRunSettingsPicker
            companyId="company-1"
            assigneeValue={`agent:${agent.id}`}
            currentAssigneeValue={`agent:${agent.id}`}
            options={options}
            agents={agents}
            settings={null}
            onSettingsChange={vi.fn()}
            onAssigneeChange={vi.fn()}
            initialOpen
            initialView="models"
          />
        </QueryClientProvider>,
      );
    });
    await flushAsync();
    expect(optionTexts().some((t) => t.includes("Gemini 3 Pro"))).toBe(true);

    // Fresh reload: render closed first. Should reuse cached label without calling server yet.
    await act(async () => {
      root!.unmount();
    });
    client.clear();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    spy.mockClear();

    let resolveLatest!: (models: AdapterModel[]) => void;
    spy.mockImplementationOnce(() => new Promise((resolve) => { resolveLatest = resolve; }));

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={client}>
          <ComposerRunSettingsPicker
            companyId="company-1"
            assigneeValue={`agent:${agent.id}`}
            currentAssigneeValue={`agent:${agent.id}`}
            options={options}
            agents={agents}
            settings={null}
            onSettingsChange={vi.fn()}
            onAssigneeChange={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    expect(container.querySelector('[data-testid="task-chat-composer-model-label"]')?.textContent).toBe("Gemini 3 Pro");
    expect(spy).not.toHaveBeenCalled();

    // Opening the picker shows cached models immediately and triggers a background reload.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Select model and effort"]')!.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[aria-label="Choose exact model"]')!.click();
    });
    expect(optionTexts().some((t) => t.includes("Gemini 3 Pro"))).toBe(true);
    expect(document.body.textContent).not.toContain("Loading models…");
    expect(spy).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveLatest([
        { id: "gemini-3-pro", label: "Gemini 3 Pro" },
        { id: "gemini-3-ultra", label: "Gemini 3 Ultra" },
      ]);
    });
    await vi.waitFor(() => {
      expect(optionTexts().some((t) => t.includes("Gemini 3 Ultra"))).toBe(true);
    });
  });

  it("keeps showing cached models if the background reload fails and reloads on reopen", async () => {
    const agent = makeAgent("codex-1", "Codex", "codex_local", { model: "gpt-5" });
    const agents = new Map([[agent.id, agent]]);
    const options = [{ id: `agent:${agent.id}`, label: agent.name }];
    const spy = vi.spyOn(agentsApi, "adapterModels")
      .mockResolvedValueOnce([{ id: "gpt-5", label: "GPT-5" }]);

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={client}>
          <ComposerRunSettingsPicker
            companyId="company-1"
            assigneeValue={`agent:${agent.id}`}
            currentAssigneeValue={`agent:${agent.id}`}
            options={options}
            agents={agents}
            settings={null}
            onSettingsChange={vi.fn()}
            onAssigneeChange={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    await flushAsync();

    // Opening the picker on an already-mounted composer reloads latest while keeping cached models.
    spy.mockResolvedValueOnce([
      { id: "gpt-5", label: "GPT-5" },
      { id: "gpt-5-pro", label: "GPT-5 Pro" },
    ]);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Select model and effort"]')!.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[aria-label="Choose exact model"]')!.click();
    });
    await flushAsync();
    expect(optionTexts().some((t) => t.includes("GPT-5 Pro"))).toBe(true);

    // Reload with network error still displays the cached models.
    await act(async () => {
      root!.unmount();
    });
    client.clear();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    spy.mockRejectedValueOnce(new Error("network offline"));

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={client}>
          <ComposerRunSettingsPicker
            companyId="company-1"
            assigneeValue={`agent:${agent.id}`}
            currentAssigneeValue={`agent:${agent.id}`}
            options={options}
            agents={agents}
            settings={null}
            onSettingsChange={vi.fn()}
            onAssigneeChange={vi.fn()}
            initialOpen
            initialView="models"
          />
        </QueryClientProvider>,
      );
    });
    await flushAsync();
    expect(optionTexts().some((t) => t.includes("GPT-5 Pro"))).toBe(true);
  });
});
