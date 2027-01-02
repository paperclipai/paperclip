// @vitest-environment jsdom
import { act, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActivityEvent, RoutineRevisionDiffResponse } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { routinesApi } from "@/api/routines";
import type { TaskChatRoutineEditItem } from "@/components/task-chat/routine-edit-items";
import { useRoutineEditItems } from "./useRoutineEditItems";

vi.mock("@/api/routines", () => ({
  routinesApi: {
    getRevisionDiff: vi.fn(),
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const ROUTINE_ID = "routine-1";

function makeRoutineEvent(
  id: string,
  revisionId: string,
  revisionNumber: number,
  fromRevisionId: string | null,
  msOffset = 0,
): ActivityEvent {
  return {
    id,
    companyId: COMPANY_ID,
    actorType: "agent",
    actorId: "agent-1",
    action: "routine.revision_created",
    entityType: "routine",
    entityId: ROUTINE_ID,
    agentId: "agent-1",
    runId: "run-1",
    details: {
      routineTitle: "Daily triage",
      revisionId,
      revisionNumber,
      previousRevisionId: fromRevisionId,
      previousRevisionNumber: fromRevisionId ? revisionNumber - 1 : null,
    },
    createdAt: new Date(Date.parse("2026-12-16T01:00:00.000Z") + msOffset),
  };
}

function makeDiffResponse(
  toRevisionId: string,
  toRevisionNumber: number,
  summary: string,
): RoutineRevisionDiffResponse {
  const makeRev = (id: string, num: number, description: string) => ({
    id,
    revisionNumber: num,
    restoredFromRevisionId: null,
    createdAt: "2026-12-16T00:00:00.000Z",
    snapshot: {
      routine: {
        title: "Daily triage",
        description,
        status: "active",
        priority: "medium",
        assigneeAgentId: "agent-1",
        projectId: null,
        responsibilityId: null,
        concurrencyPolicy: "coalesce_if_active",
        catchUpPolicy: "skip_missed",
        workMode: "standard",
      },
      triggers: [],
      eventTriggers: [],
    },
  });
  return {
    routine: {
      id: ROUTINE_ID,
      title: "Daily triage",
      latestRevisionId: toRevisionId,
      latestRevisionNumber: toRevisionNumber,
    },
    baseRevision: makeRev("rev-1", 1, "Old instructions"),
    targetRevision: makeRev(toRevisionId, toRevisionNumber, summary),
    lookups: {
      agents: {},
      projects: {},
      responsibilities: {},
    },
  } as unknown as RoutineRevisionDiffResponse;
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(element: ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(element);
  });
}

async function flushMicrotasks(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

afterEach(() => {
  vi.clearAllMocks();
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
});

describe("useRoutineEditItems", () => {
  it("keeps the existing routine diff card visible while a coalesced follow-up revision diff loads", async () => {
    const evt1 = makeRoutineEvent("evt-r-1", "rev-2", 2, "rev-1", 0);
    const evt2 = makeRoutineEvent("evt-r-2", "rev-3", 3, "rev-2", 500);

    let resolveRev3!: (value: RoutineRevisionDiffResponse) => void;
    vi.mocked(routinesApi.getRevisionDiff)
      .mockResolvedValueOnce(makeDiffResponse("rev-2", 2, "Updated v2"))
      .mockImplementationOnce(
        () =>
          new Promise<RoutineRevisionDiffResponse>((resolve) => {
            resolveRev3 = resolve;
          }),
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let latestItems: TaskChatRoutineEditItem[] = [];
    let currentEvents: ActivityEvent[] = [evt1];
    let rerender!: () => void;

    function Harness() {
      const [, setTick] = useState(0);
      rerender = () => setTick((n) => n + 1);
      latestItems = useRoutineEditItems(currentEvents, COMPANY_ID);
      return null;
    }

    mount(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    );
    await flushMicrotasks();

    expect(latestItems).toHaveLength(1);
    expect(latestItems[0]?.presentation.variant).toBe("diff");

    // A second edit in the same run coalesces the card to rev-3; while rev-3 loads,
    // the existing diff card must stay mounted instead of flashing out.
    currentEvents = [evt1, evt2];
    act(() => {
      rerender();
    });
    await flushMicrotasks(2);

    expect(latestItems).toHaveLength(1);
    expect(latestItems[0]?.presentation.variant).toBe("diff");

    await act(async () => {
      resolveRev3(makeDiffResponse("rev-3", 3, "Updated v3"));
    });
    await flushMicrotasks();

    expect(latestItems).toHaveLength(1);
    expect(latestItems[0]?.presentation.variant).toBe("diff");
  });

  it("replaces previous diff with restricted notice immediately if follow-up returns 403", async () => {
    const evt1 = makeRoutineEvent("evt-r-1", "rev-2", 2, "rev-1", 0);
    const evt2 = makeRoutineEvent("evt-r-2", "rev-3", 3, "rev-2", 500);

    vi.mocked(routinesApi.getRevisionDiff)
      .mockResolvedValueOnce(makeDiffResponse("rev-2", 2, "Updated v2"))
      .mockRejectedValueOnce(new ApiError("Forbidden", 403, null));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let latestItems: TaskChatRoutineEditItem[] = [];
    let currentEvents: ActivityEvent[] = [evt1];
    let rerender!: () => void;

    function Harness() {
      const [, setTick] = useState(0);
      rerender = () => setTick((n) => n + 1);
      latestItems = useRoutineEditItems(currentEvents, COMPANY_ID);
      return null;
    }

    mount(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    );
    await flushMicrotasks();

    expect(latestItems[0]?.presentation.variant).toBe("diff");

    currentEvents = [evt1, evt2];
    act(() => {
      rerender();
    });
    await flushMicrotasks();

    expect(latestItems).toHaveLength(1);
    expect(latestItems[0]?.presentation.variant).toBe("notice");
    if (latestItems[0]?.presentation.variant === "notice") {
      expect(latestItems[0].presentation.notice.kind).toBe("restricted");
    }
  });

  it("does not resurface an earlier cached diff on a follow-up revision after 403 denial", async () => {
    const evt1 = makeRoutineEvent("evt-r-1", "rev-2", 2, "rev-1", 0);
    const evt2 = makeRoutineEvent("evt-r-2", "rev-3", 3, "rev-2", 500);
    const evt3 = makeRoutineEvent("evt-r-3", "rev-4", 4, "rev-3", 1000);

    vi.mocked(routinesApi.getRevisionDiff)
      .mockResolvedValueOnce(makeDiffResponse("rev-2", 2, "Secret instructions v2"))
      .mockRejectedValueOnce(new ApiError("Forbidden", 403, null))
      .mockImplementationOnce(() => new Promise(() => {}));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let latestItems: TaskChatRoutineEditItem[] = [];
    let currentEvents: ActivityEvent[] = [evt1];
    let rerender!: () => void;

    function Harness() {
      const [, setTick] = useState(0);
      rerender = () => setTick((n) => n + 1);
      latestItems = useRoutineEditItems(currentEvents, COMPANY_ID);
      return null;
    }

    mount(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    );
    await flushMicrotasks();
    expect(latestItems[0]?.presentation.variant).toBe("diff");

    // rev-3 returns 403 -> restricted notice.
    currentEvents = [evt1, evt2];
    act(() => {
      rerender();
    });
    await flushMicrotasks();
    expect(latestItems[0]?.presentation.variant).toBe("notice");

    // rev-4 arrives and is still pending; must NOT resurface rev-2's cached instructions.
    currentEvents = [evt1, evt2, evt3];
    act(() => {
      rerender();
    });
    await flushMicrotasks(2);
    expect(latestItems).toEqual([]);
    expect(JSON.stringify(latestItems)).not.toContain("Secret instructions v2");
  });
});
