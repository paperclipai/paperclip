import { afterEach, expect, it, vi } from 'vitest';
import { InMemorySpanExporter, TracerProvider, type SpanProcessor } from '@opentelemetry/sdk-trace';

const sdk = vi.hoisted(() => ({ options: [] as Array<Record<string, unknown>>, start: vi.fn(), shutdown: vi.fn(async () => {}) }));
vi.mock('../peer-version-check.js', () => ({ checkExactPeerVersions: () => ({ ok: true }) }));
vi.mock('@opentelemetry/sdk-node', async () => {
  const { BatchSpanProcessor } = await import('@opentelemetry/sdk-trace');
  return { tracing: { BatchSpanProcessor: class extends BatchSpanProcessor {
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

it('configures @opentelemetry/instrumentation-http requestHook and span processors to strip query strings and fragments from live and exported spans', async () => {
  vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', 'http://collector.invalid:4318');
  vi.stubEnv('OTEL_EXPORTER_OTLP_PROTOCOL', 'http/json');
  vi.stubEnv('PAPERCLIP_TRACING_INSTANCE_HOST', 'true');
  vi.stubEnv('PAPERCLIP_PUBLIC_URL', 'https://app.paperclip.test');
  vi.spyOn(process, 'once').mockReturnValue(process);
  vi.resetModules();
  const instrumentation = await import('../instrumentation.js');
  await instrumentation.instrumentationReady;

  const autoConfig = autoInstrConfigs.at(-1);
  const httpConfig = autoConfig?.['@opentelemetry/instrumentation-http'] as
    | { requestHook?: (span: unknown, request: unknown) => void }
    | undefined;
  expect(httpConfig?.requestHook).toEqual(expect.any(Function));

  const provider = new TracerProvider({ spanProcessors: sdk.options.at(-1)!.spanProcessors as SpanProcessor[] });
  try {
    const tracer = provider.getTracer('http-scrub-test');
    const incomingSpan = tracer.startSpan('GET /api/tool-connections/oauth/callback', {
      attributes: {
        'http.target': '/api/tool-connections/oauth/callback?code=oauth-secret-code&state=oauth-secret-state#frag',
        'url.path': '/api/tool-connections/oauth/callback?code=oauth-secret-code',
        'url.query': 'code=oauth-secret-code&state=oauth-secret-state',
        'url.fragment': 'frag',
      },
    });
    httpConfig!.requestHook!(incomingSpan, {
      url: '/api/tool-connections/oauth/callback?code=oauth-secret-code&state=oauth-secret-state&claim_id=claim-secret#frag',
    });
    incomingSpan.end();

    const outgoingSpan = tracer.startSpan('GET', {
      attributes: {
        'http.url': 'https://accounts.google.com/o/oauth2/v2/auth?code=oauth-secret-code&state=oauth-secret-state#token=frag-secret',
        'url.full': 'https://accounts.google.com/o/oauth2/v2/auth?code=oauth-secret-code&claim_id=claim-secret#token=frag-secret',
        'url.original': '/api/invites/pcp_invite_secret?claim_id=claim-secret#frag',
        'url.query': 'code=oauth-secret-code&claim_id=claim-secret',
        'url.fragment': 'token=frag-secret',
      },
    });
    httpConfig!.requestHook!(outgoingSpan, {});
    outgoingSpan.end();

    await provider.forceFlush();
    const finished = capturedExporter.getFinishedSpans();
    expect(finished).toHaveLength(2);
    expect(finished[0]!.attributes['http.target']).toBe('/api/tool-connections/oauth/callback');
    expect(finished[0]!.attributes['url.path']).toBe('/api/tool-connections/oauth/callback');
    expect(finished[0]!.attributes).not.toHaveProperty('url.query');
    expect(finished[0]!.attributes).not.toHaveProperty('url.fragment');

    expect(finished[1]!.attributes['http.url']).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(finished[1]!.attributes['url.full']).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(finished[1]!.attributes['url.original']).toBe('/api/invites/[REDACTED]');
    expect(finished[1]!.attributes).not.toHaveProperty('url.query');
    expect(finished[1]!.attributes).not.toHaveProperty('url.fragment');

    const serialized = JSON.stringify(finished.map((span) => span.attributes));
    expect(serialized).not.toContain('oauth-secret-code');
    expect(serialized).not.toContain('oauth-secret-state');
    expect(serialized).not.toContain('claim-secret');
    expect(serialized).not.toContain('frag-secret');
    expect(serialized).not.toContain('pcp_invite_secret');
  } finally {
    await provider.shutdown();
  }
  await instrumentation.shutdownInstrumentation();
});
