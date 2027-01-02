// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionAudienceMember, ConnectionGrant } from "@paperclipai/shared";
import { AudienceDialog } from "./IdentitiesSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class ImmediateLoadImage extends EventTarget {
  complete = true;
  naturalWidth = 64;
  crossOrigin: string | null = null;
  referrerPolicy = "";
  private _src = "";

  get src() {
    return this._src;
  }

  set src(value: string) {
    this._src = value;
  }
}

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function makeOrgGrant(memberUserIds: string[]): ConnectionGrant {
  return {
    id: "grant-org-1",
    companyId: "company-1",
    connectionId: "conn-1",
    kind: "organization",
    subjectUserId: null,
    providerTenant: null,
    credentialSecretRefs: [],
    status: "active",
    isDefault: true,
    createdByAgentId: null,
    createdByUserId: "user-dotta",
    revokedAt: null,
    revokedByAgentId: null,
    revokedByUserId: null,
    lastUsedAt: null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
    members: memberUserIds.map((userId, index) => ({
      id: `gm-${index}`,
      companyId: "company-1",
      grantId: "grant-org-1",
      subjectType: "user" as const,
      subjectId: userId,
      createdAt: new Date("2026-12-01T00:00:00Z"),
    })),
    capabilities: { canRevoke: true, canEditAudience: true },
  } as unknown as ConnectionGrant;
}

describe("AudienceDialog", () => {
  let container: HTMLDivElement;
  let root: Root;
  const originalImage = globalThis.Image;
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    globalThis.Image = ImmediateLoadImage as unknown as typeof Image;
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    globalThis.Image = originalImage;
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it("renders human avatars in both the selected preview and the people picker dropdown", async () => {
    const members: ConnectionAudienceMember[] = [
      {
        userId: "user-dotta",
        name: "Dotta B",
        email: "dotta@paperclip.ing",
        image: "/api/assets/dotta/content",
      },
      {
        userId: "user-devin",
        name: "Devin Foley",
        email: "devin@paperclip.ing",
        image: "https://cdn.example.test/devin.png",
      },
      {
        userId: "user-scott",
        name: "Scott",
        email: "scott@paperclip.ing",
        image: null,
      },
    ];

    await act(async () => {
      root.render(
        <AudienceDialog
          appName="Circleback for the organization"
          grant={makeOrgGrant(["user-dotta"])}
          members={members}
          pending={false}
          error={null}
          onCancel={vi.fn()}
          onSave={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    // Selected preview below the trigger button should show Dotta's avatar
    const previewImg = document.body.querySelector<HTMLImageElement>('img[data-slot="avatar-image"]');
    expect(previewImg?.getAttribute("src")).toBe("/api/assets/dotta/content?size=48");

    // Open the people picker popover
    const trigger = [...document.body.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("1 person selected"),
    );
    expect(trigger).toBeDefined();

    await act(async () => {
      trigger!.click();
      await Promise.resolve();
    });

    const rows = [...document.body.querySelectorAll<HTMLLabelElement>("label")];
    expect(rows.length).toBe(3);

    const rowFor = (name: string) => rows.find((row) => row.textContent?.includes(name));
    const dottaRow = rowFor("Dotta B");
    const devinRow = rowFor("Devin Foley");
    const scottRow = rowFor("Scott");

    expect(dottaRow?.querySelector<HTMLImageElement>('img[data-slot="avatar-image"]')?.getAttribute("src"))
      .toBe("/api/assets/dotta/content?size=48");
    expect(devinRow?.querySelector<HTMLImageElement>('img[data-slot="avatar-image"]')?.getAttribute("src"))
      .toBe("https://cdn.example.test/devin.png");
    expect(scottRow?.querySelector('img[data-slot="avatar-image"]')).toBeNull();
    expect(scottRow?.querySelector('[data-slot="avatar-fallback"]')?.textContent).toBe("SC");
  });
});
