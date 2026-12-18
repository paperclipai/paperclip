import { describe, expect, it } from "vitest";
import {
  INITIAL_HEALTHY_OPEN_FRESH_MS,
  shouldReconcileOnInitialHealthyOpen,
} from "./live-invalidation-policy";
import { queryKeys } from "./queryKeys";

const COMPANY_ID = "company-1";
const OTHER_COMPANY_ID = "company-2";
const NOW = 1_700_000_000_000;

describe("shouldReconcileOnInitialHealthyOpen for audit and artifacts feeds", () => {
  it("skips fresh company-scoped audit queries on initial healthy socket open", () => {
    const freshUpdatedAt = NOW - 1_500;

    expect(
      shouldReconcileOnInitialHealthyOpen(
        COMPANY_ID,
        {
          queryKey: queryKeys.audit.agentActions(COMPANY_ID, { actorScope: "all" }),
          state: { data: { pages: [], pageParams: [] }, dataUpdatedAt: freshUpdatedAt, fetchStatus: "idle" },
        },
        { now: NOW },
      ),
    ).toBe(false);

    expect(
      shouldReconcileOnInitialHealthyOpen(
        COMPANY_ID,
        {
          queryKey: queryKeys.audit.runs(COMPANY_ID),
          state: { data: [], dataUpdatedAt: freshUpdatedAt, fetchStatus: "idle" },
        },
        { now: NOW },
      ),
    ).toBe(false);
  });

  it("skips fresh company-scoped artifacts queries on initial healthy socket open", () => {
    const freshUpdatedAt = NOW - 1_500;

    expect(
      shouldReconcileOnInitialHealthyOpen(
        COMPANY_ID,
        {
          queryKey: queryKeys.artifacts.list(COMPANY_ID, "image", "", "none", ""),
          state: { data: { pages: [], pageParams: [] }, dataUpdatedAt: freshUpdatedAt, fetchStatus: "idle" },
        },
        { now: NOW },
      ),
    ).toBe(false);

    expect(
      shouldReconcileOnInitialHealthyOpen(
        COMPANY_ID,
        {
          queryKey: queryKeys.artifacts.byAgent(COMPANY_ID, "agent-1"),
          state: { data: [], dataUpdatedAt: freshUpdatedAt, fetchStatus: "idle" },
        },
        { now: NOW },
      ),
    ).toBe(false);
  });

  it("still reconciles stale, restored, or other-company audit and artifacts queries", () => {
    const staleUpdatedAt = NOW - INITIAL_HEALTHY_OPEN_FRESH_MS - 1;
    const freshUpdatedAt = NOW - 1_000;

    expect(
      shouldReconcileOnInitialHealthyOpen(
        COMPANY_ID,
        {
          queryKey: queryKeys.audit.agentActions(COMPANY_ID, { actorScope: "all" }),
          state: { data: { pages: [], pageParams: [] }, dataUpdatedAt: staleUpdatedAt, fetchStatus: "idle" },
        },
        { now: NOW },
      ),
    ).toBe(true);

    expect(
      shouldReconcileOnInitialHealthyOpen(
        COMPANY_ID,
        {
          queryKey: queryKeys.artifacts.list(COMPANY_ID, "all", "", "task", ""),
          state: { data: { pages: [], pageParams: [] }, dataUpdatedAt: freshUpdatedAt, fetchStatus: "idle" },
        },
        { now: NOW, isRestoredSavedRead: true },
      ),
    ).toBe(true);

    expect(
      shouldReconcileOnInitialHealthyOpen(
        COMPANY_ID,
        {
          queryKey: queryKeys.artifacts.list(OTHER_COMPANY_ID, "image", "", "none", ""),
          state: { data: { pages: [], pageParams: [] }, dataUpdatedAt: freshUpdatedAt, fetchStatus: "idle" },
        },
        { now: NOW },
      ),
    ).toBe(true);
  });

  it("skips fresh company-scoped records queries on initial healthy socket open while still reconciling stale, restored, and other-company queries", () => {
    const freshUpdatedAt = NOW - 1_500;
    const staleUpdatedAt = NOW - INITIAL_HEALTHY_OPEN_FRESH_MS - 1;

    expect(
      shouldReconcileOnInitialHealthyOpen(
        COMPANY_ID,
        {
          queryKey: queryKeys.records.query(COMPANY_ID, "aeo/queries", { limit: 100 }),
          state: { data: { pages: [], pageParams: [] }, dataUpdatedAt: freshUpdatedAt, fetchStatus: "idle" },
        },
        { now: NOW },
      ),
    ).toBe(false);

    expect(
      shouldReconcileOnInitialHealthyOpen(
        COMPANY_ID,
        {
          queryKey: queryKeys.records.database(COMPANY_ID, "aeo/queries"),
          state: { data: { id: "db-1" }, dataUpdatedAt: freshUpdatedAt, fetchStatus: "idle" },
        },
        { now: NOW },
      ),
    ).toBe(false);

    expect(
      shouldReconcileOnInitialHealthyOpen(
        COMPANY_ID,
        {
          queryKey: queryKeys.records.databases(COMPANY_ID),
          state: { data: { databases: [], folders: [] }, dataUpdatedAt: freshUpdatedAt, fetchStatus: "idle" },
        },
        { now: NOW },
      ),
    ).toBe(false);

    expect(
      shouldReconcileOnInitialHealthyOpen(
        COMPANY_ID,
        {
          queryKey: queryKeys.records.detail(COMPANY_ID, "rec-1"),
          state: { data: { id: "rec-1" }, dataUpdatedAt: freshUpdatedAt, fetchStatus: "idle" },
        },
        { now: NOW },
      ),
    ).toBe(true);

    expect(
      shouldReconcileOnInitialHealthyOpen(
        COMPANY_ID,
        {
          queryKey: queryKeys.records.history(COMPANY_ID, "rec-1"),
          state: { data: [], dataUpdatedAt: freshUpdatedAt, fetchStatus: "idle" },
        },
        { now: NOW },
      ),
    ).toBe(true);

    expect(
      shouldReconcileOnInitialHealthyOpen(
        COMPANY_ID,
        {
          queryKey: queryKeys.records.documentRevisions(COMPANY_ID, "rec-1"),
          state: { data: [], dataUpdatedAt: freshUpdatedAt, fetchStatus: "idle" },
        },
        { now: NOW },
      ),
    ).toBe(true);

    expect(
      shouldReconcileOnInitialHealthyOpen(
        COMPANY_ID,
        {
          queryKey: queryKeys.records.query(COMPANY_ID, "aeo/queries", { limit: 100 }),
          state: { data: { pages: [], pageParams: [] }, dataUpdatedAt: staleUpdatedAt, fetchStatus: "idle" },
        },
        { now: NOW },
      ),
    ).toBe(true);

    expect(
      shouldReconcileOnInitialHealthyOpen(
        COMPANY_ID,
        {
          queryKey: queryKeys.records.query(COMPANY_ID, "aeo/queries", { limit: 100 }),
          state: { data: { pages: [], pageParams: [] }, dataUpdatedAt: freshUpdatedAt, fetchStatus: "idle" },
        },
        { now: NOW, isRestoredSavedRead: true },
      ),
    ).toBe(true);

    expect(
      shouldReconcileOnInitialHealthyOpen(
        COMPANY_ID,
        {
          queryKey: queryKeys.records.query(OTHER_COMPANY_ID, "aeo/queries", { limit: 100 }),
          state: { data: { pages: [], pageParams: [] }, dataUpdatedAt: freshUpdatedAt, fetchStatus: "idle" },
        },
        { now: NOW },
      ),
    ).toBe(true);
  });
});
