// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { installStyleNonce, readCspNonce, withStyleNonce } from "./content-security-policy";

afterEach(() => {
  document.head.querySelector("meta[property=csp-nonce]")?.remove();
});

function publishNonce(doc: Document, nonce: string) {
  const meta = doc.createElement("meta");
  meta.setAttribute("property", "csp-nonce");
  meta.setAttribute("nonce", nonce);
  doc.head.appendChild(meta);
}

describe("board content security policy helpers", () => {
  it("reads the nonce the server published", () => {
    expect(readCspNonce()).toBeUndefined();
    publishNonce(document, "n0nce");
    expect(readCspNonce()).toBe("n0nce");
  });

  it("marks style elements in trusted markup, and leaves markup alone without a nonce", () => {
    const svg = '<svg><style>.a{fill:red}</style><style type="text/css">.b{}</style><styles/></svg>';
    expect(withStyleNonce(svg, "abc")).toBe('<svg><style nonce="abc">.a{fill:red}</style><style nonce="abc" type="text/css">.b{}</style><styles/></svg>');
    expect(withStyleNonce(svg, undefined)).toBe(svg);
  });

  it("gives style elements created by scripts the page nonce", () => {
    const doc = document.implementation.createHTMLDocument("board");
    publishNonce(doc, "script-nonce");
    installStyleNonce(doc);
    expect(doc.createElement("style").getAttribute("nonce")).toBe("script-nonce");
    expect(doc.createElementNS("http://www.w3.org/2000/svg", "style").getAttribute("nonce")).toBe("script-nonce");
    expect(doc.createElement("div").hasAttribute("nonce")).toBe(false);
  });

  it("changes nothing on a page served without a policy", () => {
    const doc = document.implementation.createHTMLDocument("storybook");
    installStyleNonce(doc);
    expect(doc.createElement("style").hasAttribute("nonce")).toBe(false);
  });
});
