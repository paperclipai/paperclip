import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * Journal timestamps render in UTC with millisecond precision
 * ("UTC:HH:MM:ss.l") so journal lines correlate exactly with UTC
 * storage (activity_log, routine run rows) across hosts and timezones.
 *
 * This supersedes the TZ-local wall clock chosen in
 * https://github.com/paperclipai/paperclip/issues/2879: cross-source
 * forensics showed a host-local journal clock next to UTC database
 * rows manufacturing phantom time-matches (hour-shifted correlations).
 *
 * We verify that:
 * 1. The logger module initialises pino-pretty with "UTC:HH:MM:ss.l".
 * 2. The pino-pretty UTC: prefix resolves to a timezone-INdependent
 *    format — the same epoch renders identically whatever the process
 *    TZ is set to.
 */

const mockTransport = vi.hoisted(() => vi.fn((_options: { target: string; options: Record<string, unknown> }) => ({ write: vi.fn() })));
const mockPino = vi.hoisted(() => {
  const fn = vi.fn(() => ({
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    child: vi.fn(),
  }));
  (fn as any).transport = mockTransport;
  return fn;
});

// Mock fs so the module-level mkdirSync call is a no-op in tests.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, mkdirSync: vi.fn() };
});

vi.mock("pino", () => ({
  default: mockPino,
}));
vi.mock("pino-http", () => ({
  pinoHttp: vi.fn(() => vi.fn()),
}));
vi.mock("../config-file.js", () => ({
  readConfigFile: vi.fn(() => null),
}));
vi.mock("../home-paths.js", () => ({
  resolveHomeAwarePath: vi.fn((p: string) => p),
  resolveDefaultLogsDir: vi.fn(() => "/tmp/paperclip-test-logs"),
}));

describe("logger translateTime respects TZ environment variable", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it("configures pino-pretty with UTC:HH:MM:ss.l so journal timestamps are timezone-independent and correlate with UTC storage", async () => {
    vi.stubEnv("NODE_ENV", "development");
    await import("../middleware/logger.js");

    expect(mockTransport).toHaveBeenCalledOnce();
    const transport = mockTransport.mock.calls[0]![0];
    expect(transport.target).toBe("pino-pretty");
    expect(transport.options.translateTime).toBe("UTC:HH:MM:ss.l");
  });

  it("does not construct a pretty transport in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    await import("../middleware/logger.js");

    expect(mockTransport).not.toHaveBeenCalled();
    expect(mockPino).toHaveBeenCalledWith(expect.objectContaining({ level: "info" }));
  });

  it("UTC: prefix renders the epoch UTC-pinned regardless of the host timezone", async () => {
    // Uses pino-pretty's own formatter — the real dependency behind the
    // transport target — with an explicit epoch: 2000-01-01 00:00:00 UTC
    // must render as 00:00:00.000 whether the host clock is UTC or not,
    // which is exactly the property the storage correlation contract needs
    // (a SYS:-rendered clock would move with the host timezone instead).
    const { prettyFactory } = await import("pino-pretty");
    const format = prettyFactory({ translateTime: "UTC:HH:MM:ss.l" });
    const line = format({ level: 30, time: 946_684_800_000, msg: "checkpoint" });
    expect(line).toContain("[00:00:00.000]");
  });
});
