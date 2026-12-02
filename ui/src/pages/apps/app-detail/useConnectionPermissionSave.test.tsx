// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import type { ToolConnection } from "@paperclipai/shared";
import { toolsApi } from "@/api/tools";
import { queryKeys } from "@/lib/queryKeys";
import { useConnectionPermissionSave } from "./useConnectionPermissionSave";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => vi.restoreAllMocks());

it("refreshes the connection's grants after its agent picks are saved", async () => {
  vi.spyOn(toolsApi, "finishApp").mockResolvedValue({
    profile: { id: "profile-1", profileKey: "app:conn-1" },
    profileEntries: [],
    profileBindings: [],
    policies: [],
    connection: { id: "conn-1" },
  } as unknown as Awaited<ReturnType<typeof toolsApi.finishApp>>);
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let save: ReturnType<typeof useConnectionPermissionSave>["save"] | undefined;
  function Harness() {
    save = useConnectionPermissionSave({
      companyId: "company-1",
      connectionId: "conn-1",
      connection: { id: "conn-1", connectionPurpose: "tool" } as ToolConnection,
      catalog: [],
      onError: vi.fn(),
    }).save;
    return null;
  }
  act(() => root.render(createElement(QueryClientProvider, { client }, createElement(Harness))));
  await act(async () => {
    save!({ enabled: new Set(), askFirst: new Set(), access: { mode: "specific", agentIds: new Set(["agent-b"]) } });
  });
  await vi.waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.tools.connectionGrants("conn-1") }));
  act(() => root.unmount());
  host.remove();
});
