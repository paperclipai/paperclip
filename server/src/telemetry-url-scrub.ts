import { stripSecretBearingUrlParts } from "./credential-names.js";

const URL_ATTRIBUTE_KEYS = ["http.url", "http.target", "url.full", "url.original", "url.path"] as const;
const QUERY_ATTRIBUTE_KEY = "url.query";
const SCRUB_CANDIDATE = /[?#@]|invite/i;

export function scrubSpanUrlAttributes(
  attributes: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  let scrubbed: Record<string, unknown> | null = null;
  for (const key of URL_ATTRIBUTE_KEYS) {
    const value = attributes[key];
    if (typeof value !== "string" || !SCRUB_CANDIDATE.test(value)) continue;
    const stripped = stripSecretBearingUrlParts(value);
    if (stripped === value) continue;
    scrubbed ??= { ...attributes };
    scrubbed[key] = stripped;
  }
  if (QUERY_ATTRIBUTE_KEY in attributes) {
    scrubbed ??= { ...attributes };
    delete scrubbed[QUERY_ATTRIBUTE_KEY];
  }
  return scrubbed ?? (attributes as Record<string, unknown>);
}

interface ExportableSpan {
  attributes: Readonly<Record<string, unknown>>;
}

interface SpanExporterLike<S extends ExportableSpan> {
  export(spans: S[], resultCallback: (result: unknown) => void): void;
  shutdown(): Promise<void>;
  forceFlush?(): Promise<void>;
}

export function withUrlScrubbingExporter<S extends ExportableSpan, E extends SpanExporterLike<S>>(exporter: E): E {
  return new Proxy(exporter, {
    get(target, property, receiver) {
      if (property === "export") {
        return (spans: S[], resultCallback: (result: unknown) => void) => {
          const scrubbed = spans.map((span) => {
            const attributes = scrubSpanUrlAttributes(span.attributes);
            if (attributes === span.attributes) return span;
            return Object.create(span, {
              attributes: { value: attributes, enumerable: true },
            }) as S;
          });
          return target.export(scrubbed, resultCallback);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
