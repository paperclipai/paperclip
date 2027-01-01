import { expect, it } from "vitest";
import { attemptClass, classifyInput } from "./run-history.js";

const origin = { actor: "user", coalesced: 0, retry: null, continuation: 0 };
const first = { id: "a", stamp: "1" };
const later = { id: "b", stamp: "2" };

it("uses task history even when the first admission is outside the trace window", () => {
  expect(classifyInput("a", origin, [first])).toBe("first");
  expect(classifyInput("a", origin, [first, later])).toBe("first");
  expect(classifyInput("b", origin, [first, later])).toBe("follow_up");
  expect(classifyInput("c", origin, [first, later])).toBe("follow_up");
});

it("leaves missing, tied, coalesced and automated origins unknown", () => {
  expect(classifyInput("a", undefined, [])).toBe("unknown");
  expect(classifyInput("a", origin, [first, {...later, stamp: first.stamp}])).toBe("unknown");
  for (const change of [{ coalesced: 1 }, { actor: "system" }, { retry: "other" }, { continuation: 1 }])
    expect(classifyInput("a", {...origin, ...change}, [first])).toBe("unknown");
});

it("separates recovery and retries from the input they execute", () => {
  const run = { id: "a", companyId: "company", issueId: "issue", retryOfRunId: null,
    continuationAttempt: 0, scheduledRetryAttempt: 0, processLossRetryCount: 0 };
  expect(attemptClass(run, false)).toBe("original");
  expect(attemptClass({...run, retryOfRunId: "prior"}, false)).toBe("retry");
  expect(attemptClass({...run, retryOfRunId: "prior"}, true)).toBe("recovery");
});
