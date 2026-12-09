# Auth / actor resolution: port plan

Oracle: `server/src/middleware/auth.ts` (`actorMiddleware`), `server/src/middleware/local-agent-process-boundary.ts`,
`server/src/auth/better-auth.ts`, `server/src/services/board-auth.ts`, `server/src/agent-auth-jwt.ts`,
`server/src/routes/authz.ts`, `server/src/middleware/agent-run-authentication.ts`, `server/src/services/run-identity.ts`.
Companion research: `rust/research/better-auth.md` (ADR-010 scope, cookie/session formats).
Rule context: `rules/api-route-expectations.mdc` (every company-data route checks company access +
actor permissions, logs mutations, consistent 400/401/403/404/409/422/500).

## 1. How a request becomes an actor

`actorMiddleware` is mounted globally on the API app before every route
(`server/src/app.ts:687-692`); a few internal-ingress routers (voice webhooks, cloud trial
inference) mount before it so their bearers are not mistaken for agent keys (`app.ts:669-686`).
`boardMutationGuard` mounts after it (`app.ts:783`). Its options carry `deploymentMode` and
`resolveSession` (`auth.ts:265-269`).

### 1.1 local_trusted mode (implicit board)

- Default actor for every request: `{type:"board", userId:"local-board", userName:"Local Board",
  isInstanceAdmin:true, source:"local_implicit"}` (`auth.ts:280-291`).
- That default is *kept* only when there is no `Authorization: Bearer` header AND
  `localAgentProcessBoundary.grantsImplicitBoard(req.socket)` returns true (`auth.ts:318, 365-368`).
- The `local-board` user row is ensured at startup (`server/src/index.ts:472-500`).
- Two bypasses run before credential handling: the routine-trigger webhook path
  `POST /api/routine-triggers/public/<24hex>/fire` (`auth.ts:271, 295-299`) and the public MCP
  gateway path `/mcp/gateways/gw_<32hex>` with a bearer (`auth.ts:273, 312-316`); both force
  `actor = none` (or pass through) so their own credentials are not re-interpreted.

### 1.2 Peer classification — `local-agent-process-boundary` (the known gap)

`server/src/middleware/local-agent-process-boundary.ts`:

- Inspectors per platform (linux `:184-247`, darwin `:285-329`, else `null` → "unsupported",
  `:331-335`).
- Linux: read `/proc/net/tcp{,6}`, match the socket's 4-tuple to an inode (`findSocketInProcNet`,
  `:78-95`), then scan `/proc/*/fd` symlinks for `socket:[inode]` to find the owning PID
  (`:185-217`); fds hidden by permissions from processes owned by the server's user produce
  "candidates" (`:197-199, 209-216`).
- Walk the peer's ancestry (max 64, `:14, 221-229`), stopping at the server's own ancestry
  (`:366-370`), and classify (`classifyBatch`, `:372-392`):
  - owner pid == server or in server ancestry with a chain not belonging to an agent run → `operator`;
  - `chainBelongsToAgentRun` (`:337-348`): any ancestor whose executable basename is
    `paperclip-runnerd` (not as the first entry) OR whose environment carries any of
    `PAPERCLIP_RUN_ID`, `PAPERCLIP_AGENT_ID`, `PAPERCLIP_AGENT_KEY_ID`,
    `PAPERCLIP_RUNNER_INSTANCE_ID` with a value different from the server's own env → `agent_run`;
  - unidentifiable owner or error → `agent_run` (fail closed, `:398-404`); unsupported platform →
    `unsupported` (which `grantsImplicitBoard` treats as grant, `:429-438`).
- Classifications are batched (`:394-410`) and cached per socket object (`:422-434`).
- `grantsImplicitBoard(socket)` = classification ≠ `agent_run` (`:436-439`).

**Gap in the port:** `rust/app/src/routes/mod.rs:42-75` (`local_board`) checks only
local_trusted + private exposure, no auth/forwarding headers, loopback Host. It does NOT
replicate peer classification; its comment admits the answer matches only while the front-door
process is not started from an agent run. This is the caveat to lift (see §6).

### 1.3 authenticated mode — what a bearer-free request adds

In `authenticated` mode, with no bearer header, in order (`auth.ts:318-364`):

1. **Cloud tenant trusted headers** (`resolveCloudTenantActor`, `auth.ts:650-875`): enabled only
   when `PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN` is set; constant-time compare of
   `x-paperclip-cloud-tenant-token` (`:661-665, 906-910`), then reads
   `x-paperclip-cloud-user-id/-user-email/-stack-id/-stack-role/-user-name/-paperclip-company-*`
   (`:667-678`). Idempotently upserts `auth_users`, the tenant `companies` row (issue-prefix
   loop, `:1016-1042`) and `company_memberships` (`:709-781`), purges stale
   `instance_user_roles` instance-admin rows (`:698-707`), repairs default permission grants
   (`:182-196, 775-780`), and returns a `board` actor with `source:"cloud_tenant"` plus the
   union of the user's memberships (`:821-874`). Per-user sync is deduplicated in memory
   (`:709, 879-889`). *Cloud-only; can be a later wave.*
2. **Better-auth session** (`opts.resolveSession`, `auth.ts:330-363`): resolves via
   `auth.api.getSession({headers})` (`better-auth.ts:382-411`; construction in
   `better-auth.ts:246-373`, cookie prefix `paperclip-<instanceId>` → `clippy-<id>` per ADR-028,
   secret `BETTER_AUTH_SECRET ?? PAPERCLIP_AGENT_JWT_SECRET`, tables
   `auth_users/auth_sessions/auth_accounts/auth_verifications`). On success it loads, in
   parallel: the `instance_user_roles` instance-admin row (`auth.ts:341-346`) and the active
   memberships (`:140-149`), and builds a `board` actor with `source:"session"`.

### 1.4 Bearer credentials (both modes)

With an `Authorization: Bearer <token>` (`auth.ts:374+`), tried in order:

1. **Agent run JWT** (`verifyLocalAgentJwt`, `agent-auth-jwt.ts:166-270`): HS256; signing key is
   the hex string `HMAC-SHA256(master, "jwt:<instanceId>:<companyId>")` used as UTF-8 bytes
   (`:91-93`), legacy fallback signs with the raw master unless disabled (`:202-208`); claims
   `sub/company_id/adapter_type/run_id/responsible_user_id?/authorizing_user_id?/key_scope?/iat/exp/
   iss/aud/instance_id`; TTL default 48 h (`:52`). Then (`auth.ts:425-541`):
   - agent row must exist, match `company_id`, not `setup` hold / `terminated` /
     `pending_approval` (`auth.ts:432-450`; SQL: `SELECT company_id,status,lifecycle_holds FROM
     agents WHERE id=$1`, `:84-93`);
   - `x-paperclip-run-id` header must equal the `run_id` claim or 422
     `agent_jwt_run_id_mismatch` + activity-log audit row (`auth.ts:452-470, 198-237`);
   - run revocation: `loadAgentRunAuthentication` (`agent-run-authentication.ts:18-43`) reads
     `heartbeat_runs` by (id, company_id, agent_id) with
     `resultJson->executionCancellation->state`, `resultJson->freshContinuationSupersededAt`,
     `contextSnapshot->conversationMode` plus `requestRunIdentityFields`
     (`run-identity.ts:680-694`: `native_issue_id`, `issue_id`, `run_task_context`, pending +
     active `run_identity_contexts` subqueries); a cancelled run blocks non-GET/HEAD/OPTIONS with
     403 `agent_run_cancelled` / `conversation_turn_cancelled` / `agent_run_superseded`
     (`auth.ts:477-487`);
   - `authorizing_user_id` rechecks Muse native authority against the live run + runner binding
     (`auth.ts:492-514`);
   - `onBehalfOfUserId` resolution (`auth.ts:515-525`) then responsible-user memberships:
     `SELECT company_id,membership_role,status FROM company_memberships WHERE company_id=$1 AND
     principal_type='user' AND principal_id=$2 AND status='active' AND EXISTS(auth_users.id=…)`
     (`:95-125`). Actor: `type:"agent"`, `source:"agent_jwt"` (`:527-539`).
2. **Board API key** (`boardAuth.findBoardApiKeyByToken`, `board-auth.ts:163-176`):
   `SELECT * FROM board_api_keys WHERE key_hash = sha256_hex(token) AND revoked_at IS NULL`,
   unexpired; token shape `pcp_board_<48hex>` → `clp_board_` (ADR-028). Then
   `resolveBoardAccess(userId)` (`board-auth.ts:99-138`): parallel reads of `auth_users` row,
   active memberships, instance-admin role. `touchBoardApiKey` debounced `last_used_at` write
   (60 s, 1000-entry cache, `board-auth.ts:29-30, 178-201`). Company-scope/locked-profile/scope
   restriction collapses `companyIds` and forces `isInstanceAdmin:false` + `ignoreInstanceAdmin`
   (`auth.ts:386-407`). Actor `source:"board_key"`.
3. **Agent API key**: `SELECT * FROM agent_api_keys WHERE key_hash = sha256_hex(token) AND
   revoked_at IS NULL` + unexpired (`auth.ts:419-423`), then `last_used_at` update
   (`:544-547`), the same agent-state checks (`:549-566`), and a mandatory
   `responsible_user_id` (403 `RESPONSIBLE_USER_UNAVAILABLE` + audit row when missing,
   `:239-263, 568-581`). Actor `type:"agent"`, `source:"agent_key"` (`:583-596`).
4. Nothing matches → 401 with the exp-aware message (`auth.ts:62-74, 428`).

### 1.5 Agent runs authenticate as an actor

A run's process gets `PAPERCLIP_AGENT_JWT_*` env (minted once at adapter spawn,
`agent-auth-jwt.ts:44-53`) plus the runner markers checked by the boundary. Two distinct
mechanisms: (a) its HTTP API calls carry `Authorization: Bearer <run JWT>` → actor 1.4.1; (b)
without a bearer, in local_trusted mode, its requests hit the implicit-board default which the
boundary strips to `actor=none` because the peer ancestry carries the run env markers — that is
exactly why recorded agent-runner requests show 401/403 rather than board access.

## 2. Company access + permission checks

Every company-data route calls the helpers in `routes/authz.ts` (905 call sites):
`assertAuthenticated` (`:28-32`), `assertBoard` (`:169-173`, board-only denial carries the
remediation body of `boardAccessRequired`, `:133-146`), `assertBoardOrgAccess` /
`hasBoardOrgAccess` (`:175-191`; `source:"local_implicit"` or instance admin or any companyIds),
`assertBoardOrAgent` (`:193-202`), `assertInstanceAdmin` (`:204-210`), and
`assertCompanyAccess` (`:212-277`):

- agent: `actor.companyId !== companyId` → 403 "Agent key cannot access another company";
  then responsible-user membership intersection (read allowed, writes denied for viewer), with a
  shadow mode (`responsibleUserAuthzShadowMode`) (`:214-240`).
- board_key: key company scope (`company_scope_denied`) and channel/action scope
  (`scope_denied`) (`:241-260`).
- board session: `companyId` must be in `actor.companyIds`; non-safe methods additionally need an
  active non-viewer membership unless instance admin (`:261-276`).
- `hasCompanyAccess` (`:313-318`) + `getAccessibleResource` (`:338-352`) implement the
  existence-oracle-free 404 pattern.
- Finer permissions go through `authorizationService.decide` (`services/authorization.ts`;
  101 route files use it, 101 `decide(` call sites in routes): grants are looked up in
  `principal_permission_grants` by (company_id, principal_type, principal_id, permission_key)
  (`authorization.ts:1062-1072`), with human-role default grants from
  `grantsForHumanRole` (`auth.ts:47-48, 175-180`). This is the "permissionKeys" layer; it is
  only needed where routes call `decide`, not for the company gate itself.

Caching: only the board-key `last_used_at` touch (`board-auth.ts:85-98`) and the cloud-tenant
per-user sync dedupe (`auth.ts:709, 879-889`) are memoized; membership/role reads run per
request. Prepared statements (`services/prepared-statements.ts`) wrap the hot auth queries
(`agent_authentication`, `responsible_user_memberships`, `agent_run_authentication`).

## 3. Minimal subset: local_trusted first vs authenticated

**Wave A — local_trusted (unblocks every write route on the demo instance):**
1. Actor struct + `actorMiddleware` equivalent: implicit board default, none as fallback
   (`auth.ts:280-291, 365-368`); `x-paperclip-run-id` header passthrough (`:301, 369`).
2. `local-agent-process-boundary` port: /proc socket→pid, ancestry, marker classification
   (§1.2). Linux first; darwin later (unsupported on other platforms = grant, matching TS).
3. `assertAuthenticated` / `assertBoard` / `hasBoardOrgAccess` / `assertCompanyAccess`
   (local_implicit branch) / `hasCompanyAccess` / `getAccessibleResource` 404 pattern + the
   exact denial bodies of `boardAccessRequired` and `issueNotFoundBody` (remediation text is
   recorded output).
4. Bearer rejection path only: 401 for garbage bearers (`auth.ts:374-428`) — needed because
   agent-run requests with a stale token must 401 identically.
5. Better-auth: none (not constructed in local_trusted, `rust/research/better-auth.md:23`).

**Wave B — authenticated mode adds:**
6. Session resolution subset of better-auth (ADR-010): cookie → `auth_sessions` lookup, join
   `auth_users`, password sign-in endpoints and hash format per `rust/research/better-auth.md`;
   then instance-admin + memberships loads (`auth.ts:341-357`).
7. Board API keys + `resolveBoardAccess` + key restriction semantics (§1.4.2).
8. Agent API keys (§1.4.3) and agent run JWTs incl. revocation/identity queries (§1.4.1) —
   also needed for the CLI login flow (`board-auth.ts` cli auth challenges can be wave B/C).
9. `authorizationService.decide` permission-grant layer (§2).
10. Cloud tenant trusted headers (§1.3.1) and workspace-login handoff
    (`server/src/auth/workspace-login-handoff*.ts`) last.

## 4. Recorded cases that exercise access denial

`rust/app-cases/http/` (3343 cases) — recorded from agent-run contexts, so they exercise the
boundary strip + denials:

- **401 (15 cases)**: `get-api-agents-me.toml`, `get-api-agents-me-inbox-lite`, `get-api-agents-me-inbox-mine`,
  `get-api-agents-me-mcp-skills-skillid-files`, `example-003-post-api`, `example-004-post-api`, … —
  actor `none` from a peer classified `agent_run`.
- **403 (60 cases)**: `get-api-cases-id.toml`, `get-api-companies-companyid-cases.toml`,
  `delete-api-agents-me-secret-proposals-id.toml`, `get-api-chat-slack-managed-oauth-callback.toml`, … —
  `assertBoard`-style board-only denials with the remediation bodies.

Cases to add when porting (record from the original):
1. local_trusted bearer-free request *from an operator process* → 200 (proves the boundary grants
   implicit board; can be recorded from a plain shell, not from an agent run).
2. Request with a garbage bearer from a local-trusted peer → 401 with the exact message.
3. `x-paperclip-run-id` set with no bearer → actor carries runId (observable via activity
   logging on a write).
4. Once wave B: expired/revoked board key, revoked agent key, cancelled-run write (403
   `agent_run_cancelled`), JWT/header run-id mismatch (422), viewer write (403), cross-company
   agent key (403 "Agent key cannot access another company").

## 5. Wave plan

| Wave | Content | Gate criteria |
|---|---|---|
| W1 | Actor types + local_trusted resolution incl. full boundary port; `local_board()` in `rust/app/src/routes/mod.rs:49` replaced by real classification | existing 401/403 cases replay in Rust; front-door local_board cases unchanged |
| W2 | authz helpers (`assertBoard`, `assertCompanyAccess`, `hasCompanyAccess`, `getAccessibleResource`, denial bodies) | 60 recorded 403s replay from Rust |
| W3 | Bearer 401 path (token parse + failure messages) | 15 recorded 401s replay from Rust |
| W4 | better-auth session subset + instance-admin/membership loads (ADR-010 formats) | new recorded session cases |
| W5 | board keys, agent keys, agent run JWT + run-revocation queries | new cases per §4 |
| W6 | permission-grant `decide` subset | route-wave cases for decide-gated routes |
| W7 | cloud tenant headers, workspace handoff | cloud cases (may stay on the original until then) |

W1–W3 are what HANDOFF.md's "port auth before any write route" requires; W2 can land with W1 as
one unit since the denial bodies and the actor struct are mutually referenced.

## 6. Lifting the local-agent-process-boundary caveat

What must be true to remove the `rust/app/src/routes/mod.rs:42-48` comment:

1. The boundary is ported (Linux `/proc/net/tcp{,6}` + `/proc/*/fd` scan + `/proc/*/stat|environ`
   ancestry with the same env-marker comparison against *the Rust server's own env*,
   `local-agent-process-boundary.ts:337-348`), including: fail-closed on classification error
   (`:398-404`), per-socket memoization, batching, "unsupported ⇒ grant" semantics, and the
   `candidates`/hidden-fd path for same-uid processes (`:197-216`).
2. A test/replay proves both sides of the classification from the *Rust* server: a request from
   a plain shell parent chain → implicit board (200), and a request from a process carrying
   `PAPERCLIP_RUN_ID`/`CLIPPY_RUN_ID` (renamed per ADR-031) ancestry → `actor=none` (401/403).
3. The renamed env markers (`CLIPPY_RUN_ID`, `CLIPPY_AGENT_ID`, `CLIPPY_AGENT_KEY_ID`,
   `CLIPPY_RUNNER_INSTANCE_ID`) are set by the runner spawn path consistently, and the runner
   executable basename marker is updated to the renamed `clippy-runnerd` (ADR-031 codemod
   must cover `RUNNER_DAEMON_EXECUTABLE` at `local-agent-process-boundary.ts:13`).
4. The websocket upgrade path gets the identical check (`server/src/realtime/live-events-ws.ts:157-160`,
   noted in `rust/research/better-auth.md:355-356`).
5. `local_board()`'s remaining envelope checks (private exposure, loopback Host, no
   forwarding/auth headers) stay as the cheap pre-filter; classification runs only for requests
   that pass it, and its "not started from an agent run" assumption is deleted once (1)–(2)
   hold.

## 7. Renames this slice owes ADR-028/031

`local-board` user id/name text ("Local Board"), cookie prefix `paperclip-<id>` → `clippy-<id>`
(`better-auth.ts:57-63`), `pcp_board_`/`pcp_`/`pcp_cli_auth_` → `clp_board_`/`clp_`/`clp_cli_auth_`
(`board-auth.ts:44-54`), env `PAPERCLIP_AGENT_JWT_*`, `PAPERCLIP_RUN_ID`, `PAPERCLIP_CLOUD_TENANT_*`,
`BETTER_AUTH_SECRET` (keep better-auth's own name — external package convention), JWT iss/aud
defaults `"paperclip"`/`"paperclip-api"` (`agent-auth-jwt.ts:53-54`) → `"clippy"`/`"clippy-api"`,
`x-paperclip-run-id` header → `x-clippy-run-id` (replay's brand normalizer maps the old one).
