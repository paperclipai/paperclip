// @vitest-environment node
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { IssueAttachment } from "@paperclipai/shared";
import { buildFileResourceDownloadUrl } from "@/api/file-resources";
import { caseAttachmentUrl } from "@/api/cases";
import { AdapterMark } from "@/components/AdapterMark";
import { ArtifactRow } from "@/components/artifacts/v1/ArtifactRow";
import { fileRowSourceFromAttachment, subjectFromAttachment } from "@/components/artifacts/v1/adapters";
import { NeedsYouPanelRow } from "@/components/coordinator/NeedsYouCardKit";
import { OpenCodeLogoIcon } from "@/components/OpenCodeLogoIcon";
import { artifactPreviewUrl, artifactUrl } from "./artifact-card-data";
import { attentionImageUrl } from "./attention";
import { attachmentDownloadPath, attachmentOpenPath } from "./issue-attachments";
import { itemVerdictHref } from "./item-verdict-links";

vi.mock("@/lib/base-path-boot", () => ({ appBasePath: "/_paperclip" }));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, disableIssueQuicklook: _off, ...props }: { to: string; children?: React.ReactNode; disableIssueQuicklook?: boolean } & React.ComponentProps<"a">) => (
    <a href={to} data-router-link="true" {...props}>{children}</a>
  ),
}));

const content = "/api/attachments/a1/content";

const attachment = {
  id: "a1",
  objectKey: "screens/delete.png",
  originalFilename: "delete.png",
  contentType: "image/png",
  byteSize: 1024,
  contentPath: content,
  createdAt: "2026-12-07T09:00:00Z",
  updatedAt: "2026-12-07T09:00:00Z",
} as unknown as IssueAttachment;

describe("URL helpers return the canonical path under a base path", () => {
  it.each([
    ["attachmentOpenPath", () => attachmentOpenPath({ contentPath: content }), content],
    ["attachmentDownloadPath", () => attachmentDownloadPath({ contentPath: content }), `${content}?download=1`],
    ["artifactUrl", () => artifactUrl(content), content],
    ["artifactPreviewUrl", () => artifactPreviewUrl(content), content],
    ["attentionImageUrl", () => attentionImageUrl("asset-1"), "/api/assets/asset-1/content"],
    ["caseAttachmentUrl", () => caseAttachmentUrl({ asset: { id: "asset-1" } } as Parameters<typeof caseAttachmentUrl>[0]), "/api/assets/asset-1/content"],
    ["buildFileResourceDownloadUrl", () => buildFileResourceDownloadUrl("issue-1", { path: "a.txt" } as Parameters<typeof buildFileResourceDownloadUrl>[1]), "/api/issues/issue-1/file-resources/content?path=a.txt&download=1"],
  ])("%s", (_name, build, expected) => {
    expect(build()).toBe(expected);
  });

  it("itemVerdictHref keeps an attachment link recognisable as an API link", () => {
    const href = itemVerdictHref(
      { target: { type: "issue_attachment", attachmentId: "a1" } } as Parameters<typeof itemVerdictHref>[0],
      { issueId: "issue-1", id: "interaction-1" },
    );

    expect(href).toBe(content);
    expect(href?.startsWith("/api/")).toBe(true);
  });
});

describe("rendered links carry the base path exactly once", () => {
  it("prefixes an attachment row link and thumbnail once", () => {
    const source = fileRowSourceFromAttachment(attachment);
    const html = renderToStaticMarkup(
      <ArtifactRow subject={subjectFromAttachment(attachment)} href={source.openPath} external />,
    );

    expect(html).toContain(`href="/_paperclip${content}"`);
    expect(html).toContain(`src="/_paperclip${content}"`);
    expect(html).not.toContain("/_paperclip/_paperclip");
  });

  it("leaves a router link to the router, which adds the base path itself", () => {
    const html = renderToStaticMarkup(
      <ArtifactRow subject={subjectFromAttachment(attachment)} to="/PAP/issues/PAP-1" />,
    );

    expect(html).toContain('href="/PAP/issues/PAP-1" data-router-link="true"');
  });

  it("prefixes a panel row link once", () => {
    const html = renderToStaticMarkup(<NeedsYouPanelRow title="delete.png" href={content} />);

    expect(html).toContain(`href="/_paperclip${content}"`);
    expect(html).not.toContain("/_paperclip/_paperclip");
  });
});

describe("static brand images carry the base path", () => {
  it("prefixes both OpenCode logo variants", () => {
    const html = renderToStaticMarkup(<OpenCodeLogoIcon />);

    expect(html).toContain('src="/_paperclip/brands/opencode-logo-light-square.svg"');
    expect(html).toContain('src="/_paperclip/brands/opencode-logo-dark-square.svg"');
  });

  it("prefixes an adapter mark and its dark variant", () => {
    const html = renderToStaticMarkup(<AdapterMark type="copilot_runtime" />);

    expect(html).toContain('src="/_paperclip/brands/apps/github-copilot.svg"');
    expect(html).toContain('src="/_paperclip/brands/apps/github-copilot-dark.svg"');
  });
});
