import { trace, type Span } from "@opentelemetry/api";

type Phase =
  | "preflight" | "stage" | "attempt"
  | "lease.claim" | "lease.release"
  | "provider.read" | "provider.write"
  | "wait.pending" | "wait.retry"
  | "receipt.commit" | "receipt.read";

// These operator-gated spans carry timings only. A tracer failure must
// never mask an error or cause a provider write to run twice.
export function traceGitHubPublication<T>(phase: Phase, work: () => Promise<T>): Promise<T> {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()) return work();
  let operation: Promise<T> | undefined;
  const run = (span?: Span) => operation ??= Promise.resolve().then(work).finally(() => {
    try { span?.end(); } catch { /* Preserve the publication result. */ }
  });
  try {
    const traced = trace.getTracer("paperclip.github-publication")
      .startActiveSpan(`github.publication.${phase}`, {}, span => run(span));
    void Promise.resolve(traced).catch(() => undefined);
  } catch { /* Preserve the publication if tracing is unavailable. */ }
  return operation ?? run();
}

export function traceGitHubPublicationFetch(fetchImpl: typeof fetch): typeof fetch {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()) return fetchImpl;
  return (input, init) => {
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    return traceGitHubPublication(method === "GET" || method === "HEAD" ? "provider.read" : "provider.write",
      () => fetchImpl(input, init));
  };
}
