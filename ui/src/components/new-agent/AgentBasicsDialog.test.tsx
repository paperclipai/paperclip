// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentBasicsDialog } from "./AgentBasicsDialog";

const agents = vi.hoisted(() => ({ create: vi.fn(), update: vi.fn(), get: vi.fn(), list: vi.fn() }));
vi.mock("@/api/agents", () => ({ agentsApi: agents }));
vi.mock("@/api/adapters", () => ({ adaptersApi: { list: async () => [{ type: "codex_local", loaded: true }] } }));
vi.mock("@/api/instanceSettings", () => ({ instanceSettingsApi: { getExperimental: async () => ({}) } }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("@/hooks/useCloudInstance", () => ({ useCloudInstance: () => null }));
vi.mock("@/hooks/useCloudHarnessPolicy", () => ({
  useCloudHarnessPolicy: () => ({ isCloudRunnerProviderAllowed: () => true, isCloudHarnessAllowed: () => true }),
}));
vi.mock("../AgentCharacter", () => ({ AgentCharacter: () => null }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
let root: Root;
let container: HTMLDivElement;
let cache: QueryClient;

beforeEach(() => {
  Object.values(agents).forEach(mock => mock.mockReset());
  agents.list.mockResolvedValue([]);
  agents.create.mockImplementation(async (_companyId: string, input: Record<string, unknown>) =>
    ({ ...input, id: input.setupId, pauseReason: "setup" }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
});

afterEach(async () => {
  await act(async () => root.unmount());
  cache.clear();
  container.remove();
  vi.unstubAllGlobals();
});

it("creates the setup identity on a plain HTTP origin, where crypto.randomUUID is missing", async () => {
  // Browsers expose crypto.randomUUID only in a secure context (HTTPS or localhost).
  const getRandomValues = vi.fn(crypto.getRandomValues.bind(crypto));
  vi.stubGlobal("crypto", { getRandomValues });

  await act(async () => root.render(
    <QueryClientProvider client={cache}>
      <AgentBasicsDialog open onClose={vi.fn()} onContinue={vi.fn()} />
    </QueryClientProvider>,
  ));
  const input = document.querySelector<HTMLInputElement>('input[placeholder="e.g. Darnold"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Ada");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const next = [...document.querySelectorAll("button")].find(button => button.textContent?.trim() === "Choose adapter")!;
  await act(async () => next.click());

  expect(agents.create).toHaveBeenCalledTimes(1);
  expect(agents.create.mock.calls[0][1]).toMatchObject({ name: "Ada", setupId: expect.stringMatching(UUID_V4) });
  expect(getRandomValues).toHaveBeenCalled();
  expect(document.body.textContent).toContain("Choose an adapter");
});
