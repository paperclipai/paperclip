import { createServer, get as httpGet } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { BatchSpanProcessor, InMemorySpanExporter, TracerProvider, type SpanProcessor } from '@opentelemetry/sdk-trace';

const sdk = vi.hoisted(() => ({ options: [] as Array<Record<string, unknown>>, start: vi.fn(), shutdown: vi.fn(async () => {}) }));
vi.mock('../peer-version-check.js', () => ({ checkExactPeerVersions: () => ({ ok: true }) }));
vi.mock('@opentelemetry/sdk-node', async () => {
  const { BatchSpanProcessor, RandomIdGenerator, TraceIdRatioBasedSampler } = await import('@opentelemetry/sdk-trace');
  return { tracing: { RandomIdGenerator, TraceIdRatioBasedSampler, BatchSpanProcessor: class extends BatchSpanProcessor {
    constructor(exporter: InMemorySpanExporter) { super({ exporter }); }
  } }, NodeSDK: class {
  constructor(options: Record<string, unknown>) { sdk.options.push(options); }
  start = sdk.start;
  shutdown = sdk.shutdown;
  } };
});
const autoInstrConfigs = vi.hoisted(() => [] as Array<Record<string, unknown> | undefined>);
vi.mock('@opentelemetry/auto-instrumentations-node', () => ({
  getNodeAutoInstrumentations: (config?: Record<string, unknown>) => {
    autoInstrConfigs.push(config);
    return [];
  },
}));
vi.mock('@opentelemetry/resources', () => ({ resourceFromAttributes: (attributes: unknown) => attributes }));
vi.mock('@opentelemetry/semantic-conventions', () => ({ ATTR_SERVICE_NAME: 'service.name', ATTR_SERVICE_VERSION: 'service.version' }));
let capturedExporter: InMemorySpanExporter;
vi.mock('@opentelemetry/exporter-trace-otlp-http', () => ({
  OTLPTraceExporter: class extends InMemorySpanExporter {
    constructor() { super(); capturedExporter = this; }
  },
}));

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
it('configures current plural SDK signal options so an opted-in trace exporter cannot enable default metrics or logs', async () => {
  vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'http://collector.invalid:4318');
  vi.stubEnv('OTEL_EXPORTER_OTLP_PROTOCOL', 'http/json');
  vi.spyOn(process, 'once').mockReturnValue(process);
  vi.resetModules();
  const instrumentation = await import('../instrumentation.js');
  await instrumentation.instrumentationReady;
  expect(sdk.options).toHaveLength(1);
  expect(sdk.options[0]).toMatchObject({ metricReaders: [], logRecordProcessors: [], traceExporter: expect.any(Object) });
  expect(sdk.options[0].idGenerator).toMatchObject({
    generateTraceId: expect.any(Function),
    generateSpanId: expect.any(Function),
  });
  expect(sdk.options[0]).not.toHaveProperty('metricReader');
  expect(sdk.options[0]).not.toHaveProperty('logRecordProcessor');
  expect(sdk.start).toHaveBeenCalledOnce();
  await instrumentation.shutdownInstrumentation();
  expect(sdk.shutdown).toHaveBeenCalledOnce();
});

it('labels spans with the current public hostname after an identity change', async () => {
  vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'http://collector.invalid:4318');
  vi.stubEnv('OTEL_EXPORTER_OTLP_PROTOCOL', 'http/json');
  vi.stubEnv('PAPERCLIP_TRACING_INSTANCE_HOST', 'true');
  vi.stubEnv('PAPERCLIP_PUBLIC_URL', 'https://first.example.com/private?q=query');
  vi.spyOn(process, 'once').mockReturnValue(process);
  vi.resetModules();
  const instrumentation = await import('../instrumentation.js');
  await instrumentation.instrumentationReady;
  const provider = new TracerProvider({ spanProcessors: sdk.options.at(-1)!.spanProcessors as SpanProcessor[] });
  try {
    const tracer = provider.getTracer('test');
    tracer.startSpan('first').end();
    vi.stubEnv('PAPERCLIP_PUBLIC_URL', 'https://second.example.com');
    tracer.startSpan('second').end();
    vi.stubEnv('PAPERCLIP_PUBLIC_URL', 'invalid');
    tracer.startSpan('invalid').end();
    await provider.forceFlush();
    expect(capturedExporter.getFinishedSpans().map(s => s.attributes['paperclip.instance.host']))
      .toEqual(['first.example.com', 'second.example.com', undefined]);
  } finally {
    await provider.shutdown();
  }
  await instrumentation.shutdownInstrumentation();
});

it('configures @opentelemetry/instrumentation-http requestHook to scrub live HTTP spans before span end or export', async () => {
  vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'http://collector.invalid:4318');
  vi.stubEnv('OTEL_EXPORTER_OTLP_PROTOCOL', 'http/json');
  vi.spyOn(process, 'once').mockReturnValue(process);
  vi.resetModules();
  const instrumentation = await import('../instrumentation.js');
  await instrumentation.instrumentationReady;

  expect(sdk.options.at(-1)).not.toHaveProperty('spanProcessors');
  const autoConfig = autoInstrConfigs.at(-1);
  const httpConfig = autoConfig?.['@opentelemetry/instrumentation-http'] as
    | { requestHook?: (span: unknown, request: unknown) => void }
    | undefined;
  expect(httpConfig?.requestHook).toEqual(expect.any(Function));

  const configuredExporter = sdk.options.at(-1)!.traceExporter as InMemorySpanExporter;
  const provider = new TracerProvider({
    spanProcessors: [new BatchSpanProcessor({ exporter: configuredExporter })],
  });
  const liveSnapshots: Array<Record<string, unknown>> = [];
  const server = createServer((req, res) => {
    const tracer = provider.getTracer('live-http-hook-test');
    const rawUrl = req.url ?? '/';
    const [rawPath = '/', rawQuery = ''] = rawUrl.split('?');
    const liveSpan = tracer.startSpan('GET /api/tool-connections/oauth/callback', {
      attributes: {
        'http.target': `${rawUrl}#frag-secret`,
        'url.path': `${rawPath}?code=oauth-secret-code`,
        'url.query': rawQuery,
        'url.fragment': 'frag-secret',
      },
    });
    const liveAttrs = (liveSpan as unknown as { attributes: Record<string, unknown> }).attributes;
    expect(liveAttrs['url.query']).toContain('oauth-secret-code');
    expect(liveAttrs['url.fragment']).toBe('frag-secret');

    httpConfig!.requestHook!(liveSpan, req);
    liveSnapshots.push({ ...liveAttrs });
    liveSpan.end();
    res.writeHead(204).end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    const port = (server.address() as AddressInfo).port;
    await new Promise<void>((resolve, reject) => {
      const req = httpGet(
        `http://127.0.0.1:${port}/api/tool-connections/oauth/callback?code=oauth-secret-code&state=oauth-secret-state&claim_id=claim-secret`,
        (res) => {
          res.resume();
          res.on('end', () => resolve());
        },
      );
      req.on('error', reject);
    });

    expect(liveSnapshots).toHaveLength(1);
    expect(liveSnapshots[0]!['http.target']).toBe('/api/tool-connections/oauth/callback');
    expect(liveSnapshots[0]!['url.path']).toBe('/api/tool-connections/oauth/callback');
    expect(liveSnapshots[0]).not.toHaveProperty('url.query');
    expect(liveSnapshots[0]).not.toHaveProperty('url.fragment');

    const tracer = provider.getTracer('live-http-hook-test');
    const outgoingSpan = tracer.startSpan('GET', {
      attributes: {
        'http.url': 'https://accounts.google.com/o/oauth2/v2/auth?code=oauth-secret-code&state=oauth-secret-state#token=frag-secret',
        'url.full': 'https://accounts.google.com/o/oauth2/v2/auth?code=oauth-secret-code&claim_id=claim-secret#token=frag-secret',
        'url.original': '/api/invites/pcp_invite_secret?claim_id=claim-secret#frag-secret',
        'url.query': 'code=oauth-secret-code&claim_id=claim-secret',
        'url.fragment': 'token=frag-secret',
      },
    });
    httpConfig!.requestHook!(outgoingSpan, {});
    const liveOutgoingAttrs = {
      ...(outgoingSpan as unknown as { attributes: Record<string, unknown> }).attributes,
    };
    expect(liveOutgoingAttrs['http.url']).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(liveOutgoingAttrs['url.full']).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(liveOutgoingAttrs['url.original']).toBe('/api/invites/[REDACTED]');
    expect(liveOutgoingAttrs).not.toHaveProperty('url.query');
    expect(liveOutgoingAttrs).not.toHaveProperty('url.fragment');
    outgoingSpan.end();

    const unhookedExporterSpan = tracer.startSpan('UNHOOKED', {
      attributes: {
        'url.full': 'https://accounts.google.com/o/oauth2/v2/auth?code=oauth-secret-code#exporter-frag-secret',
        'url.fragment': 'exporter-frag-secret',
      },
    });
    unhookedExporterSpan.end();

    await provider.forceFlush();
    const exportedAttrs = capturedExporter.getFinishedSpans().map((span) => span.attributes);
    for (const attrs of exportedAttrs) {
      expect(attrs).not.toHaveProperty('url.fragment');
      expect(attrs).not.toHaveProperty('url.query');
    }
    const serialized = JSON.stringify(exportedAttrs);
    expect(serialized).not.toContain('oauth-secret-code');
    expect(serialized).not.toContain('oauth-secret-state');
    expect(serialized).not.toContain('claim-secret');
    expect(serialized).not.toContain('frag-secret');
    expect(serialized).not.toContain('exporter-frag-secret');
    expect(serialized).not.toContain('pcp_invite_secret');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await provider.shutdown();
  }
  await instrumentation.shutdownInstrumentation();
});
