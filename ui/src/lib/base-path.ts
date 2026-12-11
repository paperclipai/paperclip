const META_NAME = "paperclip-base-path";
const SEGMENT = /^[A-Za-z0-9._~-]+$/;
const ABSOLUTE_URL = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

const installed = new WeakSet<object>();

export function normalizeBasePath(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "/") return "";
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return "";

  const segments = trimmed.split("/").filter((segment) => segment !== "");
  if (segments.length === 0) return "";
  if (!segments.every((segment) => SEGMENT.test(segment))) return "";

  return `/${segments.join("/")}`;
}

export function readBasePath(doc: Document = document): string {
  const meta = doc.querySelector(`meta[name="${META_NAME}"]`);
  return normalizeBasePath(meta?.getAttribute("content"));
}

function carriesBasePath(pathname: string, basePath: string): boolean {
  if (!pathname.startsWith(basePath)) return false;
  const rest = pathname.slice(basePath.length);
  return rest === "" || rest.startsWith("/");
}

export function withoutBasePath(url: string, basePath: string): string {
  if (basePath === "" || !url.startsWith(basePath)) return url;
  const rest = url.slice(basePath.length);
  if (rest === "") return "/";
  if (rest.startsWith("/")) return rest;
  if (rest.startsWith("?") || rest.startsWith("#")) return `/${rest}`;
  return url;
}

export function withBasePath(url: string, basePath: string): string;
export function withBasePath(url: string | null | undefined, basePath: string): string | null | undefined;
export function withBasePath(url: string | null | undefined, basePath: string): string | null | undefined {
  if (typeof url !== "string" || basePath === "") return url;
  if (!url.startsWith("/") || url.startsWith("//")) return url;

  const end = url.search(/[?#]/);
  const pathname = end === -1 ? url : url.slice(0, end);
  if (carriesBasePath(pathname, basePath)) return url;

  return `${basePath}${url}`;
}

function rewriteUrl(url: URL, basePath: string, origin: string): URL | null {
  if (url.origin !== origin) return null;
  if (carriesBasePath(url.pathname, basePath)) return null;
  const next = new URL(url);
  next.pathname = `${basePath}${url.pathname}`;
  return next;
}

export function installBasePathFetch(target: Window, basePath: string): void {
  if (basePath === "") return;
  if (installed.has(target)) return;

  const inner = target.fetch;
  if (typeof inner !== "function") return;

  const origin = (target.location ?? location).origin;

  target.fetch = function basePathFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    if (typeof input === "string") {
      if (input.startsWith("/")) {
        return inner.call(target, withBasePath(input, basePath), init);
      }
      if (!ABSOLUTE_URL.test(input)) {
        return inner.call(target, input, init);
      }
      let parsed: URL;
      try {
        parsed = new URL(input);
      } catch {
        return inner.call(target, input, init);
      }
      const rewritten = rewriteUrl(parsed, basePath, origin);
      return inner.call(target, rewritten ? rewritten.toString() : input, init);
    }

    if (input instanceof URL) {
      const rewritten = rewriteUrl(input, basePath, origin);
      return inner.call(target, rewritten ?? input, init);
    }

    const rewritten = rewriteUrl(new URL(input.url), basePath, origin);
    if (!rewritten) return inner.call(target, input, init);
    return inner.call(target, new Request(rewritten.toString(), input), init);
  } as typeof fetch;

  installed.add(target);
}
