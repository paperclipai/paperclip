// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DotRunnerConnection } from "./DotRunnerConnection";
import { buildDotSetupPrompt } from "../lib/dot-setup-prompt";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const apiMock = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  delete: vi.fn(),
}));

vi.mock("../api/client", () => ({
  api: apiMock,
}));

describe("DotRunnerConnection", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
    apiMock.get.mockReset();
    apiMock.post.mockReset();
    apiMock.delete.mockReset();
  });

  async function renderConnection() {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <DotRunnerConnection
            companyId="11111111-1111-4111-8111-111111111111"
            agentId="22222222-2222-4222-8222-222222222222"
            onBinding={() => {}}
          />
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 10 && !container.textContent?.includes("Event subscription:"); i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    return container;
  }

  it("tells the operator to resubscribe, not pair again, when a ready Dot's subscription expired", async () => {
    apiMock.get.mockResolvedValue({
      enabled: true,
      resourceUrl: "https://paperclip.example/mcp/runner",
      binding: {
        id: "33333333-3333-4333-8333-333333333333",
        status: "ready",
        connected: true,
        subscriptionVerified: false,
        subscriptionExpired: true,
        hasPendingChallenge: false,
      },
    });
    const el = await renderConnection();
    expect(el.textContent).toContain("Event subscription: expired");
    expect(el.textContent).toContain("Ask the Dot to subscribe again");
    expect(el.textContent).toContain("You do not need to pair it again");
    expect(el.textContent).not.toContain("Create a new prompt");
  });

  it("renews the pending prompt on the same agent after returning to its runtime page", async () => {
    const resourceUrl = "https://paperclip.example/mcp/runner";
    const id = "33333333-3333-4333-8333-333333333333";
    const nextId = "44444444-4444-4444-8444-444444444444";
    const state = { enabled: true, resourceUrl, canConfigureConnection: true,
      binding: { id, status: "pairing", connected: false, subscriptionVerified: false, hasPendingChallenge: false } };
    apiMock.get.mockResolvedValueOnce(state);
    apiMock.get.mockResolvedValue({ ...state, binding: { ...state.binding, id: nextId } });
    apiMock.post.mockResolvedValue({ bindingId: nextId, pairingCode: "fake-renewed-code", expiresAt: new Date(Date.now() + 300_000).toISOString() });
    const el = await renderConnection();
    const guide = el.querySelector("details")!;
    expect(guide.querySelector("summary")?.textContent).toBe("Set up the plugin manually");
    guide.open = true;
    const renew = Array.from(el.querySelectorAll("button")).find(button => button.textContent === "Create a new prompt");
    expect(renew).toBeDefined();
    await act(async () => renew!.click());
    expect(apiMock.post).toHaveBeenCalledWith(
      "/companies/11111111-1111-4111-8111-111111111111/agents/22222222-2222-4222-8222-222222222222/dot-binding",
      { replaceBindingId: id },
    );
    expect(apiMock.delete).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(el.querySelector('button[aria-label="Set up with Dot"]')).not.toBeNull());
    expect(el.querySelector("details")?.open).toBe(true);

    apiMock.get.mockResolvedValue({ ...state, binding: { ...state.binding, id: nextId, status: "connected", connected: true } });
    const refresh = Array.from(el.querySelectorAll("button")).find(button => button.textContent === "Refresh connection")!;
    await act(async () => refresh.click());
    await vi.waitFor(() => expect(el.textContent).toContain("Connection: connected"));
    expect(el.querySelector("details")?.open).toBe(true);
    expect(el.querySelector("details")?.textContent).toContain("attach the plugin if needed");
    expect(el.querySelector("details")?.textContent).not.toContain("Enter the one-use code");
  });

  it("keeps Dot setup short enough for chat and explicitly authorizes the avatar import", () => {
    const prompt = buildDotSetupPrompt({
      companyId: "11111111-1111-4111-8111-111111111111",
      agentId: "22222222-2222-4222-8222-222222222222",
      resourceUrl: "https://paperclip.example/mcp/runner",
      pairingCode: "test-pairing-code",
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    expect(prompt.length).toBeLessThan(2_000);
    expect(prompt.split("\n\n")[0]).toMatch(/I authorize you to .*copy your current Dot profile picture to this agent during setup/);
    expect(prompt).toContain("refreshBefore");
    expect(prompt).toContain("Subscribe again with the same arguments before then");
    expect(prompt).toContain("without a new pairing");
    expect(prompt.indexOf("paperclip_dot_set_avatar")).toBeGreaterThan(prompt.lastIndexOf("paperclip_dot_confirm_event"));
    expect(prompt).toMatch(/I authorize you to reply to routine text-only requests I send directly in my Paperclip chat with you/);
    expect(prompt).toMatch(/reply in that same chat without asking me again in Dot/);
    expect(prompt).toContain("The directChatReply field from paperclip_dot_read verifies the sender and destination");
    expect(prompt).toMatch(/when I explicitly ask, use your existing Paperclip read tools to check task status, assignees, or comment counts/i);
    expect(prompt).toContain("Use direct tools for lookups and edits I request in Dot. Use Runner for delegated work.");
    expect(prompt).toMatch(/Follow any approval required by Paperclip, Dot, or a tool/);
  });
});
