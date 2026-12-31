// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { Fragment, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { CellSelection } from "@tiptap/pm/tables";
import { Editor } from "@tiptap/core";
import { documentSchema as schema, documentSchemaExtensions } from "../schema/document-schema";
import { DocumentSource } from "./document-source";
import { serializeBlock } from "./serialize-markdown";

function rebuilt(node: ProseMirrorNode): ProseMirrorNode {
  return schema.nodeFromJSON(JSON.parse(JSON.stringify(node.toJSON())));
}

function freshMarkdown(markdown: string): string {
  const { doc } = new DocumentSource(schema, markdown);
  const blocks: string[] = [];
  doc.forEach((node) => blocks.push(serializeBlock(rebuilt(node))));
  return blocks.filter(Boolean).join("\n\n");
}

const DOCUMENT = [
  "# Plan",
  "",
  "Intro with **bold**, *italic*, ~~gone~~, `code`, <u>under</u> and [a link](https://example.com \"Title\").",
  "Second line of the same paragraph.",
  "",
  "- one",
  "- two",
  "  - nested",
  "",
  "1. first",
  "2. second",
  "",
  "- [ ] open",
  "- [x] closed",
  "",
  "> [!WARNING]",
  "> Take care.",
  "",
  "> Plain quote",
  "",
  "```ts title=\"x.ts\"",
  "const a = 1;",
  "```",
  "",
  "| Name | Count |",
  "| --- | ---: |",
  "| a \\| b | 1 |",
  "| `c` | **2** |",
  "",
  "<details>",
  "<summary>More <strong>here</strong></summary>",
  "",
  "Hidden text.",
  "",
  "- item",
  "",
  "</details>",
  "",
  "Text with a note.[^1]",
  "",
  "<!-- toc -->",
  "",
  "<!-- doc: align=center indent=1 -->",
  "Centered text",
  "",
  "---",
  "",
  "[^1]: The note.",
].join("\n");

const LOSSLESS = [
  ["the full document", DOCUMENT],
  ["CRLF-free odd spacing", "\n\n#   Title   \n\n\n\ntext  \nafter hard break\n\n* a\n* b\n\n\n"],
  ["setext headings and other markers", "Title\n===\n\nSub\n---\n\n* star\n+ plus\n\n1) one\n2) two\n\n***\n\n    indented code\n"],
  ["front matter", "---\ntitle: A\ntags:\n  - b\n---\n\n# Body\n"],
  ["reference links", "See [docs][d] and ![img][i].\n\n[d]: https://example.com\n[i]: /x.png \"T\"\n"],
  ["unknown html", "<div align=\"center\">\n\n**hi**\n\n</div>\n\nText <kbd>K</kbd> <placeholder> end\n\n<!-- note -->\n"],
  ["empty body", ""],
  ["whitespace body", "\n\n"],
  ["page settings", "# A\n\ntext\n\n<!-- page: heading-font=serif width=wide -->\n"],
  ["an html table", "<table>\n<tr><th colspan=\"2\">A</th></tr>\n<tr><td>1</td><td>2</td></tr>\n</table>\n"],
  ["unclosed details", "<details>\n<summary>x</summary>\n\nbody\n"],
  ["nested toggles", "<details>\n<summary>a</summary>\n\n<details>\n<summary>b</summary>\n\nin\n\n</details>\n\n</details>\n"],
  ["list items that start with a block", "- # Heading\n- ```\n  code\n  ```\n- > quote\n"],
  ["windows line endings", "# A\r\n\r\ntext\r\nmore\r\n"],
] as const;

describe("DocumentSource", () => {
  it.each(LOSSLESS)("returns %s unchanged", (_name, markdown) => {
    const source = new DocumentSource(schema, markdown);
    source.doc.check();
    expect(source.serialize(source.doc)).toBe(markdown);
    expect(source.serialize(rebuilt(source.doc))).toBe(markdown);
  });

  it("writes every supported block back in the same form after it changed", () => {
    expect(freshMarkdown(DOCUMENT)).toBe(DOCUMENT);
  });

  it("keeps untouched blocks byte for byte when another block changes", () => {
    const markdown = "Title\n===\n\n* a\n* b\n\n\n\nold   text\n\n+ c\n";
    const source = new DocumentSource(schema, markdown);
    const paragraph = schema.nodes.paragraph!.create(null, schema.text("new text"));
    const next = source.doc.copy(source.doc.content.replaceChild(2, paragraph));
    expect(source.serialize(next)).toBe("Title\n===\n\n* a\n* b\n\nnew text\n\n+ c\n");
  });

  it("keeps the marker and spacing style of a list that changed", () => {
    const source = new DocumentSource(schema, "* a\n\n* b\n");
    const list = source.doc.firstChild!;
    const item = list.firstChild!.type.create(null, schema.nodes.paragraph!.create(null, schema.text("c")));
    const next = source.doc.copy(Fragment.from(list.copy(list.content.addToEnd(item))));
    expect(source.serialize(next)).toBe("* a\n\n* b\n\n* c\n");
  });

  it("drops empty paragraphs and trailing spaces while someone types", () => {
    const source = new DocumentSource(schema, "a");
    const { paragraph } = schema.nodes;
    const next = source.doc.copy(
      Fragment.from([source.doc.firstChild!, paragraph!.create(), paragraph!.create(null, schema.text("hello ")), paragraph!.create()]),
    );
    expect(source.serialize(next)).toBe("a\n\nhello");
  });

  it("keeps page settings when someone writes the first text", () => {
    const page = "<!-- page: width=wide -->\n";
    const source = new DocumentSource(schema, page);
    expect(source.serialize(source.doc)).toBe(page);
    const next = source.doc.copy(Fragment.from(schema.nodes.paragraph!.create(null, schema.text("hello"))));
    expect(source.serialize(next)).toBe(`hello\n\n${page}`);
  });

  it("writes page settings at the end and removes them again", () => {
    const source = new DocumentSource(schema, "# A\n\ntext\n");
    const wide = source.doc.type.create({ page: { headingFont: "serif", bodyFont: "sans", wide: true } }, source.doc.content);
    const markdown = source.serialize(wide);
    expect(markdown).toBe("# A\n\ntext\n\n<!-- page: heading-font=serif width=wide -->\n");
    const reloaded = new DocumentSource(schema, markdown);
    expect(reloaded.doc.attrs.page).toEqual({ headingFont: "serif", bodyFont: "sans", wide: true });
    const plain = reloaded.doc.type.create({ page: null }, reloaded.doc.content);
    expect(reloaded.serialize(plain)).toBe("# A\n\ntext\n");
  });

  it.each([
    "Bare https://example.com/a_b?c=d and <https://example.com> and me@example.com",
    "A [mention](agent://a1) and [PAP-1](/issues/PAP-1)",
    "<mark>yellow</mark> <mark data-color=\"green\">green</mark> <span data-color=\"red\">red</span>",
    "H<sub>2</sub>O and x<sup>2</sup>",
    "Due <time datetime=\"2026-01-05\">Jan 5, 2026</time> is <span data-dropdown=\"To do|Done\">Done</span>",
    "<img src=\"/a.png\" alt=\"A\" width=\"300\" data-align=\"center\">",
    "<video src=\"/a.mp4\" controls></video>",
    "**bold with `code` and *italic* inside** end",
    "[**bold link**](https://example.com)",
    "snake_case_name and 2 * 3 * 4 and a < b",
    "line one\\\nline two",
    "- a\n\n  second paragraph\n- b",
    "- a\n  ```js\n  x\n  ```\n- b",
    "1. a\n   - b\n   - c\n2. d",
    "3. third\n4. fourth",
    "- plain\n- [x] mixed",
    "> quote\n>\n> - list",
    "| a | b |\n| :--- | :---: |\n| one<br>two | [x](https://e.co) |",
    "````md\n```js\n```\n````",
  ])("normalises %j to itself or an equal document", (markdown) => {
    const once = freshMarkdown(markdown);
    const before = new DocumentSource(schema, markdown).doc;
    const after = new DocumentSource(schema, once).doc;
    expect(after.toJSON()).toEqual(before.toJSON());
    expect(freshMarkdown(once)).toBe(once);
  });

  it.each([
    "| a |\n| --- |\n| \\&amp; \\<b> \\<!-- x --> \\_\\[a]\\(b) !\\[c] |",
    "li<del>s</del>t and a<del>$</del>b and <s>c</s>",
    "- [ ]\n- [x] done\n- [x]",
    "- a\n\n  -\n- b",
    "**Status:** ready<br>\n**Date:** today<br><br>end",
    "one\n\\\ntwo",
  ])("keeps %j after an edit and a reload", (markdown) => {
    const before = new DocumentSource(schema, markdown).doc;
    const once = freshMarkdown(markdown);
    expect(new DocumentSource(schema, once).doc.textContent).toBe(before.textContent);
    expect(freshMarkdown(once)).toBe(once);
  });

  it("strikes text next to letters and punctuation", () => {
    const strike = schema.marks.strike!.create();
    const paragraph = schema.nodes.paragraph!.create(null, [schema.text("a"), schema.text("(b)", [strike]), schema.text("c")]);
    const markdown = serializeBlock(paragraph);
    expect(new DocumentSource(schema, markdown).doc.firstChild!.toJSON()).toEqual(paragraph.toJSON());
  });

  it("keeps an empty task a task", () => {
    const { taskList, taskItem, paragraph } = schema.nodes;
    const list = taskList!.create({ marker: "-", spread: false }, [
      taskItem!.create({ checked: false }, paragraph!.create()),
      taskItem!.create({ checked: true }, paragraph!.create(null, schema.text("done"))),
    ]);
    const markdown = serializeBlock(list);
    expect(markdown).toBe("- [ ]\n- [x] done");
    expect(new DocumentSource(schema, markdown).doc.firstChild!.toJSON()).toEqual(list.toJSON());
  });

  it("moves a line break out of bold text", () => {
    const bold = schema.marks.bold!.create();
    const paragraph = schema.nodes.paragraph!.create(null, [
      schema.text("one", [bold]),
      schema.nodes.hardBreak!.create(null, null, [bold]),
      schema.text("two"),
    ]);
    expect(serializeBlock(paragraph)).toBe("**one**\\\ntwo");
  });

  it("writes the address of a reference link when its definition is deleted", () => {
    const source = new DocumentSource(schema, "See [the site][s].\n\n[s]: https://example.com\n");
    const next = source.doc.copy(Fragment.from(source.doc.firstChild!));
    expect(source.serialize(next).trim()).toBe("See [the site](https://example.com).");
  });

  it("keeps the text of every cell when cells are merged", () => {
    const editor = new Editor({
      extensions: documentSchemaExtensions(),
      content: new DocumentSource(schema, "| A | B | C |\n| --- | --- | --- |\n| Alpha | **Beta** |  |\n").doc.toJSON(),
    });
    const cells: number[] = [];
    editor.state.doc.descendants((node, position) => {
      if (node.type.name === "tableCell") cells.push(position);
    });
    editor.view.dispatch(editor.state.tr.setSelection(CellSelection.create(editor.state.doc, cells[2]!, cells[0]!)));
    expect(editor.commands.mergeCells()).toBe(true);
    editor.state.doc.check();
    const markdown = freshMarkdown(serializeBlock(editor.state.doc.firstChild!));
    expect(markdown).toContain('colspan="3"');
    expect(markdown).toMatch(/Alpha<br\s*\/?><strong>Beta<\/strong>/);
    editor.destroy();
  });

  it("writes a table with merged or shaded cells as HTML and reads it back", () => {
    const source = new DocumentSource(schema, "| a | b |\n| --- | --- |\n| 1 | 2 |");
    const table = source.doc.firstChild!;
    const row = table.child(1);
    const cell = row.child(0);
    const shaded = cell.type.create({ ...cell.attrs, color: "yellow", colwidth: [120] }, cell.content);
    const next = table.copy(table.content.replaceChild(1, row.copy(row.content.replaceChild(0, shaded))));
    const markdown = serializeBlock(next);
    expect(markdown).toContain("<td data-color=\"yellow\" colwidth=\"120\">1</td>");
    expect(new DocumentSource(schema, markdown).doc.firstChild!.toJSON()).toEqual(next.toJSON());
  });
});
