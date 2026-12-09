# Handoff: Clippy port (phase 5, started)

Goal (from /goal): port the whole app to Rust. NOT met. Read MAP.md and DECISIONS.md first.

## Where it stands
- Front door (`rust/app`): replay 1114/1114 against the original (2026-12-08). The four old open
  cases are resolved by user decision (both recorded in RULES.md): example-007/008 dropped;
  invite rate-limit headers compared as `[..]` wildcards. Four date-window cases (spend windows,
  dashboard runActivity, recovery window, export/backup dates) had their time-relative fields
  wildcarded — they drift with the calendar, not with behavior. Three more (exports, exports
  preview, database backups) got the same treatment the same day.
- Rust-answered routes (per-case replay 0% fallback): `GET/HEAD /api/companies`, `GET/HEAD
  /api/health`, `GET/HEAD /api/liveness`, `GET/HEAD /api/ready`, `GET/HEAD
  /api/instance/lifecycle`, `GET/HEAD /api/skills/index`, `GET/HEAD
  /api/agents/{id}/runtime-state` (`clippy_core::agents::runtime_state`: ensureRuntimeState +
  accounting ledger + latest task session), `GET/HEAD /api/whoami` (local board, no query, no
  actor headers; `clippy_core::whoami` incl. the Workspace/PC auto-create under the advisory
  lock — the auto-create path is not exercised by any recorded case yet), `GET/HEAD
  /api/companies/resolve-default` (same resolution), `GET/HEAD /api/agents/me` (board actor →
  the exact 401 body; bearer-credential requests proxy until the agent-JWT wave). Everything
  else still goes to the Node server.
- In progress: ~~`rust/redaction-rs`~~ done (2026-12-08 overnight): the kernel is ported into
  `clippy_core::redaction` (sanitizeRecord/redactEventPayload/redactAgentAdapterConfig/
  redactSensitiveText + the command-text and SigV4 set-aside scanners) and certified against
  the 1,694 recorded cases (`rust/core/tests/redaction_cases.rs`). `rust/redaction-rs` stays as
  the recording workspace.
- Run-reads wave (overnight 2026-12-08, opencode) — four routes wired, each replay-certified
  at the point of wiring (1114/1114 every time): `GET /api/agents/:id/task-sessions`
  (`agents::task_sessions`, kill switch TASK_SESSIONS) and
  `GET /api/companies/{companyId}/heartbeat-runs` (`clippy_core::heartbeat_runs`:
  `listRuns` row shaping, `getHeartbeatRunReadDecisions`, `redactForRuns` with the
  local-encrypted master-key decrypt (`clippy_core::local_secrets`), `redactHeartbeatRunListRow`,
  `latestFailedRunsByAgent`; kill switch HEARTBEAT_RUNS) are wired and replay-green
  (1114/1114). Authz now has `decide_base_board` (agents:create grant path +
  company_scope:read/issue:read membership path) and the verbatim telemetry 403. The replay runner compares `<case>.body` files, so the heartbeat-runs case certified the
  full 5,954-byte recorded body against the Rust route on real data (one cancelled run, ids
  and timestamps normalized). Known TS oddities kept: `redactAgentAdapterConfig` redacts every env
  string; `sanitizeRecord` coerces non-objects; `listTaskSessions` re-404s; `limit=0` takes the
  default; unreadable rows keep `agentName`/`adapterType` keys only when present.
- Auth kernel: `clippy_core::auth` (actor, authz denial bodies, bearer, boundary wrapper)
  landed from the agent fleet, lint-fixed (Resolution::Actor is boxed) — 89 core unit tests
  green (+1,694-case redaction replay). Route envelopes still answer via the implicit
  local-board actor; credentialed variants proxy.
- Peer classification (`clippy_core::boundary`) now gates `local_board`: loopback peers are the
  operator unless their ancestry belongs to an agent run (runnerd ancestor or run markers);
  inspection failure fails closed to the original. Note: `local_board` still requires a loopback
  Host, so LAN browsers (Host 192.168.1.x) proxy everything to the original — the board works
  1:1, but the Rust routes answer loopback clients only. The front door is running for the user
  at HOST=0.0.0.0 PORT=3102.
- Core crate `rust/core` (`clippy-core`): `js_json` (JSON.stringify, date and key-order rules,
  unit tested), `companies::list` (DB query mirrored from services/companies.ts), `db::url`
  (DATABASE_URL, config, or the embedded server's port from postmaster.pid), `health::report`
  (the local-board health report: git probes, backup-dir inspection, login policy; the native
  recovery summary is only ever `{}` in this envelope — verify before widening it).
- Launcher writes a handoff file (`CLIPPY_FRONT_DOOR_HANDOFF`) with home, config and db role.
  Backend now also carries home, config path, version and process start time for health.

## Known flaky original
- `get-api-announcements-current`: the original's announcements feed intermittently answers
  `null` (feed is date/network-dependent). It failed once at ~22:40 and passed on immediate
  rerun (1/1). It is noise in the original, not a port difference: rerun the case before
  investigating, and never "fix" it in the port. (2026-12-08, opencode)

## Open risks
- `routes/mod.rs` `local_board`: does NOT replicate the original's peer classification
  (local-agent-process-boundary). Same answer only while the front door is not started from an agent run.
- Rust `/api/health` answers `commit` from its own git probes and `version`/`serverVersion` from
  the original's health report captured at startup; matches the recording, not verified per-deploy.
- Rust routes set `x-powered-by: Express` and the `server-timing` name by hand; matches the
  recording, not verified against every edge.

## Environment note
`cargo` and `clippy` resolve to different rustc versions here (system 1.97.1 vs rustup stable
1.99.1). Lint with `env PATH=/usr/bin:/bin CARGO_TARGET_DIR=<fresh> /usr/bin/cargo clippy …`
so clippy runs the same compiler as the build; otherwise E0514 stale-artifact errors.

## Obligations
`rust-anything obligations . --check`: 51,166 blockers (no unit crate lists them). The lift
(`app lift`) cannot pass until most of the 1,200 routes are Rust or bound by the user.

## Next
1. ~~Ask the user the two replay decisions~~ done (2026-12-08, recorded in RULES.md).
2. Run-reads wave continues (overnight order): `GET /api/issues/:issueId/live-runs`
   (issue-run-presence, 404-only access), then `GET /api/heartbeat-runs/:runId/issues`
   (anti-oracle 200 [] for cross-tenant/missing), then `GET /api/companies/:companyId/live-runs`
   (inline join + dashboard run ids + execution projections + output silences), then
   `GET /api/agents/:id` (deepest branching — attempt last).
3. ~~Port `auth` W1–W3~~ done (2026-12-08 late): `clippy_core::auth` — actor.rs (implicit board,
   both bypasses, run-id passthrough), authz.rs (all denial bodies verbatim, incl. the doubled
   `details.code` oddity and the boardControlPage table), bearer.rs (401 messages), boundary.rs
   (per-socket memoization). Route envelopes still answer via the implicit local-board actor;
   credentialed variants proxy. Faithful deviations recorded: synchronous classification
   (no batch queue), 4-tuple memoization key, `dashboardConversationReadable` trait hook = true.
- Second-session additions: run detail `/events`/`/log` (run-detail envelope: the
  `readHeartbeatRunId` 400 and the access-gate 404 are ported; existing runs proxy because the
  detail decoration, output silences and the log store read the run engine's own state; events
  default+conversation views fully ported — `listEvents`, the Plan-receipt SQL projection,
  `redactEventPayload`, `redactCurrentUserValue` (`censorUsernameInLogs` from the singleton
  settings row), `redactForRun`; `plugin-panels` view proxies; kill switches
  HEARTBEAT_RUN_DETAIL/EVENTS/LOG). Company agent-commentary list + detail ported
  (`clippy_core::agent_commentary`: the zod query parse, the `commentary:view` ladder with the
  verbatim 403, the personal-conversation read condition, `Commentary not found` 404; agent
  actors and invalid zod queries proxy; switch AGENT_COMMENTARY). Wave-0 fillers:
  `clippy_core::agent_shared` (urlKey derivation, strict isUuidLike, legacy palette hash over
  UTF-16 units, avatar URLs, personal-inbox routing; 7 tests). Every wiring certified green:
  replay 1114/1114 after each route group. GET /api/agents/:id stays blocked (scope in MAP).
- Third-session additions: `GET /api/agents/:id` **unblocked and ported** (`clippy_core::agent_detail`:
  the full normalized row — schema-order public columns, `normalizeAgentPermissions` (CEO
  hiring-denial rule, low-trust markers), org-chain health (terminated/missing/cycle ancestors,
  paused-ancestor escalation warning), month spend, `chainOfCommand` walk, access state
  (membership + grants + task-assign source), adapter-config redaction; agent-only self-trust
  presets and restricted views proxy; switch AGENTS_DETAIL). `/agents/:id/config-revisions`
  list + detail (`clippy_core::config_revisions`: both snapshots through
  `redactRevisionSnapshot`; agent actors proxy; switch AGENT_CONFIG_REVISIONS). Provider-trace
  reads (400/404 envelopes + the empty `[]` metadata list with its
  `provider_trace.metadata_listed` receipt insert; object-store reads proxy; switches
  PROVIDER_TRACE/DOWNLOAD/TRACES). Chat-endpoint reads (the guard's identifier 400 +
  missing-endpoint 404; existing endpoints proxy; switches CHAT_ENDPOINT*). Every wiring
  certified green: replay 1114/1114 after each group. Core tests: 117 + the 1,694-case
  redaction replay.
- Sixth-session additions: auth W5 — `clippy_core::auth::credentials`: `verifyLocalAgentJwt`
  (HS256, per-instance/per-company derived key + raw-master legacy fallback with the disable
  env, all claims incl. the absent-vs-empty `responsible_user_id` distinction and the
  conditional iss/aud/instance checks), `mint_local_agent_jwt` for parity, board API keys
  (sha256-hex lookup, revoked/unexpired checks, `resolveBoardAccess`, the 60s/1000-entry
  `touchBoardApiKey` debounce, the key-restriction collapse forcing
  `isInstanceAdmin:false + ignoreInstanceAdmin`), agent API keys (state gates with the
  verbatim 401 messages, mandatory responsible-user 403 + `auth.agent_key_missing_responsible_user`
  audit row), the JWT chain (header-mismatch 422 `agent_jwt_run_id_mismatch` + audit row with
  the FK-guarded run_id, `loadAgentRunAuthentication` + the
  `agent_run_cancelled`/`conversation_turn_cancelled`/`agent_run_superseded` 403 family,
  responsible-user memberships, agent_jwt/board_key actors). Muse `authorizing_user_id`
  recheck stubbed to proxy (documented). No route wiring: no recorded case reaches these
  envelopes — the wiring point is `local_board`'s fallback (any request with an
  `Authorization: Bearer` header should consult `credentials::` before proxying once a
  recorded bearer case exists). Core tests: 132. Replay 1114/1114 unchanged.
- Fifth-session additions: `GET /api/companies/:companyId/chats` (empty-list envelope, switch
  COMPANY_CHATS; non-empty conversation lists proxy through the issue:read batch + read-state
  enrichment). Core tests: 125 + the 1,694-case redaction replay. Replay 1114/1114 after each
  wiring.
- Fourth-session additions: `GET /api/agents/:id/configuration` ported (`clippy_core::agent_configuration`:
  the spec view with the HMAC `configurationRevision` — HMAC-SHA256 over
  `agent-configuration-v1:` + the key-sorted canonical raw spec, keyed by the instance
  decision-signing key file (`decision-signing.key`, env CLIPPY_DECISION_SIGNING_SECRET);
  the recorded 588-byte body incl. the stamp matched on replay, switch
  AGENTS_CONFIGURATION). Auth W4 groundwork: `clippy_core::auth::session` — the signed
  session cookie (`[__Secure-]clippy-<id>.session_token`, encodeURIComponent, last-dot
  split, 44-char base64 signature, constant-time HMAC verify), the `auth_sessions` raw-token
  lookup joined with `auth_users` and expiry, and the session board actor
  (instance-admin flag + active memberships, source "session"). No route answers changed;
  the credentialed envelope wave consumes this.
- **Environment discovery (2026-12-09, safety-relevant):** port 54329 — the embedded-postgres
  port every record/replay start uses (config `embeddedPostgresPort`) — is held by a Dec-5
  leftover postgres (`rust/scratch/try2` data dir, PID 3580031) whose `paperclip` database IS
  the replay oracle: the recorded bodies live there (a `board_api_keys` fixture row
  `clp_board_a3f9…f607` / hash 956fa3b2…35ca, user `local-board`, was inserted there for the
  bearer wave). Ports 54330 (`~/leeroy/clippy` demo) and 54331 (**the user's real
  `~/.paperclip` instance**) are ALSO held. Consequence: any new record/replay start
  port-walks 54329→54330→54331 and can land the original on the user's real instance DB.
  Bearer-case recording is therefore BLOCKED (see MAP) until the leftovers are resolved by
  the user; killing 54329 breaks existing replay until cases are re-anchored. Do not kill
  54329/54330/54331 without the user. The W5 credentials kernel stays callable core
  (documented wiring point: bearer requests consult `credentials::` before the fallback
  proxies).
- Overnight additions (same wave): `GET /api/issues/:issueId/live-runs`
  (`clippy_core::issue_runs`: identifier/UUID resolution incl. the strict `isUuidLike`
  version/variant gate, dashboard-conversation privacy 404s; ISSUE_LIVE_RUNS switch — answers
  the exact `[]` only when no queued/running run exists, live-run cases proxy because the
  enrichment reads the run engine's in-process state), `GET /api/heartbeat-runs/:runId/issues`
  (`clippy_core::run_issues`: the anti-oracle `200 []` for missing/cross-tenant/unreadable,
  issuesForRun over the activity-log join with the personal-conversation read condition;
  RUN_ISSUES switch; local-implicit-board envelope only), `GET /api/companies/:companyId/live-runs`
  (empty-envelope: `[]` only when no live run and no padding/distinctTasks could add rows;
  COMPANY_LIVE_RUNS switch). `GET /api/agents/:id` deferred (see MAP ledger): needs the
  agent-config-read grant ladder, buildAgentDetail and self-trust presets.
