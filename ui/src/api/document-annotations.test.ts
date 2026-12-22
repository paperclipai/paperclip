import { beforeEach, describe, expect, it, vi } from "vitest";

const mockApi = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}));

vi.mock("./client", () => ({
  api: mockApi,
}));

import { documentAnnotationsApi } from "./document-annotations";

describe("documentAnnotationsApi", () => {
  beforeEach(() => {
    mockApi.get.mockReset();
    mockApi.get.mockResolvedValue([]);
  });

  it("forwards RequestOptions signal through list, listForTarget, get, and getForTarget", async () => {
    const controller = new AbortController();

    await documentAnnotationsApi.list(
      "issue-1",
      "plan",
      { status: "all", includeComments: true },
      { signal: controller.signal },
    );
    expect(mockApi.get).toHaveBeenLastCalledWith(
      "/issues/issue-1/documents/plan/annotations?status=all&includeComments=true",
      { signal: controller.signal },
    );

    await documentAnnotationsApi.listForTarget(
      { kind: "routine", routineId: "routine-1", documentKey: "description" },
      { status: "open", includeComments: false },
      { signal: controller.signal },
    );
    expect(mockApi.get).toHaveBeenLastCalledWith(
      "/routines/routine-1/description/annotations?status=open",
      { signal: controller.signal },
    );

    await documentAnnotationsApi.get("issue-1", "plan", "thread-1", { signal: controller.signal });
    expect(mockApi.get).toHaveBeenLastCalledWith(
      "/issues/issue-1/documents/plan/annotations/thread-1",
      { signal: controller.signal },
    );

    await documentAnnotationsApi.getForTarget(
      { kind: "routine", routineId: "routine-1", documentKey: "description" },
      "thread-2",
      { signal: controller.signal },
    );
    expect(mockApi.get).toHaveBeenLastCalledWith(
      "/routines/routine-1/description/annotations/thread-2",
      { signal: controller.signal },
    );
  });

  it("omits RequestOptions when none are passed", async () => {
    await documentAnnotationsApi.list("issue-1", "plan", { status: "all", includeComments: true });
    expect(mockApi.get).toHaveBeenLastCalledWith(
      "/issues/issue-1/documents/plan/annotations?status=all&includeComments=true",
    );

    await documentAnnotationsApi.get("issue-1", "plan", "thread-1");
    expect(mockApi.get).toHaveBeenLastCalledWith(
      "/issues/issue-1/documents/plan/annotations/thread-1",
    );
  });
});
