import { afterEach, expect, it, vi } from "vitest";
import { retryChatControlAdmission } from "./chat-control-admission-retry.js";
import { NativeChatReviewPresentationContentionError } from "./native-runtime/native-chat-review-presentation.js";

afterEach(() => vi.useRealTimers());

it("retries a rolled-back lock conflict and returns the fresh admission result", async () => {
  vi.useFakeTimers();
  const attempt = vi.fn()
    .mockRejectedValueOnce(new Error("query failed", { cause: { code: "55P03" } }))
    .mockResolvedValueOnce(null);
  const result = retryChatControlAdmission(attempt);
  await vi.advanceTimersByTimeAsync(100);
  await expect(result).resolves.toBeNull();
  expect(attempt).toHaveBeenCalledTimes(2);
});

it("does not retry unrelated database failures", async () => {
  const error = new Error("constraint violation", { cause: { code: "23505" } });
  const attempt = vi.fn().mockRejectedValue(error);
  await expect(retryChatControlAdmission(attempt)).rejects.toBe(error);
  expect(attempt).toHaveBeenCalledTimes(1);
});

it("stops persistent contention after fifty delays", async () => {
  vi.useFakeTimers();
  const error = new Error("query failed", { cause: { code: "55P03" } });
  const attempt = vi.fn().mockRejectedValue(error);
  const rejected = expect(retryChatControlAdmission(attempt)).rejects.toBe(error);
  await vi.advanceTimersByTimeAsync(5_000);
  await rejected;
  expect(attempt).toHaveBeenCalledTimes(51);
  expect(vi.getTimerCount()).toBe(0);
});

it("bounds typed chat-presentation contention with the same fifty delays", async () => {
  vi.useFakeTimers();
  const error = new NativeChatReviewPresentationContentionError();
  const attempt = vi.fn().mockRejectedValue(error);
  const rejected = expect(retryChatControlAdmission(attempt)).rejects.toBe(error);
  await vi.advanceTimersByTimeAsync(5_000);
  await rejected;
  expect(attempt).toHaveBeenCalledTimes(51);
  expect(vi.getTimerCount()).toBe(0);
});

it("retries a rolled-back deadlock victim and returns the fresh admission result", async () => {
  vi.useFakeTimers();
  const attempt = vi.fn()
    .mockRejectedValueOnce(Object.assign(new Error("deadlock detected"), { code: "40P01" }))
    .mockResolvedValueOnce(null);
  const result = retryChatControlAdmission(attempt);
  await vi.advanceTimersByTimeAsync(100);
  await expect(result).resolves.toBeNull();
  expect(attempt).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it("retries a deadlock victim wrapped in a cause chain and returns the later result", async () => {
  vi.useFakeTimers();
  const error = new Error("admission failed", {
    cause: new Error("query failed", { cause: { code: "40P01" } }),
  });
  const attempt = vi.fn()
    .mockRejectedValueOnce(error)
    .mockResolvedValueOnce("admitted");
  const result = retryChatControlAdmission(attempt);
  await vi.advanceTimersByTimeAsync(100);
  await expect(result).resolves.toBe("admitted");
  expect(attempt).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it("stops persistent deadlock contention after fifty delays", async () => {
  vi.useFakeTimers();
  const error = new Error("query failed", { cause: { code: "40P01" } });
  const attempt = vi.fn().mockRejectedValue(error);
  const rejected = expect(retryChatControlAdmission(attempt)).rejects.toBe(error);
  await vi.advanceTimersByTimeAsync(5_000);
  await rejected;
  expect(attempt).toHaveBeenCalledTimes(51);
  expect(vi.getTimerCount()).toBe(0);
});
