// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTaskDetailInterfaceMode } from "./IssueDetail";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/api/auth", () => ({
  authApi: {
    getSession: () => new Promise(() => {}),
  },
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: () => new Promise(() => {}),
  },
}));

vi.mock("@/api/workspacePreferences", () => ({
  workspacePreferencesApi: {
    get: () => new Promise(() => {}),
    update: vi.fn(),
  },
}));

describe("useTaskDetailInterfaceMode", () => {
  let client: QueryClient;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
  });

  it("reports loaded=true immediately in conversationMode even while session and settings are pending, while keeping task routes gated", async () => {
    let conversationResult: ReturnType<typeof useTaskDetailInterfaceMode> | null = null;
    let taskResult: ReturnType<typeof useTaskDetailInterfaceMode> | null = null;

    function Probe() {
      conversationResult = useTaskDetailInterfaceMode(true);
      taskResult = useTaskDetailInterfaceMode(false);
      return null;
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <Probe />
        </QueryClientProvider>,
      );
    });

    expect(conversationResult).toMatchObject({
      loaded: true,
      taskChatShellEnabled: true,
      classicTaskInterfaceEnabled: false,
    });
    expect(taskResult).toMatchObject({
      loaded: false,
    });
  });
});
