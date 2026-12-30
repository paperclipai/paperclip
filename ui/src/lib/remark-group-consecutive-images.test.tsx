// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "../context/ThemeContext";
import { MarkdownBody } from "../components/MarkdownBody";

function renderThreadMarkdown(
  markdown: string,
  props: Partial<Parameters<typeof MarkdownBody>[0]> = {},
) {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <ThemeProvider>
        <MarkdownBody inlineImageLayout="thread" softBreaks {...props}>
          {markdown}
        </MarkdownBody>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

describe("thread inline image layout and consecutive image grouping", () => {
  it("groups consecutive images on the same line into a single responsive row", () => {
    const html = renderThreadMarkdown(
      "![one](/api/attachments/1/content) ![two](/api/attachments/2/content)",
    );

    expect(html).toContain("paperclip-markdown-thread-images");
    expect(html).toContain('class="paperclip-markdown-image-row"');
    expect(html).toContain('data-markdown-image-row="true"');
    expect(html).toContain('data-image-count="2"');
    expect(html).not.toContain("<p>");
  });

  it("groups consecutive images across soft line breaks without stray <br> tags", () => {
    const html = renderThreadMarkdown(
      [
        "![one](/api/attachments/1/content)",
        "![two](/api/attachments/2/content)",
        "![three](/api/attachments/3/content)",
      ].join("\n"),
    );

    expect(html).toContain('data-markdown-image-row="true"');
    expect(html).toContain('data-image-count="3"');
    expect(html).not.toContain("<br/>");
  });

  it("groups consecutive image-only paragraphs separated by blank lines", () => {
    const html = renderThreadMarkdown(
      [
        "![one](/api/attachments/1/content)",
        "",
        "![two](/api/attachments/2/content)",
      ].join("\n"),
    );

    expect(html).toContain('data-markdown-image-row="true"');
    expect(html).toContain('data-image-count="2"');
  });

  it("separates leading prose from immediately following consecutive image lines", () => {
    const html = renderThreadMarkdown(
      [
        "Here are the screenshots:",
        "![one](/api/attachments/1/content)",
        "![two](/api/attachments/2/content)",
      ].join("\n"),
    );

    expect(html).toContain("<p style=\"overflow-wrap:anywhere;word-break:break-word\">Here are the screenshots:</p>");
    expect(html).toContain('data-markdown-image-row="true"');
    expect(html).toContain('data-image-count="2"');
  });

  it("groups linked images when they appear consecutively", () => {
    const html = renderThreadMarkdown(
      "[![one](/api/attachments/1/content)](https://example.com/1) [![two](/api/attachments/2/content)](https://example.com/2)",
    );

    expect(html).toContain('data-markdown-image-row="true"');
    expect(html).toContain('data-image-count="2"');
  });

  it("leaves a single standalone image in its paragraph without a row wrapper", () => {
    const html = renderThreadMarkdown("![solo](/api/attachments/1/content)");

    expect(html).toContain("paperclip-markdown-thread-images");
    expect(html).not.toContain("data-markdown-image-row");
    expect(html).toContain("<p ");
  });

  it("does not merge images separated by prose or wrap prose-inline images", () => {
    const html = renderThreadMarkdown(
      [
        "![first](/api/attachments/1/content)",
        "",
        "Middle text with ![inline](/api/attachments/2/content) inside.",
        "",
        "![last](/api/attachments/3/content)",
      ].join("\n"),
    );

    expect(html).not.toContain("data-markdown-image-row");
  });

  it("does not group images when mediaMode is reference or omit, or when inlineImageLayout is default", () => {
    const refHtml = renderThreadMarkdown(
      "![one](/api/attachments/1/content)\n\n![two](/api/attachments/2/content)",
      { mediaMode: "reference" },
    );
    expect(refHtml).not.toContain("data-markdown-image-row");

    const defaultHtml = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <ThemeProvider>
          <MarkdownBody>
            {"![one](/api/attachments/1/content)\n\n![two](/api/attachments/2/content)"}
          </MarkdownBody>
        </ThemeProvider>
      </QueryClientProvider>,
    );
    expect(defaultHtml).not.toContain("paperclip-markdown-thread-images");
    expect(defaultHtml).not.toContain("data-markdown-image-row");
  });

  it("defines bounded viewport-height tokens and wrapping row styles in index.css", () => {
    const css = readFileSync(new URL("../index.css", import.meta.url), "utf8");
    expect(css).toContain("--thread-inline-image-max-h: min(33vh, 22.5rem);");
    expect(css).toContain("--thread-inline-image-row-max-h: min(26vh, 15rem);");
    expect(css).toMatch(/\.paperclip-markdown-thread-images img\s*\{[^}]*max-height:\s*var\(--thread-inline-image-max-h\)/);
    expect(css).toMatch(/\.paperclip-markdown-thread-images img\s*\{[^}]*object-fit:\s*contain/);
    expect(css).toMatch(/\.paperclip-markdown-image-row\s*\{[^}]*display:\s*flex;[^}]*flex-wrap:\s*wrap;/);
    expect(css).toMatch(/\.paperclip-markdown-image-row img\s*\{[^}]*max-height:\s*var\(--thread-inline-image-row-max-h\)/);
  });
});
