import { describe, expect, it } from "vitest";
import { detectTextDirection, rehypeTextDirection } from "./rehype-text-direction";

type TestNode = {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: TestNode[];
};

function text(value: string): TestNode {
  return { type: "text", value };
}

function element(tagName: string, children: TestNode[]): TestNode {
  return { type: "element", tagName, properties: {}, children };
}

function run(children: TestNode[]): TestNode[] {
  const tree: TestNode = { type: "root", children };
  rehypeTextDirection()(tree);
  return children;
}

describe("detectTextDirection", () => {
  it("returns rtl when the first letter is Persian, Arabic, or Hebrew", () => {
    expect(detectTextDirection("سلام دنیا")).toBe("rtl");
    expect(detectTextDirection("مرحبا")).toBe("rtl");
    expect(detectTextDirection("שלום")).toBe("rtl");
  });

  it("returns ltr when the first letter is Latin", () => {
    expect(detectTextDirection("Hello سلام")).toBe("ltr");
  });

  it("returns rtl when a Latin name starts mostly right-to-left text", () => {
    expect(detectTextDirection("Paperclip: هنوز روی نسخه قدیمی هستی.")).toBe("rtl");
    expect(detectTextDirection("https://example.com/a/b/c این لینک را ببین")).toBe("rtl");
    expect(detectTextDirection("The word سلام means hello")).toBe("ltr");
  });

  it("skips digits, punctuation, and spaces before the first letter", () => {
    expect(detectTextDirection("  123. «سلام»")).toBe("rtl");
    expect(detectTextDirection("۱۲۳ hello")).toBe("ltr");
  });

  it("returns null when the text has no letters", () => {
    expect(detectTextDirection("123 - 456")).toBeNull();
  });
});

describe("rehypeTextDirection", () => {
  it("marks a right-to-left paragraph", () => {
    const [paragraph] = run([element("p", [text("این یک متن فارسی با Figma است.")])]);
    expect(paragraph.properties?.dir).toBe("rtl");
  });

  it("leaves left-to-right content unchanged", () => {
    const [paragraph, list] = run([
      element("p", [text("An English paragraph with one فارسی word.")]),
      element("ul", [element("li", [text("First item")])]),
    ]);
    expect(paragraph.properties).toEqual({});
    expect(list.properties).toEqual({});
    expect(list.children?.[0].properties).toEqual({});
  });

  it("marks a right-to-left list once and lets the items inherit", () => {
    const [list] = run([
      element("ul", [element("li", [text("مورد اول")]), element("li", [text("مورد دوم")])]),
    ]);
    expect(list.properties?.dir).toBe("rtl");
    expect(list.children?.[0].properties).toEqual({});
    expect(list.children?.[1].properties).toEqual({});
  });

  it("marks a left-to-right item inside a right-to-left list", () => {
    const [list] = run([
      element("ol", [element("li", [text("مورد اول")]), element("li", [text("English item")])]),
    ]);
    expect(list.properties?.dir).toBe("rtl");
    expect(list.children?.[1].properties?.dir).toBe("ltr");
  });

  it("reads through loose list items and nested inline elements", () => {
    const [list] = run([
      element("ul", [element("li", [element("p", [element("strong", [text("مهم")]), text(" است")])])]),
    ]);
    expect(list.properties?.dir).toBe("rtl");
    expect(list.children?.[0].children?.[0].properties).toEqual({});
  });

  it("ignores code when it finds the direction", () => {
    const [paragraph] = run([
      element("p", [element("code", [text("pnpm install")]), text(" را اجرا کنید.")]),
    ]);
    expect(paragraph.properties?.dir).toBe("rtl");
  });

  it("marks a right-to-left item inside a left-to-right list", () => {
    const [list] = run([
      element("ul", [element("li", [text("First item")]), element("li", [text("سلام")])]),
    ]);
    expect(list.properties).toEqual({});
    expect(list.children?.[1].properties?.dir).toBe("rtl");
  });

  it("counts words across inline elements and sibling blocks", () => {
    const [paragraph, quote] = run([
      element("p", [element("strong", [text("Claude Code:")]), text(" الان به‌روز شد و درست کار می‌کند.")]),
      element("blockquote", [element("p", [text("GitHub")]), element("p", [text("نقل قول فارسی")])]),
    ]);
    expect(paragraph.properties?.dir).toBe("rtl");
    expect(quote.properties?.dir).toBe("rtl");
    expect(quote.children?.[0].properties?.dir).toBe("ltr");
  });

  it("does not mark code blocks", () => {
    const [block] = run([element("pre", [element("code", [text("سلام")])])]);
    expect(block.properties).toEqual({});
    expect(block.children?.[0].properties).toEqual({});
  });

  it("marks quotes, headings, and table cells", () => {
    const [quote, heading, cell] = run([
      element("blockquote", [element("p", [text("نقل قول")])]),
      element("h2", [text("عنوان")]),
      element("td", [text("خانه")]),
    ]);
    expect(quote.properties?.dir).toBe("rtl");
    expect(quote.children?.[0].properties).toEqual({});
    expect(heading.properties?.dir).toBe("rtl");
    expect(cell.properties?.dir).toBe("rtl");
  });
});
