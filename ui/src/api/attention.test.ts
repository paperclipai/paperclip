import { beforeEach, describe, expect, it, vi } from "vitest";

const mockApi = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("./client", () => ({ api: mockApi }));

import { attentionApi } from "./attention";

describe("attentionApi.list", () => {
  beforeEach(() => {
    mockApi.get.mockReset();
    mockApi.get.mockResolvedValue({ items: [] });
  });

  it("encodes feed filters, decide sorting, and cursor pagination", async () => {
    await attentionApi.list("company-1", {
      includeDismissed: true,
      archived: true,
      activitySince: "2026-08-01T00:00:00.000Z",
      activityUntil: "2026-08-01T23:59:59.999Z",
      queue: "release review",
      sort: "decide",
      cursor: "next/page",
      limit: 25,
    });

    expect(mockApi.get).toHaveBeenCalledWith(
      "/companies/company-1/attention?includeDismissed=true&archived=true&activitySince=2026-08-01T00%3A00%3A00.000Z&activityUntil=2026-08-01T23%3A59%3A59.999Z&queue=release+review&sort=decide&cursor=next%2Fpage&limit=25",
      { fresh: true, cache: "no-store" },
    );
  });

  it("requests a complete filtered snapshot for complete-set actions", async () => {
    await attentionApi.list("company-1", { queue: "release review", all: true });

    expect(mockApi.get).toHaveBeenCalledWith(
      "/companies/company-1/attention?all=true&queue=release+review",
      { fresh: true, cache: "no-store" },
    );
  });

  it("omits the query delimiter when no options are supplied", async () => {
    await attentionApi.list("company-1");

    expect(mockApi.get).toHaveBeenCalledWith("/companies/company-1/attention", { fresh: true, cache: "no-store" });
  });

  it("requests the complete task membership without decision card bodies", async () => {
    await attentionApi.taskIndex("company-1");
    expect(mockApi.get).toHaveBeenCalledWith("/companies/company-1/attention/tasks");
  });

  it("requests canonical counts without requesting decision cards", async () => {
    await attentionApi.summary("company-1");
    expect(mockApi.get).toHaveBeenCalledWith("/companies/company-1/attention/summary");
  });

  it("forwards AbortSignal through list, summary, and history while keeping default call shapes", async () => {
    const controller = new AbortController();

    await attentionApi.list("company-1", { all: true, view: "mine" }, { signal: controller.signal });
    expect(mockApi.get).toHaveBeenCalledWith(
      "/companies/company-1/attention?all=true&view=mine",
      { signal: controller.signal, fresh: true, cache: "no-store" },
    );

    await attentionApi.summary("company-1", { signal: controller.signal });
    expect(mockApi.get).toHaveBeenCalledWith(
      "/companies/company-1/attention/summary",
      { signal: controller.signal },
    );

    await attentionApi.history("company-1", { scope: "mine", limit: 40 });
    expect(mockApi.get).toHaveBeenCalledWith("/companies/company-1/attention/history?scope=mine&limit=40");

    await attentionApi.history("company-1", { scope: "mine", limit: 40 }, { signal: controller.signal });
    expect(mockApi.get).toHaveBeenCalledWith(
      "/companies/company-1/attention/history?scope=mine&limit=40",
      { signal: controller.signal },
    );
  });
});
