// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { describe, expect, it } from "vitest";
import { remarkDocumentFormat } from "./remark-document-format";

function render(markdown: string) {
  return renderToStaticMarkup(<Markdown remarkPlugins={[remarkGfm, remarkDocumentFormat]}>{markdown}</Markdown>);
}

describe("remarkDocumentFormat", () => {
  it("shows the inline formats of the document editor", () => {
    const html = render('A <u>b</u> H<sub>2</sub>O <mark data-color="green">c **d**</mark> <span data-color="red">e</span>');
    expect(html).toContain("<u>b</u>");
    expect(html).toContain("H<sub>2</sub>O");
    expect(html).toContain('<mark data-color="green">c <strong>d</strong></mark>');
    expect(html).toContain('<span data-color="red">e</span>');
  });

  it("shows callouts, toggles, block formats and contents", () => {
    const html = render("<!-- toc -->\n\n# One\n\n> [!WARNING]\n> Careful\n\n<!-- doc: align=center indent=1 -->\nMiddle\n\n<details>\n<summary>More <b>text</b></summary>\n\nHidden\n\n</details>");
    expect(html).toContain('<ul class="document-contents"><li>One</li></ul>');
    expect(html).toContain('<blockquote data-callout="warning">');
    expect(html).not.toContain("[!WARNING]");
    expect(html).toContain('<p data-align="center" data-indent="1">Middle</p>');
    expect(html).toContain("<details><summary>More <b>text</b></summary><p>Hidden</p></details>");
  });

  it("shows merged table cells and drops scripts, handlers and unsafe addresses", () => {
    const html = render('<table>\n<tr><td colspan="2" data-color="blue" onclick="x()">A<script>bad()</script><a href="javascript:bad()">go</a></td></tr>\n</table>');
    expect(html).toContain('<td data-color="blue" colSpan="2">');
    expect(html).not.toContain("onclick");
    expect(html).not.toContain("bad()</");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("javascript:");
  });

  it("leaves other HTML and unfinished tags as text", () => {
    expect(render("a <u>b")).toContain("&lt;u&gt;b");
    expect(render('a <iframe src="https://example.com"></iframe>')).not.toContain("<iframe");
    expect(render('<video src="javascript:bad()"></video>')).not.toContain("javascript:");
  });
});
