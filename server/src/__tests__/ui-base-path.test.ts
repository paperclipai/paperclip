import { describe, expect, it } from "vitest";

import { applyBasePathToHtml, applyBasePathToManifest } from "../ui-base-path.js";

const HEAD = [
  "<!DOCTYPE html>",
  '<html lang="en">',
  "  <head>",
  "    <!-- PAPERCLIP_BASE_PATH_START -->",
  "    <!-- PAPERCLIP_BASE_PATH_END -->",
  '    <link rel="icon" href="/favicon.ico" sizes="48x48" />',
  '    <link rel="manifest" href="/site.webmanifest" crossorigin="use-credentials" />',
  '    <script type="module" crossorigin src="/assets/index.DEdcLN3I.js"></script>',
  '    <link rel="stylesheet" crossorigin href="/assets/index.Cs8zGfxR.css" />',
  "  </head>",
  "  <body><div id=\"root\"></div></body>",
  "</html>",
].join("\n");

describe("applyBasePathToHtml", () => {
  it("returns the document unchanged at the site root", () => {
    expect(applyBasePathToHtml(HEAD, "")).toBe(HEAD);
  });

  it("prefixes root-absolute script and stylesheet URLs", () => {
    const html = applyBasePathToHtml(HEAD, "/_paperclip");

    expect(html).toContain('src="/_paperclip/assets/index.DEdcLN3I.js"');
    expect(html).toContain('href="/_paperclip/assets/index.Cs8zGfxR.css"');
  });

  it("prefixes icon and manifest URLs", () => {
    const html = applyBasePathToHtml(HEAD, "/_paperclip");

    expect(html).toContain('href="/_paperclip/favicon.ico"');
    expect(html).toContain('href="/_paperclip/site.webmanifest"');
  });

  it("publishes the base path for the client in a meta tag", () => {
    const html = applyBasePathToHtml(HEAD, "/_paperclip");

    expect(html).toContain('<meta name="paperclip-base-path" content="/_paperclip" />');
  });

  it("leaves the marker block empty at the site root", () => {
    expect(applyBasePathToHtml(HEAD, "")).not.toContain("paperclip-base-path");
  });

  it("does not touch a protocol-relative URL", () => {
    const input = '<img src="//cdn.example.com/logo.png" />';

    expect(applyBasePathToHtml(input, "/_paperclip")).toBe(input);
  });

  it("does not touch an absolute URL", () => {
    const input = '<a href="https://example.com/docs">Docs</a>';

    expect(applyBasePathToHtml(input, "/_paperclip")).toBe(input);
  });

  it("does not touch a relative URL", () => {
    const input = '<img src="logo.png" />';

    expect(applyBasePathToHtml(input, "/_paperclip")).toBe(input);
  });

  it("does not touch a data URL", () => {
    const input = '<img src="data:image/png;base64,AAAA" />';

    expect(applyBasePathToHtml(input, "/_paperclip")).toBe(input);
  });

  it("is idempotent so a second pass cannot double the prefix", () => {
    const once = applyBasePathToHtml(HEAD, "/_paperclip");

    expect(applyBasePathToHtml(once, "/_paperclip")).toBe(once);
  });

  it("prefixes a bare root URL", () => {
    expect(applyBasePathToHtml('<a href="/">Home</a>', "/_paperclip")).toBe(
      '<a href="/_paperclip/">Home</a>',
    );
  });
});

describe("applyBasePathToManifest", () => {
  const MANIFEST = JSON.stringify({
    id: "/",
    name: "Paperclip",
    start_url: "/",
    scope: "/",
    icons: [
      { src: "/android-chrome-192x192.png", sizes: "192x192" },
      { src: "https://cdn.example.com/icon.png", sizes: "512x512" },
    ],
  });

  it("returns the manifest unchanged at the site root", () => {
    expect(applyBasePathToManifest(MANIFEST, "")).toBe(MANIFEST);
  });

  it("moves the identity, launch URL and scope under the base path", () => {
    const parsed = JSON.parse(applyBasePathToManifest(MANIFEST, "/_paperclip"));

    expect(parsed.id).toBe("/_paperclip/");
    expect(parsed.start_url).toBe("/_paperclip/");
    expect(parsed.scope).toBe("/_paperclip/");
  });

  it("moves the icon sources under the base path", () => {
    const parsed = JSON.parse(applyBasePathToManifest(MANIFEST, "/_paperclip"));

    expect(parsed.icons[0].src).toBe("/_paperclip/android-chrome-192x192.png");
  });

  it("leaves an absolute icon source alone", () => {
    const parsed = JSON.parse(applyBasePathToManifest(MANIFEST, "/_paperclip"));

    expect(parsed.icons[1].src).toBe("https://cdn.example.com/icon.png");
  });

  it("is idempotent", () => {
    const once = applyBasePathToManifest(MANIFEST, "/_paperclip");

    expect(applyBasePathToManifest(once, "/_paperclip")).toBe(once);
  });
});
