// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { ComposerImageAttachments, type ComposerImageAttachment } from "./ComposerImageAttachments";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flushLazyModal() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe("ComposerImageAttachments", () => {
  beforeAll(async () => {
    await import("@/components/ImageGalleryModal");
  });
  let container: HTMLDivElement;
  let root: Root;
  let blobCounter = 0;
  let createdUrls: string[] = [];
  let revokedUrls: string[] = [];
  let originalCreateObjectURL: typeof URL.createObjectURL | undefined;
  let originalRevokeObjectURL: typeof URL.revokeObjectURL | undefined;

  beforeEach(() => {
    blobCounter = 0;
    createdUrls = [];
    revokedUrls = [];
    originalCreateObjectURL = URL.createObjectURL;
    originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => {
      blobCounter += 1;
      const url = `blob:http://localhost/test-${blobCounter}`;
      createdUrls.push(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    if (originalCreateObjectURL) URL.createObjectURL = originalCreateObjectURL;
    if (originalRevokeObjectURL) URL.revokeObjectURL = originalRevokeObjectURL;
    vi.restoreAllMocks();
  });

  it("opens the image lightbox when clicking a local File (blob:) thumbnail and closes cleanly via close button, backdrop, and Escape", async () => {
    const file = new File(["png"], "screen.png", { type: "image/png" });
    const onRemove = vi.fn();
    const onPreviewOpenChange = vi.fn();
    const images: ComposerImageAttachment[] = [
      { id: "img-1", name: "screen.png", file, status: "uploading" },
    ];

    await act(async () => {
      root.render(
        <ComposerImageAttachments
          images={images}
          onRemove={onRemove}
          onPreviewOpenChange={onPreviewOpenChange}
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Preview screen.png"]');
    expect(trigger).not.toBeNull();

    // Open lightbox while uploading (local blob preview)
    await act(async () => {
      trigger!.click();
    });
    await flushLazyModal();

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const dialogImg = dialog!.querySelector<HTMLImageElement>("img");
    expect(dialogImg?.getAttribute("src")).toBe("blob:http://localhost/test-1");
    expect(dialogImg?.getAttribute("alt")).toBe("screen.png");
    const downloadLink = dialog!.querySelector<HTMLAnchorElement>('a[aria-label="Download screen.png"]');
    expect(downloadLink?.getAttribute("href")).toBe("blob:http://localhost/test-1");
    expect(onPreviewOpenChange).toHaveBeenLastCalledWith(true);

    // Close via Close button
    const closeBtn = dialog!.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
    expect(closeBtn).not.toBeNull();
    await act(async () => {
      closeBtn!.click();
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(onPreviewOpenChange).toHaveBeenLastCalledWith(false);
    expect(onRemove).not.toHaveBeenCalled();

    // Re-open and close via Escape
    await act(async () => {
      trigger!.click();
    });
    await flushLazyModal();
    const reopenedDialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(reopenedDialog).not.toBeNull();
    await act(async () => {
      reopenedDialog!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    // Re-open and close via backdrop click
    await act(async () => {
      trigger!.click();
    });
    await flushLazyModal();
    const dialogForBackdrop = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialogForBackdrop).not.toBeNull();
    await act(async () => {
      dialogForBackdrop!.click();
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(onRemove).not.toHaveBeenCalled();
  });

  it("supports uploaded URLs and data: URLs and lets users cycle across multiple attached screenshots", async () => {
    const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
    const images: ComposerImageAttachment[] = [
      { id: "att-1", name: "first.png", contentPath: "/api/attachments/att-1/content", status: "attached" },
      { id: "att-2", name: "second.png", contentPath: dataUrl, status: "attached" },
    ];

    await act(async () => {
      root.render(<ComposerImageAttachments images={images} onRemove={vi.fn()} />);
    });

    const secondTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="Preview second.png"]');
    expect(secondTrigger).not.toBeNull();

    await act(async () => {
      secondTrigger!.click();
    });
    await flushLazyModal();

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector("[data-gallery-counter]")?.textContent).toBe("2 / 2");
    expect(dialog.querySelector<HTMLImageElement>("img")?.getAttribute("src")).toBe(dataUrl);
    expect(dialog.querySelector<HTMLAnchorElement>('a[aria-label="Download second.png"]')?.getAttribute("href")).toBe(dataUrl);

    const prevBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Previous"]')!;
    await act(async () => {
      prevBtn.click();
    });
    expect(dialog.querySelector("[data-gallery-counter]")?.textContent).toBe("1 / 2");
    expect(dialog.querySelector<HTMLImageElement>("img")?.getAttribute("src")).toBe("/api/attachments/att-1/content?size=1600");
    expect(dialog.querySelector<HTMLAnchorElement>('a[aria-label="Download first.png"]')?.getAttribute("href")).toBe("/api/attachments/att-1/content?download=1");
  });

  it("removes and retries attachments without opening the preview lightbox", async () => {
    const onRemove = vi.fn();
    const onRetry = vi.fn();
    const images: ComposerImageAttachment[] = [
      { id: "err-1", name: "broken.png", contentPath: "data:image/png;base64,AAAA", status: "error", error: "Upload failed" },
    ];

    await act(async () => {
      root.render(<ComposerImageAttachments images={images} onRemove={onRemove} onRetry={onRetry} />);
    });

    const retryBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Retry broken.png"]')!;
    await act(async () => {
      retryBtn.click();
    });
    await flushLazyModal();
    expect(onRetry).toHaveBeenCalledWith("err-1");
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    const removeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Remove broken.png"]')!;
    await act(async () => {
      removeBtn.click();
    });
    await flushLazyModal();
    expect(onRemove).toHaveBeenCalledWith("err-1");
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it("reuses File object URLs across rerenders, revokes on removal and unmount, and notifies onPreviewOpenChange(false) when removed or unmounted", async () => {
    const onPreviewOpenChange = vi.fn();
    const fileA = new File(["a"], "shot-a.png", { type: "image/png" });
    const fileB = new File(["b"], "shot-b.png", { type: "image/png" });

    await act(async () => {
      root.render(
        <ComposerImageAttachments
          images={[{ id: "att-a", name: "shot-a.png", file: fileA, status: "attached" }]}
          onRemove={vi.fn()}
          onPreviewOpenChange={onPreviewOpenChange}
        />,
      );
    });
    expect(createdUrls).toEqual(["blob:http://localhost/test-1"]);
    expect(revokedUrls).toEqual([]);

    // Adding a second file reuses fileA's object URL and creates only one new URL for fileB.
    await act(async () => {
      root.render(
        <ComposerImageAttachments
          images={[
            { id: "att-a", name: "shot-a.png", file: fileA, status: "attached" },
            { id: "att-b", name: "shot-b.png", file: fileB, status: "attached" },
          ]}
          onRemove={vi.fn()}
          onPreviewOpenChange={onPreviewOpenChange}
        />,
      );
    });
    expect(createdUrls).toEqual([
      "blob:http://localhost/test-1",
      "blob:http://localhost/test-2",
    ]);
    expect(revokedUrls).toEqual([]);

    // Open preview on shot-a, then remove shot-a: preview closes, fileA URL is revoked, fileB URL stays live.
    const triggerA = container.querySelector<HTMLButtonElement>('button[aria-label="Preview shot-a.png"]')!;
    await act(async () => {
      triggerA.click();
    });
    await flushLazyModal();
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(onPreviewOpenChange).toHaveBeenLastCalledWith(true);

    await act(async () => {
      root.render(
        <ComposerImageAttachments
          images={[{ id: "att-b", name: "shot-b.png", file: fileB, status: "attached" }]}
          onRemove={vi.fn()}
          onPreviewOpenChange={onPreviewOpenChange}
        />,
      );
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(onPreviewOpenChange).toHaveBeenLastCalledWith(false);
    expect(revokedUrls).toEqual(["blob:http://localhost/test-1"]);

    // Open preview on shot-b, then unmount the component while open:
    // onPreviewOpenChange(false) fires and fileB's object URL is revoked.
    const triggerB = container.querySelector<HTMLButtonElement>('button[aria-label="Preview shot-b.png"]')!;
    await act(async () => {
      triggerB.click();
    });
    await flushLazyModal();
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(onPreviewOpenChange).toHaveBeenLastCalledWith(true);

    await act(async () => {
      root.unmount();
    });
    expect(onPreviewOpenChange).toHaveBeenLastCalledWith(false);
    expect(revokedUrls).toEqual([
      "blob:http://localhost/test-1",
      "blob:http://localhost/test-2",
    ]);

    // Recreate root for afterEach cleanup.
    root = createRoot(container);
  });

  it("closes only the image preview without dismissing a parent composer dialog on Escape or backdrop click", async () => {
    const onParentOpenChange = vi.fn();
    const images: ComposerImageAttachment[] = [
      { id: "att-1", name: "nested.png", contentPath: "data:image/png;base64,AAAA", status: "attached" },
    ];

    await act(async () => {
      root.render(
        <Dialog open onOpenChange={onParentOpenChange}>
          <DialogContent
            aria-describedby={undefined}
            onPointerDownOutside={(event) => {
              const target = event.detail.originalEvent.target as HTMLElement | null;
              if (target?.closest("[data-radix-popper-content-wrapper], [data-paperclip-floating-ui]")) {
                event.preventDefault();
              }
            }}
          >
            <DialogTitle>New task</DialogTitle>
            <ComposerImageAttachments images={images} onRemove={vi.fn()} />
          </DialogContent>
        </Dialog>,
      );
    });

    const trigger = document.body.querySelector<HTMLButtonElement>('button[aria-label="Preview nested.png"]')!;
    expect(trigger).not.toBeNull();

    // Close via Escape
    await act(async () => {
      trigger.click();
    });
    await flushLazyModal();

    const dialogsAfterOpen = document.body.querySelectorAll<HTMLElement>('[role="dialog"]');
    expect(dialogsAfterOpen.length).toBe(2);

    const galleryDialog = dialogsAfterOpen[dialogsAfterOpen.length - 1]!;
    expect(galleryDialog.hasAttribute("data-paperclip-floating-ui")).toBe(true);
    await act(async () => {
      galleryDialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(document.body.querySelectorAll('[role="dialog"]').length).toBe(1);
    expect(onParentOpenChange).not.toHaveBeenCalled();

    // Radix's FocusScope restores trigger focus in a setTimeout(0) macrotask
    // after the closed dialog unmounts. Yield one macrotask so the
    // restoration has actually run before asserting it.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.activeElement).toBe(trigger);

    // Re-open and close via pointerdown + click on the gallery backdrop
    await act(async () => {
      trigger.click();
    });
    await flushLazyModal();

    const dialogsForBackdrop = document.body.querySelectorAll<HTMLElement>('[role="dialog"]');
    expect(dialogsForBackdrop.length).toBe(2);
    const galleryBackdrop = dialogsForBackdrop[dialogsForBackdrop.length - 1]!;
    await act(async () => {
      galleryBackdrop.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
      galleryBackdrop.click();
    });

    expect(document.body.querySelectorAll('[role="dialog"]').length).toBe(1);
    expect(onParentOpenChange).not.toHaveBeenCalled();

    // Same macrotask-timed restoration as the Escape path above.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.activeElement).toBe(trigger);
  });
});
