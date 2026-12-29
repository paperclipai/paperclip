// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionItem } from "@paperclipai/shared";
import type { CompanyUserProfile } from "@/lib/company-members";
import { AttentionCloseMenu } from "./AttentionCloseMenu";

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

function makeInteractionItem(overrides: Partial<AttentionItem> = {}): AttentionItem {
  return {
    id: "interaction-1",
    sourceKind: "issue_thread_interaction",
    subject: {
      kind: "issue_thread_interaction",
      id: "subject-1",
      companyId: "company-1",
      title: "Approve deploy",
      identifier: null,
      status: null,
      href: null,
      metadata: {},
    },
    audience: { kind: "user", userId: "viewer-1", reason: "addressee" },
    stale: null,
    closeModes: ["withdraw", "archive", "snooze"],
    obligationKey: null,
    obligationLeadId: null,
    ...overrides,
  } as unknown as AttentionItem;
}

describe("AttentionCloseMenu", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.stubGlobal("Image", ImmediateLoadImage);
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    if (typeof PointerEvent === "undefined") {
      vi.stubGlobal("PointerEvent", MouseEvent);
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
    vi.unstubAllGlobals();
  });

  it("shows human photo avatars and initials fallbacks in the Transfer to submenu", async () => {
    const onTransfer = vi.fn();
    const userLabelMap = new Map<string, string>([
      ["viewer-1", "Current Viewer"],
      ["user-devin", "Devin Foley"],
      ["user-leia", "Leia Marshall"],
      ["user-scott", "Scott"],
    ]);
    const userProfileMap = new Map<string, CompanyUserProfile>([
      ["viewer-1", { label: "Current Viewer", image: null }],
      ["user-devin", { label: "Devin Foley", image: "/api/assets/devin/content" }],
      ["user-leia", { label: "Leia Marshall", image: "https://cdn.example.test/leia.png" }],
      ["user-scott", { label: "Scott", image: null }],
    ]);

    await act(async () => {
      root!.render(
        <MemoryRouter>
          <AttentionCloseMenu
            item={makeInteractionItem()}
            currentUserId="viewer-1"
            userLabelMap={userLabelMap}
            userProfileMap={userProfileMap}
            onTransfer={onTransfer}
          />
        </MemoryRouter>,
      );
      await Promise.resolve();
    });

    const trigger = container.querySelector<HTMLButtonElement>("[data-attention-close-menu]");
    expect(trigger).not.toBeNull();

    await act(async () => {
      trigger!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
      trigger!.click();
      await Promise.resolve();
    });

    const transferTrigger = document.body.querySelector<HTMLElement>('[data-attention-close-mode="transfer"]');
    expect(transferTrigger).not.toBeNull();

    await act(async () => {
      transferTrigger!.focus();
      transferTrigger!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      transferTrigger!.click();
      await Promise.resolve();
    });

    const subContent = document.body.querySelector<HTMLElement>('[data-slot="dropdown-menu-sub-content"]');
    expect(subContent).not.toBeNull();

    const items = [...subContent!.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-item"]')];
    expect(items.map((el) => el.textContent?.trim())).toEqual([
      "@Devin Foley",
      "@Leia Marshall",
      "SC@Scott",
    ]);

    // Devin: local asset URL resized for xs avatar (48px)
    const devinAvatar = items[0]!.querySelector('[data-slot="avatar"]');
    expect(devinAvatar).not.toBeNull();
    expect(devinAvatar?.getAttribute("data-size")).toBe("xs");
    const devinImg = devinAvatar!.querySelector<HTMLImageElement>('img[data-slot="avatar-image"]');
    expect(devinImg?.getAttribute("src")).toBe("/api/assets/devin/content?size=48");

    // Leia: external photo URL preserved
    const leiaImg = items[1]!.querySelector<HTMLImageElement>('img[data-slot="avatar-image"]');
    expect(leiaImg?.getAttribute("src")).toBe("https://cdn.example.test/leia.png");

    // Scott: no photo -> initials fallback, no generic UserRound SVG
    const scottAvatar = items[2]!.querySelector('[data-slot="avatar"]');
    expect(scottAvatar).not.toBeNull();
    expect(scottAvatar!.querySelector('img[data-slot="avatar-image"]')).toBeNull();
    expect(scottAvatar!.querySelector('[data-slot="avatar-fallback"]')?.textContent).toBe("SC");
    expect(items[2]!.querySelector("svg")).toBeNull();

    // Selecting a person still transfers to that user
    await act(async () => {
      items[0]!.click();
      await Promise.resolve();
    });
    expect(onTransfer).toHaveBeenCalledWith(expect.objectContaining({ id: "interaction-1" }), "user-devin");
  });

  it("renders Withdraw request without a trailing ellipsis", async () => {
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <AttentionCloseMenu
            item={makeInteractionItem()}
            currentUserId="viewer-1"
            onWithdraw={vi.fn()}
            onArchive={vi.fn()}
            onSnooze={vi.fn()}
          />
        </MemoryRouter>,
      );
      await Promise.resolve();
    });

    const trigger = container.querySelector<HTMLButtonElement>("[data-attention-close-menu]");
    expect(trigger).not.toBeNull();

    await act(async () => {
      trigger!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
      trigger!.click();
      await Promise.resolve();
    });

    const withdrawItem = document.body.querySelector<HTMLElement>('[data-attention-close-mode="withdraw"]');
    expect(withdrawItem).not.toBeNull();
    expect(withdrawItem?.textContent?.trim()).toBe("Withdraw request");
  });

  it("withdraws immediately without opening a confirmation dialog", async () => {
    const onWithdraw = vi.fn();
    const item = makeInteractionItem();

    await act(async () => {
      root!.render(
        <MemoryRouter>
          <AttentionCloseMenu
            item={item}
            currentUserId="viewer-1"
            onWithdraw={onWithdraw}
          />
        </MemoryRouter>,
      );
      await Promise.resolve();
    });

    const trigger = container.querySelector<HTMLButtonElement>("[data-attention-close-menu]");
    expect(trigger).not.toBeNull();

    await act(async () => {
      trigger!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
      trigger!.click();
      await Promise.resolve();
    });

    const withdrawItem = document.body.querySelector<HTMLElement>('[data-attention-close-mode="withdraw"]');
    expect(withdrawItem).not.toBeNull();

    await act(async () => {
      withdrawItem!.click();
      await Promise.resolve();
    });

    expect(onWithdraw).toHaveBeenCalledTimes(1);
    expect(onWithdraw).toHaveBeenCalledWith(item);
    expect(document.body.querySelector("[data-attention-withdraw-dialog]")).toBeNull();
    expect(document.body.textContent).not.toContain("Withdraw this request?");
  });

  it("withdraws immediately without confirmation even when addressed to another user", async () => {
    const onWithdraw = vi.fn();
    const item = makeInteractionItem({
      audience: { kind: "user", userId: "user-dotta", reason: "addressee" },
    });
    const userLabelMap = new Map<string, string>([
      ["viewer-1", "Current Viewer"],
      ["user-dotta", "Dotta"],
    ]);

    await act(async () => {
      root!.render(
        <MemoryRouter>
          <AttentionCloseMenu
            item={item}
            currentUserId="viewer-1"
            userLabelMap={userLabelMap}
            onWithdraw={onWithdraw}
          />
        </MemoryRouter>,
      );
      await Promise.resolve();
    });

    const trigger = container.querySelector<HTMLButtonElement>("[data-attention-close-menu]");
    expect(trigger).not.toBeNull();

    await act(async () => {
      trigger!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
      trigger!.click();
      await Promise.resolve();
    });

    const withdrawItem = document.body.querySelector<HTMLElement>('[data-attention-close-mode="withdraw"]');
    expect(withdrawItem).not.toBeNull();

    await act(async () => {
      withdrawItem!.click();
      await Promise.resolve();
    });

    expect(onWithdraw).toHaveBeenCalledTimes(1);
    expect(onWithdraw).toHaveBeenCalledWith(item);
    expect(document.body.querySelector("[data-attention-withdraw-dialog]")).toBeNull();
    expect(document.body.textContent).not.toContain("Withdraw anyway?");
  });

  it("disables the menu trigger while a withdraw or close action is in flight", async () => {
    const onWithdraw = vi.fn();

    await act(async () => {
      root!.render(
        <MemoryRouter>
          <AttentionCloseMenu
            item={makeInteractionItem()}
            currentUserId="viewer-1"
            onWithdraw={onWithdraw}
            busy
          />
        </MemoryRouter>,
      );
      await Promise.resolve();
    });

    const trigger = container.querySelector<HTMLButtonElement>("[data-attention-close-menu]");
    expect(trigger).not.toBeNull();
    expect(trigger?.disabled).toBe(true);
  });
});
