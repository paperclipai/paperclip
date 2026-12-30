// @vitest-environment node
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ArtifactSingleTile, ArtifactStackTile, ArtifactTileGrid } from "./ArtifactTile";
import { testSubject } from "./test-subject";

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, disableIssueQuicklook, issueQuicklookSide, issueQuicklookAlign, ...props }: { to: string; children?: React.ReactNode; disableIssueQuicklook?: boolean; issueQuicklookSide?: string; issueQuicklookAlign?: string } & React.ComponentProps<"a">) => (
    <a href={to} data-quicklook={disableIssueQuicklook ? "off" : `${issueQuicklookSide ?? "top"}-${issueQuicklookAlign ?? "start"}`} {...props}>{children}</a>
  ),
}));

const now = new Date("2026-12-08T12:00:00");
const image = testSubject({ kind: "image", title: "Delete dialog and affected settings", contentType: "image/png", thumbnailUrl: "/api/attachments/a1/content", taskIdentifier: "PAP-7871", updatedAt: "2026-12-07T09:00:00" });

describe("ArtifactSingleTile", () => {
  it("opens the task quicklook from the task pill only, centred above it", () => {
    const html = renderToStaticMarkup(<ArtifactTileGrid><ArtifactSingleTile subject={image} to="/PAP/issues/PAP-7871#attachment-a1" now={now} /></ArtifactTileGrid>);
    const quicklooks = [...html.matchAll(/data-quicklook="([^"]+)"/g)].map((match) => match[1]);
    expect(quicklooks).toEqual(["off", "top-center"]);
    expect(html).toContain('href="/issues/PAP-7871" data-quicklook="top-center"');
    expect(html).toContain('data-artifact-tile-control="true"');
  });

  it("names the artifact with its file type", () => {
    const html = renderToStaticMarkup(<ArtifactTileGrid><ArtifactSingleTile subject={image} onClick={() => {}} now={now} /></ArtifactTileGrid>);
    expect(html).toContain('aria-label="Open Delete dialog and affected settings.png"');
    expect(html).toContain('title="Delete dialog and affected settings.png"');
    expect(html).toContain("<button");
    expect(html).toContain("Updated Yesterday");
  });

  it("calls the source of a chat's file Chat, not its internal ID", () => {
    const id = "3156ddc9-ce82-46bd-b1c2-2428e7b05d77";
    const html = renderToStaticMarkup(<ArtifactTileGrid><ArtifactSingleTile subject={{ ...image, taskIdentifier: id }} onClick={() => {}} now={now} /></ArtifactTileGrid>);
    expect(html).toContain(">Chat</a>");
    expect(html).not.toContain(`>${id}<`);
  });

  it("drops the word Updated in the compact grid", () => {
    const html = renderToStaticMarkup(<ArtifactTileGrid layout="compact"><ArtifactSingleTile subject={image} onClick={() => {}} now={now} /></ArtifactTileGrid>);
    expect(html).toContain('data-artifact-layout="compact"');
    expect(html).toContain(">Yesterday<");
    expect(html).not.toContain("Updated Yesterday");
  });
});

describe("ArtifactStackTile", () => {
  it("keeps the task's title and opens the stack without a quicklook", () => {
    const html = renderToStaticMarkup(
      <ArtifactTileGrid>
        <ArtifactStackTile identifier="PAP-7966" title="Hourly Sentry triage and repair" count={3} updatedAt="2026-12-08T09:00:00" front={image} to="?groupIssueId=i1" now={now} />
      </ArtifactTileGrid>,
    );
    expect(html).toContain('aria-label="Open PAP-7966 Hourly Sentry triage and repair, 3 items"');
    expect(html).toContain(">Hourly Sentry triage and repair</p>");
    expect(html).toContain('href="/issues/PAP-7966" data-quicklook="top-center"');
  });
});
