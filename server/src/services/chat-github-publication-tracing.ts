import { SpanStatusCode, trace, type Span } from "@opentelemetry/api";

export type GitHubPublicationPreflight = "scope" | "token" | "pull" | "review" | "files";
type Phase =
  | `preflight.${GitHubPublicationPreflight}` | "stage" | "attempt"
  | "lease.claim" | "lease.release"
  | "provider.read" | "provider.write" | "provider.wait.retry"
  | "wait.pending" | "wait.retry"
  | "receipt.commit" | "receipt.read";

function markError(span?: Span) {
  try { span?.setStatus({ code: SpanStatusCode.ERROR }); } catch { /* Preserve the operation error. */ }
}

// These operator-gated spans omit payloads, URLs, and exception details.
// If the tracer throws after invoking the callback, reuse the same operation.
export function traceGitHubPublication<T>(phase: Phase, work: (span?: Span) => Promise<T>): Promise<T> {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()) return work();
  let operation: Promise<T> | undefined;
  const run = (span?: Span) => operation ??= Promise.resolve().then(async () => {
    try {
      return await work(span);
    } catch (error) {
      markError(span);
      throw error;
    } finally {
      try { span?.end(); } catch { /* Preserve the publication result. */ }
    }
  });
  try {
    const traced = trace.getTracer("paperclip.github-publication")
      .startActiveSpan(`github.publication.${phase}`, {}, span => run(span));
    void Promise.resolve(traced).catch(() => undefined);
  } catch { /* Preserve the publication if tracing is unavailable. */ }
  return operation ?? run();
}

export function traceGitHubProviderRetryWait(work: () => Promise<void>): Promise<void> {
  return traceGitHubPublication("provider.wait.retry", work);
}

export function traceGitHubPublicationFetch(fetchImpl: typeof fetch): typeof fetch {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()) return fetchImpl;
  return (input, init) => {
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    return traceGitHubPublication(method === "GET" || method === "HEAD" ? "provider.read" : "provider.write", async span => {
      const response = await fetchImpl(input, init);
      try { span?.setAttribute("http.response.status_code", response.status); } catch { /* Preserve the response. */ }
      if (!response.ok) markError(span);
      return response;
    });
  };
}
