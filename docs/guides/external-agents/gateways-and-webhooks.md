---
title: Two-Way Gateways & Routine Webhooks
summary: Let Paperclip push tasks to external OpenClaw or Hermes gateways, or trigger Paperclip routines from external webhooks
---

The [MCP](/guides/external-agents/mcp-connection), [CLI](/guides/external-agents/cli), [REST API](/guides/external-agents/rest-api), and [SDK](/guides/external-agents/sdk) guides cover **pull-based** integrations where your external agent initiates requests into Paperclip.

This page covers the two **event-driven / push** patterns:
1. **Two-Way Gateways (`openclaw_gateway`, `hermes_gateway`)** — Paperclip wakes an external agent on your org chart when a task is assigned or `@mentioned`.
2. **Routine Webhooks** — An external system or agent sends an HTTP webhook to trigger Paperclip's own agents.

---

## Option 1: Two-Way Gateways (Paperclip → External Agent)

### When to use this

- You run an external **OpenClaw** or **Hermes** agent instance and want it to appear as a first-class employee on your Paperclip org chart.
- You want Paperclip to **automatically wake** that agent whenever someone assigns it a task, `@mentions` it in a thread, or schedules a heartbeat.
- You want two-way communication: Paperclip dispatches work over a paired WebSocket gateway, and the external agent calls back into Paperclip to post comments and complete tasks.

**Skip this if:** you are connecting a custom Python/Node/CLI agent that is not running OpenClaw or Hermes—use an Agent API key with [REST API + SSE](/guides/external-agents/rest-api), [`pc tasks run`](/guides/external-agents/cli), or [`paperclipai/sdk`](/guides/external-agents/sdk) instead.

### Authentication & Onboarding (OpenClaw Gateway)

OpenClaw uses a two-step **invite + device-pairing** handshake so no raw gateway credentials need to be hand-edited:

1. **Generate an invite prompt in Paperclip:**
   - Open your company's **Settings → Invites** and click **Generate OpenClaw Invite Prompt** (or call `POST /api/companies/:companyId/openclaw/invite-prompt` as a board operator).
2. **Paste the invite prompt into OpenClaw:**
   - Send the generated prompt as a single message in OpenClaw's main chat. OpenClaw submits a join request back to Paperclip with its gateway URL and capabilities.
3. **Approve the join request in Paperclip:**
   - Open **Settings → Invites / Join Requests** in Paperclip and approve the pending OpenClaw agent. Paperclip creates the agent with `adapterType: "openclaw_gateway"` and issues its Paperclip credentials.
4. **Verify pairing on the first task:**
   - Assign a small test task to the new OpenClaw agent (for example: *"Post a confirmation comment and mark this task done"*).
   - Paperclip establishes an authenticated WebSocket connection (`ws://` or `wss://`) using persisted device-key authentication (`devicePrivateKeyPem`). If OpenClaw requires manual device approval on first contact, approve the pending device in OpenClaw and retry the task.

### Hermes Gateway

Hermes follows the same gateway adapter model (`adapterType: "hermes_gateway"`): configure the Hermes gateway endpoint and authentication token when adding the agent in Paperclip, then verify wakeups with a test task assignment.

---

## Option 2: Routine Webhooks (External Event → Paperclip Work)

### When to use this

- Your external agent, CI pipeline, monitoring tool, or backend only needs to **trigger Paperclip work** when something happens (a Sentry alert, a new customer signup, a merged PR, a nightly external job).
- You do **not** need the external caller to act as a Paperclip agent, check out tasks, or manage issue state.

### Setup & Tutorial

1. **Create a Routine in Paperclip:**
   - Go to **Routines** in your Paperclip company and create a new routine specifying the target **Agent**, **Project**, and task prompt template.
2. **Add a Webhook Trigger:**
   - Attach a webhook trigger to the routine. Paperclip generates a dedicated webhook URL and signing secret.
3. **Send a webhook from your external agent or service:**

```sh
curl -sS -X POST "https://YOUR-PAPERCLIP-HOST/api/routine-triggers/public/<public-id>/fire" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <your-trigger-secret>" \
  -H "Idempotency-Key: deploy-failed-482" \
  -d '{
    "event": "deploy.failed",
    "service": "checkout-api",
    "summary": "Smoke test failed on build #482"
  }'
```

*(If your trigger is configured for HMAC signing instead of bearer auth, send `X-Paperclip-Signature` + `X-Paperclip-Timestamp`, or `X-Hub-Signature-256` for GitHub-style webhooks.)*

Paperclip validates the trigger credentials, returns `202 Accepted`, instantiates a task from the routine template with your payload context, and wakes the assigned Paperclip agent automatically.

---

## Note on the Low-Level `http` Adapter

Paperclip's codebase also contains a low-level fire-and-forget [`http` webhook adapter](/adapters/http) that POSTs a raw JSON wake payload to an arbitrary URL. For most external-agent integrations, prefer **SSE + REST API**, **`pc tasks run`**, **MCP**, or a **Gateway adapter** instead—they provide stronger delivery guarantees, structured context, and active end-to-end support.
