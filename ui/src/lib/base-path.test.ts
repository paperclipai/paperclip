// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";

import { installBasePathFetch, readBasePath, withBasePath, withoutBasePath } from "./base-path";

function setMeta(value: string | null) {
  document.head.innerHTML = value === null
    ? ""
    : `<meta name="paperclip-base-path" content="${value}" />`;
}

describe("readBasePath", () => {
  beforeEach(() => setMeta(null));

  it("returns the site root when the server published no base path", () => {
    expect(readBasePath(document)).toBe("");
  });

  it("returns the published base path", () => {
    setMeta("/_paperclip");

    expect(readBasePath(document)).toBe("/_paperclip");
  });

  it("normalises a published value that carries a trailing slash", () => {
    setMeta("/_paperclip/");

    expect(readBasePath(document)).toBe("/_paperclip");
  });

  it("ignores a published value that is only a slash", () => {
    setMeta("/");

    expect(readBasePath(document)).toBe("");
  });

  it("ignores a published value that is not a local path", () => {
    setMeta("https://example.com/evil");

    expect(readBasePath(document)).toBe("");
  });
});

describe("withBasePath", () => {
  it("returns the URL unchanged at the site root", () => {
    expect(withBasePath("/api/companies", "")).toBe("/api/companies");
  });

  it("prefixes a root-absolute URL", () => {
    expect(withBasePath("/api/companies", "/_paperclip")).toBe("/_paperclip/api/companies");
  });

  it("keeps the query string and the fragment", () => {
    expect(withBasePath("/api/x?a=1#b", "/_paperclip")).toBe("/_paperclip/api/x?a=1#b");
  });

  it("leaves an absolute URL alone", () => {
    expect(withBasePath("https://example.com/api/x", "/_paperclip"))
      .toBe("https://example.com/api/x");
  });

  it("leaves a protocol-relative URL alone", () => {
    expect(withBasePath("//example.com/api/x", "/_paperclip")).toBe("//example.com/api/x");
  });

  it("leaves a relative URL alone", () => {
    expect(withBasePath("api/x", "/_paperclip")).toBe("api/x");
  });

  it("leaves a data URL alone", () => {
    expect(withBasePath("data:image/png;base64,AAAA", "/_paperclip"))
      .toBe("data:image/png;base64,AAAA");
  });

  it("leaves a blob URL alone", () => {
    expect(withBasePath("blob:https://example.com/1", "/_paperclip"))
      .toBe("blob:https://example.com/1");
  });

  it("is idempotent", () => {
    expect(withBasePath("/_paperclip/api/x", "/_paperclip")).toBe("/_paperclip/api/x");
  });

  it("does not confuse a sibling path with the base path", () => {
    expect(withBasePath("/_paperclipped/api/x", "/_paperclip"))
      .toBe("/_paperclip/_paperclipped/api/x");
  });
});

describe("installBasePathFetch", () => {
  it("prefixes a string URL", async () => {
    const inner = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("ok"));
    const target = { fetch: inner } as unknown as Window;

    installBasePathFetch(target, "/_paperclip");
    await target.fetch("/api/companies");

    expect(inner.mock.calls[0][0]).toBe("/_paperclip/api/companies");
  });

  it("prefixes a same-origin URL object by rewriting its pathname", async () => {
    const inner = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("ok"));
    const target = { fetch: inner } as unknown as Window;

    installBasePathFetch(target, "/_paperclip");
    await target.fetch(new URL("/api/companies", location.origin));

    expect(String(inner.mock.calls[0][0]))
      .toBe(`${location.origin}/_paperclip/api/companies`);
  });

  it("prefixes a same-origin Request without losing its method", async () => {
    const inner = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("ok"));
    const target = { fetch: inner } as unknown as Window;

    installBasePathFetch(target, "/_paperclip");
    await target.fetch(new Request(`${location.origin}/api/companies`, { method: "POST" }));

    const sent = inner.mock.calls[0][0] as Request;
    expect(sent.url).toBe(`${location.origin}/_paperclip/api/companies`);
    expect(sent.method).toBe("POST");
  });

  it("does not rewrite a same-origin URL that already carries the base path", async () => {
    const inner = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("ok"));
    const target = { fetch: inner } as unknown as Window;

    installBasePathFetch(target, "/_paperclip");
    await target.fetch(new URL("/_paperclip/api/companies", location.origin));

    expect(String(inner.mock.calls[0][0]))
      .toBe(`${location.origin}/_paperclip/api/companies`);
  });

  it("does not rewrite a cross-origin request", async () => {
    const inner = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("ok"));
    const target = { fetch: inner } as unknown as Window;

    installBasePathFetch(target, "/_paperclip");
    await target.fetch("https://other.test/api/x");

    expect(inner.mock.calls[0][0]).toBe("https://other.test/api/x");
  });

  it("does nothing at the site root", async () => {
    const inner = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("ok"));
    const target = { fetch: inner } as unknown as Window;

    installBasePathFetch(target, "");

    expect(target.fetch).toBe(inner);
  });

  it("installs only once", async () => {
    const inner = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("ok"));
    const target = { fetch: inner } as unknown as Window;

    installBasePathFetch(target, "/_paperclip");
    const wrapped = target.fetch;
    installBasePathFetch(target, "/_paperclip");

    expect(target.fetch).toBe(wrapped);

    await target.fetch("/api/x");
    expect(inner.mock.calls[0][0]).toBe("/_paperclip/api/x");
  });
});

describe("installBasePathFetch and relative URLs", () => {
  it("passes a relative URL through, because the page already sits under the base path", async () => {
    const inner = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("ok"));
    const target = { fetch: inner } as unknown as Window;

    installBasePathFetch(target, "/_paperclip");
    await target.fetch("detail");

    expect(inner.mock.calls[0][0]).toBe("detail");
  });

  it("passes a dot-relative URL through", async () => {
    const inner = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("ok"));
    const target = { fetch: inner } as unknown as Window;

    installBasePathFetch(target, "/_paperclip");
    await target.fetch("../api/companies");

    expect(inner.mock.calls[0][0]).toBe("../api/companies");
  });

  it("passes a data URL through", async () => {
    const inner = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("ok"));
    const target = { fetch: inner } as unknown as Window;

    installBasePathFetch(target, "/_paperclip");
    await target.fetch("data:text/plain,hello");

    expect(inner.mock.calls[0][0]).toBe("data:text/plain,hello");
  });

  it("rewrites a same-origin absolute URL string", async () => {
    const inner = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("ok"));
    const target = { fetch: inner } as unknown as Window;

    installBasePathFetch(target, "/_paperclip");
    await target.fetch(`${location.origin}/api/companies`);

    expect(inner.mock.calls[0][0]).toBe(`${location.origin}/_paperclip/api/companies`);
  });
});

describe("withoutBasePath", () => {
  it("removes the base path", () => {
    expect(withoutBasePath("/_paperclip/api/attachments/a/content", "/_paperclip"))
      .toBe("/api/attachments/a/content");
  });

  it("leaves a raw path unchanged", () => {
    expect(withoutBasePath("/api/attachments/a/content", "/_paperclip"))
      .toBe("/api/attachments/a/content");
  });

  it("does not strip a sibling path that only starts with the same characters", () => {
    expect(withoutBasePath("/_paperclipped/api/x", "/_paperclip")).toBe("/_paperclipped/api/x");
  });

  it("changes nothing at the site root", () => {
    expect(withoutBasePath("/api/x", "")).toBe("/api/x");
  });

  it("round-trips with withBasePath", () => {
    const raw = "/api/attachments/a/content?download=1";
    expect(withoutBasePath(withBasePath(raw, "/_paperclip"), "/_paperclip")).toBe(raw);
  });
});

describe("withBasePath with a missing URL", () => {
  it("passes null and undefined through, so a failed safety check stays empty", () => {
    expect(withBasePath(null, "/_paperclip")).toBeNull();
    expect(withBasePath(undefined, "/_paperclip")).toBeUndefined();
  });
});
