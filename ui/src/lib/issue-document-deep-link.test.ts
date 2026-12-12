import { describe, expect, it } from "vitest";
import { chatSidebarDocumentHash, resolveIssueDocumentDeepLink, sameIssueDocumentHash, shouldDropDocumentHashOnPanelClose } from "./issue-document-deep-link";

describe("resolveIssueDocumentDeepLink", () => {
  it("preserves continuation-summary routing", () => {
    expect(resolveIssueDocumentDeepLink("#document-continuation-summary")).toEqual({
      kind: "continuation-summary",
    });
  });

  it("routes plan to its dedicated pane tab", () => {
    expect(resolveIssueDocumentDeepLink("#document-plan")).toEqual({
      kind: "properties-pane",
      tab: "plans",
      documentKey: "plan",
      maximize: false,
    });
  });

  it("routes ordinary and annotated documents to a dedicated document tab", () => {
    expect(resolveIssueDocumentDeepLink("#document-qa%20evidence&thread=thread-1")).toEqual({
      kind: "properties-pane",
      tab: "document",
      documentKey: "qa evidence",
      maximize: false,
    });
  });

  it("requests the maximized pane for viewer=full deep links", () => {
    expect(resolveIssueDocumentDeepLink("#document-direction-package&viewer=full")).toEqual({
      kind: "properties-pane",
      tab: "document",
      documentKey: "direction-package",
      maximize: true,
    });
    expect(resolveIssueDocumentDeepLink("#document-plan&viewer=full")).toEqual({
      kind: "properties-pane",
      tab: "plans",
      documentKey: "plan",
      maximize: true,
    });
  });

  it("ignores empty, unrelated, and malformed hashes", () => {
    expect(resolveIssueDocumentDeepLink("#document-")).toBeNull();
    expect(resolveIssueDocumentDeepLink("#work-product-1")).toBeNull();
    expect(resolveIssueDocumentDeepLink("#document-%E0%A4%A")).toBeNull();
  });
});

describe("sameIssueDocumentHash", () => {
  const current = new URL("https://paperclip.example/PAP/issues/PAP-1");
  const references = ["PAP-1", "issue-uuid"];
  it.each(["#document-plan", "/PAP/issues/PAP-1#document-plan", "/PAP/issues/issue-uuid#document-plan", "/issues/issue-uuid#document-plan"])("opens a current-task document in place: %s", (href) => {
    expect(sameIssueDocumentHash(href, current, references)).toBe("#document-plan");
  });
  it.each(["https://other.example/PAP/issues/PAP-1#document-plan", "/OTHER/issues/issue-uuid#document-plan", "/PAP/issues/PAP-2#document-plan", "/PAP/issues/PAP-1?file=other#document-plan", "/PAP/issues/PAP-1#comment-1", "/PAP/issues/%E0%A4%A#document-plan"])("leaves other navigation alone: %s", (href) => {
    expect(sameIssueDocumentHash(href, current, references)).toBeNull();
  });
});

describe("chatSidebarDocumentHash", () => {
  const current = new URL("https://paperclip.example/PAP/chats/codex?from=inbox");
  const references = ["PAP-1", "issue-uuid"];

  it("keeps the revision and annotation target when opening a linked task document", () => {
    expect(chatSidebarDocumentHash("/PAP/issues/PAP-2#document-plan&thread=note&revision=rev&documentIssue=PAP-3", current, references))
      .toBe("#document-plan&thread=note&revision=rev&documentIssue=PAP-3");
  });

  it.each([
    "https://other.example/PAP/issues/PAP-1#document-plan",
    "/OTHER/issues/OTHER-1#document-plan",
    "/PAP/issues/PAP-2?file=other#document-plan",
    "/PAP/issues/PAP-2#comment-1",
    "/PAP/issues/%E0%A4%A#document-plan",
  ])("preserves normal navigation to %s", (href) => {
    expect(chatSidebarDocumentHash(href, current, references)).toBeNull();
  });
});

describe("shouldDropDocumentHashOnPanelClose", () => {
  const open = { open: true, scope: "desktop:user-1:issue-1" };
  const closed = { open: false, scope: "desktop:user-1:issue-1" };

  it("drops a document hash when the user closes the panel", () => {
    expect(shouldDropDocumentHashOnPanelClose(open, closed, "#document-notes")).toBe(true);
    expect(shouldDropDocumentHashOnPanelClose(open, closed, "#document-plan")).toBe(true);
    expect(shouldDropDocumentHashOnPanelClose(open, closed, "#document-continuation-summary")).toBe(true);
  });

  it("keeps the hash when the panel did not go from open to closed", () => {
    expect(shouldDropDocumentHashOnPanelClose(closed, closed, "#document-notes")).toBe(false);
    expect(shouldDropDocumentHashOnPanelClose(closed, open, "#document-notes")).toBe(false);
    expect(shouldDropDocumentHashOnPanelClose(open, open, "#document-notes")).toBe(false);
  });

  it("keeps the hash when the layout, account or issue changed with the close", () => {
    expect(shouldDropDocumentHashOnPanelClose(open, { open: false, scope: "mobile:user-1:issue-1" }, "#document-notes")).toBe(false);
    expect(shouldDropDocumentHashOnPanelClose(open, { open: false, scope: "desktop:coordinator:user-1:issue-1" }, "#document-notes")).toBe(false);
    expect(shouldDropDocumentHashOnPanelClose(open, { open: false, scope: "desktop:user-1:issue-2" }, "#document-notes")).toBe(false);
    expect(shouldDropDocumentHashOnPanelClose({ open: true, scope: null }, { open: false, scope: null }, "#document-notes")).toBe(false);
  });

  it("ignores hashes that do not name a document", () => {
    expect(shouldDropDocumentHashOnPanelClose(open, closed, "")).toBe(false);
    expect(shouldDropDocumentHashOnPanelClose(open, closed, "#work-product-1")).toBe(false);
  });
});
