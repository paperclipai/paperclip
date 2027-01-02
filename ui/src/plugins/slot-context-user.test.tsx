// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PluginHostContext } from "./bridge";
import { queryKeys } from "@/lib/queryKeys";
import {
  _resetPluginModuleLoader,
  PluginSlotMount,
  registerPluginReactComponent,
  type ResolvedPluginSlot,
} from "./slots";

const slot: ResolvedPluginSlot = {
  type: "page",
  id: "page",
  displayName: "Page",
  exportName: "FixturePage",
  pluginId: "fixture",
  pluginKey: "fixture.page",
  pluginDisplayName: "Fixture",
  pluginVersion: "1",
};
const context = { companyId: "company-1", companyPrefix: "PAP" };
const session = {
  session: { id: "session-1", userId: "user-1" },
  user: { id: "user-1", email: null, name: null, image: null },
};
let root: Root;
let container: HTMLDivElement;
let client: QueryClient;
let received: Array<Partial<PluginHostContext>>;

async function render(className?: string) {
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <PluginSlotMount slot={slot} context={context} className={className} />
    </QueryClientProvider>,
  ));
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  received = [];
  registerPluginReactComponent("fixture.page", "FixturePage", (props) => {
    received.push(props.context);
    return <span>Fixture page</span>;
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  client.clear();
  _resetPluginModuleLoader();
  vi.unstubAllGlobals();
});

it.each([undefined, "wrapper"])("passes the signed-in user to a slot component (className: %s)", async (className) => {
  client.setQueryData(queryKeys.auth.session, session);
  await render(className);
  expect(container.textContent).toBe("Fixture page");
  expect(received.at(-1)).toEqual({ ...context, userId: "user-1" });
});

it("passes a null user until the session loads, then the signed-in user", async () => {
  await render();
  expect(received.at(-1)).toEqual({ ...context, userId: null });
  await act(async () => {
    client.setQueryData(queryKeys.auth.session, session);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(received.at(-1)).toEqual({ ...context, userId: "user-1" });
});
