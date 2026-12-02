import { Transform } from "node:stream";

/**
 * Counts the model traffic that passes through Runner's provider proxy for one
 * `opencode serve` launch. When OpenCode dies by signal, the counts say whether
 * the provider sent an unusually large response, OpenCode sent a loop of
 * requests, or neither (so the memory grew inside OpenCode). Only byte counts,
 * request counts and durations are kept, never request or response content.
 */
export interface OpenCodeProviderTrafficEvidence {
  /** Model requests OpenCode started through the proxy since launch. */
  providerRequests: number;
  /** Responses that the proxy forwarded completely. */
  providerResponsesCompleted: number;
  /**
   * Responses that ended before they were forwarded completely, for example
   * because OpenCode died and closed its connection while it read them.
   */
  providerResponsesInterrupted: number;
  /** Request body bytes sent to the provider since launch. */
  providerRequestBytes: number;
  /** Response bytes received from the provider since launch, including in-flight responses. */
  providerResponseBytes: number;
  /** Responses still streaming when the evidence was read. */
  providerInflightResponses: number;
  /** Bytes received so far by the largest in-flight response, and the age of the oldest one. */
  providerInflightResponseBytes?: number;
  providerInflightMs?: number;
  /** The largest interrupted response: the bytes it received and how long it streamed. */
  providerInterruptedResponseBytes?: number;
  providerInterruptedMs?: number;
}

export interface OpenCodeProviderRequestMeter {
  addResponseBytes(bytes: number): void;
  /** A pass-through stream that counts the upstream response bytes it forwards. */
  counter(): Transform;
  /** Ends the request. A response that did not complete keeps its size and duration. */
  end(completed: boolean): void;
}

export interface OpenCodeProviderTrafficMeter {
  startRequest(requestBytes: number): OpenCodeProviderRequestMeter;
  evidence(): OpenCodeProviderTrafficEvidence;
}

function safeAdd(total: number, value: number): number {
  const sum = total + (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
  return Number.isSafeInteger(sum) ? sum : Number.MAX_SAFE_INTEGER;
}

export function createOpenCodeProviderTrafficMeter(now: () => number = Date.now): OpenCodeProviderTrafficMeter {
  let requests = 0;
  let completed = 0;
  let interrupted = 0;
  let requestBytes = 0;
  let responseBytes = 0;
  let largestInterrupted: { bytes: number; durationMs: number } | null = null;
  const inflight = new Set<{ startedAt: number; bytes: number }>();
  return {
    startRequest(bytes) {
      requests += 1;
      requestBytes = safeAdd(requestBytes, bytes);
      const entry = { startedAt: now(), bytes: 0 };
      inflight.add(entry);
      let ended = false;
      const addResponseBytes = (chunkBytes: number) => {
        if (ended) return;
        entry.bytes = safeAdd(entry.bytes, chunkBytes);
        responseBytes = safeAdd(responseBytes, chunkBytes);
      };
      return {
        addResponseBytes,
        counter() {
          return new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              addResponseBytes(chunk.length);
              callback(null, chunk);
            },
          });
        },
        end(responseCompleted) {
          if (ended) return;
          ended = true;
          inflight.delete(entry);
          if (responseCompleted) {
            completed += 1;
            return;
          }
          interrupted += 1;
          if (!largestInterrupted || entry.bytes >= largestInterrupted.bytes) {
            largestInterrupted = { bytes: entry.bytes, durationMs: Math.max(0, Math.round(now() - entry.startedAt)) };
          }
        },
      };
    },
    evidence() {
      let largest = 0;
      let oldest: number | null = null;
      for (const entry of inflight) {
        largest = Math.max(largest, entry.bytes);
        oldest = oldest === null ? entry.startedAt : Math.min(oldest, entry.startedAt);
      }
      return {
        providerRequests: requests,
        providerResponsesCompleted: completed,
        providerResponsesInterrupted: interrupted,
        providerRequestBytes: requestBytes,
        providerResponseBytes: responseBytes,
        providerInflightResponses: inflight.size,
        ...(inflight.size > 0
          ? { providerInflightResponseBytes: largest, providerInflightMs: Math.max(0, Math.round(now() - (oldest ?? now()))) }
          : {}),
        ...(largestInterrupted
          ? { providerInterruptedResponseBytes: largestInterrupted.bytes, providerInterruptedMs: largestInterrupted.durationMs }
          : {}),
      };
    },
  };
}
