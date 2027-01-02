# Observability

This document covers how an operator turns on the two opt-in observability
paths — OpenTelemetry traces and vendor-neutral external error-reporting hooks. See the
[Telemetry Data Contract](../packages/shared/src/telemetry/README.md) for the
separate first-party event system, and `rules/data-paths.mdc` for how the paths
differ.

It does not list span names or attributes. Those are defined next to the code
that opens each span; search for the span name, or for `getTracer(` and
`startActiveSpan(` under `server/src` and `packages`. Add a new span in code
without adding it here.

Paperclip ships with **opt-in** OpenTelemetry auto-instrumentation for the
server process. When activated it produces **traces only** — no metrics and no
logs are exported by this integration.

`@opentelemetry/api` is a normal dependency of `@paperclipai/server`. Every
install includes it. It stays a no-op interface until an SDK registers a
provider, so it exports no telemetry by itself.

The SDK, the auto-instrumentation bundle, and the resources and
semantic-conventions helpers are *optional peer dependencies*: they are not in
the default lockfile, and the server loads them dynamically only when an
operator turns the feature on. The three exporters below are mutually
alternative peer dependencies — install exactly **one**, matching
`OTEL_EXPORTER_OTLP_PROTOCOL`.

When `OTEL_EXPORTER_OTLP_ENDPOINT` is unset, none of the `@opentelemetry/*` SDK
packages are imported and there is no SDK or exporter overhead. Local request
timings still use the performance clock.

`server/package.json` declares each optional package at the exact version the
server tests against; install that exact version. Our Dependabot cannot bump
these versions: its npm parser reads only `dependencies`, `devDependencies`,
and `optionalDependencies`, never `peerDependencies`. A peer version here is a
compatibility claim, not an installed version, so raising it is a human
decision. `@opentelemetry/api` is the one OpenTelemetry package Paperclip
maintains as a dependency; once you install the packages below, they become
normal dependencies of **your own** project, and your own Dependabot updates
them.

An initialized SDK does not confirm ingestion. Verify a fresh trace from the
deployed revision at the configured destination. A rejected export can leave
the application healthy. For Honeycomb, configure the ingest key in the
`x-honeycomb-team` entry of `OTEL_EXPORTER_OTLP_HEADERS`; see
[Honeycomb authentication](https://docs.honeycomb.io/api/query-annotations/authorization).
Keep credential values out of logs and diagnostic reports.

## Enabling tracing

### 1. Install the OTel peer dependencies

Install the SDK, the auto-instrumentations bundle, the resources/semconv
helpers, and **one** exporter matching your chosen OTLP protocol, at the exact
versions below.

Common to every protocol:

```bash
pnpm add \
  @opentelemetry/sdk-node@0.221.0 \
  @opentelemetry/auto-instrumentations-node@0.79.0 \
  @opentelemetry/resources@2.10.0 \
  @opentelemetry/semantic-conventions@1.43.0
```

Then add the exporter for the protocol you intend to use:

| `OTEL_EXPORTER_OTLP_PROTOCOL` | Exporter package                           | Version   |
| ------------------------------ | ------------------------------------------- | --------- |
| `grpc` (default if unset)      | `@opentelemetry/exporter-trace-otlp-grpc`   | `0.221.0` |
| `http/protobuf`                | `@opentelemetry/exporter-trace-otlp-proto`  | `0.221.0` |
| `http/json`                    | `@opentelemetry/exporter-trace-otlp-http`   | `0.221.0` |

For example, for the default gRPC path:

```bash
pnpm add @opentelemetry/exporter-trace-otlp-grpc@0.221.0
```

### 2. Set the environment

Minimal setup:

```bash
# Required — turns the feature on. Point at your collector.
# For grpc this is the gRPC target (typically port 4317). For the HTTP
# protocols give the collector's BASE URL (typically port 4318) — the
# exporter appends /v1/traces itself.
export OTEL_EXPORTER_OTLP_ENDPOINT="http://otel-collector:4317"

# Optional — protocol. Defaults to grpc when unset.
# Valid values: grpc | http/protobuf | http/json
export OTEL_EXPORTER_OTLP_PROTOCOL="grpc"

# Optional — service identity attached to every span.
export OTEL_SERVICE_NAME="paperclip"
export OTEL_SERVICE_VERSION="2026.5.0"
```

When `PAPERCLIP_TRACING_INSTANCE_HOST=true`, server and browser traces include
`paperclip.instance.host` from the hostname in the configured `PAPERCLIP_PUBLIC_URL`.
Server spans read the current URL at span start. Browser sessions receive the
hostname with their tracing configuration. Paths, query strings, ports, and
credentials are excluded. The setting is off by default.

### `service.version` resolution order

The `service.version` span attribute reports the commit the running server was
built from. The server resolves it in this order and uses the first source that
returns a value:

1. **The build stamp.** The server `build` script writes the commit SHA into
   `dist/build-info.json`. The stamp wins so the reported version tracks the
   true built commit and cannot go stale across rebuilds. The build script
   reads the commit from `git rev-parse --short HEAD` first. A Docker image
   build excludes `.git`, so the build script reads the `PAPERCLIP_BUILD_COMMIT`
   environment variable instead. Pass the built commit in that variable so the
   image stamp records the true commit.
2. **A runtime `git rev-parse --short HEAD`.** This covers `tsx src/index.ts`
   dev mode, where the server runs from the source checkout and writes no
   stamp. A failure here is not fatal.
3. **The `OTEL_SERVICE_VERSION` environment variable.** This is the fallback
   for a build with no stamp and no reachable git — for example a tarball
   build. `OTEL_SERVICE_VERSION` is a Paperclip-specific variable, not an
   OpenTelemetry SDK variable, so Paperclip controls this precedence.
4. **`"unknown"`** when no source returns a value.

The server logs the resolved `service.version` once at startup, so an operator
can confirm the value.

If `OTEL_EXPORTER_OTLP_PROTOCOL` is set to an unrecognized value, Paperclip
logs a single warning and falls back to gRPC.

Before it imports any OTel package, the server checks the four common
packages and the selected exporter against the exact versions
`server/package.json` declares. If `OTEL_EXPORTER_OTLP_ENDPOINT` is set and a
package is missing or installed at a different version, the server logs one
diagnostic line on boot and continues without tracing — your server stays up.

## Scope

The OpenTelemetry export carries **traces only**. Metrics and log exporters
are out of scope. The SDK receives explicit empty metric-reader and log-processor
lists so its default OTLP exporters cannot emit unrequested metrics or logs. Auto-instrumentations
for `fs`, `dns`, and `net` are disabled by default because they are too chatty
for this workload; everything else from
`@opentelemetry/auto-instrumentations-node` is on (HTTP, Express, PG, etc.).

### Agent MCP tool calls

Filter `mcp.agent.call` spans by `paperclip.mcp.tool`. The
`paperclip.mcp.agent_hash` field correlates authenticated calls under both
normal ingress sampling and standalone sampling. When a Grok or Dot tool
authorizes an assignment, `paperclip.task.run.run_id` can link it to Runner
with the same truncated SHA-256. For example, a Grok wake that loads an
inline offer and its combined reply share the run hash. A verification wake
or a call denied before assignment authorization carries no run hash.

For a recognized Grok or Dot tool, `paperclip.mcp.request_to_call_ms`
measures time from the agent MCP POST route to the start of the tool span.
It includes the enablement check, authentication, protocol handling and tool
lookup. It excludes earlier middleware, gateway and network time, and the
tool itself. Subtract this duration from the tool start time to estimate
when the request entered the route, even if the HTTP parent was unsampled.

The `paperclip.mcp.outcome` value for Dot is `completed`, `pending`,
`rejected`, `unknown`, or `failed`. The last three also set span
status to error. Pending operation receipts and requests for updated feedback
remain pending. These attributes contain no raw IDs, tool inputs, results, or
error messages. Standalone spans use the configured root sampler.

### External agent startup

For a fresh Dot, Grok Bot or Claude Duet assignment, `runner.turn.submit`
measures the time between Runner's `session.started` and its first assignment
offer. The span and its existing run event can include these server durations
in milliseconds. In traces, prefix the field names with `paperclip.native.span.`.

| Field | Server interval |
| --- | --- |
| `sessionAdmissionMs` | Publish the session and check Stop and admission |
| `initialSnapshotMs` | End of admission to the start of the first checkpoint write, including the authenticated snapshot and any remote state read |
| `initialCheckpointMs` | Checkpoint entry through the return of its persistence call, including any pending flush |
| `checkpointToInputsMs` | Checkpoint return to input preparation, including the fresh history handoff |
| `firstTurnInputsMs` | First input read through the last of attachment preparation and queued input sealing |
| `sessionAppendMs`, `dispatchAppendMs` | Server time to append each event, including validation and persistence |

Compare the first five intervals with the span duration. The remainder includes
command transport and scheduling at both ends. The two append timings can
overlap other work or follow the offer. Keep them separate. Each duration uses
one machine's clock. A missing field means the boundary was unavailable.

## Other diagnostic switches

- **OpenCode company traces.** When output capture is enabled, the Runner
  masks values of serialized token fields before exporting tool output and
  assistant responses. For GitHub diagnostics, report whether the operation
  connected or failed and include its exit status.
- **OpenCode performance diagnostics.** Set
  `PAPERCLIP_OPENCODE_PERFORMANCE_DIAGNOSTICS=1` as an agent or environment
  variable. It defaults off, and setting the OTLP endpoint alone does not turn it
  on. The Runner then records closed OpenCode phase timings through a local,
  authenticated sink. No operator OTLP endpoint or ingestion credential is
  passed to OpenCode.
- **Browser page-load tracing** on hosted instances needs
  `PAPERCLIP_BROWSER_TRACES_ENDPOINT`. See
  [browser performance tracing](browser-performance-tracing.md).
- **Browser product analytics** (PostHog) on Paperclip Cloud needs
  `PAPERCLIP_POSTHOG_PROJECT_TOKEN` and `PAPERCLIP_POSTHOG_BROWSER_ENABLED=1`.
  See [Cloud browser product analytics](cloud-browser-analytics.md).
- **Slow native workspace finalization.** While a controller holds the advisory
  lock, the server logs the company ID, run ID, elapsed milliseconds and current
  phase every 60 seconds. Set `PAPERCLIP_NATIVE_WORKSPACE_FINALIZATION_WARN_INTERVAL_MS`
  to a positive integer in milliseconds to change the interval. Warnings leave
  the holder running. The run trace separates export, checkpoint manifest
  writing and copyback within workspace restore.
- **Slow native tool calls.** A native tool call that takes at least
  `PAPERCLIP_SLOW_TOOL_MS` (default `1000`; `0` turns it off) writes a
  `slow native tool call` server warning. It never includes tool arguments,
  results, or errors. Board users can read per-operation tool timing at
  `GET /api/companies/{companyId}/telemetry/tool-timings`, or run
  `node scripts/tool-timing-report.mjs --company <id>`.

## External Error Reporting Hooks

Core Paperclip does not bundle or initialize a vendor error-reporting SDK
(such as Sentry). Instead, it exposes two vendor-neutral hooks so an operator,
hosting wrapper, or observability plugin can attach its own reporter without
modifying Core:

### Server hook (`Symbol.for("paperclip.serverErrorReporter")`)

Register a `ServerErrorReporter` object (see `server/src/error-reporter.ts`)
on `globalThis[Symbol.for("paperclip.serverErrorReporter")]` — typically from a
Node `--import` preload module so startup and import-time failures are captured
before the server entry point loads:

- `ready?: Promise<void>` — awaited before the first HTTP request can fail.
- `captureException(error, reference?)` — receives uncaught Express 5xx errors
  (with `SecretSensitiveRequestError` sanitization for secret-bearing routes),
  startup failures (except supervised-transient refusals), and unsettled
  adapter stop timeouts. The optional `reference` can carry a run reference
  (`runId`, `companyId`, `agentId`) and bounded, redacted `tags` and
  `contexts` that the error's owning module selects. For example, an OAuth
  dynamic client registration failure carries `oauth_operation`,
  `oauth_provider_status`, `oauth_provider_error`, `oauth_provider_response`,
  `oauth_provider_content_type`, and `oauth_connector` tags plus an
  `oauth_provider_failure` context.
- `captureRunFailure?(event)` — receives redacted terminal heartbeat run
  failures when `PAPERCLIP_RUN_FAILURE_REPORTING` (or legacy
  `PAPERCLIP_SENTRY_RUN_FAILURES`) is set to `unexpected` or `all` (default
  `off`).
- `captureTaskInterruptionFailure?(event)` — receives deduplicated system task
  interruption failures when run-failure reporting is enabled.
- `setRunLinkResolver?(resolver)` — supplied with a DB-backed resolver once the
  database connects so the external reporter can enrich run-scoped events with
  company/task links and creation provenance, and cleared on database shutdown.
- `flush?(timeoutMs?)` — awaited on graceful shutdown and fatal startup exits.

When no external reporter is registered, every helper in
`server/src/error-reporter.ts` is a safe no-op.

### Browser hook (`paperclip:browser-error`)

Explicit React error-boundary crashes (`AppErrorBoundary`,
`RouteErrorBoundary`, `DeferredOverlay`), invalid execution policy notices,
and non-transient query errors dispatch a cancelable `CustomEvent` named
`paperclip:browser-error` on `window` (see `ui/src/lib/browser-error-reporter.ts`)
with `{ error, context }` containing bounded, redacted tags, contexts, and
fingerprints.

An installed observability plugin can listen for `paperclip:browser-error`
alongside `window` `error` and `unhandledrejection` events. When the browser
sends events to an external ingest origin, declare that origin via
`PAPERCLIP_UI_CSP_CONNECT_ORIGINS` (see `doc/DEPLOYMENT-MODES.md`).

### Task execution attempts

With OTLP enabled, schema 4 groups attempts under `Process task run`.
Core exports the root after the terminal write, using the saved creation and
finish times. A queued cancellation can have no children. A pending retry
leaves the root open. The first terminal transition sets the root outcome.
A later status repair does not export a second root. Look for attempts
before the root arrives. Workers must
use the same sampler configuration. Sampling can omit the entire run.

Filter by service and `paperclip.task.run.run_id` as before. Group by trace
and the nearest `task.execution_attempt` ancestor. Use `native.session.execute`
for actual runtime work. For historical session duration, read
`paperclip.task.run.wall_ms` on the zero-duration `Session history start`
marker. Add that duration to the marker timestamp to recover the close time.
History can begin before its attempt. Older traces use linked
`task.provider_session` spans. Keep those queries for older data.
For `execution.dispatch_admission`, filter `paperclip.task.run.dispatch_boundary`
by `callback` for dispatch entry or `wrapper` for admission return. The
callback measurement may be absent. Do not add the two durations.

Each `task.execution_attempt` span has three
independent attributes. They default to `unknown`, including on early failures.

* `paperclip.task.run.input_class` is `first` for the earliest recorded task run
  and `follow_up` for later admissions. The lookup uses the company and task
  across trace windows, including failed runs. A direct retry uses its source.
  Missing or tied history, coalesced wakes, deeper retry chains, continuations
  and wakes without a user or agent origin stay unknown. The lookup runs in
  parallel and is best effort. It assumes the database retains task history.
* `paperclip.task.run.attempt_class` separates `original`, `retry` and
  `recovery`. Group by this attribute before comparing input latency.
* `paperclip.task.run.worktree_state` is `created`, `reused`, `recovery` or
  `none` after a task provider confirms the effective workspace and the Runner
  starts. Different confirmed answers yield `conflict`. Missing provider
  support or a launch without a confirmed submission stays unknown.

Only these bounded values reach the attempt. No task, workspace, branch,
actor, or path is included. The fields have no effect on admission or scoring.
