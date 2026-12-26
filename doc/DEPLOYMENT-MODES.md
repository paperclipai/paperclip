# Deployment Modes

Status: Canonical deployment and auth mode model  
Date: 2026-02-23

### Paperclip Cloud sign-in

Cloud-managed instances use Cloud for human sign-in. The instance `/auth`
route waits for deployment metadata before rendering; it never renders the
email/password form when health identifies a Cloud-managed instance. A missing
instance session returns through Cloud's `/v1/stacks/:slug/entry-redirect`.
Cloud renews the tenant session from the existing Cloud session, or sends the
user through its sign-in flow. The original tenant path, query, and fragment
travel as `returnTo` so the user returns to the same task.

Both the Cloud origin and stack slug come from the server's health metadata
(`PAPERCLIP_CLOUD_API_ORIGIN` and `PAPERCLIP_STACK_SLUG`). Do not infer the
environment from the browser hostname or hardcode staging/production domains.
Missing configuration shows an unavailable state. An automatic recovery attempt
is limited per browser tab until a session is verified, with a five-minute
expiry and an explicit retry link if recovery fails. Network/server failures
show an error rather than treating the user as signed out.

Self-hosted authenticated instances retain their instance sign-in form, and
`local_trusted` instances retain their normal access path.

The account create hook keeps `local:credential` on new email/password accounts
so a surviving Better Auth 1.7.2 process can still sign those users in during an
upgrade. This internal field is not client input. Better Auth 1.7.16 still owns
account lookup and the unique `(provider_id, account_id)` key. Existing NULL
issuer rows remain readable by the new version. Cloud workspace handoff creates
users and sessions without account rows. No social provider is configured here;
other providers retain their trusted internal issuer, or NULL when absent. This
bridge does not claim old-reader compatibility for those unconfigured providers.

Cloud stack Admins can change experimental settings on their dedicated instance.
This permission comes from the current trusted Cloud stack role and does not
grant other instance-admin powers. Members, Support users, and agents cannot
change experiments. Operator-hidden settings and Cloud-managed feature values
remain protected. Staging allows saved overrides for its editable experiments;
production retains its managed feature policy.

## 1. Purpose

Paperclip supports two runtime modes:

1. `local_trusted`
2. `authenticated`

`authenticated` supports two exposure policies:

1. `private`
2. `public`

This keeps one authenticated auth stack while still separating low-friction private-network defaults from internet-facing hardening requirements.

Paperclip now treats **bind** as a separate concern from auth:

- auth model: `local_trusted` vs `authenticated`, plus `private/public`
- reachability model: `server.bind = loopback | lan | tailnet | custom`

## 2. Canonical Model

| Runtime Mode | Exposure | Human auth | Primary use |
|---|---|---|---|
| `local_trusted` | n/a | No login required | Single-operator local machine workflow |
| `authenticated` | `private` | Login required | Private-network access (for example Tailscale/VPN/LAN) |
| `authenticated` | `public` | Login required | Internet-facing/cloud deployment |

## Reachability Model

| Bind | Meaning | Typical use |
|---|---|---|
| `loopback` | Listen on localhost only | default local usage, reverse-proxy deployments |
| `lan` | Listen on all interfaces (`0.0.0.0`) | LAN/VPN/private-network access |
| `tailnet` | Listen on a detected Tailscale IP | Tailscale-only access |
| `custom` | Listen on an explicit host/IP | advanced interface-specific setups |

## 3. Security Policy

### Baseline HTTP Security Headers

In every mode, Paperclip disables `X-Powered-By` and stamps baseline response headers (`server/src/middleware/security-headers.ts`): `X-Paperclip-Response: tenant`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: strict-origin-when-cross-origin`, and a default `Permissions-Policy` (`microphone=(self)` for voice sessions and empty allowlists for other device sensors). When a request arrives over HTTPS (direct TLS, `X-Forwarded-Proto: https` via a configured `TRUST_PROXY`, or `PAPERCLIP_PUBLIC_URL` starting with `https://`), the server also emits `Strict-Transport-Security: max-age=31536000; includeSubDomains`. `/api/*` responses without an explicit `Cache-Control` default to `Cache-Control: private, no-store`, and JSON `/api/*` responses without their own policy carry `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`.

### Board UI Content-Security-Policy

In every mode, the server sends a `Content-Security-Policy` header with the
board UI's HTML (`server/src/ui-content-security-policy.ts`). Scripts must be
same-origin files or the page's own inline scripts (by hash); plugin UI modules
load from `blob:` URLs. `<style>` elements need the per-response nonce, which
the page publishes in `<meta property="csp-nonce">`. The framing, `base-uri`,
`object-src` and `form-action` directives are locked down. Images may come from
any https origin. Network access is limited to the same origin, `wss:` for the
voice media transport, the public npm registry (adapter versions), and any
origins explicitly configured through `PAPERCLIP_UI_CSP_CONNECT_ORIGINS` or
`PAPERCLIP_UI_CSP_EXTRA_SOURCES`.

Untrusted HTML (HTML previews, MCP app views, announcement animations) renders
in a sandboxed frame loaded from `/_paperclip/sandboxed-frame`. The frame gets
that document's own policy as a header, so it does not inherit the board's
policy.

Operators can change the policy with three variables:

- `PAPERCLIP_UI_CSP_CONNECT_ORIGINS` adds comma- or whitespace-separated
  `http://` or `https://` origins to `connect-src`, for example
  `https://o1.ingest.example.io,https://api.example.com`. Non-http(s) schemes,
  wildcards, and URLs with credentials, paths, query strings, or fragments are
  ignored with a warning.
- `PAPERCLIP_UI_CSP_EXTRA_SOURCES` adds sources in policy syntax, for example
  `connect-src https://api.example.com; img-src https://cdn.example.com`. You
  can extend `connect-src`, `font-src`, `form-action`, `frame-src`, `img-src`,
  `media-src`, `script-src`, `style-src` and `worker-src`. Any other directive,
  any malformed source and any `'unsafe-*'` keyword is ignored with a warning.
- `PAPERCLIP_UI_CSP_MODE` is `enforce` (the default), `report-only`, or `off`.

## `local_trusted`

- loopback-only host binding
- no human login flow
- optimized for fastest local startup
- implicit board access belongs to the operator's own local processes. On Linux and macOS, a request that comes from inside an agent run's process tree receives no implicit board access and must authenticate with the run's own credentials. On Linux, a request whose process the server cannot inspect receives implicit board access only when every same-user process that the server cannot inspect has a readable operator parent chain outside any agent run. Requests over IPv4 and IPv6 loopback are covered. If the platform has no process inspection, or `/proc/net/tcp` and `/proc/net/tcp6` cannot be read, the server keeps the previous behavior and logs a warning. Other platforms keep the previous behavior.
- the process check identifies agent runs by their process tree and run markers. A process that an agent run detaches from its tree and starts with an empty environment carries neither, so on its own the check cannot stop it. Set `PAPERCLIP_LOCAL_OPERATOR_CREDENTIAL=required` to close that gap: implicit board access then also requires the operator credential. The process check still applies. Any value other than `off`, `false`, `0` or `no`, including an empty one, turns the credential on; the server logs a warning for a value it does not recognize.
  - the operator credential is a key in `secrets/local-operator.key` next to the instance's config file (`<instance>/secrets/local-operator.key` for the standard layout). The server and `paperclipai open` find the same file whether the instance was chosen with `--instance`, `--config` or the environment. The server creates it with owner-only permissions on first use and restores those permissions on an existing key. Agent environments never receive it.
  - browsers sign in through a one-time link that expires after 10 minutes. `paperclipai onboard`, and any server started with `PAPERCLIP_OPEN_ON_LISTEN=true`, open the board with that link. `paperclipai open` opens a fresh link for the running server, or prints it with `--no-browser`. Use `--instance <id>` or `--config <path>` to pick a named instance. A browser that is not signed in sees a screen that asks the operator to run `paperclipai open`.
  - the link gives the board page a token through the URL fragment. The page keeps the token in its own origin's storage and sends it as a header on its own requests. A browser cannot set headers on a WebSocket, so the page adds the token as a query parameter to its live-events and plugin sockets only. The server accepts that parameter on socket upgrades only and never passes it to plugin code. Pages served by other local servers cannot read it, even on the same host name.
  - browsers send cookies to every port on a host, so a cookie never grants board actions. The sign-in also sets an `HttpOnly`, `SameSite=Strict` cookie, named per instance, that only lets the browser read attachments, assets, workspace files and agent instruction files it loads directly, and plugin event streams. Any local server the browser visits can receive that cookie. Its value rotates and stops working within a day, and the board page renews it with its header token.
  - the CLI and local assistants use a board key. Run `paperclipai auth login`, approve the request in the signed-in browser, and the CLI stores the key.
  - agent-run code running as the same OS user can still read the operator's files. Run agents with a filesystem sandbox that hides `~/.paperclip/instances/<id>/secrets`, or as a separate OS user, when you need that boundary to hold against a deliberate attempt.

## `authenticated + private`

- login required
- low-friction URL handling (`auto` base URL mode)
- private-host trust policy required
- Better Auth request rate limiting is off by default for private mode to keep local/LAN repair loops from locking out the operator; set `PAPERCLIP_AUTH_RATE_LIMIT_ENABLED=true` to opt in
- bind can be `loopback`, `lan`, `tailnet`, or `custom`

## `authenticated + public`

- login required
- explicit public URL required
- stricter deployment checks and failures in doctor
- Better Auth request rate limiting is on by default; set `PAPERCLIP_AUTH_RATE_LIMIT_ENABLED=false` only when an explicit front-door limiter covers the deployment
- recommended bind is `loopback` behind a reverse proxy; direct `lan/custom` is advanced
- local stdio MCP runtime slots fail closed by default; set `PAPERCLIP_TRUSTED_MCP_RUNTIME_HOST` only when a trusted worker/runtime host is configured to supervise those processes. Remote HTTP MCP remains the preferred public-hosted path.

### Paperclip Cloud warm-pool identity

A Cloud-managed warm-pool process initially boots under a `pool-*` origin. It
receives only Cloud's public verification set in
`PAPERCLIP_CLOUD_RUNTIME_IDENTITY_JWKS`. Before Cloud activates a claimed stack,
the existing server-to-server health request carries a short-lived Ed25519 JWS
that binds the immutable `PAPERCLIP_CLOUD_STACK_ID`, pool claim, previous
origin, canonical HTTPS origin, and slug. Paperclip verifies and persists that
one-time assertion, updates its live public/API URL provider, and acknowledges
the exact origin in `/api/health` before the first user request is admitted.

The Harness signing private key is never present in Paperclip, browsers, or
other tenant stacks. A different claim or destination cannot replace the
persisted identity. On restart, the durable identity is loaded before auth,
routes, and child-runtime configuration, even when provider variables are
temporarily stale. Self-hosted deployments continue to use their configured
`PAPERCLIP_PUBLIC_URL` and do not participate in this protocol.

### Local agent session confinement

Agents in the local execution environment run as the server's operating-system
user. Each local OpenCode session starts inside a per-session operating-system
scope that all of its processes inherit: macOS uses a Seatbelt profile through
`sandbox-exec`, and Linux uses a Landlock domain (Landlock ABI 3, Linux 6.2 or
newer, so that hidden files also cannot be truncated). The session keeps its own saved
state, its own company directory and the shared instance directories. It cannot
read other sessions' saved state or provider homes, other companies'
directories, run logs,
provider traces, storage, backups, the database files, `secrets/` or the
instance `.env`. Locations configured outside the instance directory
(`PAPERCLIP_RUNNER_STATE_DIR`, `PAPERCLIP_STORAGE_LOCAL_DIR`,
`PAPERCLIP_SECRETS_MASTER_KEY_FILE` and the embedded database directory) are
hidden the same way. On macOS it also cannot connect to the embedded database port
or run set-user-ID programs such as `ps`; use `pgrep` instead.

When the server runs from an installed package (an npm install or a container
image, not a Git checkout), its installation is read-only inside the scope: the
outermost `node_modules` tree, which holds the server and its dependencies, or the
image directory that holds `node_modules`. A session therefore cannot change
code that the server runs later. A source checkout stays
writable, because developers point agents at it.

The scope protects instance state. It is not a full operating-system user
boundary: a session can still change other files that the server's user owns
outside these paths.

`PAPERCLIP_LOCAL_AGENT_CONFINEMENT` selects the behavior:

- `auto` (default): confine where the host supports it. The server proves this
  once per process by applying a real scope. If the proof fails, sessions run
  without confinement and the server logs a warning once. If the proof passes,
  a launch that cannot apply its scope fails instead of running unconfined.
- `required`: refuse to start a local session that cannot be confined. The run
  fails permanently with the named code `runner_confinement_unavailable`, and
  recovery does not retry it.
- `off`: never confine.

On Linux, a hidden path's parent directories accept no new entries inside the
scope. A server whose instance state lies in a shared temporary directory
(`/tmp`, `/var/tmp` or the OS temporary directory) therefore does not confine
sessions on Linux. `auto` logs a warning once, and `required` refuses.

Other providers start their own operating-system sandboxes, which cannot nest
inside this scope. They stay unconfined until they are qualified. Sessions that
were already running when the server upgraded keep running unconfined until
their runner exits.

### Signed bootstrap diagnostics

Set `PAPERCLIP_CLOUD_BOOTSTRAP_DIAGNOSTICS=1` to enable local structured logs
for verified signed bootstrap health requests. It is off by default. This flag
adds no SQL probes, telemetry exporter, polling, or changes to activation limits.
Unsigned, invalid, expired, cross-stack and wrong-endpoint requests emit no
bootstrap diagnostics. At most eight verified requests have active collectors.

Filter server logs on `event=cloud.bootstrap.diagnostics.v1`. Each collector
uses a random `diagnosticId`, with `started`, optional `client_disconnected`,
and `completed` records. No assertion, URL, SQL, result, user identifier, stack
identifier or error message is included. `elapsedMs` uses a monotonic clock
from signed-request middleware entry. The `started` record is emitted only
after signature and claim validation, before the first identity SQL operation.

A client disconnect records the current phases without ending collection or
cancelling work. The health handler emits `completed` when it settles, even if
the socket has closed. Its outcome is `ready`, `not_ready`, or `failed`, using
the existing health status and bootstrap readiness rules. This describes the
backend result, not proof that the caller received a response. Authentication
or identity errors complete as `failed`. A response that finishes before the
health handler completes also closes the collector. Work that never settles
has a disconnect checkpoint but cannot have a completion record.

Phases separate identity transaction opening, reads, write and transaction
settlement; owner membership reads, user/company setup, membership transaction,
permission grants and synchronization wait; and the health SQL probe and
optional details. `identity.transaction_open` runs from the transaction call
to callback entry. It includes pool acquisition, connection and driver setup,
and BEGIN. `identity.transaction_settle` runs from callback exit to transaction
settlement and includes COMMIT or ROLLBACK. Its failure count reflects rejection
of the whole transaction, including errors inside the callback. Neither is a direct measurement of
connection establishment alone. All phase times include driver, network,
database and process scheduling waits, not just database execution time.

Each phase has call, running and failure counts, its first start offset, total
completed duration and maximum completed duration. Nested and parallel phases
overlap; do not add them to calculate request latency. Retries accumulate in
the same phase. A shared owner synchronization can start in another request;
`owner.sync_wait` measures this caller's wait, while inner write phases belong
to the request that started them. Background owner repairs can outlive health
completion; their phases can still be running in the final snapshot.

The same flag also enables `event=cloud.bootstrap.database.v1` while a verified
collector is active. Match its `diagnosticId` to the phase records. Disconnect
and completion checkpoints contain pages of at most 16 query records, with at
most 128 queries per collector. The phase record reports captured and dropped
query counts. A query's `sequence` is stable across checkpoints. A `pool` number
identifies the same driver pool within that collector, without exposing its
database address or credentials.
Other work can occupy at most 64 slots, leaving space for bootstrap queries.

Each query separates `poolWaitMs` (consumption until a connection starts or a
ready connection accepts it), `connectionSetupMs` (new connection assignment
until statement dispatch), and `roundTripMs` (dispatch until driver settlement).
Connection setup includes connection backoff, DNS, TCP, TLS, authentication and
driver type discovery. Round-trip time includes statement construction,
protocol preparation, pipelining, database execution, network, decoding and
process scheduling; it is not PostgreSQL execution time alone. Pending queries
include elapsed time in their current state. `dispatches` counts dispatches of
the same query, including any driver-controlled prepared-statement recovery.

`source` distinguishes the collector's `bootstrap` work, `other_bootstrap`,
known `background` delivery workers, `other_http`, and `unattributed` work.
Background worker labels come from the fixed delivery-queue registry. Other
labels and SQL text are never logged. Only the statement verb, an allowed phase
name, timings and process-local sequence/pool numbers are included. Company
insertion, name repair and defaults repair have separate phase names. Compare
overlapping worker and bootstrap query intervals on the same pool to test for
contention; overlap alone does not establish causation or per-worker CPU use.
With the flag enabled, server startup retains operation labels before workers
begin. A running worker keeps its label when a collector later activates, without
recording queries or emitting logs before validation. Identity BEGIN and its
COMMIT or ROLLBACK use separate query scopes; already recorded labels stay fixed.

The driver publishes lifecycle hints only while a diagnostics-channel subscriber
exists. Collection ends with the verified request, even after client disconnect.
Queries consumed before activation, reserved-connection acquisition itself and
streaming/cursor results are not measured. Work outside labeled delivery workers
is `unattributed`; these logs cannot prove that all background work was absent.
The collector issues no additional SQL and changes no pool limits, worker
admission, query retries, or provisioning deadlines.

`processWindow` reports process-wide CPU time, page fault and event-loop deltas
since validation, plus current RSS. Other concurrent requests contribute to
these values. They are clues to process pressure, not per-request CPU, swap
latency, database lock time, or event-loop delay histograms. Unsupported
resource snapshots are omitted. Compare these logs with provider database and
container metrics before attributing a slow phase to a specific cause.

## 4. Onboarding UX Contract

Default onboarding remains interactive and flagless:

```sh
pnpm paperclipai onboard
```

Server prompt behavior:

1. quickstart `--yes` defaults to `server.bind=loopback` and therefore `local_trusted/private`
2. advanced server setup asks reachability first:
- `Trusted local` → `bind=loopback`, `local_trusted/private`
- `Private network` → `bind=lan`, `authenticated/private`
- `Tailnet` → `bind=tailnet`, `authenticated/private`
- `Custom` → manual mode/exposure/host entry
3. raw host entry is only required for the `Custom` path
4. explicit public URL is only required for `authenticated + public`

Examples:

```sh
pnpm paperclipai onboard --yes
npx paperclipai onboard --yes --bind lan
npx paperclipai run --bind tailnet
```

`configure --section server` follows the same interactive behavior.

## 5. Doctor UX Contract

Default doctor remains flagless:

```sh
pnpm paperclipai doctor
```

Doctor reads configured mode/exposure and applies mode-aware checks. Optional override flags are secondary.

## 6. Board/User Integration Contract

Board identity must be represented by a real DB user principal for user-based features to work consistently.

Required integration points:

- real user row in `authUsers` for Board identity
- `instance_user_roles` entry for Board admin authority
- `company_memberships` integration for user-level task assignment and access

This is required because user assignment paths validate active membership for `assigneeUserId`.

## 7. Local Trusted -> Authenticated Claim Flow

When running `authenticated` mode, if the only instance admin is `local-board`, Paperclip emits a startup warning with a one-time high-entropy claim URL.

- URL format: `/board-claim/<token>?code=<code>`
- intended use: signed-in human claims board ownership
- claim action:
  - promotes current signed-in user to `instance_admin`
  - demotes `local-board` admin role
  - ensures active owner membership for the claiming user across existing companies

This prevents lockout when a user migrates from long-running local trusted usage to authenticated mode.

## 8. First Admin Setup For Fresh Authenticated Installs

Fresh authenticated installs start in `bootstrap_pending` until the first
`instance_admin` exists.

For `authenticated/private`, Paperclip supports a browser-first setup path:

1. open the Paperclip URL from the private network or appliance UI
2. sign in or create a Paperclip account
3. choose `Claim this instance` on the setup screen

That browser claim promotes the signed-in session user to the first instance
admin and then falls through to normal onboarding. The endpoint is available
only to real browser session actors in `authenticated/private`; unauthenticated
requests, agent keys, board API keys, and local implicit board actors are
rejected.

This is intentionally a first-claim bootstrap contract: before an instance
admin exists, the first authenticated browser session that completes the claim
wins. Operators must keep a `bootstrap_pending` private deployment on a trusted
network and complete setup before admitting untrusted users. This behavior is
not an account-recovery or public-deployment mechanism.

The CLI fallback remains supported in all authenticated setup states:

```sh
pnpm paperclipai auth bootstrap-ceo
```

That command prints a one-time first-admin invite URL. Browser claim and
bootstrap invite acceptance share the same first-admin transaction, so whichever
path wins first makes later attempts return a conflict.

For `authenticated/public`, browser first-admin claim is intentionally disabled.
Public deployments must use the high-entropy bootstrap invite path unless a
future public-hosted setup design explicitly changes this policy.

## 9. Current Code Reality (As Of 2026-02-23)

- runtime values are `local_trusted | authenticated`
- `authenticated` uses Better Auth sessions and bootstrap invite flow
- `local_trusted` ensures a real local Board user principal in `authUsers` with `instance_user_roles` admin access
- company creation ensures creator membership in `company_memberships` so user assignment/access flows remain consistent

## 10. Naming and Compatibility Policy

- canonical naming is `local_trusted` and `authenticated` with `private/public` exposure
- no long-term compatibility alias layer for discarded naming variants

## 11. Relationship to Other Docs

- implementation plan: `doc/plans/2026-02-23-deployment-auth-mode-consolidation.md`
- operator workflows: `doc/DEVELOPING.md` and `doc/CLI.md`
- invite/join state map: `doc/spec/invite-flow.md`
