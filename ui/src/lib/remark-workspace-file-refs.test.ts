import { describe, expect, it, vi } from "vitest";
import {
  buildWorkspaceFileHref,
  createRemarkLocalFileLinkDemotion,
  createRemarkWorkspaceFileRefs,
  parseWorkspaceFileHref,
  type WorkspaceFileRefResolver,
} from "./remark-workspace-file-refs";
import type { WorkspaceFileAvailabilityTarget } from "./workspace-file-availability";

type MarkdownNode = {
  type: string;
  value?: string;
  url?: string;
  identifier?: string;
  children?: MarkdownNode[];
};

const AUTO_TARGET: WorkspaceFileAvailabilityTarget = {
  workspace: "auto",
  projectId: null,
  workspaceId: null,
  projectName: null,
};

/** Resolver standing in for "the server confirmed every reference is openable". */
const resolveAllOpenable: WorkspaceFileRefResolver = () => AUTO_TARGET;

/** Fail-closed resolver: nothing is openable. */
const resolveNoneOpenable: WorkspaceFileRefResolver = () => null;

function textNode(value: string): MarkdownNode {
  return { type: "text", value };
}

function inlineCode(value: string): MarkdownNode {
  return { type: "inlineCode", value };
}

function paragraph(children: MarkdownNode[]): MarkdownNode {
  return { type: "paragraph", children };
}

function runPlugin(tree: MarkdownNode, resolve: WorkspaceFileRefResolver = resolveAllOpenable): MarkdownNode {
  const transform = createRemarkWorkspaceFileRefs(resolve)();
  transform(tree);
  return tree;
}

describe("remarkWorkspaceFileRefs", () => {
  it("converts a matching inline code span into a workspace-file link", () => {
    const tree = paragraph([
      textNode("Check "),
      inlineCode("ui/src/pages/IssueDetail.tsx:42"),
      textNode(" please."),
    ]);
    runPlugin(tree);
    expect(tree.children).toHaveLength(3);
    const link = tree.children![1];
    expect(link.type).toBe("link");
    expect(link.url?.startsWith("workspace-file:")).toBe(true);
    const parsed = parseWorkspaceFileHref(link.url);
    expect(parsed?.path).toBe("ui/src/pages/IssueDetail.tsx");
    expect(parsed?.resourceKind).toBe("file");
    expect(parsed?.line).toBe(42);
  });

  it("does not linkify plain text path mentions outside inline code", () => {
    const tree = paragraph([textNode("see ui/src/pages/IssueDetail.tsx for details")]);
    runPlugin(tree);
    expect(tree.children).toHaveLength(1);
    expect(tree.children![0].type).toBe("text");
  });

  it("does not linkify prose words that look like filenames", () => {
    const tree = paragraph([inlineCode("README.md")]);
    runPlugin(tree);
    expect(tree.children![0].type).toBe("inlineCode");
  });

  it("round-trips workspace file hrefs", () => {
    const href = buildWorkspaceFileHref({ path: "a/b.ts", line: 5, column: 2, raw: "a/b.ts:5:2" });
    const parsed = parseWorkspaceFileHref(href);
    expect(parsed?.path).toBe("a/b.ts");
    expect(parsed?.line).toBe(5);
    expect(parsed?.column).toBe(2);
  });

  it("round-trips workspace folder hrefs", () => {
    const targetPath = "content-os/cases/active/2026-06-06-pap-10199-bundled-skills/";
    const href = buildWorkspaceFileHref({
      path: targetPath,
      resourceKind: "directory",
      line: null,
      column: null,
      raw: targetPath,
      projectId: "17acae7d-9d0c-46bf-9c82-be9694ac3461",
      workspaceId: "0de5f74f-a7d4-4f73-a9a0-455a2b968cf2",
    });
    const parsed = parseWorkspaceFileHref(href);
    expect(parsed).toMatchObject({
      path: targetPath,
      resourceKind: "directory",
      line: null,
      column: null,
      projectId: "17acae7d-9d0c-46bf-9c82-be9694ac3461",
      workspaceId: "0de5f74f-a7d4-4f73-a9a0-455a2b968cf2",
    });
  });

  it("converts trailing-slash inline code into workspace folder links", () => {
    const tree = paragraph([
      textNode("Open "),
      inlineCode("content-os/cases/active/2026-06-06-pap-10199-bundled-skills/"),
      textNode("."),
    ]);
    runPlugin(tree);
    const link = tree.children![1];
    expect(link.type).toBe("link");
    expect(parseWorkspaceFileHref(link.url)).toMatchObject({
      path: "content-os/cases/active/2026-06-06-pap-10199-bundled-skills/",
      resourceKind: "directory",
    });
  });

  it("round-trips explicit project workspace identity", () => {
    const targetPath = "content-os/cases/active/2026-06-06-pap-10199-bundled-skills/README.md";
    const href = buildWorkspaceFileHref({
      path: targetPath,
      line: 5,
      column: null,
      raw: `${targetPath}:5`,
      projectId: "17acae7d-9d0c-46bf-9c82-be9694ac3461",
      workspaceId: "0de5f74f-a7d4-4f73-a9a0-455a2b968cf2",
      projectName: "Paperclip Content",
    });
    const parsed = parseWorkspaceFileHref(href);
    expect(parsed).toMatchObject({
      path: targetPath,
      line: 5,
      column: null,
      projectId: "17acae7d-9d0c-46bf-9c82-be9694ac3461",
      workspaceId: "0de5f74f-a7d4-4f73-a9a0-455a2b968cf2",
      projectName: "Paperclip Content",
    });
  });

  it("converts linked inline-code file paths into workspace-file links", () => {
    const tree: MarkdownNode = {
      type: "paragraph",
      children: [
        {
          type: "link",
          url: "/PAP/issues/PAP-10306",
          children: [inlineCode("ui/src/a.ts:1")],
        },
      ],
    };
    runPlugin(tree);
    const link = tree.children![0];
    expect(link.type).toBe("link");
    expect(link.url?.startsWith("workspace-file:")).toBe(true);
    expect(parseWorkspaceFileHref(link.url)?.path).toBe("ui/src/a.ts");
  });

  it("does not descend into existing links with mixed labels", () => {
    const tree: MarkdownNode = {
      type: "paragraph",
      children: [
        {
          type: "link",
          url: "https://example.com",
          children: [textNode("see "), inlineCode("ui/src/a.ts:1")],
        },
      ],
    };
    runPlugin(tree);
    const link = tree.children![0];
    expect(link.url).toBe("https://example.com");
    expect(link.children![1]?.type).toBe("inlineCode");
  });

  describe("availability gating", () => {
    it("leaves unresolved inline code as plain code", () => {
      const tree = paragraph([
        textNode("Check "),
        inlineCode("ui/src/pages/IssueDetail.tsx:42"),
        textNode(" please."),
      ]);
      runPlugin(tree, resolveNoneOpenable);
      expect(tree.children).toHaveLength(3);
      expect(tree.children![1]).toEqual(inlineCode("ui/src/pages/IssueDetail.tsx:42"));
    });

    it("leaves an ordinary markdown link untouched when the ref is not openable", () => {
      const tree: MarkdownNode = {
        type: "paragraph",
        children: [
          {
            type: "link",
            url: "/PAP/issues/PAP-10306",
            children: [inlineCode("ui/src/a.ts:1")],
          },
        ],
      };
      runPlugin(tree, resolveNoneOpenable);
      expect(tree.children![0].url).toBe("/PAP/issues/PAP-10306");
      expect(tree.children![0].children![0]?.type).toBe("inlineCode");
    });

    it("promotes only the references the resolver confirms", () => {
      const tree = paragraph([
        inlineCode("ui/src/present.ts:1"),
        textNode(" and "),
        inlineCode("ui/src/missing.ts:2"),
      ]);
      runPlugin(tree, (ref) => (ref.path === "ui/src/present.ts" ? AUTO_TARGET : null));
      expect(tree.children![0].type).toBe("link");
      expect(tree.children![2].type).toBe("inlineCode");
    });

    it("binds the resolved workspace target to the generated viewer href", () => {
      const tree = paragraph([inlineCode("ui/src/a.ts:7")]);
      runPlugin(tree, () => ({
        workspace: "project",
        projectId: "17acae7d-9d0c-46bf-9c82-be9694ac3461",
        workspaceId: "0de5f74f-a7d4-4f73-a9a0-455a2b968cf2",
        projectName: "Paperclip Content",
      }));
      expect(parseWorkspaceFileHref(tree.children![0].url)).toMatchObject({
        path: "ui/src/a.ts",
        line: 7,
        workspace: "project",
        projectId: "17acae7d-9d0c-46bf-9c82-be9694ac3461",
        workspaceId: "0de5f74f-a7d4-4f73-a9a0-455a2b968cf2",
      });
    });

    it("binds an execution-workspace target by selector without ids", () => {
      const tree = paragraph([inlineCode("ui/src/a.ts:7")]);
      runPlugin(tree, () => ({
        workspace: "execution",
        projectId: null,
        workspaceId: null,
        projectName: null,
      }));
      const parsed = parseWorkspaceFileHref(tree.children![0].url);
      expect(parsed?.workspace).toBe("execution");
      expect(parsed?.projectId).toBeNull();
      expect(parsed?.workspaceId).toBeNull();
    });

    it("asks the resolver once per candidate reference and never for non-paths", () => {
      const resolve = vi.fn(resolveAllOpenable);
      const tree = paragraph([
        inlineCode("ui/src/a.ts:1"),
        textNode(" then "),
        inlineCode("pnpm test"),
      ]);
      runPlugin(tree, resolve);
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(resolve.mock.calls[0]![0]).toMatchObject({ path: "ui/src/a.ts" });
    });

    it("does not consult the resolver inside fenced code blocks", () => {
      const resolve = vi.fn(resolveAllOpenable);
      const tree: MarkdownNode = {
        type: "root",
        children: [{ type: "code", value: "ui/src/a.ts:1", children: [inlineCode("ui/src/a.ts:1")] }],
      };
      runPlugin(tree, resolve);
      expect(resolve).not.toHaveBeenCalled();
    });
  });

  describe("explicit link destinations", () => {
    function link(url: string, label: MarkdownNode[]): MarkdownNode {
      return { type: "link", url, children: label };
    }
    function demote(tree: MarkdownNode): MarkdownNode {
      createRemarkLocalFileLinkDemotion()()(tree);
      return tree;
    }

    it("demotes a POSIX filesystem-path destination to a label plus a copyable code span", () => {
      const tree = demote(paragraph([link("/Volumes/Example/Project%20Files/report.md", [textNode("Report")])]));
      expect(tree.children!.map((child) => child.type)).toEqual(["text", "text", "inlineCode", "text"]);
      expect(tree.children![2].value).toBe("/Volumes/Example/Project Files/report.md");
      expect(tree.children!.some((child) => child.type === "link")).toBe(false);
    });

    it.each([
      "~/Documents/report.md",
      "file:///Users/alice/report.md",
      "C:\\Users\\alice\\report.md",
      "/home/deploy/out/result.json",
      "/tmp/build.log",
    ])("demotes the local path destination %s", (url) => {
      const tree = demote(paragraph([link(url, [textNode("file")])]));
      expect(tree.children!.some((child) => child.type === "link")).toBe(false);
      expect(tree.children!.some((child) => child.type === "inlineCode")).toBe(true);
    });

    it("keeps the server when demoting a file:// link to a network share", () => {
      const tree = demote(paragraph([link("file://server/share/report.md", [textNode("Report")])]));
      expect(tree.children!.some((child) => child.type === "link")).toBe(false);
      expect(tree.children!.find((child) => child.type === "inlineCode")?.value).toBe("//server/share/report.md");
    });

    it.each([
      "/issues/PAP-12",
      "/company/settings",
      "https://example.com/Volumes/x",
      "./docs/guide.md",
      "#section",
      "mailto:a@b.c",
    ])("keeps the non-filesystem destination %s as a link", (url) => {
      const tree = demote(paragraph([link(url, [textNode("go")])]));
      expect(tree.children).toHaveLength(1);
      expect(tree.children![0].type).toBe("link");
      expect(tree.children![0].url).toBe(url);
    });

    it("demotes a reference-style link whose definition is a local path", () => {
      const tree: MarkdownNode = {
        type: "root",
        children: [
          paragraph([{ type: "linkReference", identifier: "report", children: [textNode("Report")] }]),
          { type: "definition", identifier: "report", url: "/Volumes/Example/report.md" },
        ],
      };
      demote(tree);
      const paragraphNode = tree.children![0];
      expect(paragraphNode.children!.some((child) => child.type === "linkReference")).toBe(false);
      expect(paragraphNode.children!.some((child) => child.type === "inlineCode")).toBe(true);
    });

    it("keeps a reference-style link whose definition is not a local path", () => {
      const tree: MarkdownNode = {
        type: "root",
        children: [
          paragraph([{ type: "linkReference", identifier: "issues", children: [textNode("issues")] }]),
          { type: "definition", identifier: "issues", url: "/issues/PAP-1" },
        ],
      };
      demote(tree);
      expect(tree.children![0].children![0].type).toBe("linkReference");
    });

    it("promotes an openable workspace-relative destination while keeping the label", () => {
      const tree = paragraph([link("docs/guide.md", [textNode("the guide")])]);
      runPlugin(tree, resolveAllOpenable);
      expect(tree.children).toHaveLength(1);
      const node = tree.children![0];
      expect(node.type).toBe("link");
      expect(parseWorkspaceFileHref(node.url)?.path).toBe("docs/guide.md");
      expect(node.children?.[0]?.value).toBe("the guide");
    });

    it("keeps a workspace-relative destination ordinary when it is not openable", () => {
      const tree = paragraph([link("docs/guide.md", [textNode("the guide")])]);
      runPlugin(tree, resolveNoneOpenable);
      expect(tree.children![0].type).toBe("link");
      expect(tree.children![0].url).toBe("docs/guide.md");
    });

    it("leaves an openable code label untouched when the destination is a local path", () => {
      const tree = paragraph([link("/Users/alice/archive/report.md", [inlineCode("src/report.md")])]);
      runPlugin(tree, resolveAllOpenable);
      const node = tree.children![0];
      expect(node.type).toBe("link");
      expect(node.url).toBe("/Users/alice/archive/report.md");
    });

    it("leaves a local-path destination link for demotion to preserve", () => {
      const tree = paragraph([link("/Users/alice/archive/report.md", [inlineCode("src/report.md")])]);
      runPlugin(tree, resolveAllOpenable);
      demote(tree);
      expect(tree.children!.some((child) => child.type === "link")).toBe(false);
      expect(tree.children!.some((child) => child.type === "inlineCode" && child.value === "/Users/alice/archive/report.md")).toBe(true);
    });
  });
});
