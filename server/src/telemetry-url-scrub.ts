// Trace attributes for HTTP spans carry the request URL. Query strings and
// fragments can hold one-time codes, state values and other credentials, so
// the exporter only ever sees the origin and path.

import { stripSecretBearingUrlParts } from "./middleware/redact-sensitive.js";

/** Attributes that hold a full URL or an origin-form target. */
const URL_ATTRIBUTE_KEYS = ["http.url", "http.target", "url.full", "url.original", "url.path"] as const;
/** Attributes that hold only the query string. */
const QUERY_ATTRIBUTE_KEYS = ["url.query"] as const;

export function scrubSpanUrlAttributes(
  attributes: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  let scrubbed: Record<string, unknown> | null = null;
  const edit = () => (scrubbed ??= { ...attributes });
  for (const key of URL_ATTRIBUTE_KEYS) {
    const value = attributes[key];
    if (typeof value !== "string") continue;
    const stripped = stripSecretBearingUrlParts(value);
    if (stripped !== value) edit()[key] = stripped;
  }
  for (const key of QUERY_ATTRIBUTE_KEYS) {
    if (key in attributes) delete edit()[key];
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

/**
 * Wrap a span exporter so every exported span has URL attributes reduced to
 * origin and path. Spans are passed through as views that override only
 * `attributes`; the original span objects are not changed.
 */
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
