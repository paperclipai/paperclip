// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AggregatorAppCatalogEntry } from "@paperclipai/shared/aggregator-app-catalog";
import { AggregatorConnectDialog } from "./AggregatorConnectDialog";

vi.mock("./AppLogo", () => ({ AppLogo: ({ name }: { name: string }) => <span data-logo={name} /> }));
vi.mock("./ComposioAppSetup", () => ({ ComposioAppSetup: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const attio = {
  slug: "attio",
  name: "Attio",
  routes: [{ provider: "composio", toolkit: "attio" }, { provider: "arcade", toolkit: "attio" }],
} as unknown as AggregatorAppCatalogEntry;

let root: ReturnType<typeof createRoot> | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

describe("AggregatorConnectDialog", () => {
  it("closes before navigating, so the close handler can't undo the jump to setup", () => {
    const calls: string[] = [];
    const host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(
      <AggregatorConnectDialog app={attio} connections={{}} onClose={() => calls.push("close")}
        onNavigate={(href) => calls.push(`navigate ${href}`)} />,
    ));
    const composio = [...document.body.querySelectorAll("button")].find((b) => b.textContent?.includes("Composio"));
    expect(composio).toBeTruthy();
    act(() => composio!.click());
    expect(calls).toEqual(["close", "navigate /apps/connect?source=composio&targetToolkit=attio"]);
  });
});
