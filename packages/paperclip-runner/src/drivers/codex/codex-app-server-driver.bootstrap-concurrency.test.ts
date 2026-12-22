import {
  FakeCodexTransport,
  WORKSPACE,
  describe,
  expect,
  it,
  makeDriver,
  vi,
} from "./codex-app-server-driver.test-support.js";

function createBarrier(expectedCount: number): {
  arrive: () => Promise<void>;
  maxConcurrent: () => number;
} {
  let arrived = 0;
  let inFlight = 0;
  let peak = 0;
  let release!: () => void;
  const allArrived = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    arrive: async () => {
      arrived += 1;
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      if (arrived >= expectedCount) release();
      await allArrived;
      inFlight -= 1;
    },
    maxConcurrent: () => peak,
  };
}

describe("CodexAppServerDriver bootstrap concurrency", () => {
  it("overlaps lazy ownership persistence, plan negotiation, and goal discovery after thread/start", async () => {
    const transport = new FakeCodexTransport();
    transport.goalState = {
      threadId: "thread-1",
      objective: "Ship fast boot",
      status: "active",
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
      createdAt: 1,
      updatedAt: 2,
    };
    Object.assign(transport, {
      processInfo: () => ({
        pid: transport.calls.some((call) => call.method === "thread/start")
          ? 71_010
          : null,
        processGroupId: 71_010,
        startedAt: "2026-08-18T18:01:00.000Z",
        exited: false,
        exitCode: null,
        signal: null,
      }),
    });

    // The barrier only releases once all 3 post-thread/start steps have entered
    // concurrently; sequential execution would never satisfy it.
    const barrier = createBarrier(3);
    const rawRequest = transport.request.bind(transport);
    vi.spyOn(transport, "request").mockImplementation(async (method, params) => {
      if (method === "collaborationMode/list" || method === "thread/goal/get") {
        await barrier.arrive();
      }
      return rawRequest(method, params);
    });
    const onSpawn = vi.fn(async () => {
      await barrier.arrive();
    });
    const driver = makeDriver([transport], {
      onSpawn,
      requestedCollaborationMode: "plan",
    });

    const session = await driver.openSession({
      runId: "run-parallel-open",
      normalizedSessionId: "normalized-parallel-open",
      workingDirectory: WORKSPACE,
    });

    expect(barrier.maxConcurrent()).toBe(3);
    expect(onSpawn).toHaveBeenCalledOnce();
    expect(onSpawn).toHaveBeenCalledWith({
      pid: 71_010,
      processGroupId: 71_010,
      startedAt: "2026-08-18T18:01:00.000Z",
    });
    expect(session.ids().driverSessionId).toBe("thread-1");
    expect((await session.snapshot()).goal?.objective).toBe("Ship fast boot");
    expect(transport.calls.map((call) => call.method)).toEqual([
      "initialize",
      "thread/start",
      "collaborationMode/list",
      "thread/goal/get",
    ]);
    await session.close({ reason: "fixture complete" });
  });

  it("skips goal discovery when thread/start omits thread.id", async () => {
    const transport = new FakeCodexTransport("");
    const driver = makeDriver([transport]);

    await expect(
      driver.openSession({
        runId: "run-missing-id",
        normalizedSessionId: "normalized-missing-id",
        workingDirectory: WORKSPACE,
      }),
    ).rejects.toThrow("Codex thread response omitted thread.id");
    expect(
      transport.calls.some((call) => call.method === "thread/goal/get"),
    ).toBe(false);
  });

  it("fails fast and closes the transport when plan negotiation rejects while goal discovery is unanswered", async () => {
    const transport = new FakeCodexTransport();
    transport.confirmCollaborationMode = false;
    let rejectUnansweredGoal!: (error: Error) => void;
    const rawRequest = transport.request.bind(transport);
    vi.spyOn(transport, "request").mockImplementation(async (method, params) => {
      if (method === "thread/goal/get") {
        // Simulate an unanswered transport RPC that only rejects when close() tears down the transport.
        return await new Promise<Record<string, unknown>>((_resolve, reject) => {
          rejectUnansweredGoal = reject;
        });
      }
      return rawRequest(method, params);
    });
    const rawClose = transport.close.bind(transport);
    const closeSpy = vi.spyOn(transport, "close").mockImplementation(async () => {
      rejectUnansweredGoal?.(new Error("transport closed"));
      return rawClose();
    });
    const driver = makeDriver([transport], {
      requestedCollaborationMode: "plan",
    });

    await expect(
      driver.openSession({
        runId: "run-plan-fail-fast",
        normalizedSessionId: "normalized-plan-fail-fast",
        workingDirectory: WORKSPACE,
      }),
    ).rejects.toMatchObject({
      name: "PlanningModeUnsupportedError",
    });
    expect(closeSpy).toHaveBeenCalledOnce();
  });

  it("overlaps lazy ownership, turn metadata, plan negotiation, and goal discovery during recovery", async () => {
    const first = new FakeCodexTransport();
    const original = await makeDriver([first]).openSession({
      runId: "run-parallel-recovery",
      normalizedSessionId: "normalized-parallel-recovery",
      workingDirectory: WORKSPACE,
    });
    const snapshot = await original.snapshot();
    await original.close({ reason: "prepare parallel recovery" });

    const second = new FakeCodexTransport();
    second.goalState = {
      threadId: snapshot.driverSessionId,
      objective: "Resume quickly",
      status: "active",
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
      createdAt: 1,
      updatedAt: 2,
    };
    Object.assign(second, {
      processInfo: () => ({
        pid: second.calls.some((call) => call.method === "thread/read")
          ? 71_020
          : null,
        processGroupId: 71_020,
        startedAt: "2026-08-18T18:02:00.000Z",
        exited: false,
        exitCode: null,
        signal: null,
      }),
    });

    const readWaveBarrier = createBarrier(2);
    const resumeWaveBarrier = createBarrier(2);
    let turnsListSeen = false;
    const rawRequest = second.request.bind(second);
    vi.spyOn(second, "request").mockImplementation(async (method, params) => {
      if (method === "thread/turns/list" && !turnsListSeen) {
        turnsListSeen = true;
        await readWaveBarrier.arrive();
      } else if (
        method === "collaborationMode/list" ||
        method === "thread/goal/get"
      ) {
        await resumeWaveBarrier.arrive();
      }
      return rawRequest(method, params);
    });
    const onSpawn = vi.fn(async () => {
      await readWaveBarrier.arrive();
    });
    const recoveryDriver = makeDriver([second], {
      onSpawn,
      requestedCollaborationMode: "plan",
    });

    const recovery = await recoveryDriver.recoverSession(snapshot);

    expect(recovery.recovered).toBe(true);
    expect(readWaveBarrier.maxConcurrent()).toBe(2);
    expect(resumeWaveBarrier.maxConcurrent()).toBe(2);
    expect(onSpawn).toHaveBeenCalledOnce();
    expect(recovery.session?.ids()).toEqual(original.ids());
    expect((await recovery.session?.snapshot())?.goal?.objective).toBe(
      "Resume quickly",
    );
    await recovery.session?.close({ reason: "fixture complete" });
  });

  it("fails fast and closes the transport during recovery when plan negotiation rejects while goal discovery is unanswered", async () => {
    const first = new FakeCodexTransport();
    const original = await makeDriver([first]).openSession({
      runId: "run-recovery-plan-fail-fast",
      normalizedSessionId: "normalized-recovery-plan-fail-fast",
      workingDirectory: WORKSPACE,
    });
    const snapshot = await original.snapshot();
    await original.close({ reason: "prepare recovery fail-fast" });

    const second = new FakeCodexTransport();
    second.confirmCollaborationMode = false;
    let rejectUnansweredGoal!: (error: Error) => void;
    const rawRequest = second.request.bind(second);
    vi.spyOn(second, "request").mockImplementation(async (method, params) => {
      if (method === "thread/goal/get") {
        return await new Promise<Record<string, unknown>>((_resolve, reject) => {
          rejectUnansweredGoal = reject;
        });
      }
      return rawRequest(method, params);
    });
    const rawClose = second.close.bind(second);
    const closeSpy = vi.spyOn(second, "close").mockImplementation(async () => {
      rejectUnansweredGoal?.(new Error("transport closed"));
      return rawClose();
    });

    const recovery = await makeDriver([second], {
      requestedCollaborationMode: "plan",
    }).recoverSession(snapshot);

    expect(recovery).toMatchObject({
      recovered: false,
      reason: expect.stringContaining("planning_mode_unsupported"),
    });
    expect(closeSpy).toHaveBeenCalledOnce();
  });

  it("skips goal discovery when thread/resume returns a mismatched session identity", async () => {
    const first = new FakeCodexTransport();
    const original = await makeDriver([first]).openSession({
      runId: "run-mismatch-no-goal",
      normalizedSessionId: "normalized-mismatch-no-goal",
      workingDirectory: WORKSPACE,
    });
    const snapshot = await original.snapshot();
    await original.close({ reason: "prepare mismatch recovery" });

    const second = new FakeCodexTransport();
    const rawRequest = second.request.bind(second);
    vi.spyOn(second, "request").mockImplementation(async (method, params) => {
      const res = await rawRequest(method, params);
      if (method === "thread/resume") {
        (res.thread as Record<string, unknown>).sessionId =
          "different-provider-session";
      }
      return res;
    });

    const recovery = await makeDriver([second]).recoverSession(snapshot);
    expect(recovery).toEqual({
      recovered: false,
      reason: "provider resumed a different provider session",
    });
    expect(
      second.calls.some((call) => call.method === "thread/goal/get"),
    ).toBe(false);
  });

  it("awaits in-flight lazy ownership persistence before settling failed openSession and recoverSession cleanup", async () => {
    // openSession: plan negotiation rejects while lazy onSpawn is still pending.
    const openTransport = new FakeCodexTransport();
    openTransport.confirmCollaborationMode = false;
    Object.assign(openTransport, {
      processInfo: () => ({
        pid: openTransport.calls.some((call) => call.method === "thread/start")
          ? 71_030
          : null,
        processGroupId: 71_030,
        startedAt: "2026-08-18T18:03:00.000Z",
        exited: false,
        exitCode: null,
        signal: null,
      }),
    });
    let releaseOpenSpawn!: () => void;
    let openSpawnStarted!: () => void;
    const openSpawnReady = new Promise<void>((resolve) => {
      openSpawnStarted = resolve;
    });
    const openCloseSpy = vi.spyOn(openTransport, "close");
    let openSettled = false;
    const openPromise = makeDriver([openTransport], {
      requestedCollaborationMode: "plan",
      onSpawn: async () => {
        openSpawnStarted();
        await new Promise<void>((resolve) => {
          releaseOpenSpawn = resolve;
        });
      },
    })
      .openSession({
        runId: "run-open-ownership-cleanup",
        normalizedSessionId: "normalized-open-ownership-cleanup",
        workingDirectory: WORKSPACE,
      })
      .then(
        () => ({ ok: true as const, error: null }),
        (error: unknown) => ({ ok: false as const, error }),
      )
      .finally(() => {
        openSettled = true;
      });
    await openSpawnReady;
    await vi.waitFor(() => expect(openCloseSpy).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(openSettled).toBe(false);
    releaseOpenSpawn();
    const openOutcome = await openPromise;
    expect(openOutcome.ok).toBe(false);
    expect(openOutcome.error).toMatchObject({
      name: "PlanningModeUnsupportedError",
    });

    // recoverSession: thread/turns/list rejects while lazy onSpawn is still pending.
    const first = new FakeCodexTransport();
    const original = await makeDriver([first]).openSession({
      runId: "run-recover-ownership-cleanup",
      normalizedSessionId: "normalized-recover-ownership-cleanup",
      workingDirectory: WORKSPACE,
    });
    const snapshot = await original.snapshot();
    await original.close({ reason: "prepare recovery ownership cleanup" });

    const recoveryTransport = new FakeCodexTransport();
    recoveryTransport.rejectMethods.set(
      "thread/turns/list",
      new Error("turns read failed"),
    );
    Object.assign(recoveryTransport, {
      processInfo: () => ({
        pid: recoveryTransport.calls.some((call) => call.method === "thread/read")
          ? 71_031
          : null,
        processGroupId: 71_031,
        startedAt: "2026-08-18T18:04:00.000Z",
        exited: false,
        exitCode: null,
        signal: null,
      }),
    });
    let releaseRecoverSpawn!: () => void;
    let recoverSpawnStarted!: () => void;
    const recoverSpawnReady = new Promise<void>((resolve) => {
      recoverSpawnStarted = resolve;
    });
    const recoverCloseSpy = vi.spyOn(recoveryTransport, "close");
    let recoverSettled = false;
    const recoverPromise = makeDriver([recoveryTransport], {
      onSpawn: async () => {
        recoverSpawnStarted();
        await new Promise<void>((resolve) => {
          releaseRecoverSpawn = resolve;
        });
      },
    })
      .recoverSession(snapshot)
      .finally(() => {
        recoverSettled = true;
      });
    await recoverSpawnReady;
    await vi.waitFor(() => expect(recoverCloseSpy).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(recoverSettled).toBe(false);
    releaseRecoverSpawn();
    const recoverOutcome = await recoverPromise;
    expect(recoverOutcome).toMatchObject({
      recovered: false,
      reason: expect.stringContaining("turns read failed"),
    });
  });
});
