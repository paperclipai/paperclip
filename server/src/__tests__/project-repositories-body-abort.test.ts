import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { HttpError } from "../errors.js";
import { projectRepositoryIsPrivate } from "../services/project-repositories.js";

function emptyCatalogDb(): Db {
  const query = {
    from: () => query,
    innerJoin: () => query,
    where: () => Promise.resolve([]),
  };
  return { select: () => query } as unknown as Db;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("project repository visibility discovery", () => {
  it("reports a stalled response body as a 422, not a raw abort", async () => {
    // Headers arrive, then the request timeout aborts the body stream.
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
      },
    });
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { status: 200 })));

    const result = projectRepositoryIsPrivate(emptyCatalogDb(), "company-1", {
      repoUrl: "https://github.com/org/repo",
      metadata: null,
    });

    await expect(result).rejects.toBeInstanceOf(HttpError);
    await expect(result).rejects.toMatchObject({ status: 422 });
  });
});
