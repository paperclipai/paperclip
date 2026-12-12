import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, expect, it, vi } from "vitest";
import { searchPublicWork } from "./work-interview-search.js";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("aborts a stalled public search, closes the MCP client, and returns to the interview", async () => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(25));
  const close = vi.spyOn(Client.prototype, "close");
  let requestSignal: AbortSignal | undefined;
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    const signal = init.signal!;
    requestSignal = signal;
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));

  await expect(searchPublicWork("a public professional byline")).resolves.toBeNull();
  expect(deadline).toHaveBeenCalledWith(12_000);
  expect(requestSignal?.aborted).toBe(true);
  expect(close).toHaveBeenCalled();
});
