import { disableSchemaCodeGeneration } from "@paperclipai/shared/schema-runtime";

/**
 * The server's Content-Security-Policy allows `<style>` elements only with
 * the per-response nonce it publishes in `<meta property="csp-nonce">`.
 * Style elements created by the app's own scripts (Radix, Mermaid, toast and
 * dialog libraries) receive it here; style elements that arrive in markup
 * (`innerHTML`, sanitized documents) stay blocked unless the code that owns
 * that markup marks them with `withStyleNonce`.
 */

export function readCspNonce(doc: Document = document): string | undefined {
  const meta = doc.querySelector<HTMLMetaElement>("meta[property=csp-nonce]");
  // Browsers hide the nonce attribute after parsing; the property keeps it.
  return meta?.nonce || meta?.getAttribute("nonce") || undefined;
}

const STYLE_TAG = /<style(?=[\s>])/gi;

/** Adds the page's nonce to every `<style>` tag in trusted markup. */
export function withStyleNonce(markup: string, nonce: string | undefined = readCspNonce()): string {
  if (!nonce) return markup;
  return markup.replace(STYLE_TAG, `<style nonce="${nonce.replace(/"/g, "")}"`);
}

const installed = new WeakSet<Document>();

export function installStyleNonce(doc: Document = document): void {
  const nonce = readCspNonce(doc);
  if (!nonce || installed.has(doc)) return;
  installed.add(doc);
  const proto = Object.getPrototypeOf(doc) as Document;
  const createElement = proto.createElement;
  const createElementNS = proto.createElementNS;
  const mark = <T extends Element>(element: T): T => {
    if (element.localName === "style") element.setAttribute("nonce", nonce);
    return element;
  };
  doc.createElement = function (this: Document, ...args: Parameters<Document["createElement"]>) {
    return mark(createElement.apply(this, args));
  } as Document["createElement"];
  doc.createElementNS = function (this: Document, ...args: unknown[]) {
    return mark((createElementNS as (...values: unknown[]) => Element).apply(this, args));
  } as Document["createElementNS"];
}

export function prepareContentSecurityPolicy(): void {
  disableSchemaCodeGeneration();
  if (typeof document !== "undefined") installStyleNonce(document);
}

/**
 * True when the board runs under the server's policy. Sandboxed documents then
 * load the server's frame host instead of `srcdoc`, and adapter parsers load
 * the server's Worker instead of a `blob:` Worker.
 */
export function boardHasContentSecurityPolicy(): boolean {
  return Boolean(readCspNonce());
}
