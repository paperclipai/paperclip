// @vitest-environment jsdom

import { act, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MinichatProvider,
  pageMemoryKey,
  resolveMinichatDefaultAgentId,
  useMinichat,
} from "@/context/MinichatContext";
import { DEVICE_STORAGE_KEYS } from "@/lib/device-storage";
import { saveExperimentalMinichat } from "@/lib/experimental-minichat";
import { orderMinichatAgents } from "./MinichatHost";
import { SentFromContextBadge } from "./SentFromContextBadge";
import { toMinichatPageContextPayload, type MinichatPageContext } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SAMPLE_RECORD_CONTEXT: MinichatPageContext = {
  kind: "record",
  kindLabel: "Record",
  entityTitle: "Acme Corp — Enterprise Renewal",
  entityId: "rec_01j9x4k8m2",
  pageUrl: "/PAP/records/crm/accounts?record=rec_01j9x4k8m2",
  params: [
    { label: "Database", value: "crm/accounts", mono: true },
    { label: "Stage", value: "Negotiation" },
  ],
};

describe("toMinichatPageContextPayload", () => {
  it("strips UI-only default agent hints and enforces wire contract bounds", () => {
    const payload = toMinichatPageContextPayload({
      kind: "record",
      kindLabel: "  Record\nExtra  ",
      entityTitle: "A".repeat(200),
      entityId: "id-1",
      pageUrl: "https://evil.example.com/phish",
      defaultAgentId: "agent-1",
      defaultAgentReason: "Page default",
      params: Array.from({ length: 12 }, (_, idx) => ({
        label: `Field ${idx + 1}`,
        value: `Value ${idx + 1}`,
      })),
    });

    expect(payload).not.toHaveProperty("defaultAgentId");
    expect(payload).not.toHaveProperty("defaultAgentReason");
    expect(payload.pageUrl).toBe("/");
    expect(payload.kindLabel).toBe("Record Extra");
    expect(payload.entityTitle.length).toBe(160);
    expect(payload.params).toHaveLength(8);
  });
});

describe("resolveMinichatDefaultAgentId", () => {
  const agents = [
    { id: "agent-1", status: "idle" as const },
    { id: "agent-2", status: "running" as const },
    { id: "agent-3", status: "idle" as const },
    { id: "agent-terminated", status: "terminated" as const },
  ];

  it("follows priority order: selected -> page default -> page memory -> recent -> first active", () => {
    const pageUrl = SAMPLE_RECORD_CONTEXT.pageUrl;
    const companyId = "company-1";
    const lastAgentByPage = { [pageMemoryKey(companyId, pageUrl)]: "agent-2" };

    // 1. Explicit selection wins
    expect(
      resolveMinichatDefaultAgentId({
        agents,
        selectedAgentId: "agent-3",
        context: { ...SAMPLE_RECORD_CONTEXT, defaultAgentId: "agent-1" },
        companyId,
        lastAgentByPage,
        recentAgentIds: ["agent-2"],
      }),
    ).toBe("agent-3");

    // 2. Page-specific default wins over page memory and recents
    expect(
      resolveMinichatDefaultAgentId({
        agents,
        selectedAgentId: null,
        context: { ...SAMPLE_RECORD_CONTEXT, defaultAgentId: "agent-1" },
        companyId,
        lastAgentByPage,
        recentAgentIds: ["agent-3"],
      }),
    ).toBe("agent-1");

    // 3. Page memory wins over global recents
    expect(
      resolveMinichatDefaultAgentId({
        agents,
        selectedAgentId: null,
        context: SAMPLE_RECORD_CONTEXT,
        companyId,
        lastAgentByPage,
        recentAgentIds: ["agent-3"],
      }),
    ).toBe("agent-2");

    // 4. Global recent wins over fallback first active
    expect(
      resolveMinichatDefaultAgentId({
        agents,
        selectedAgentId: null,
        context: SAMPLE_RECORD_CONTEXT,
        companyId,
        lastAgentByPage: {},
        recentAgentIds: ["agent-terminated", "agent-3"],
      }),
    ).toBe("agent-3");

    // 5. Fallback to first non-terminated agent
    expect(
      resolveMinichatDefaultAgentId({
        agents,
        selectedAgentId: null,
        context: SAMPLE_RECORD_CONTEXT,
        companyId,
        lastAgentByPage: {},
        recentAgentIds: [],
      }),
    ).toBe("agent-1");
  });
});

describe("MinichatProvider and SentFromContextBadge", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    window.localStorage.removeItem(DEVICE_STORAGE_KEYS.experimentalMinichat);
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = null;
    container.remove();
    window.localStorage.removeItem(DEVICE_STORAGE_KEYS.experimentalMinichat);
    vi.restoreAllMocks();
  });

  it("resets drag offset on close and remembers selected agent per page", () => {
    let api: ReturnType<typeof useMinichat> | null = null;
    function Harness() {
      api = useMinichat();
      return null;
    }

    root = createRoot(container);
    act(() => {
      root!.render(
        <MinichatProvider>
          <Harness />
        </MinichatProvider>,
      );
    });

    act(() => {
      api!.openMinichat(SAMPLE_RECORD_CONTEXT, "company-1");
      api!.setOffset({ x: -120, y: 40 });
      api!.selectAgent("agent-2", "company-1");
    });

    expect(api!.open).toBe(true);
    expect(api!.offset).toEqual({ x: -120, y: 40 });
    expect(api!.lastAgentByPage[pageMemoryKey("company-1", SAMPLE_RECORD_CONTEXT.pageUrl)]).toBe(
      "agent-2",
    );

    act(() => {
      api!.closeMinichat();
    });

    expect(api!.open).toBe(false);
    expect(api!.offset).toEqual({ x: 0, y: 0 });
  });

  it("renders SentFromContextBadge with quiet kind label", () => {
    saveExperimentalMinichat(true);
    root = createRoot(container);
    act(() => {
      root!.render(<SentFromContextBadge context={SAMPLE_RECORD_CONTEXT} />);
    });

    const badge = container.querySelector('[data-testid="sent-from-context-badge"]');
    expect(badge?.textContent).toContain("Sent from record");
  });

  it("orders a 1,000-agent roster deterministically and avoids re-sorting across unrelated re-renders", () => {
    const roster = Array.from({ length: 1_000 }, (_, idx) => ({
      id: `agent-${String(idx).padStart(4, "0")}`,
      name: `Agent ${String(999 - idx).padStart(4, "0")}`,
      status: (idx % 20 === 0 ? "terminated" : "idle") as "terminated" | "idle",
    }));
    const recent = ["agent-0501", "agent-0003"];
    const ordered = orderMinichatAgents(roster, recent);
    expect(ordered).toHaveLength(950);
    expect(ordered[0]?.id).toBe("agent-0501");
    expect(ordered[1]?.id).toBe("agent-0003");
    expect(ordered.some((a) => a.status === "terminated")).toBe(false);

    let sortCalls = 0;
    function MemoProbe({ dragTick }: { dragTick: number }) {
      const recentKey = recent.join(",");
      const stableRecent = useMemo(
        () => (recentKey ? recentKey.split(",") : []),
        [recentKey],
      );
      const list = useMemo(() => {
        sortCalls += 1;
        return orderMinichatAgents(roster, stableRecent);
      }, [stableRecent]);
      return <output data-drag={dragTick}>{list.length}</output>;
    }

    root = createRoot(container);
    act(() => {
      root!.render(<MemoProbe dragTick={0} />);
    });
    for (let tick = 1; tick <= 20; tick += 1) {
      act(() => {
        root!.render(<MemoProbe dragTick={tick} />);
      });
    }
    expect(sortCalls).toBe(1);
  });
});
