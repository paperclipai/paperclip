# OpenClaw Gateway Adapter

This document describes how `@paperclipai/adapter-openclaw-gateway` invokes OpenClaw over the Gateway protocol.

## Transport

This adapter always uses WebSocket gateway transport.

- URL must be `ws://` or `wss://`
- Connect flow follows gateway protocol:
1. receive `connect.challenge`
2. send `req connect` (protocol/client/auth/device payload)
3. send `req agent`
4. wait for completion via `req agent.wait`
5. stream `event agent` frames into Paperclip logs/transcript parsing

## Auth Modes

Gateway credentials can be provided in any of these ways:

- `authToken` / `token` in adapter config
- `headers.x-openclaw-token`
- `headers.x-openclaw-auth` (legacy)
- `password` (shared password mode)

When a token is present and `authorization` header is missing, the adapter derives `Authorization: Bearer <token>`.

## Device Auth

By default the adapter sends a signed `device` payload in `connect` params.

- set `disableDeviceAuth=true` to omit device signing
- set `devicePrivateKeyPem` to pin a stable signing key
- without `devicePrivateKeyPem`, the adapter generates an ephemeral Ed25519 keypair per run
- when `autoPairOnFirstConnect` is enabled (default), the adapter handles one initial `pairing required` by calling `device.pair.list` + `device.pair.approve` over shared auth, then retries once.

## Session Strategy

The adapter supports the same session routing model as HTTP OpenClaw mode:

- `sessionKeyStrategy=issue|fixed|run`
- `sessionKey` is used when strategy is `fixed`

Resolved session key is sent as `agent.sessionKey`.

## Payload Mapping

The agent request is built as:

- required fields:
  - `message` (wake text plus optional `payloadTemplate.message`/`payloadTemplate.text` prefix)
  - `idempotencyKey` (Paperclip `runId`)
  - `sessionKey` (resolved strategy)
- optional additions:
  - all `payloadTemplate` fields merged in
  - `agentId` from config if set and not already in template

## Timeouts

- `timeoutSec` controls adapter-level request budget
- `waitTimeoutMs` controls `agent.wait.timeoutMs`

If `agent.wait` returns `timeout`, adapter returns `openclaw_gateway_wait_timeout`.

## Log Format

Structured gateway event logs use:

- `[openclaw-gateway] ...` for lifecycle/system logs
- `[openclaw-gateway:event] run=<id> stream=<stream> data=<json>` for `event agent` frames

UI/CLI parsers consume these lines to render transcript updates.

## Opt-in Vertex API metering

Set `vertexBilling` in the adapter config to use run-owned OpenClaw message
receipts for paid Vertex requests. Existing agents without this field keep the
legacy behavior. Metered mode requires `sessionKeyStrategy: "run"`, a protocol-v4
gateway with message subscriptions, and the host usage-checkpoint sink.

Set the effective agent's `utilityModel` to an empty string. Disable
`gateway.controlUi.sessionObserver` and `session.notifyOnCreate` in OpenClaw.
Activity recaps, observers and Home notifications can start independent
completions after a run stops. Metered mode checks these settings with
`config.get` before dispatch.
It also requires matching `configRevisionHash` and `appliedConfigHash`, so a
saved but unapplied configuration cannot authorize paid work. Add
`sessions_spawn` and `sessions_send` to the gateway's `tools.deny` list. Internal
child/peer runs do not have this run's accounting source. Delegate through the
control plane to separately metered agents instead.
It does not change gateway settings. Other independent gateway jobs must have
their own accounting and controls.

Example operator rate card (USD per million tokens):

```json
{
  "sessionKeyStrategy": "run",
  "vertexBilling": {
    "model": "gemini-3.8-flash",
    "location": "eu",
    "rateCards": [
      {
        "version": "vertex-non-global-standard-2026-12",
        "validFrom": "2026-12-01T00:00:00Z",
        "validUntil": "2027-01-01T00:00:00Z",
        "inputUsdPerMillion": "0.825",
        "cachedInputUsdPerMillion": "0.0825",
        "outputUsdPerMillion": "4.125",
        "evidence": "https://cloud.google.com/model-garden/pricing; non-global standard Gemini 3.8 Flash"
      }
    ]
  }
}
```

Supply the next reviewed card before expiry. Cards have non-overlapping UTC
windows. Each message selects its rates by timestamp, including runs across a
price change. Unknown or expired rates fail before paid work. The operator must
match region, model, input type and service tier to the configured gateway.
The example covers standard text/code requests; it does not estimate separate
grounding, cache storage, media, priority, batch or other service charges.

The adapter subscribes before dispatch and reads only run-owned assistant
message metadata. Input excludes cache reads. Output already includes reasoning
tokens. Duplicate message IDs do not add spend. Live and final receipts use
`provider=biller=google-vertex`, `billingType=api`, exact decimal USD, and operator
rate provenance with `costStatus=estimated`. These values feed the existing
ledger and budget evaluator; they are list-price estimates, not Google invoices.
Gateway catalog costs are not trusted as invoices or assumed to be nonzero.
Content, credentials and session-row snapshots do not enter usage receipts.

Host cancellation, timeout or receipt failure sends `chat.abort` for this exact
run. The adapter waits for `agent.wait` to return a terminal response with
`endedAt`. An abort acknowledgement or a client wait timeout is not stop proof.
Unconfirmed stops remain explicit errors and do not call `onProviderStopped`.
Missing usage remains incomplete. Work is never replayed after dispatch.
An in-flight request can already have incurred cost before a receipt reaches
the asynchronous budget evaluator. This is not a provider-side spending cap.

Optional real-runtime check, with OpenClaw 2026.12.4 installed separately:

```sh
OPENCLAW_SMOKE_PACKAGE=/path/to/node_modules/openclaw pnpm exec vitest run \
  --config packages/adapters/openclaw-gateway/vitest.config.ts \
  packages/adapters/openclaw-gateway/src/server/metered-runtime.test.ts
```

This check connects to a local simulated Vertex server. It sends no cloud
requests and needs no Google credentials. It verifies live pricing and a host
budget signal while a real OpenClaw tool call is active.

## No-remote-git contract

Like every Paperclip adapter, this one must treat the local execution-workspace
cwd as the only persistence boundary across runs — no `git push` from runtime
code, no assuming a `git remote` exists. The gateway transport here doesn't
touch the workspace directly, but if you extend the adapter to ship code to
the OpenClaw side, use the round-trip helpers in `@paperclipai/adapter-utils`
(`prepareWorkspaceForSshExecution` → `restoreWorkspaceFromSshExecution`)
rather than reaching for a git remote. See
[`packages/adapters/AUTHORING.md`](../AUTHORING.md#no-remote-git-contract-cross-run-persistence)
for the full contract and the pinning test at
[`packages/adapter-utils/src/ssh-fixture.test.ts`](../../adapter-utils/src/ssh-fixture.test.ts).
