// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionGrant } from "@paperclipai/shared";
import { AiConnectionAccountControls } from "./AiConnectionAccountControls";
import type { AiConnectionSummary } from "./model";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()!;
    act(() => root.unmount());
  }
  document.body.innerHTML = "";
});

function render(node: React.ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(node));
  return container;
}

const baseGrant: ConnectionGrant = {
  id: "grant-1",
  connectionId: "conn-1",
  companyId: "company-1",
  kind: "company",
  status: "active",
  subjectUserId: null,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T00:00:00Z"),
  capabilities: { canRevoke: true },
} as unknown as ConnectionGrant;

const googleSubscription: AiConnectionSummary = {
  id: "conn-1",
  grantId: "grant-1",
  companyId: "company-1",
  provider: "google",
  method: "subscription",
  name: "Antigravity",
  accountLabel: "user@example.test",
  ownership: "shared",
  isDefault: false,
  status: "connected",
};

describe("AiConnectionAccountControls", () => {
  it("renders the Use paid AI credits toggle defaulting ON for Google Antigravity subscriptions", () => {
    const onTogglePaidCredits = vi.fn();
    const container = render(
      <AiConnectionAccountControls
        account={googleSubscription}
        grant={baseGrant}
        currentUserId="user-1"
        canEditPaidCredits
        onTogglePaidCredits={onTogglePaidCredits}
        onMakeDefault={vi.fn()}
        onReconnect={vi.fn()}
        onRevoke={vi.fn()}
      />,
    );
    const toggle = container.querySelector('button[role="switch"][aria-label="Use paid AI credits"]') as HTMLButtonElement | null;
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    expect(toggle?.disabled).toBe(false);

    act(() => { toggle?.click(); });
    expect(onTogglePaidCredits).toHaveBeenCalledWith(false);
  });

  it("omits the paid AI credits toggle for non-Google or API-key connections", () => {
    for (const account of [
      { ...googleSubscription, method: "api_key" as const },
      { ...googleSubscription, provider: "openai" as const },
    ]) {
      const container = render(
        <AiConnectionAccountControls
          account={account}
          grant={baseGrant}
          currentUserId="user-1"
          canEditPaidCredits
          onTogglePaidCredits={vi.fn()}
          onMakeDefault={vi.fn()}
          onReconnect={vi.fn()}
          onRevoke={vi.fn()}
        />,
      );
      expect(container.querySelector('button[role="switch"][aria-label="Use paid AI credits"]')).toBeNull();
    }
  });
});
