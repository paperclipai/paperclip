// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Avatar, AvatarFallback, AvatarImage } from "./avatar";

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

describe("AvatarImage thumbnail sizing", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.stubGlobal("Image", ImmediateLoadImage);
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

  it("appends retina thumbnail size buckets based on parent Avatar size", async () => {
    const cases = [
      { size: "xs" as const, expected: "/api/assets/user-1/content?size=48" },
      { size: "sm" as const, expected: "/api/assets/user-1/content?size=48" },
      { size: "default" as const, expected: "/api/assets/user-1/content?size=64" },
      { size: undefined, expected: "/api/assets/user-1/content?size=64" },
      { size: "lg" as const, expected: "/api/assets/user-1/content?size=96" },
    ];

    for (const { size, expected } of cases) {
      await act(async () => {
        root!.render(
          <Avatar size={size}>
            <AvatarImage src="/api/assets/user-1/content" alt="Alex" />
            <AvatarFallback>Alex</AvatarFallback>
          </Avatar>,
        );
        await Promise.resolve();
      });

      const img = container.querySelector<HTMLImageElement>('img[data-slot="avatar-image"]');
      expect(img).not.toBeNull();
      expect(img?.getAttribute("src")).toBe(expected);
      expect(img?.hasAttribute("thumbnailSize")).toBe(false);
    }
  });

  it("respects explicit thumbnailSize overrides and does not forward thumbnailSize to the DOM", async () => {
    await act(async () => {
      root!.render(
        <Avatar size="sm">
          <AvatarImage src="/api/assets/user-1/content" alt="Alex" thumbnailSize={128} />
          <AvatarFallback>Alex</AvatarFallback>
        </Avatar>,
      );
      await Promise.resolve();
    });

    const img = container.querySelector<HTMLImageElement>('img[data-slot="avatar-image"]');
    expect(img?.getAttribute("src")).toBe("/api/assets/user-1/content?size=128");
    expect(img?.hasAttribute("thumbnailSize")).toBe(false);
    expect(img?.hasAttribute("thumbnailsize")).toBe(false);
  });

  it("allows opting out of thumbnail resizing with thumbnailSize={false}", async () => {
    await act(async () => {
      root!.render(
        <Avatar size="lg">
          <AvatarImage src="/api/assets/user-1/content" alt="Alex" thumbnailSize={false} />
          <AvatarFallback>Alex</AvatarFallback>
        </Avatar>,
      );
      await Promise.resolve();
    });

    const img = container.querySelector<HTMLImageElement>('img[data-slot="avatar-image"]');
    expect(img?.getAttribute("src")).toBe("/api/assets/user-1/content");
    expect(img?.hasAttribute("thumbnailSize")).toBe(false);
  });

  it("preserves already-sized local asset URLs, download URLs, external URLs, and data URLs", async () => {
    const passthroughUrls = [
      "/api/assets/user-1/content?size=128",
      "/api/assets/user-1/content?download=1",
      "https://cdn.example.test/alex.png",
      "data:image/png;base64,iVBORw0KGgo=",
    ];

    for (const url of passthroughUrls) {
      await act(async () => {
        root!.render(
          <Avatar size="sm">
            <AvatarImage src={url} alt="Alex" />
            <AvatarFallback>Alex</AvatarFallback>
          </Avatar>,
        );
        await Promise.resolve();
      });

      const img = container.querySelector<HTMLImageElement>('img[data-slot="avatar-image"]');
      expect(img?.getAttribute("src")).toBe(url);
    }
  });
});
