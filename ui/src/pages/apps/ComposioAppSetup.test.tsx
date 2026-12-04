// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { COMPOSIO_SIGN_IN_LINK_MISSING, type ToolConnection } from "@paperclipai/shared";
import { describe, expect, it, vi } from "vitest";
import { ComposioAppSetup } from "./ComposioAppSetup";

const { setup } = vi.hoisted(() => ({ setup: vi.fn() }));
vi.mock("@/api/tools", () => ({ toolsApi: { setupComposioApp: setup } }));
vi.mock("@/api/companies-query", () => ({ useAccountIdentity: () => ({ userId: "user", settled: true }) }));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ pushToast: vi.fn() }) }));
vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
}));

async function submit(toolkit: string, inspect: (container: HTMLElement) => void) {
  const container = document.createElement("div");
  const root = createRoot(container);
  const queries = new QueryClient();
  try {
    await act(async () => root.render(
      <QueryClientProvider client={queries}>
        <ComposioAppSetup name={toolkit === "buffer" ? "Buffer" : "Gmail"} toolkit={toolkit}
          connections={[{ id: "saved", name: "Composio" } as ToolConnection]} onClose={vi.fn()} onConnectNew={vi.fn()} />
      </QueryClientProvider>,
    ));
    const button = [...container.querySelectorAll("button")].find(button => button.textContent === "Continue");
    expect(button).toBeDefined();
    await act(async () => button!.click());
    expect(setup).toHaveBeenLastCalledWith("saved", toolkit, { action: "start" });
    inspect(container);
  } finally {
    act(() => root.unmount());
    queries.clear();
  }
}

describe("Composio app setup recovery", () => {
  const missingLink = {
    status: 422,
    body: { error: "Composio did not return a sign-in link for this app.", details: { code: COMPOSIO_SIGN_IN_LINK_MISSING } },
  };

  it("opens the existing MCP setup with Buffer's official endpoint when Composio has no link", async () => {
    setup.mockRejectedValueOnce(missingLink);
    await submit("buffer", container => {
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("custom OAuth app");
      const link = new URL(container.querySelector("a")!.href);
      expect(link.pathname).toBe("/apps/byo");
      expect(link.searchParams.get("name")).toBe("Buffer");
      expect(link.searchParams.get("link")).toBe("https://mcp.buffer.com/mcp");
    });
  });

  it("keeps a valid Buffer sign-in link in the Composio flow", async () => {
    const authorizationUrl = "https://connect.composio.dev/link/buffer-example";
    setup.mockResolvedValueOnce({ status: "authorization_required", authorizationUrl });
    await submit("buffer", container => {
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.querySelector("a")?.href).toBe(authorizationUrl);
    });
  });

  it("links to Composio management for other apps when there is no sign-in link", async () => {
    setup.mockRejectedValueOnce(missingLink);
    await submit("gmail", container => {
      expect(container.querySelector("a")?.href).toBe("https://dashboard.composio.dev/~/org/connect/apps");
    });
  });
});
