// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompanyArtifact } from "@/api/artifacts";
import { ArtifactCard } from "./ArtifactCard";
import { VideoCard } from "./RichArtifactCards";
import { ArtifactPrint } from "./v1/ArtifactPrint";
import { ArtifactRow } from "./v1/ArtifactRow";
import { subjectFromCompanyArtifact } from "./v1/kinds";
import { testSubject } from "./v1/test-subject";

vi.mock("@/lib/router", () => ({
  Link: ({
    to,
    children,
    disableIssueQuicklook: _disableIssueQuicklook,
    ...props
  }: { to: string; children?: React.ReactNode; disableIssueQuicklook?: boolean } & React.ComponentProps<"a">) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));

interface MockObserverRecord {
  callback: IntersectionObserverCallback;
  options: IntersectionObserverInit | undefined;
  observed: Element[];
  disconnect: ReturnType<typeof vi.fn<() => void>>;
}

function installMockIntersectionObserver() {
  const records: MockObserverRecord[] = [];
  class MockIntersectionObserver implements IntersectionObserver {
    readonly root: Element | Document | null = null;
    readonly rootMargin: string;
    readonly scrollMargin = "0px";
    readonly thresholds: ReadonlyArray<number> = [];
    private readonly record: MockObserverRecord;

    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.rootMargin = options?.rootMargin ?? "0px";
      this.record = {
        callback,
        options,
        observed: [],
        disconnect: vi.fn<() => void>(),
      };
      records.push(this.record);
    }

    observe(target: Element) {
      this.record.observed.push(target);
    }

    unobserve() {}

    disconnect() {
      this.record.disconnect();
    }

    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  }

  vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);

  const trigger = (record: MockObserverRecord, isIntersecting: boolean) => {
    act(() => {
      record.callback(
        record.observed.map(
          (target) => ({ isIntersecting, target }) as IntersectionObserverEntry,
        ),
        {} as IntersectionObserver,
      );
    });
  };

  return { records, trigger };
}

function makeVideoCardArtifact(overrides: Partial<CompanyArtifact> = {}): CompanyArtifact {
  return {
    id: "art-video-1",
    source: "attachment",
    mediaKind: "video",
    title: "demo-recording.mp4",
    previewText: null,
    contentType: "video/mp4",
    contentPath: "/api/attachments/v1/content",
    openPath: null,
    downloadPath: null,
    issue: { id: "issue-1", identifier: "ACM-1", title: "Demo task" },
    project: null,
    createdByAgent: null,
    updatedAt: "2026-12-08T09:00:00.000Z",
    href: "/ACM/issues/ACM-1#attachment-art-video-1",
    ...overrides,
  };
}

describe("Artifact media lazy loading and video viewport gating", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  describe("image thumbnails", () => {
    it("sets loading=lazy and decoding=async on ArtifactPrint images", () => {
      const subject = testSubject({
        kind: "image",
        title: "screenshot.png",
        contentType: "image/png",
        thumbnailUrl: "/api/attachments/img-1/content",
      });

      act(() => {
        root.render(<ArtifactPrint subject={subject} />);
      });

      const img = container.querySelector("img");
      expect(img).not.toBeNull();
      expect(img?.getAttribute("loading")).toBe("lazy");
      expect(img?.getAttribute("decoding")).toBe("async");
      expect(img?.getAttribute("src")).toBe("/api/attachments/img-1/content?size=512");
    });

    it("sets loading=lazy and decoding=async on ArtifactRow image thumbnails", () => {
      const subject = testSubject({
        kind: "image",
        title: "screenshot.png",
        contentType: "image/png",
        thumbnailUrl: "/api/attachments/img-2/content",
      });

      act(() => {
        root.render(<ArtifactRow subject={subject} onClick={() => {}} />);
      });

      const img = container.querySelector("img");
      expect(img).not.toBeNull();
      expect(img?.getAttribute("loading")).toBe("lazy");
      expect(img?.getAttribute("decoding")).toBe("async");
      expect(img?.getAttribute("src")).toBe("/api/attachments/img-2/content?size=96");
    });

    it("sets loading=lazy and decoding=async on ArtifactCard image previews", () => {
      const artifact = makeVideoCardArtifact({
        id: "art-img-1",
        mediaKind: "image",
        title: "diagram.png",
        contentType: "image/png",
        contentPath: "/api/attachments/img-3/content",
        openPath: "/api/attachments/img-3/content",
        downloadPath: "/api/attachments/img-3/content?download=1",
      });

      act(() => {
        root.render(<ArtifactCard artifact={artifact} />);
      });

      const img = container.querySelector("img");
      expect(img).not.toBeNull();
      expect(img?.getAttribute("loading")).toBe("lazy");
      expect(img?.getAttribute("decoding")).toBe("async");
      expect(img?.getAttribute("src")).toBe("/api/attachments/img-3/content?size=512");
      const openLink = container.querySelector('a[title="Open file in new tab"]');
      const downloadLink = container.querySelector('a[title="Download file"]');
      expect(openLink?.getAttribute("href")).toBe("/api/attachments/img-3/content");
      expect(downloadLink?.getAttribute("href")).toBe("/api/attachments/img-3/content?download=1");
    });

    it("sizes company artifact subjects per surface: 96px in ArtifactRow and 512px in ArtifactPrint", () => {
      const subject = subjectFromCompanyArtifact(
        makeVideoCardArtifact({
          id: "art-img-surface",
          mediaKind: "image",
          title: "dashboard.png",
          contentType: "image/png",
          contentPath: "/api/attachments/img-surface/content",
        }),
      );

      act(() => {
        root.render(<ArtifactRow subject={subject} onClick={() => {}} />);
      });
      expect(container.querySelector("img")?.getAttribute("src")).toBe(
        "/api/attachments/img-surface/content?size=96",
      );

      act(() => {
        root.render(<ArtifactPrint subject={subject} />);
      });
      expect(container.querySelector("img")?.getAttribute("src")).toBe(
        "/api/attachments/img-surface/content?size=512",
      );
    });
  });

  describe("video thumbnails", () => {
    it("gates ArtifactPrint video src/preload behind IntersectionObserver and disconnects on intersect or unmount", () => {
      const { records, trigger } = installMockIntersectionObserver();
      const subject = testSubject({
        kind: "video",
        title: "walkthrough.mp4",
        contentType: "video/mp4",
        videoUrl: "/api/attachments/vid-1/content",
      });

      act(() => {
        root.render(<ArtifactPrint subject={subject} />);
      });

      const video = container.querySelector("video");
      expect(video).not.toBeNull();
      expect(video?.getAttribute("src")).toBeNull();
      expect(video?.getAttribute("preload")).toBe("none");
      expect(records).toHaveLength(1);
      expect(records[0]?.options?.rootMargin).toBe("200px");
      expect(records[0]?.observed).toHaveLength(1);

      trigger(records[0]!, false);
      expect(video?.getAttribute("src")).toBeNull();
      expect(video?.getAttribute("preload")).toBe("none");

      trigger(records[0]!, true);
      expect(video?.getAttribute("src")).toBe("/api/attachments/vid-1/content#t=0.1");
      expect(video?.getAttribute("preload")).toBe("metadata");
      expect(video?.getAttribute("data-frame-ready")).toBe("false");
      expect(records[0]?.disconnect).toHaveBeenCalled();

      act(() => {
        video!.dispatchEvent(new Event("loadeddata"));
      });
      expect(video?.getAttribute("data-frame-ready")).toBe("true");

      act(() => {
        root.render(<ArtifactPrint key="second" subject={subject} />);
      });
      expect(records).toHaveLength(2);
      act(() => {
        root.unmount();
      });
      expect(records[1]?.disconnect).toHaveBeenCalled();
    });

    it("falls back to immediate video loading when IntersectionObserver is unavailable", () => {
      vi.stubGlobal("IntersectionObserver", undefined);
      const subject = testSubject({
        kind: "video",
        title: "fallback.mp4",
        contentType: "video/mp4",
        videoUrl: "/api/attachments/vid-fallback/content",
      });

      act(() => {
        root.render(<ArtifactPrint subject={subject} />);
      });

      const video = container.querySelector("video");
      expect(video?.getAttribute("src")).toBe("/api/attachments/vid-fallback/content#t=0.1");
      expect(video?.getAttribute("preload")).toBe("metadata");
    });

    it("gates ArtifactRow video src/preload behind IntersectionObserver, reveals decoded frames with a subtle play overlay, and disconnects on unmount", () => {
      const { records, trigger } = installMockIntersectionObserver();
      const onClick = vi.fn();
      const subject = testSubject({
        kind: "video",
        title: "clip.mp4",
        contentType: "video/mp4",
        videoUrl: "/api/attachments/vid-2/content",
      });

      act(() => {
        root.render(<ArtifactRow subject={subject} onClick={onClick} />);
      });

      const video = container.querySelector("video") as HTMLVideoElement | null;
      const playOverlay = container.querySelector('[data-testid="artifact-row-play-overlay"]');
      expect(video).not.toBeNull();
      expect(video?.getAttribute("src")).toBeNull();
      expect(video?.getAttribute("preload")).toBe("none");
      expect(video?.hasAttribute("autoplay")).toBe(false);
      expect(video?.getAttribute("data-frame-ready")).toBe("false");
      expect(playOverlay?.getAttribute("data-overlay-mode")).toBe("placeholder");
      expect(records).toHaveLength(1);
      expect(records[0]?.options?.rootMargin).toBe("200px");

      trigger(records[0]!, true);
      expect(video?.getAttribute("src")).toBe("/api/attachments/vid-2/content#t=0.1");
      expect(video?.getAttribute("preload")).toBe("metadata");
      expect(records[0]?.disconnect).toHaveBeenCalled();

      Object.defineProperty(video!, "duration", { configurable: true, value: 8 });
      let currentTimeValue = 0;
      const setCurrentTime = vi.fn((value: number) => {
        currentTimeValue = value;
      });
      Object.defineProperty(video!, "currentTime", {
        configurable: true,
        get: () => currentTimeValue,
        set: setCurrentTime,
      });

      act(() => {
        video!.dispatchEvent(new Event("loadedmetadata"));
      });
      expect(setCurrentTime).toHaveBeenCalledWith(0.1);

      act(() => {
        video!.dispatchEvent(new Event("seeked"));
      });
      expect(video?.getAttribute("data-frame-ready")).toBe("true");
      expect(video?.classList.contains("duration-(--motion-duration-fast)")).toBe(true);
      const readyOverlay = container.querySelector<HTMLElement>('[data-testid="artifact-row-play-overlay"]');
      expect(readyOverlay?.getAttribute("data-overlay-mode")).toBe("thumbnail");
      expect(readyOverlay?.style.width).toBe("var(--artifact-row-play-overlay-size)");

      // Clicking the row still opens the video gallery.
      act(() => {
        container.querySelector<HTMLButtonElement>('button[data-testid="artifact-v1-row-open"]')?.click();
      });
      expect(onClick).toHaveBeenCalledTimes(1);

      act(() => {
        root.render(<ArtifactRow key="second" subject={subject} onClick={() => {}} />);
      });
      expect(records).toHaveLength(2);
      act(() => {
        root.unmount();
      });
      expect(records[1]?.disconnect).toHaveBeenCalled();
    });

    it("falls back cleanly to the play icon placeholder in ArtifactRow when video metadata fails to load", () => {
      const { records, trigger } = installMockIntersectionObserver();
      const onClick = vi.fn();
      const subject = testSubject({
        kind: "video",
        title: "broken-codec.mp4",
        contentType: "video/mp4",
        videoUrl: "/api/attachments/vid-broken/content",
      });

      act(() => {
        root.render(
          <ArtifactRow
            subject={subject}
            onClick={onClick}
            trailing={
              <>
                <a href="/api/attachments/vid-broken/content" target="_blank" rel="noreferrer" aria-label="Open raw broken-codec.mp4">
                  Open
                </a>
                <a href="/api/attachments/vid-broken/content?download=1" download="broken-codec.mp4" aria-label="Download broken-codec.mp4">
                  Download
                </a>
              </>
            }
          />,
        );
      });

      trigger(records[0]!, true);
      const video = container.querySelector("video");
      expect(video).not.toBeNull();

      act(() => {
        video!.dispatchEvent(new Event("error"));
      });

      expect(container.querySelector("video")).toBeNull();
      expect(container.querySelector('[data-video-fallback="true"]')).not.toBeNull();
      const playOverlay = container.querySelector('[data-testid="artifact-row-play-overlay"]');
      expect(playOverlay).not.toBeNull();
      expect(playOverlay?.getAttribute("data-overlay-mode")).toBe("placeholder");

      // Click and open/download actions remain intact after fallback.
      act(() => {
        container.querySelector<HTMLButtonElement>('button[data-testid="artifact-v1-row-open"]')?.click();
      });
      expect(onClick).toHaveBeenCalledTimes(1);
      expect(container.querySelector('a[aria-label="Open raw broken-codec.mp4"]')?.getAttribute("href")).toBe(
        "/api/attachments/vid-broken/content",
      );
      expect(container.querySelector('a[aria-label="Download broken-codec.mp4"]')?.getAttribute("href")).toBe(
        "/api/attachments/vid-broken/content?download=1",
      );
    });

    it("gates ArtifactCard VideoPreview src/preload and thumbnail seek behind IntersectionObserver", () => {
      const { records, trigger } = installMockIntersectionObserver();
      const artifact = makeVideoCardArtifact({
        contentPath: "/api/attachments/vid-3/content",
      });

      act(() => {
        root.render(<ArtifactCard artifact={artifact} />);
      });

      const video = container.querySelector("video") as HTMLVideoElement | null;
      expect(video).not.toBeNull();
      expect(video?.getAttribute("src")).toBeNull();
      expect(video?.getAttribute("preload")).toBe("none");
      expect(video?.getAttribute("data-frame-ready")).toBe("false");
      expect(records).toHaveLength(1);
      expect(records[0]?.options?.rootMargin).toBe("200px");

      Object.defineProperty(video!, "duration", { configurable: true, value: 12 });
      let currentTimeValue = 0;
      const setCurrentTime = vi.fn((value: number) => {
        currentTimeValue = value;
      });
      Object.defineProperty(video!, "currentTime", {
        configurable: true,
        get: () => currentTimeValue,
        set: setCurrentTime,
      });

      act(() => {
        video!.dispatchEvent(new Event("loadedmetadata"));
      });
      expect(setCurrentTime).not.toHaveBeenCalled();

      trigger(records[0]!, true);
      expect(video?.getAttribute("src")).toBe("/api/attachments/vid-3/content#t=0.1");
      expect(video?.getAttribute("preload")).toBe("metadata");
      expect(records[0]?.disconnect).toHaveBeenCalled();

      act(() => {
        video!.dispatchEvent(new Event("loadedmetadata"));
      });
      expect(setCurrentTime).toHaveBeenCalledWith(1);

      act(() => {
        video!.dispatchEvent(new Event("seeked"));
      });
      expect(video?.getAttribute("data-frame-ready")).toBe("true");

      act(() => {
        root.render(
          <ArtifactCard
            key="second"
            artifact={makeVideoCardArtifact({ contentPath: "/api/attachments/vid-4/content" })}
          />,
        );
      });
      expect(records).toHaveLength(2);
      act(() => {
        root.unmount();
      });
      expect(records[1]?.disconnect).toHaveBeenCalled();
    });

    it("keeps RichArtifactCards VideoCard at preload=none until the user plays it", () => {
      act(() => {
        root.render(
          <VideoCard
            title="Release demo"
            summary="Walkthrough clip"
            filename="demo.mp4"
            videoUrl="/api/attachments/vid-rich/content"
            posterUrl="/api/attachments/vid-rich/poster.png"
            duration="0:42"
            author="Builder"
            updatedAt="Just now"
          />,
        );
      });

      const video = container.querySelector("video");
      expect(video).not.toBeNull();
      expect(video?.getAttribute("src")).toBe("/api/attachments/vid-rich/content");
      expect(video?.getAttribute("preload")).toBe("none");
    });
  });
});
