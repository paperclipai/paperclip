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

## Base Path

Set `PAPERCLIP_BASE_PATH` to serve Paperclip under a subpath of a shared host, for
example `https://example.com/_paperclip/`.

The server removes the base path from every request before any route, policy or path
check sees it. The application therefore runs as if it were at the site root, and
every `/api/...` rule keeps working. WebSocket upgrades do not pass through that
chain, so the server strips them separately, before any upgrade handler reads the
URL.

A request that does not carry the base path passes through untouched. The MCP
ingress and its `/.well-known/...` discovery documents therefore stay reachable at
the host root as well as under the base path. Those endpoints still advertise
host-root URLs, so proxy them at the host root for remote MCP clients.

The server also rewrites the asset URLs in `index.html`, rewrites `start_url`,
`scope` and the icon paths in `site.webmanifest`, and publishes the base path to the
browser in a `paperclip-base-path` meta tag. The client reads that tag once, and uses
it for the router, for `fetch`, for WebSocket connections, for the service worker, for
plugin frames and for asset links. Agents receive a runtime API URL that already
carries the base path.

The URLs that Paperclip gives to other services carry the base path too: the tool
OAuth callback, the Slack search callback, the Paperclip Cloud enrollment callback,
the Slack chat OAuth callbacks, and the GitHub chat App manifest (homepage, setup,
redirect and identity callback URLs). A redirect to a root-relative path keeps the
base path when the request arrived under it.

Chat webhook URLs (Slack events, GitHub App webhooks, Telegram) do not add the base
path. A request that reaches the host root still works, so expose
`/api/chat-webhooks/` at the host root, the same way as the MCP endpoints.

```
PAPERCLIP_BASE_PATH=/_paperclip
```

Rules:

- Leave the value unset, empty, or `/` to serve Paperclip at the site root. This is the
  default and nothing changes.
- A leading slash is optional. A trailing slash is removed.
- A segment may contain only letters, digits, dot, dash, underscore and tilde.
- The first segment may not be a path the server already serves at the site root:
  `api`, `assets`, `fonts`, `mcp`, `dot-mcp`, `.well-known` or `_plugins`.
- The server refuses to start if the value is not a valid path. A relative segment, a
  query string, a fragment, a backslash, whitespace, or a full URL is rejected.

One build serves any base path, because the server applies the base path at request
time. You do not rebuild the UI to change it.

Configure the proxy to pass the subpath through unchanged. Do not strip it:

```nginx
location /_paperclip/ {
    proxy_pass http://127.0.0.1:3100;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

## 3. Security Policy

## `local_trusted`

- loopback-only host binding
- no human login flow
- optimized for fastest local startup
- implicit board access belongs to the operator's own local processes. On Linux and macOS, a request that comes from inside an agent run's process tree receives no implicit board access and must authenticate with the run's own credentials. On Linux, a request whose process the server cannot inspect receives implicit board access only when every same-user process that the server cannot inspect has a readable operator parent chain outside any agent run. Requests over IPv4 and IPv6 loopback are covered. If the platform has no process inspection, or `/proc/net/tcp` and `/proc/net/tcp6` cannot be read, the server keeps the previous behavior and logs a warning. Other platforms keep the previous behavior.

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
