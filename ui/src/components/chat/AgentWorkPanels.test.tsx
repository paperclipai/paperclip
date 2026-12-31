// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentArtifactsPanel } from "./AgentWorkPanels";

const list = vi.hoisted(() => vi.fn(async () => ({ artifacts: [], nextCursor: null })));
vi.mock("@/api/artifacts", () => ({ artifactsApi: { list } }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("AgentArtifactsPanel", () => {
  afterEach(() => list.mockClear());

  it.each([
    { projectId: "project-1", scope: { projectId: "project-1" }, empty: "This project doesn't have any artifacts yet." },
    { projectId: null, scope: { agentId: "agent-1" }, empty: "This agent hasn't produced any artifacts yet." },
  ])("lists the project's artifacts in a project chat, else the agent's ($scope)", async ({ projectId, scope, empty }) => {
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(
      <QueryClientProvider client={new QueryClient()}>
        <AgentArtifactsPanel companyId="company-1" agentId="agent-1" projectId={projectId} />
      </QueryClientProvider>,
    ));
    await act(async () => vi.waitFor(() => expect(host.textContent).toBe(empty)));
    expect(list.mock.calls).toEqual([["company-1", { ...scope, limit: expect.any(Number), cursor: undefined }]]);
    await act(async () => root.unmount());
  });
});
