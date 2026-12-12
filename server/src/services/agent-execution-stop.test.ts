import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import { ProcessNotFoundError, readProcessStartedAt } from "./hot-restart.js";
import { agentExecutionStopBlocker } from "./agent-execution-stop.js";

vi.mock("./hot-restart.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./hot-restart.js")>(),
  readProcessStartedAt: vi.fn(),
}));

const support = await getEmbeddedPostgresTestSupport();
const OLD_PID = 44_208;
const recordedStart = new Date("2026-12-11T09:00:00.000Z");

function killFails(code: "EPERM" | "ESRCH" | null) {
  vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
    if (pid !== OLD_PID || signal !== 0) throw new Error(`unexpected kill(${pid}, ${signal})`);
    if (code) throw Object.assign(new Error(code), { code });
    return true;
  }) as typeof process.kill);
}

// A pause on Windows stayed in `pausing` forever: a run that had finished the
// day before still held a PID that Windows refused to open (EPERM) and that no
// running process owned, so its start time could never be read.
describe.skipIf(!support.supported)("agent execution stop blocker with an old run's PID", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-agent-execution-stop-");
    db = createDb(tempDb.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(readProcessStartedAt).mockReset();
  });
  afterAll(async () => {
    await db?.$client.end();
    await tempDb?.cleanup();
  });

  async function agentWithRun(status: "succeeded" | "cancelled") {
    const suffix = Math.random().toString(36).slice(2, 8).toUpperCase();
    const [company] = await db.insert(companies).values({ name: "Stop", issuePrefix: `S${suffix}` }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Worker" }).returning();
    await db.insert(heartbeatRuns).values({
      companyId: company.id, agentId: agent.id, status, invocationSource: "on_demand", runtimeMode: "legacy",
      startedAt: recordedStart, finishedAt: recordedStart, processPid: OLD_PID, processStartedAt: recordedStart,
      resultJson: { executionCancellation: { state: "acknowledged" } },
    });
    return agent.id;
  }

  it("does not block a stop on a finished run whose PID no running process owns", async () => {
    const agentId = await agentWithRun("succeeded");
    killFails("EPERM");
    vi.mocked(readProcessStartedAt).mockRejectedValue(new ProcessNotFoundError(OLD_PID));
    expect(await agentExecutionStopBlocker(db, [agentId])).toBeNull();
  });

  it("does not block a stop on a finished run whose PID this server can neither signal nor read", async () => {
    const agentId = await agentWithRun("succeeded");
    killFails("EPERM");
    vi.mocked(readProcessStartedAt).mockRejectedValue(new Error("Exception getting \"StartTime\": Access is denied"));
    expect(await agentExecutionStopBlocker(db, [agentId])).toBeNull();
  });

  it("still blocks while a signalable process with an unreadable start time may be the run's", async () => {
    const agentId = await agentWithRun("cancelled");
    killFails(null);
    vi.mocked(readProcessStartedAt).mockRejectedValue(new Error("powershell unavailable"));
    expect(await agentExecutionStopBlocker(db, [agentId])).toBe("run_process_alive");
  });

  it("still blocks while the process keeps the run's recorded start time", async () => {
    const agentId = await agentWithRun("cancelled");
    killFails("EPERM");
    vi.mocked(readProcessStartedAt).mockResolvedValue(recordedStart.toISOString());
    expect(await agentExecutionStopBlocker(db, [agentId])).toBe("run_process_alive");
  });

  it("still rules out a reused PID by its different start time", async () => {
    const agentId = await agentWithRun("succeeded");
    killFails(null);
    vi.mocked(readProcessStartedAt).mockResolvedValue("2026-12-12T08:00:00.000Z");
    expect(await agentExecutionStopBlocker(db, [agentId])).toBeNull();
  });
});
