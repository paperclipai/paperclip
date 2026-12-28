// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Agent } from "@paperclipai/shared";
import { AgentBulkSettingsSheet } from "./AgentBulkSettingsSheet";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const { binding, list, adapterModels } = vi.hoisted(() => ({
  binding: {
    provider: "openai", method: "api_key", mode: "shared",
    connectionId: "10000000-0000-4000-8000-000000000001",
    grantId: "10000000-0000-4000-8000-000000000002",
  },
  list: vi.fn(),
  adapterModels: vi.fn(),
}));

vi.mock("@/api/ai-connections", () => ({ aiConnectionsApi: { list } }));
vi.mock("@/api/agents", () => ({ agentsApi: { adapterModels } }));
vi.mock("@/components/ai-connections/AiConnectionField", () => ({
  aiProviderForAdapter: () => "openai",
  AiConnectionField: ({ onChange }: { onChange: (value: unknown) => void }) => (
    <button type="button" onClick={() => onChange(binding)}>Pick connection</button>
  ),
}));

vi.mock("@/components/AgentConfigForm", () => ({
  ModelDropdown: ({ onChange }: { onChange: (value: string) => void }) => (
    <button type="button" onClick={() => onChange("paperclip/gpt-5.5")}>Pick model</button>
  ),
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  adapterModels.mockResolvedValue([]);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

async function pickConnection(routing: unknown, model: string) {
  list.mockResolvedValue({
    currentUserId: "user-1", canManageConnections: true, pools: [],
    connections: [{
      id: binding.connectionId, grantId: binding.grantId, companyId: "company-1", name: "Team key",
      provider: "openai", method: "api_key", ownership: "shared", status: "connected", isDefault: false, routing,
    }],
  });
  const agent = { id: "agent-1", name: "Pixel", companyId: "company-1", adapterType: "pi_local", adapterConfig: { model }, runtimeConfig: {}, status: "idle" } as unknown as Agent;
  await act(async () => root.render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AgentBulkSettingsSheet companyId="company-1" agents={[agent]} totalSelected={1} onClose={() => {}} />
    </QueryClientProvider>,
  ));
  await act(async () => document.querySelector<HTMLElement>('[aria-label="Change connection"]')!.click());
  await act(async () => [...document.querySelectorAll("button")].find(b => b.textContent === "Pick connection")!.click());
  await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}

it("explains a blocked update when the connection field reports no problem", async () => {
  await pickConnection({ kind: "microsoft-foundry", models: [{ id: "gpt-5.5" }] }, "paperclip/other");
  await act(async () => document.querySelector<HTMLElement>('[aria-label="Change default model"]')!.click());
  await act(async () => [...document.querySelectorAll("button")].find(b => b.textContent === "Pick model")!.click());
  const update = [...document.querySelectorAll("button")].find(b => b.textContent === "Update 1 agent")!;
  expect(update.disabled).toBe(true);
  expect([...document.querySelectorAll('[role="alert"]')].map(a => a.textContent)).toEqual(["Choose a model compatible with this connection."]);
});

it("leaves an incompatible connection to the connection field", async () => {
  await pickConnection({ kind: "bedrock", models: [] }, "openai/astra-6.2");
  expect(document.querySelectorAll('[role="alert"]')).toHaveLength(0);
});
