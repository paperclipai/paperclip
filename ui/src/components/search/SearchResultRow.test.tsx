// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { CompanySearchResult } from "@paperclipai/shared";
import { SearchResultRow } from "./SearchResultRow";

vi.mock("@/lib/router", () => ({
  Link: ({
    to,
    children,
    disableIssueQuicklook: _disableIssueQuicklook,
    ...props
  }: {
    to: string;
    children: React.ReactNode;
    disableIssueQuicklook?: boolean;
  } & React.ComponentProps<"a">) => (
    <a href={to} {...props}>{children}</a>
  ),
}));

describe("SearchResultRow preview thumbnails", () => {
  it("sizes local artifact preview images to ?size=256 and leaves external URLs unchanged", () => {
    const baseArtifact = {
      type: "artifact" as const,
      id: "art-1",
      title: "Mockup.png",
      href: "/issues/ISS-1#work-product-art-1",
      snippet: "Updated landing mockup",
      snippets: [],
      sourceLabel: "Artifact",
      updatedAt: "2026-08-01T12:00:00Z",
      artifact: {
        id: "art-1",
        issueId: "issue-1",
        issueIdentifier: "ISS-1",
        issueTitle: "Landing refresh",
        updatedAt: "2026-08-01T12:00:00Z",
      },
    };

    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(
      <SearchResultRow
        result={{
          ...baseArtifact,
          previewImageUrl: "/api/attachments/att-1/content",
        } as unknown as CompanySearchResult}
      />,
    );

    const img = container.querySelector("img");
    expect(img?.getAttribute("src")).toBe("/api/attachments/att-1/content?size=256");
    expect(img?.getAttribute("loading")).toBe("lazy");
    expect(img?.getAttribute("decoding")).toBe("async");

    container.innerHTML = renderToStaticMarkup(
      <SearchResultRow
        result={{
          ...baseArtifact,
          previewImageUrl: "https://cdn.example.test/external.png",
        } as unknown as CompanySearchResult}
      />,
    );
    expect(container.querySelector("img")?.getAttribute("src")).toBe("https://cdn.example.test/external.png");
  });

  it("sizes local issue preview images to ?size=256", () => {
    const issueResult = {
      type: "issue" as const,
      id: "issue-1",
      title: "Fix preview images",
      href: "/issues/ISS-1",
      snippet: null,
      snippets: [],
      sourceLabel: null,
      updatedAt: "2026-08-01T12:00:00Z",
      previewImageUrl: "/api/assets/asset-9/content",
      issue: {
        id: "issue-1",
        identifier: "ISS-1",
        title: "Fix preview images",
        status: "in_progress",
        assigneeAgentId: null,
        updatedAt: "2026-08-01T12:00:00Z",
      },
    };

    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(
      <SearchResultRow result={issueResult as unknown as CompanySearchResult} />,
    );

    const img = container.querySelector("img");
    expect(img?.getAttribute("src")).toBe("/api/assets/asset-9/content?size=256");
    expect(img?.getAttribute("loading")).toBe("lazy");
    expect(img?.getAttribute("decoding")).toBe("async");
  });
});
