// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getCachedAppBrandManifest,
  loadLocalAppBrandAssets,
} from "@/lib/app-brand-assets";
import { AppLogo } from "./AppLogo";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

vi.mock("@/lib/app-brand-assets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/app-brand-assets")>();
  return {
    ...actual,
    getCachedAppBrandManifest: vi.fn(() => null),
    loadLocalAppBrandAssets: vi.fn(),
  };
});

describe("AppLogo", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.resetAllMocks();
  });

  it("renders remote fallback logos with loading='lazy' and decoding='async'", async () => {
    vi.mocked(loadLocalAppBrandAssets).mockResolvedValue(null);

    await act(async () => {
      root.render(
        <AppLogo
          name="Salesforce"
          brandKey="salesforce"
          logoUrl="https://logos.composio.dev/api/salesforce"
        />,
      );
    });

    await vi.waitFor(() => {
      const img = host.querySelector("img");
      expect(img).not.toBeNull();
      expect(img?.getAttribute("src")).toBe("https://logos.composio.dev/api/salesforce");
      expect(img?.getAttribute("loading")).toBe("lazy");
      expect(img?.getAttribute("decoding")).toBe("async");
    });
  });

  it("renders distinct light and dark theme logos with loading='lazy' and decoding='async'", async () => {
    vi.mocked(loadLocalAppBrandAssets).mockResolvedValue({
      light: "/brands/github-light.svg",
      dark: "/brands/github-dark.svg",
    });

    await act(async () => {
      root.render(<AppLogo name="GitHub" brandKey="github" />);
    });

    await vi.waitFor(() => {
      const imgs = [...host.querySelectorAll("img")];
      expect(imgs).toHaveLength(2);
      for (const img of imgs) {
        expect(img.getAttribute("loading")).toBe("lazy");
        expect(img.getAttribute("decoding")).toBe("async");
      }
    });
  });

  it("renders synchronously from the cached brand manifest without triggering an async load", async () => {
    vi.mocked(getCachedAppBrandManifest).mockReturnValue({
      schemaVersion: 1,
      providers: [
        { slug: "slack", provider: "Slack", localAsset: "/brands/apps/slack.svg" },
      ],
    });

    await act(async () => {
      root.render(<AppLogo name="Slack" brandKey="slack" />);
    });

    const img = host.querySelector("img");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toBe("/brands/apps/slack.svg");
    expect(loadLocalAppBrandAssets).not.toHaveBeenCalled();
  });
});
