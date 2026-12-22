/**
 * Sandboxed document frames.
 *
 * Untrusted HTML (agent-built previews, MCP app views, announcement
 * animations) renders in an opaque-origin iframe. An `srcdoc` frame would
 * inherit the board's Content-Security-Policy and lose its inline scripts and
 * styles, so the board loads a same-origin frame host instead. The server sends
 * the host with the document's own policy (plus `sandbox`), the host tells the
 * board it is ready, and the board posts the document, which the host writes
 * over itself.
 */

export const SANDBOXED_FRAME_PATH = "/_paperclip/sandboxed-frame";

/** Host → board: listening for the document. */
export const SANDBOXED_FRAME_READY = "paperclip:sandboxed-frame-ready";
/** Board → host: the document to render. */
export const SANDBOXED_FRAME_DOCUMENT = "paperclip:sandboxed-frame-document";
/** Host → board: the document has been written and its load has finished. */
export const SANDBOXED_FRAME_WRITTEN = "paperclip:sandboxed-frame-written";

export const SANDBOXED_FRAME_POLICY_MAX_LENGTH = 8_192;

const DIRECTIVES = new Set([
  "default-src",
  "script-src",
  "style-src",
  "img-src",
  "font-src",
  "media-src",
  "connect-src",
  "frame-src",
  "worker-src",
  "manifest-src",
  "object-src",
  "base-uri",
  "form-action",
]);

const HTTPS_ORIGIN = /^https:\/\/(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(:\d{1,5})?$/i;
const KEYWORDS = new Set(["'none'", "'unsafe-inline'", "data:", "blob:"]);

/**
 * The policy a frame document asked for, normalized, or null when it names a
 * directive or source the frame host does not allow. Only fetch directives
 * plus `base-uri` and `form-action`, with `'none'`, `'unsafe-inline'`,
 * `data:`, `blob:` and https origins: a document can never widen its own
 * sandbox, choose its embedders, or redirect reports.
 */
export function normalizeSandboxedFramePolicy(policy: string | null | undefined): string | null {
  if (typeof policy !== "string" || policy.length === 0 || policy.length > SANDBOXED_FRAME_POLICY_MAX_LENGTH) {
    return null;
  }
  const directives: string[] = [];
  const seen = new Set<string>();
  for (const raw of policy.split(";")) {
    const [name, ...sources] = raw.trim().split(/\s+/).filter(Boolean);
    if (!name) continue;
    const directive = name.toLowerCase();
    if (!DIRECTIVES.has(directive) || seen.has(directive) || sources.length === 0) return null;
    for (const source of sources) {
      if (!KEYWORDS.has(source.toLowerCase()) && !HTTPS_ORIGIN.test(source)) return null;
    }
    seen.add(directive);
    directives.push(`${directive} ${sources.join(" ")}`);
  }
  return directives.length > 0 ? directives.join("; ") : null;
}

export function sandboxedFrameUrl(policy: string): string {
  return `${SANDBOXED_FRAME_PATH}?policy=${encodeURIComponent(policy)}`;
}
