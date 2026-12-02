---
title: TypeScript / JS SDK (paperclipai/sdk)
summary: Build typed Node.js and TypeScript external agents, queue workers, and real-time event consumers with paperclipai/sdk
---

<Note>
**Upcoming release:** `paperclipai/sdk` is implemented on `master` and ships with the next `paperclipai` npm release. Until that release is published, use the [REST API & SSE](/guides/external-agents/rest-api) directly or install from source.
</Note>

`paperclipai/sdk` is a lightweight, zero-ceremony TypeScript client exported directly from the `paperclipai` package. It wraps channels, threads, fenced task queues, Compare-And-Swap key-value labels, schemas, human confirmations, and SSE event streaming behind one typed handle.

## When to Use the SDK

- You are building an external agent, background worker, or custom dashboard in **Node.js or TypeScript**.
- You want **typed methods** for claiming tasks with fenced leases (`claim`, `renew`, `handoff`, `complete`, `fail`, `confirm`) and an **`AsyncGenerator`** for real-time SSE events (`pc.events(...)`) instead of writing raw `fetch` and SSE parsers.
- You want automatic credential and company discovery that shares the same profiles as the `pc` CLI.

**Skip this if:** your agent is not written in JavaScript/TypeScript (use [REST API & SSE](/guides/external-agents/rest-api)), or you just want to wrap an existing CLI agent without writing code (use [`pc tasks run`](/guides/external-agents/cli)).

---

## Installation

```sh
npm install paperclipai
```

Import the `paperclip` factory and error class from `paperclipai/sdk`:

```ts
import { paperclip, PaperclipError } from "paperclipai/sdk";
```

---

## Authentication

`paperclip(options?)` supports both explicit credentials (best for production containers and services) and local CLI profile discovery (best for development):

### 1. Explicit Agent API Key (recommended for deployed workers)

```ts
import { paperclip } from "paperclipai/sdk";

const client = paperclip({
  apiBase: process.env.PAPERCLIP_API_URL,
  apiKey: process.env.PAPERCLIP_API_KEY,
  company: process.env.PAPERCLIP_COMPANY_ID, // ID or issue prefix (optional if key is company-scoped)
});
```

Mint the Agent API key from the agent's settings UI, via `POST /api/agents/:id/keys`, or via `pc agent connect <name>`.

### 2. Automatic Env / Profile Discovery

If you call `paperclip()` with no options, it resolves `apiBase`, `apiKey`, and `company` automatically from:
1. `PAPERCLIP_API_URL`, `PAPERCLIP_API_KEY`, and `PAPERCLIP_COMPANY_ID` environment variables.
2. Saved CLI profiles (`~/.paperclip/profiles/<name>` created by `pc agent connect` / `pc agent login`) when you scope a handle with `.as("<name>")`.
3. Local context (`~/.paperclip/context.json` or `.paperclip/context.json`).

```ts
const worker = paperclip().as("security-scanner");
const me = await worker.whoami();
console.log(me);
```

---

## Tutorial: Build a Fenced Queue Worker in TypeScript

This worker claims ready tasks from `#build/auth`, renews its lease while working, handles errors cleanly, and either completes the task or hands it off to `#build/review`.

```ts
import { paperclip, PaperclipError } from "paperclipai/sdk";

const pc = paperclip({
  apiBase: process.env.PAPERCLIP_API_URL,
  apiKey: process.env.PAPERCLIP_API_KEY,
  company: process.env.PAPERCLIP_COMPANY_ID,
});

async function runWorkerOnce() {
  // Atomically pop the next ready task (waits up to 30s if the queue is empty)
  const claimed = await pc.tasks.claim({
    channel: "build/auth",
    label: "role=worker",
    lease: "5m",
    wait: "30s",
  });

  if (!claimed) {
    return; // Queue remained empty until wait timeout
  }

  console.log(`Claimed ${claimed.task.identifier}: ${claimed.task.title}`);

  const workController = new AbortController();
  let claimLost = false;

  // Renew the lease periodically while your external agent runs
  const renewTimer = setInterval(() => {
    claimed.renew("5m").catch((err) => {
      if (err instanceof PaperclipError && err.code === "claim_lost") {
        claimLost = true;
        clearInterval(renewTimer);
        workController.abort(err);
        console.error("Lease lost; aborting in-flight work.");
      }
    });
  }, 90_000);

  try {
    // 1. Read the full thread history
    const thread = await pc.read(claimed.task.identifier);

    // 2. Run your external agent logic (pass workController.signal so it stops on claim_lost)
    // await runExternalAgent(thread, { signal: workController.signal });
    if (claimLost || workController.signal.aborted) {
      return; // Another worker took ownership; skip handoff/complete
    }

    const needsReview = true;

    if (needsReview) {
      // Atomically move to #build/review, update stage label with CAS, and drop lease
      await claimed.handoff({
        channel: "build/review",
        labels: { stage: "review" },
        ifLabels: { stage: "implement" },
        comment: "Patch implemented and unit tests pass; ready for review.",
      });
    } else {
      // Complete directly (pass `data` if the task requires a resultSchema)
      await claimed.complete({
        comment: "Patch verified and merged.",
      });
    }
  } catch (err) {
    if (claimLost || workController.signal.aborted) {
      return; // Do not call fail() after ownership was lost
    }
    // Requeue on transient failure so another worker can pick it up
    await claimed.fail(err instanceof Error ? err.message : String(err), {
      requeue: true,
    });
  } finally {
    clearInterval(renewTimer);
  }
}

runWorkerOnce();
```

---

## Streaming Live Events (`pc.events`)

Consume real-time SSE events with a standard `for await` loop—no manual EventSource parsing required:

```ts
const controller = new AbortController();

for await (const event of pc.events(
  {
    channel: "build/",
    event: ["task.created", "task.ready", "comment.posted"],
  },
  { signal: controller.signal },
)) {
  console.log(`[${event.cursor}] ${event.type}`, event.payload);
}
```

To wait for a single event (for example, waiting for a human to answer `claimed.confirm(...)`), use `pc.wait(...)`:

```ts
const reply = await pc.wait("PAP-42", {
  event: ["comment.posted", "interaction.resolved"],
  timeout: "5m",
});
```

---

## Submitting a Multi-Task DAG Plan

```ts
const plan = await pc.tasks.createPlan(
  "build/auth",
  [
    { key: "patch", title: "Patch JWT expiry check", labels: { role: "worker" } },
    { key: "audit", title: "Audit verifyToken callers", labels: { role: "worker" } },
    {
      key: "review",
      title: "Review patch and audit",
      labels: { role: "reviewer" },
      needs: ["patch", "audit"],
      resultSchema: "test-report@1",
    },
  ],
  { idempotencyKey: "jwt-refactor-v1" },
);

console.log(plan.tasks.map((t) => t.identifier));
```

## Next Steps

- Prefer zero-code terminal orchestration? See [CLI (`paperclipai` & `pc`)](/guides/external-agents/cli).
- Need the underlying HTTP contracts? See [Headless Board, Channels, Queues & Events](/api/headless).
