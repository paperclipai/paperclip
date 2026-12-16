// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSkillMentionHref } from "@paperclipai/shared";
import { ThemeProvider } from "@/context/ThemeContext";
import {
  AgentInstructionFileView,
  classifyInstructionFile,
  isImageInstructionFile,
  isSvgInstructionFile,
  type AgentInstructionFileViewProps,
} from "./AgentInstructionFileView";

vi.mock("@/components/MarkdownEditor", () => ({
  MarkdownEditor: ({
    value,
    onChange,
    placeholder,
    formattingToolbar,
    contentClassName,
  }: {
    value: string;
    onChange: (value: string) => void;
    placeholder?: string;
    formattingToolbar?: boolean;
    contentClassName?: string;
  }) => (
    <div
      data-testid="mock-rich-markdown-editor"
      data-formatting-toolbar={formattingToolbar ? "true" : "false"}
      data-placeholder={placeholder ?? ""}
      data-content-class-name={contentClassName ?? ""}
    >
      <textarea
        aria-label="Mock rich markdown editor"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  ),
}));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function renderView(props: Partial<AgentInstructionFileViewProps> = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  const merged: AgentInstructionFileViewProps = {
    filePath: "AGENTS.md",
    kind: "markdown",
    mode: "raw",
    value: "",
    rawUrl: "/api/agents/a1/instructions-bundle/file?path=AGENTS.md&raw=true",
    downloadUrl: "/api/agents/a1/instructions-bundle/file?path=AGENTS.md&download=true",
    editorSkeleton: <div data-testid="editor-skeleton">Loading</div>,
    onEnterEdit: vi.fn(),
    onEditorInteract: vi.fn(),
    onMarkdownChange: vi.fn(),
    onTextChange: vi.fn(),
    ...props,
  };

  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <AgentInstructionFileView {...merged} />
        </ThemeProvider>
      </QueryClientProvider>,
    );
  });

  return {
    container,
    props: merged,
    cleanup: () => {
      act(() => root.unmount());
      container.remove();
      queryClient.clear();
    },
  };
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("classifyInstructionFile", () => {
  it("classifies markdown, text, media, pdf, and binary files", () => {
    expect(classifyInstructionFile({ path: "AGENTS.md" })).toBe("markdown");
    expect(classifyInstructionFile({ path: "notes/context.txt" })).toBe("text");
    expect(classifyInstructionFile({ path: "config.json" })).toBe("text");
    expect(classifyInstructionFile({ path: "assets/diagram.png", binary: true })).toBe("image");
    expect(classifyInstructionFile({ path: "assets/logo.svg", binary: false })).toBe("image");
    expect(classifyInstructionFile({ path: "assets/diagram.png", binary: true, allowMediaPreview: false })).toBe("binary");
    expect(classifyInstructionFile({ path: "assets/logo.svg", binary: false, allowMediaPreview: false })).toBe("text");
    expect(classifyInstructionFile({ path: "demo.mp4", binary: true })).toBe("video");
    expect(classifyInstructionFile({ path: "voice.mp3", binary: true })).toBe("audio");
    expect(classifyInstructionFile({ path: "spec.pdf", binary: true })).toBe("pdf");
    expect(classifyInstructionFile({ path: "cache.bin", binary: true })).toBe("binary");
    expect(isImageInstructionFile("assets/diagram.webp")).toBe(true);
    expect(isSvgInstructionFile("assets/logo.svg")).toBe(true);
    expect(isSvgInstructionFile("assets/diagram.png")).toBe(false);
  });
});

describe("AgentInstructionFileView", () => {
  it("renders markdown preview with rich skill pills and ignores pill clicks for edit toggle", () => {
    const skillHref = buildSkillMentionHref("11111111-1111-4111-8111-111111111111", "prepare-paperclip-pr");
    const { container, props, cleanup } = renderView({
      filePath: "AGENTS.md",
      kind: "markdown",
      mode: "raw",
      value: `# Instructions\n\nAlways run [/prepare-paperclip-pr](${skillHref}) before opening a PR.\n\n![Diagram](assets/diagram.png)`,
      resolveRelativeAssetUrl: (rel) => `/api/agents/a1/instructions-bundle/file?path=${encodeURIComponent(rel)}&raw=true`,
    });

    try {
      const preview = container.querySelector('[data-testid="instructions-markdown-preview"]');
      expect(preview).not.toBeNull();

      const skillPill = container.querySelector('a.paperclip-mention-chip[data-mention-kind="skill"]');
      expect(skillPill).not.toBeNull();
      expect(skillPill?.textContent).toContain("/prepare-paperclip-pr");

      // Clicking a skill pill does not enter edit mode
      act(() => {
        skillPill?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(props.onEnterEdit).not.toHaveBeenCalled();

      // Relative bundle image resolves to rawUrl
      const img = container.querySelector("img");
      expect(img?.getAttribute("src")).toBe(
        "/api/agents/a1/instructions-bundle/file?path=assets%2Fdiagram.png&raw=true",
      );

      // Clicking prose enters edit mode
      const heading = container.querySelector("h1");
      act(() => {
        heading?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(props.onEnterEdit).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
    }
  });

  it("decodes percent-encoded relative image paths without allowing bundle traversal", () => {
    const { container, cleanup } = renderView({
      filePath: "docs/AGENTS.md",
      kind: "markdown",
      mode: "raw",
      value: [
        "![Diagram](../assets/my%20diagram.png)",
        "![Escaped](..%2F..%2Fsecret.png)",
      ].join("\n\n"),
      resolveRelativeAssetUrl: (rel) => `/api/agents/a1/instructions-bundle/file?path=${encodeURIComponent(rel)}&raw=true`,
    });

    try {
      const images = Array.from(container.querySelectorAll("img"));
      expect(images).toHaveLength(2);
      expect(images[0]?.getAttribute("src")).toBe(
        "/api/agents/a1/instructions-bundle/file?path=assets%2Fmy%20diagram.png&raw=true",
      );
      expect(images[1]?.getAttribute("src")).toBe("..%2F..%2Fsecret.png");
    } finally {
      cleanup();
    }
  });

  it("counts an image drop as editor interaction before the markdown changes", async () => {
    const { container, props, cleanup } = renderView({
      filePath: "AGENTS.md",
      kind: "markdown",
      mode: "edit",
      value: "# Hello",
    });

    try {
      await act(async () => {
        await Promise.resolve();
      });
      const editor = container.querySelector('[data-testid="instructions-markdown-editor"]');
      expect(editor).not.toBeNull();
      const image = new File(["png"], "diagram.png", { type: "image/png" });
      const drop = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(drop, "dataTransfer", {
        configurable: true,
        value: { types: ["Files"], files: [image] },
      });
      act(() => {
        editor?.dispatchEvent(drop);
      });
      expect(props.onEditorInteract).toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it("mounts the rich MarkdownEditor with formatting toolbar for .md files in edit mode", async () => {
    const { container, cleanup } = renderView({
      filePath: "AGENTS.md",
      kind: "markdown",
      mode: "edit",
      value: "# Hello",
    });

    try {
      await act(async () => {
        await Promise.resolve();
      });
      const wrapper = container.querySelector('[data-testid="instructions-markdown-editor"]');
      expect(wrapper).not.toBeNull();
      expect(wrapper?.className).toContain("agent-instruction-markdown-editor");
      expect(wrapper?.className).toContain("px-(--agent-identity-panel-gap)");
      expect(wrapper?.className).toContain("pb-(--agent-identity-panel-gap)");

      const editor = container.querySelector('[data-testid="mock-rich-markdown-editor"]');
      expect(editor).not.toBeNull();
      expect(editor?.getAttribute("data-formatting-toolbar")).toBe("true");
      expect(editor?.getAttribute("data-placeholder")).toContain("Type / to insert a skill");
      // Borderless MarkdownEditor zeroes contentEditable padding via !important,
      // so panel padding must live on the wrapper rather than contentClassName.
      const contentClassName = editor?.getAttribute("data-content-class-name") ?? "";
      expect(contentClassName).not.toMatch(/\bp[xytrbl]?-/);
    } finally {
      cleanup();
    }
  });

  it("uses plain text pre/textarea for non-markdown text files", () => {
    const rawView = renderView({
      filePath: "notes/context.txt",
      kind: "text",
      mode: "raw",
      value: "plain text line",
    });
    try {
      expect(rawView.container.querySelector('[data-testid="instructions-raw-source"]')?.textContent).toBe("plain text line");
      expect(rawView.container.querySelector('[data-testid="instructions-markdown-preview"]')).toBeNull();
    } finally {
      rawView.cleanup();
    }

    const editView = renderView({
      filePath: "notes/context.txt",
      kind: "text",
      mode: "edit",
      value: "plain text line",
    });
    try {
      const textarea = editView.container.querySelector('[data-testid="instructions-text-editor"]') as HTMLTextAreaElement | null;
      expect(textarea).not.toBeNull();
      expect(textarea?.value).toBe("plain text line");
    } finally {
      editView.cleanup();
    }
  });

  it("renders inline image preview for image assets and download fallback for binary files", () => {
    const imageView = renderView({
      filePath: "assets/diagram.png",
      kind: "image",
      mode: "raw",
      size: 4096,
      rawUrl: "/api/agents/a1/instructions-bundle/file?path=assets%2Fdiagram.png&raw=true",
      downloadUrl: "/api/agents/a1/instructions-bundle/file?path=assets%2Fdiagram.png&download=true",
    });
    try {
      const img = imageView.container.querySelector('[data-testid="instructions-image-preview"] img');
      expect(img?.getAttribute("src")).toBe("/api/agents/a1/instructions-bundle/file?path=assets%2Fdiagram.png&raw=true");
      const link = imageView.container.querySelector("a[download]");
      expect(link?.getAttribute("href")).toBe("/api/agents/a1/instructions-bundle/file?path=assets%2Fdiagram.png&download=true");
    } finally {
      imageView.cleanup();
    }

    const binaryView = renderView({
      filePath: "cache.bin",
      kind: "binary",
      mode: "raw",
      downloadUrl: "/api/agents/a1/instructions-bundle/file?path=cache.bin&download=true",
    });
    try {
      expect(binaryView.container.querySelector('[data-testid="instructions-image-preview"]')).toBeNull();
      const link = binaryView.container.querySelector("a[download]");
      expect(link?.textContent).toContain("Download cache.bin");
    } finally {
      binaryView.cleanup();
    }
  });
});
