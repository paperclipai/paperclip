// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GrokBotSetup } from "./GrokBotSetup";

const grok = vi.hoisted(() => ({
  resume: vi.fn(), create: vi.fn(), connection: vi.fn(), pair: vi.fn(), configure: vi.fn(), verify: vi.fn(),
}));
vi.mock("@/api/grokBot", () => ({ grokBotApi: grok }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: async () => [] } }));
const content = vi.hoisted(() => ({ props: null as null | { step: number; connection?: unknown; busy: boolean; onNext: () => void } }));
vi.mock("./GrokBotSetupContent", () => ({
  GrokBotSetupContent: (props: typeof content.props) => { content.props = props; return null; },
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const binding = { id: "binding-1", status: "connected", connected: true, routine: { configured: true, verified: false, revision: 1, lastExchange: null } };
let root: Root;
let container: HTMLDivElement;
let cache: QueryClient;

beforeEach(() => {
  Object.values(grok).forEach(mock => mock.mockReset());
  content.props = null;
  grok.resume.mockResolvedValue({
    agent: { id: "agent-1", name: "Grok", botName: "grok_bot", role: "general", reportsTo: null, status: "active" },
    binding,
  });
  grok.connection.mockResolvedValue({ enabled: true, canConfigureConnection: true, agentLifecycleState: "setup", binding });
  grok.verify.mockResolvedValue({});
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
  await act(async () => root.unmount());
  cache.clear();
  container.remove();
  vi.unstubAllGlobals();
});

it("sends a verify request on a plain HTTP origin, where crypto.randomUUID is missing", async () => {
  const getRandomValues = vi.fn(crypto.getRandomValues.bind(crypto));
  vi.stubGlobal("crypto", { getRandomValues });

  await act(async () => root.render(
    <QueryClientProvider client={cache}>
      <GrokBotSetup companyId="company-1" companyName="Paperclip" onBack={vi.fn()} onClose={vi.fn()} />
    </QueryClientProvider>,
  ));
  await vi.waitFor(() => expect(content.props).toMatchObject({ step: 3, connection: { binding: { id: "binding-1" } } }));
  await act(async () => content.props!.onNext());

  await vi.waitFor(() => expect(grok.verify).toHaveBeenCalledTimes(1));
  expect(grok.verify).toHaveBeenCalledWith("company-1", "agent-1", "binding-1", expect.stringMatching(UUID_V4));
  expect(getRandomValues).toHaveBeenCalled();
});
