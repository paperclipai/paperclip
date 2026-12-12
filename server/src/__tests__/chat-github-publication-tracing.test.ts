import { SpanStatusCode, trace, type Span } from "@opentelemetry/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { githubBotRequest } from "../services/chat-github-client.js";
import {
  traceGitHubProviderRetryWait,
  traceGitHubPublication,
  traceGitHubPublicationFetch,
} from "../services/chat-github-publication-tracing.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function stubPublicationTracer(startActiveSpan: (name: string, options: unknown, work: (span: Span) => unknown) => unknown) {
  vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://localhost:4318");
  const original = trace.getTracer("paperclip.github-publication");
  vi.spyOn(trace, "getTracer").mockReturnValue({ ...original, startActiveSpan } as typeof original);
}

describe("GitHub publication tracing", () => {
  it("records the provider's retry wait between HTTP attempts and marks the rejected attempt", async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    const statuses: Array<[string, number]> = [];
    stubPublicationTracer((name, _options, work) => {
      events.push(name);
      return work({
        end: () => events.push(`end:${name}`),
        setAttribute: (key: string, value: number) => statuses.push([key, value]),
        setStatus: ({ code }: { code: number }) => statuses.push([name, code]),
      } as unknown as Span);
    });
    const provider = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "2" } }))
      .mockResolvedValueOnce(Response.json({ number: 418 }));
    const result = githubBotRequest(
      traceGitHubPublicationFetch(provider),
      null,
      "/repos/example/repository/pulls/418",
      {},
      traceGitHubProviderRetryWait,
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      "github.publication.provider.read",
      "end:github.publication.provider.read",
      "github.publication.provider.wait.retry",
    ]);
    await vi.advanceTimersByTimeAsync(2_250);
    await expect(result).resolves.toEqual({ number: 418 });
    expect(events.slice(3)).toEqual([
      "end:github.publication.provider.wait.retry",
      "github.publication.provider.read",
      "end:github.publication.provider.read",
    ]);
    expect(statuses).toEqual([
      ["http.response.status_code", 429],
      ["github.publication.provider.read", SpanStatusCode.ERROR],
      ["http.response.status_code", 200],
    ]);
  });

  it.each(["resolves", "rejects"] as const)("runs a provider write once when tracing throws and the write %s", async (outcome) => {
    const failure = new Error("provider failed");
    const write = vi.fn(async () => {
      if (outcome === "rejects") throw failure;
      return "published";
    });
    const end = vi.fn();
    stubPublicationTracer((_name, _options, work) => {
      work({ end, setStatus: vi.fn() } as unknown as Span);
      throw new Error("tracer failed after starting the write");
    });

    const result = traceGitHubPublication("provider.write", write);
    if (outcome === "rejects") await expect(result).rejects.toBe(failure);
    else await expect(result).resolves.toBe("published");
    expect(write).toHaveBeenCalledOnce();
    expect(end).toHaveBeenCalledOnce();
  });
});
