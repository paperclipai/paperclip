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

async function clickButton(container: HTMLElement, label: string) {
  const button = [...container.querySelectorAll("button")].find(button => button.textContent === label);
  if (!button) throw new Error(`Could not find the "${label}" button`);
  await act(async () => button.click());
}

async function submit(toolkit: string, inspect: (container: HTMLElement) => void | Promise<void>) {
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
    await clickButton(container, "Continue");
    expect(setup).toHaveBeenLastCalledWith("saved", toolkit, { action: "start" });
    await inspect(container);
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

  it("removes the previous sign-in link when Composio cannot issue a replacement", async () => {
    const authorizationUrl = "https://connect.composio.dev/link/old-buffer";
    setup.mockResolvedValueOnce({ status: "authorization_required", authorizationUrl })
      .mockRejectedValueOnce(missingLink);
    await submit("buffer", async container => {
      expect(container.querySelector("a")?.href).toBe(authorizationUrl);
      await clickButton(container, "Get a new link");
      expect(setup).toHaveBeenLastCalledWith("saved", "buffer", { action: "start" });
      expect(container.querySelector('[role="status"]')).toBeNull();
      expect([...container.querySelectorAll("a")].map(link => link.textContent))
        .toEqual(["Connect directly to Buffer"]);
      expect([...container.querySelectorAll("button")].map(button => button.textContent)).toContain("Continue");
    });
  });

  it("keeps the current sign-in link when the completion check fails", async () => {
    const authorizationUrl = "https://connect.composio.dev/link/buffer-example";
    setup.mockResolvedValueOnce({ status: "authorization_required", authorizationUrl })
      .mockRejectedValueOnce({
        status: 409,
        body: { error: "Finish connecting this app in Composio, then check again" },
      });
    await submit("buffer", async container => {
      await clickButton(container, "I’ve connected it");
      expect(setup).toHaveBeenLastCalledWith("saved", "buffer", { action: "complete" });
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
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
