# Runtime dependencies: Rust replacements

Scope: the runtime (non-dev) `dependencies` of `server/package.json`, `cli/package.json` and the
in-scope workspace packages (`packages/shared`, `adapter-utils`, `db`, `mcp-server`,
`paperclip-runner`, `skills-catalog`, `teams-catalog`, `plugins/sdk`), per ADR-002
(rust/DECISIONS.md:16). UI-only deps are closed by ADR-003 (rust/DECISIONS.md:29).
Not covered here (other researchers): better-auth, embedded-postgres, drizzle-orm, the plugin
protocol, agent adapters and ACP (`acpx`, `@agentclientprotocol/*`, `@openai/codex`,
`opencode-ai`).

Method:
- Import counts come from a grep of `import ... from`, `import()` and `require()` over
  `server/src cli/src packages/{shared,adapter-utils,db,mcp-server,paperclip-runner,skills-catalog,plugins/sdk}/src`.
  Tests, `__tests__` and `dist` are excluded. `teams-catalog` has no npm runtime deps
  (packages/teams-catalog/package.json).
- Crate versions and dates come from the crates.io API (`https://crates.io/api/v1/crates/<name>`),
  queried 2026-12-05. "dl" is crates.io recent downloads (90 days).
- Where a claim rests on crate source, the crate tarball was downloaded and grepped. The file is
  cited.

Fit: **full** = a crate covers what Paperclip uses. **partial** = a crate covers part, and the
rest is listed. **none** = no crate; a reimplementation or a user decision is needed.
Risk: the chance that the port breaks the ADR-004 equivalence bar (rust/DECISIONS.md:39) or
ADR-005 compatibility (rust/DECISIONS.md:49), or that it costs a lot of work.

## Summary table

| Dep | Used by (non-test files) | Rust choice | Fit | Risk |
|---|---|---|---|---|
| express 5 (+ body parsers) | 162 server | axum 0.8.9 + tower-http 0.7.1 | full | high (route matching, error bodies) |
| zod 4 | 318 (server 192, shared 122, mcp-server, plugin-sdk) | serde + in-house zod-compatible validator; frozen JSON Schemas | none | **high** (400 bodies, MCP schemas) |
| commander 15 | 48 cli | clap 4.6.10 (with custom error/help) | partial | high (exit codes, help text) |
| @clack/prompts 1.7 | 24 cli | cliclack 0.5.7 | partial | medium (writes to stderr, not stdout) |
| picocolors | 37 cli, 1 adapter-utils | owo-colors / anstyle + ported detection | full | low (CI env enables colour) |
| dotenv 17 | 4 (server 3, cli 1) | port dotenv's parser (~60 lines); not dotenvy | partial | medium (dotenvy expands `$VAR`) |
| ws 8 | 5 server | axum `ws` (server) + tokio-tungstenite 0.30 (client) | full | low |
| multer 2 | 4 server | axum `multipart` (multer-rs 3.1) | full | medium (MulterError → 400/422 mapping) |
| compression | 1 server | tower-http `CompressionLayer` | full | low |
| light-my-request | 1 server | `tower::ServiceExt::oneshot` on the Router | full | low |
| detect-port 2 | 1 server | 40-line port of its algorithm | none (no crate matches) | low |
| open 11 | 1 server | open 5.4.5 | full | low |
| pino / pino-http / pino-pretty | 1 server | tracing + tracing-subscriber 0.3.23 | full (ADR-004/007) | none |
| chokidar 5 | 1 server | notify 9.0.0 + notify-debouncer-full 0.8.0 | full | low |
| tar-stream 3 | 4 server | tar 0.4.46 (+ flate2, zstd) in `spawn_blocking` | full | medium (header details) |
| smol-toml | 5 (adapter-utils 2, runner 3) | toml 1.2.3 (or toml_edit 0.25) | full | low |
| ajv 8 + ajv-formats | 11 (server 2, runner 9) | jsonschema 0.64.1 + ajv message mapper | partial | medium (error text in HTTP body) |
| acorn | 1 server | oxc_parser 0.161 | full | low |
| dompurify + jsdom | 3 server | quick-xml/html5ever allowlist walkers (ammonia does not fit) | partial | medium (security) |
| sharp | 4 server | image 0.25.10 + resvg 0.50 | partial | medium (bytes differ, fonts) |
| heif2jpeg | 1 server | libheif-rs 3.0 `embedded-libheif` + jpeg-encoder | full | medium (LGPL static link) |
| three (via shared/cliplab) | 2 shared, used by 1 server worker | port geometry with glam 0.34 | none | medium |
| tldts | 1 server | publicsuffix 2.3.0 `IcannList` | full | low |
| svix | 1 server | svix 2.11.2 `webhooks::Webhook` | full | low |
| posthog-node | 1 server | posthog 1.17.0 (official) | full | low |
| ssh2 | 1 server | russh 0.66.0 | full | low |
| @opentelemetry/api, resources, otlp-transformer (+ optional sdk-node/exporters) | 13 server | opentelemetry 0.33.1, opentelemetry-otlp, opentelemetry-proto, tracing-opentelemetry 0.34 | full | low |
| @sentry/node (optional peer) | 1 server | sentry 0.49.6 | full | low |
| @aws-sdk/client-s3 | 5 server | aws-sdk-s3 1.163.0 | full | medium (checksum defaults) |
| @aws-sdk/client-sts, client-signin | 1 server | aws-sdk-sts 1.130.0, aws-sdk-signin 1.38.0 | full | low |
| (hand-rolled SigV4 for Secrets Manager) | 1 server | aws-sdk-secretsmanager 1.130 or aws-sigv4 1.6.6 | full | low |
| @modelcontextprotocol/sdk 1.31 | 42 (mostly types) | rmcp 3.12.1 | full | medium (protocol version cap) |
| ai 7 + @ai-sdk/{openai,anthropic,google,xai,amazon-bedrock} + @openrouter/ai-sdk-provider | 3 server | thin reqwest clients per wire protocol | partial (no crate) | medium |
| chat + @chat-adapter/{slack,discord,teams,telegram,github} + @discordjs/ws | 58 server (~80k lines of chat code) | in-house chat core + slack-morphism / twilight / octocrab / reqwest | none for `chat`; partial per platform | **very high** |
| @photon-ai/advanced-imessage (+ @grpc/grpc-js, nice-grpc peers) | 7 + 1 server | tonic 0.14.9 + prost from the shipped `.proto` files | full | medium |
| @vercel/connect | 1 server | reqwest against `/v1/connect/*` + OIDC token | full | low |
| @1password/sdk | 2 server | no Rust SDK; `op` CLI, Node worker, or WASM core | none | **high** |
| postgres (postgres.js, patched) | 5 db | sqlx 0.9.1 (ADR-008) | full | medium (URL parsing, COPY) |
| json-schema-to-ts | 1 runner (type-only) | nothing; types are compile-time | n/a | none |
| react-markdown, remark-gfm (runner) | runner devtools UI only | stays in the devtools bundle (ADR-003) | n/a | none |

---

## HTTP server stack

### express ^5.1.0
- **Use:** imported by 162 server files. About 1,248 `router.get/post/put/patch/delete/all/use`
  calls sit in `server/src/routes` and `server/src/modules`, plus 132 `Router()`/`express.static`
  sites. Body parsers in use:
  - `express.json` with `verify: captureRawBody` (server/src/app.ts:574, :590)
  - `express.raw` (server/src/routes/companies.ts:110, :115;
    server/src/modules/external-agents/cloud-principal-http.ts:27)
  - `express.urlencoded({ extended: false, limit: "16kb" })` (server/src/routes/public-mcp.ts:75;
    server/src/routes/muse.ts:28)
  - `strict: true` JSON (server/src/routes/muse.ts:27)
  - the `trust proxy` setting (server/src/routes/access.ts:2605 comment)
- **Rust:** axum 0.8.9 (2026-04-14, tokio-rs, 190M dl) with tower-http 0.7.1, as fixed by ADR-007
  (rust/DECISIONS.md:67). Raw-body capture uses `axum::body::Bytes`, then `serde_json::from_slice`.
- **Fit:** full.
- **Traps:**
  - Express routing is case-insensitive and non-strict by default, so `/api/Foo/` matches
    `/api/foo`. No `app.set("case sensitive routing")` or `strict routing` call exists
    (`grep app.set(` finds only header sets at server/src/app.ts:734-744). axum matches
    exactly. The Rust app needs a lower-casing, trailing-slash-normalizing layer, or a recorded
    decision that those requests may now 404.
  - The default 404 is Express's HTML `Cannot GET /x`. body-parser's errors (413
    `entity.too.large`, 400 malformed JSON) have their own status mapping, and
    server/src/middleware/error-handler.ts:289-291 turns malformed JSON into a constant body.
    Each needs a golden test.
  - Express 5's query parser is `simple` (node `querystring`): `?a=1&a=2` gives an array. With
    `serde_urlencoded` a repeated key fails or keeps the last value.
    `axum_extra::extract::Query` (serde_html_form) handles repeats.
  - `req.ip` with `trust proxy` must reproduce Express's `proxy-addr` rules.

### multer ^2.4.0
- **Use:** 4 files. Each is `multer({ storage: memoryStorage(), limits: { fileSize, files: 1 } }).single(field)`
  (server/src/routes/assets.ts:94-100, :109; server/src/routes/companies.ts:88-90, :197;
  plus routes/issues.ts and routes/cases.ts).
- **Rust:** axum `multipart` feature, which wraps multer 3.1.0 (rwf2/multer, 2026-11-24).
- **Fit:** full.
- **Traps:**
  - Routes branch on `MulterError.code === "LIMIT_FILE_SIZE"` and return 422 with their own text
    (server/src/routes/assets.ts:123-131). Any other MulterError goes out as 400 with multer's
    own `err.message`, e.g. "Unexpected field" or "Too many files"; those strings must be copied
    verbatim.
  - multer counts `files` across the whole request. A second file part must give "Too many
    files", not be ignored silently.

### compression ^1.8.2
- **Use:** 1 file, server/src/middleware/static-ui-compression.ts:1-17. It applies only to the
  built UI, uses brotli quality 4, and skips responses that have a `Range` request header or a
  `Content-Range` response header.
- **Rust:** tower-http 0.7.1 `CompressionLayer` (features `compression-br`, `compression-gzip`,
  `compression-deflate`), with `.quality(CompressionLevel::Precise(4))` and a custom `Predicate`
  for the Range rule.
- **Fit:** full.
- **Traps:**
  - `compression` has a 1 kB default threshold. tower-http's `DefaultPredicate` uses `SizeAbove(32)`
    and also skips images and gRPC. Set the threshold explicitly.
  - Compressed bytes differ. That is not part of the bar, but `Content-Encoding` choice under
    equal q-values could differ. Test with `Accept-Encoding: gzip, deflate, br`.

### light-my-request ^6.6.0
- **Use:** server/src/services/public-mcp/capabilities.ts:3, :47. The public MCP tools call the
  REST API in-process: they build a fresh express app over the same `api` router and `inject`
  a request.
- **Rust:** `tower::ServiceExt::oneshot(router.clone(), request)` on the axum Router. This is
  native to axum.
- **Fit:** full.
- **Trap:** the prototype-cloning workaround at capabilities.ts:37-41 exists only because of
  Express. In Rust, inject the principal as a request extension, not through a global.

### detect-port ^2.1.0
- **Use:** server/src/index.ts:142, :661 (picks the embedded-Postgres port), :838 (picks the
  listen port, with `hostname`).
- **Algorithm** (node_modules/.pnpm/detect-port@2.1.0/.../dist/commonjs/detect-port.js:30-107):
  - Try `port`, `port+1`, … below `min(port+10, 65535)`.
  - Without a hostname, a port counts as free only if `listen()` succeeds on default,
    `0.0.0.0`, `127.0.0.1`, `localhost` and the machine's IP. ENOTFOUND and EADDRNOTAVAIL on
    `localhost` are ignored.
  - After 10 failures it falls back to port 0, a random port.
- **Rust:** no crate reproduces this. portpicker 0.1.1 was last updated in 2021; port_check and
  port-selector have different search rules. Write about 40 lines on
  `std::net::TcpListener::bind`.
- **Fit:** none as a crate; trivial to port.
- **Trap:** the "+10, then random" rule is user-visible. The startup banner and the
  `authPublicBaseUrl` rewrite (index.ts:841-843) use the port it picks.

### open ^11.0.4
- **Use:** server/src/index.ts:2199. Opens the browser when `PAPERCLIP_OPEN_ON_LISTEN=true`.
- **Rust:** open 5.4.5 (Byron/open-rs, 2026-10-22). **Fit:** full.

### pino ^10, pino-http ^11, pino-pretty ^13
- **Use:**
  - pino and pino-http are imported only in server/src/middleware/logger.ts:1-4.
  - pino-pretty is loaded as a transport target string (`target: "pino-pretty"`,
    server/src/__tests__/logger-tz.test.ts:64) with `translateTime: "SYS:HH:MM:ss"`.
- **Rust:** tracing + tracing-subscriber 0.3.23 (ADR-007). The log format is free under ADR-004.
- **Fit:** full. **Risk:** none, unless an operator's tooling parses the JSON log lines.

### ws ^8.22.0
- **Use:** 5 files.
  - Servers with `noServer: true` + `handleUpgrade`: live events
    (server/src/realtime/live-events-ws.ts:265, `maxPayload: 64*1024`, ping at :278) and the
    terminal (server/src/realtime/environment-custom-image-terminal-ws.ts:495, :760).
  - Clients:
    - runner PRP outbound (server/src/realtime/runner-prp-outbound.ts:242-246): custom headers,
      `followRedirects: false`, `perMessageDeflate: false`, `maxPayload`.
    - browser-use CDP viewport (server/src/services/browser-use-viewport.ts:59-67).
    - AgentMail (server/src/services/email-channels.ts:2026-2028, Bearer header).
- **Rust:** axum `ws` feature for servers. tokio-tungstenite 0.30.0 (2026-07-11) for clients,
  with `WebSocketConfig::max_message_size`.
- **Fit:** full.
- **Trap:** tungstenite has no permessage-deflate. Its feature list in 0.30.0 contains only TLS
  and handshake features. ws clients offer deflate by default. The browser-use and AgentMail
  clients will now talk uncompressed. That works, with more bandwidth. The ws servers default
  to no deflate, so nothing changes there.

---

## Validation and schemas

### zod ^4.6.6
- **Use:** 318 files (server 192, shared 122, mcp-server 1, plugin-sdk 3). Counts over the
  in-scope sources:
  - `z.object` 2,132 · `z.enum` 864 · `.strict()` 1,111 · `.parse(` 1,738 · `.safeParse(` 494
  - `.refine(` 221 · `.superRefine(` 112 · `.transform(` 66 · `z.coerce` 93
  - `.datetime(` 166 · `.uuid()` 649 · `z.discriminatedUnion` 53 · `z.toJSONSchema` 23
- **Where the output leaves the process:**
  1. **HTTP 400 bodies.** The error handler returns the raw zod issue array:
     `{ error: "Validation error", details: zodIssues }` (server/src/middleware/error-handler.ts:50-57,
     :281-286). Each issue has zod v4's `code`, `path`, `message` and code-specific keys
     (`expected`, `origin`, `minimum`, `inclusive`, `format`, `values`, `keys`, …). The
     messages are zod v4 English text, e.g. `Invalid input: expected string, received number`.
  2. **MCP tool `inputSchema`s** come from `z.toJSONSchema(...)`:
     - server/src/routes/public-mcp.ts:96
     - server/src/services/public-mcp/dot-runner.ts:50
     - server/src/modules/external-agents/dot.ts:645
     - server/src/services/railway.ts:95, with `target: "draft-7", io: "input"`
     - server/src/services/project-tools.ts:14
     - server/src/services/chat-github-tools.ts:108

     These reach MCP clients in `tools/list` bodies.
- **Rust:** no crate reproduces zod's issue format or `toJSONSchema` output.
  - serde gives parsing.
  - garde 0.23 and validator 0.21 give rule checks, but with their own error shapes.
  - schemars emits different JSON Schema: `$defs` naming, `additionalProperties`, nullable
    encoding.
- **Fit:** none.
- **Recommendation:** two in-house pieces.
  - (a) A small `zodish` validation module that builds zod-v4-shaped issues for the primitives
    actually used: type, too_small, too_big, invalid_format, invalid_value,
    unrecognized_keys, invalid_union, custom. Golden tests are recorded from the TS app.
  - (b) Freeze each `z.toJSONSchema` output as a JSON file generated by the TS build, and embed
    it with `include_str!`, so `tools/list` is byte-identical.

  `.refine`/`.superRefine` messages are hand-written in the TS code and port as plain strings.
- **Traps:**
  - Issue order and `path` arrays matter. zod reports all issues, not just the first.
  - `.strict()` objects report one `unrecognized_keys` issue that lists every extra key.
  - `z.coerce` and `.transform` change the parsed value. serde must reproduce those coercions,
    e.g. `"1"` → 1 for query params.
  - `.datetime()` accepts only ISO with `Z` unless `offset: true`; chrono's `DateTime` parsing
    is laxer.
  - `sanitizeSecretSensitiveResponse` (error-handler.ts:285) runs on the issues and must be
    ported too.

### ajv ^8.20.0 + ajv-formats ^3.0.1
- **Use:** 11 files.
  - Server:
    - plugin instance config validation (server/src/services/plugin-config-validator.ts:77-95).
      It uses `allErrors`, all ajv-formats, and a no-op custom `secret-ref` format. Its errors
      come out as `{ field: instancePath || "/", message: err.message }`, and
      server/src/routes/plugins.ts:2422-2426 returns them as `fieldErrors` in the HTTP
      response.
    - the native REST tool catalog (server/src/services/native-rest-client.ts:132, `strict: false`).
  - Runner: draft-07, 2019-09 and 2020-12 dialects for MCP tool input schemas
    (packages/paperclip-runner/src/drivers/tool-input-schema.ts:2-28). The runner also logic
    branches on `keyword`, `instancePath` and `schemaPath`
    (packages/paperclip-runner/src/drivers/tool-input-error.ts:15;
    packages/paperclip-runner/src/drivers/opencode/mcp-bridge.ts:400). It ships a 1.1 MB
    ajv-standalone generated module
    (packages/paperclip-runner/src/protocol/generated/standalone-validators.ts).
- **Rust:** jsonschema 0.64.1 (Stranger6667, 2026-12-02, 52M dl). It supports drafts 4, 6, 7,
  2019-09 and 2020-12, custom formats, and errors with `instance_path`, `schema_path` and `kind`.
- **Fit:** partial. Validation semantics match; error **messages** do not. ajv says
  `must have required property 'x'`, and jsonschema says `"x" is a required property`. Write
  a mapper from `ValidationErrorKind` to ajv's message templates, about 30 keywords. The
  standalone generated module is replaced by compiling the checked-in schemas at start-up.
- **Traps:**
  - ajv-formats defaults to `full` mode. jsonschema has its own email, uri and date-time regexes,
    so edge cases differ. Validate formats explicitly (`should_validate_formats(true)`).
  - ajv's `instancePath` is a JSON Pointer with `~0`/`~1` escapes. jsonschema's `Location`
    renders the same way; confirm with tests.
  - ajv counts string length in code points (`ucs2length`), as jsonschema does.

### acorn 8.18.0
- **Use:** server/src/services/native-runtime/stopped-codex-turn.ts:1, :14-55. It parses a Codex
  "code mode" JavaScript completion script (ES2022 module) and accepts exactly two statements:
  `const x = await tools.paperclip_finish(<literal>); text(x);`. It then extracts the literal
  argument as JSON, with node, depth, `__proto__` and duplicate-key guards. No JS is evaluated.
  The result is used to decide whether a stopped Codex turn can be continued safely.
- **Rust:** oxc_parser 0.161.0 (oxc-project, 2026-11-30). It parses ES2022+ into a typed AST
  (`VariableDeclaration`, `AwaitExpression`, `ObjectExpression`, …). swc_ecma_parser 48.1.1 is
  the alternative.
- **Fit:** full.
- **Traps:**
  - acorn with `ecmaVersion: 2022` rejects newer syntax that oxc accepts. Harmless for a
    closed-shape check, but scripts acorn would refuse must also be refused.
  - Number literal values must follow JS: `1e400` → `Infinity`, which then fails to serialise.
  - String escape decoding must match. Use oxc's `StringLiteral.value`, not the raw text.
  - Array holes (`[,1]`) yield `null` elements in acorn; the TS treats them as non-literal and
    throws.

### smol-toml ^1.9.1
- **Use:** 5 files.
  - Read-modify-write of Codex `config.toml`, inserting an `otel` table and
    `features.shell_snapshot = false`:
    - packages/adapter-utils/src/codex-observability-home.ts:54-56
    - packages/adapter-utils/src/codex-observability-profile.ts:43-45
    - packages/paperclip-runner/src/drivers/agent-observability.ts:51-62
  - Read-only parsing in runtime-context-materializer.ts:16 and codex/codex-startup-trust.ts:13.
- **Rust:** toml 1.2.3 (spec 1.1.0, 2026-11-25), or toml_edit 0.25.21 to keep the user's
  comments.
- **Fit:** full.
- **Traps:**
  - smol-toml `stringify(parse(x))` drops comments and reorders into its own layout. toml_edit
    keeps them, which is better for the user but byte-different. Codex is the consumer, so
    semantics are what matter.
  - smol-toml parses dates as `TomlDate` objects and large integers as numbers; toml keeps
    `Datetime` and i64. Round-trips stay lossless in Rust.
  - Inline-table vs `[table]` output layout differs. Only Codex reads it.

### json-schema-to-ts ^3.1.1
- **Use:** `import type { FromSchema }` in packages/paperclip-runner/src/protocol/replay-contract.ts:2.
  It is compile-time only. **Rust:** none needed; typify could generate structs if wanted.

---

## CLI

### commander ^15.0.0
- **Use:** 48 cli files. Method counts:
  - `.option` 814 · `.command` 458 · `.argument` 307 · `.requiredOption` 88
  - `.exitOverride` 21 · `.configureOutput` 20 · `.addOption` 6 · `.enablePositionalOptions` 3
  - `.hook` 2 · `.version` 1 · `.addHelpText` 1
- **Rust:** clap 4.6.10 (2026-11-24, 318M dl) with the builder API, since the tree is built at
  run time.
- **Fit:** partial. Parsing semantics are covered; output and exit codes are not.
- **Traps** (ADR-004 requires the same stdout and exit codes):
  - **Exit codes:** clap exits **2** on usage errors (`clap::Error::exit`); commander exits
    **1**. Use `try_get_matches_from`, then map the error to commander's text and exit 1.
  - **Error text:** commander writes `error: unknown option '--x'`,
    `error: missing required argument 'id'` and `error: option '--x <v>' argument missing` to
    stderr. clap's wording differs, and it adds `Usage:`/`For more information` tails. The 20
    `configureOutput` sites customise this and must be read one by one.
  - **Help text** goes to stdout and its layout differs completely. Either render help with a
    commander-style formatter or get the user's OK to let `--help` differ.
  - `--no-foo` negation, variadic `<items...>`, `enablePositionalOptions` and
    `passThroughOptions` semantics must be checked command by command.

### @clack/prompts ^1.7.0
- **Use:** 24 cli files (`import * as p`). Call counts:
  - `p.log.message` 78 · `isCancel` 55 · `cancel` 31 · `log.success` 24 · `outro` 22
  - `confirm` 22 · `text` 21 · `log.warn` 19 · `select` 17 · `log.info` 17 · `log.error` 14
  - `spinner` 13 · `log.step` 13 · `intro` 13 · `note` 12
- **Rust:** cliclack 0.5.7 (fadeevab, 2026-10-30), a deliberate Rust port of @clack/prompts. It
  has intro, outro, outro_cancel, input, password, select, multiselect, confirm, spinner, note
  and the `log::{info, warning, error, success, step, remark}` family.
- **Fit:** partial.
- **Trap:** cliclack writes **every** prompt and log line to **stderr** (`Term::stderr()`;
  cliclack-0.5.7/src/lib.rs:327, src/prompt/interaction.rs:61). @clack/prompts writes to
  **stdout** by default (13 `process.stdout` references in @clack/prompts@1.7.0/dist/index.mjs,
  no `process.stderr`). Under ADR-004, `p.log.*` lines on stdout are part of the output, so
  cliclack needs a small patch or wrapper that writes the log and note functions to stdout.
  Glyphs and colours otherwise match closely.

### picocolors ^1.1.1
- **Use:** 37 cli files and 1 adapter-utils file.
- **Rust:** owo-colors or anstyle, with a direct port of picocolors' detection rule
  (picocolors.js:2-4):
  - colour is off if `NO_COLOR` is set or `--no-color` is in argv;
  - otherwise it is on if `FORCE_COLOR`, `--color`, win32, (stdout is a TTY and
    `TERM != dumb`), or **`CI` is set**.
- **Fit:** full.
- **Trap:** `CI=1` turns colour on even when piped. Crates such as `supports-color` and
  `anstream` do not do that, so stdout bytes would differ in CI recordings.

### dotenv ^17.4.2
- **Use:** 4 files.
  - `config({ path, override: false, quiet: true })`: server/src/config.ts:40, :52 and
    cli/src/config/env.ts:61.
  - `parse(contents)`: cli/src/config/env.ts:22, server/src/startup-banner.ts:84 and
    server/src/services/workspace-instance-cleanup.ts:47, :202.
- **Rust:** port dotenv's ~60-line `parse` (its `LINE` regex in lib/main.js) rather than use
  dotenvy 0.15.7 (last released 2023-03-22).
- **Fit:** partial for dotenvy.
- **Traps:**
  - dotenvy performs **`$VAR` / `${VAR}` substitution** (dotenvy-0.15.7/src/parse.rs:11-171,
    `substitution_data`, `SubstitutionMode`). npm dotenv does not. A secret containing `$`
    would be silently changed.
  - dotenvy has no backtick-quoted values (no backtick handling in parse.rs). npm dotenv
    supports them.
  - npm dotenv expands `\n` only inside double quotes.
  - `override: false` means existing env wins; keep that.

### three 0.185.1, and why the CLI ships it
- **Use:**
  - `packages/shared/src/cliplab/renderer.ts:4` and `svg-snapshot.ts:2` (`import * as THREE`).
    These come from the vendored ClipLab character renderer (packages/shared/src/cliplab/PROVENANCE.md).
  - The server uses it in exactly one place, the agent avatar worker:
    server/src/services/agent-avatar-worker.ts:3-12. It calls
    `renderAgentSvg(appearance, size, scale, pose, muted, view)` (packages/shared/src/cliplab/static.ts:7-17).
  - `renderAgentSvg` builds three.js meshes (`SphereGeometry`, `CapsuleGeometry`,
    `LatheGeometry`, `BufferGeometry`, `Matrix`/`Vector`/`Quaternion` math,
    `OrthographicCamera`), projects them, and serialises them to SVG paths with no WebGL. sharp
    then rasterises the SVG to PNG.
  - three-using cliplab code is about 3.3k lines.
- **Why the CLI ships it:**
  - `three` is a runtime dependency of `@paperclipai/shared` (packages/shared/package.json:60).
  - scripts/generate-npm-package-json.mjs:30-40, :53-55 inlines **every** external dependency of
    the bundled workspace packages into the published `paperclipai` package.json, `shared`
    included.
  - esbuild tree-shakes it away: cli/dist/index.js has no `from "three"`, and cli/src never
    imports cliplab.
  - So three is a dead packaging artifact for the CLI and is irrelevant to the Rust CLI.
- **Rust:** no three.js equivalent is needed. Port the geometry generators and the projection
  in `renderer.ts` and `svg-snapshot.ts` with glam 0.34.3. three's sphere, capsule and lathe
  vertex formulas are short and deterministic. Rasterise with resvg (see sharp).
- **Fit:** none (a reimplementation).
- **Traps:**
  - Floating-point formatting in the SVG must match JS `Number.prototype.toString` to get the
    same SVG. Use ryu-js-style formatting, e.g. the `ryu-js` crate. The PNG will differ anyway
    (see sharp).
  - PROVENANCE.md says the cap-v1 artwork is frozen, so a golden-SVG test suite per appearance
    and pose is cheap to record.

---

## Media

### sharp ^0.35.4
- **Use:** 4 files.
  1. Avatar upload (server/src/services/agent-profile-avatar.ts:12-29):
     - sniff PNG, JPEG or WebP, then `sharp(bytes, { limitInputPixels: 16_777_216, failOn: "warning" })`;
     - `metadata()` must give format png, jpeg or webp with `pages == 1`;
     - then `.rotate()` (EXIF auto-orient), `.resize(512, 512, { fit: "inside", withoutEnlargement: true })`
       and `.png()`.
  2. Org chart (server/src/routes/org-chart-svg.ts:770-776): SVG → PNG at `density: 144`,
     resized to a fixed size.
  3. Avatar worker (server/src/services/agent-avatar-worker.ts:10-12): SVG → PNG, with
     `flatten({ background })` for the dark variant.
  4. Photon media (server/src/services/photon/media.ts:79-95): `metadata()` only, to bound
     pixels (width × height × pages) and check that the format matches the content type
     (jpeg, png, webp, gif).
- **Rust:**
  - image 0.25.10 (image-rs, 2026-03-10) for decode and metadata, with `Limits` for the pixel
    cap, `ImageDecoder::orientation()` + `DynamicImage::apply_orientation` for EXIF, and
    `imageops::resize` with Lanczos3.
  - resvg/usvg 0.50.0 (linebender, 2026-11-11) for SVG → PNG.
  - GIF frame count via `image::codecs::gif::GifDecoder::into_frames().count()`. Animated WebP
    via `WebPDecoder::has_animation()`.
- **Fit:** partial.
  - No `failOn: "warning"` strictness: libvips rejects truncated or slightly corrupt JPEGs that
    image may accept. Add explicit checks.
  - SVG text needs fonts. sharp uses librsvg + fontconfig; resvg uses fontdb with
    `system-fonts`. If the org chart SVG has `<text>`, glyph shapes and line metrics differ, so
    bundle the font.
- **Traps:**
  - **Output bytes differ.** libvips' PNG encoder (zlib level 6, its own filters) and the image
    crate's encoder give different bytes and different sha256s for the stored avatar asset.
    Pixels after Lanczos resize differ slightly too.
  - Equivalence must compare decoded images within a tolerance, or the user must accept
    byte-different images. This needs a normalisation rule in `app record`.
  - sharp's `density: 144` maps to resvg `Options { dpi: 144 }` plus a scale transform.

### heif2jpeg 0.1.6
- **Use:** server/src/services/photon/media.ts:102-130. It converts HEIF to a JPEG preview (quality
  80) in a child Node process with a 10 s deadline and a byte cap. Dimensions are pre-validated
  by a hand-written box parser (media.ts:60-71).
- **What it is:** a napi-rs Rust crate (github.com/photon-hq/heif2jpeg, Cargo.toml: `napi`,
  `jpeg-encoder = "0.6"`, cmake build). It wraps libheif and libde265 git submodules
  (.gitmodules).
- **Rust:** libheif-rs 3.0.0 with the `embedded-libheif` feature, which builds libheif from source
  (libheif-sys 5.3.2+1.23.7), plus jpeg-encoder 0.7.1. That is the same stack heif2jpeg uses.
- **Fit:** full.
- **Traps:**
  - libheif and libde265 are **LGPL-3.0**. Statically linking them into the single Rust
    binary has licence obligations; dynamic linking or a separate helper binary avoids them.
  - Keep the subprocess or thread isolation and the deadline. Converting in-process with C
    code removes the crash isolation that the TS code gets from a child process.

---

## Archives, files, hosts

### tar-stream 3.2.0
- **Use:** 4 files.
  - **Skill packages** (server/src/services/skill-package-files.ts:97-140):
    - Write: entries sorted with `localeCompare`; `type: "file"`; mode 0o555 or 0o444;
      `mtime: new Date(0)`; uid and gid 0; piped through gzip level 3 and a sha256 digest.
    - Read: rejects any entry whose `type`, `size` or `mode` differs from the manifest.
  - **Native harness backups** (server/src/services/native-runtime/native-harness-backup-archive.ts:52-122):
    directory, file and symlink entries with mode masking and safe-link checks.
  - **OCI layers** (server/src/services/native-runtime/retained-provider-pack-oci.ts:70-93):
    strips `./`; files only.
  - **Retained provider packs**: `.tar.zst` with Node's `createZstdDecompress`
    (retained-provider-pack-source.ts:138).
- **Rust:** tar 0.4.46 (2026-05-18, 92M dl), run in `spawn_blocking`, with flate2 1.1.11 for gzip
  and zstd 0.14.5. tokio-tar was last released in 2023; async-tar 0.7.0 is an alternative.
- **Fit:** full.
- **Traps:**
  - **Archive bytes differ from Node's.** The skill-package sha256 is computed over the produced
    bytes and stored in the receipt (server/src/services/skill-package-store.ts:519-534), so
    Rust archives are self-consistent and old Node archives stay readable. Nothing compares a
    new archive's hash with a Node-made one. **Confirm no dedupe-by-hash** before relying on
    this.
  - tar-stream writes USTAR headers and PAX records for long names. The tar crate's `Builder`
    defaults to GNU headers with `././@LongLink` entries for names over 100 bytes. The Node
    reader (for shadow mode or switching back) handles both, but `Header::new_ustar()` keeps the
    format identical.
  - Mode checks: tar-stream's `header.mode` is the 12-bit permission value; the tar crate's
    `Header::mode()` returns the same.
  - `type: "file"` covers both `'0'` and `'\0'` type flags. Map both, as tar-stream does.
  - JS `localeCompare` sort order is ICU collation, not byte order. It affects only archive
    byte order; use byte order in Rust and document it.

### chokidar ^5.0.0
- **Use:** server/src/services/plugin-dev-watcher.ts:219-265. Dev-mode plugin hot reload with
  `ignoreInitial`, `awaitWriteFinish { stabilityThreshold: 200, pollInterval: 100 }` and an
  `ignored` callback. On `"all"` events only the path is used, debounced.
- **Rust:** notify 9.0.0 + notify-debouncer-full 0.8.0 (2026-11-21).
- **Fit:** full.
- **Traps:**
  - chokidar's `awaitWriteFinish` polls file size until it is stable for 200 ms. A 200 ms
    debouncer is close but not identical: a large `npm build` writing for longer than 200 ms
    between chunks may fire early.
  - Event names differ (add/change/unlink vs `EventKind`), but the code ignores them.

### tldts 7.4.10
- **Use:** server/src/services/connector-telemetry.ts:108-114. `parse(host, { allowPrivateDomains: false })`,
  then `isIp`, `isIcann`, `domain` and `publicSuffix` give the telemetry `server_domain`.
- **Rust:** publicsuffix 2.3.0. It has `IcannList`, which ignores private rules
  (publicsuffix-2.3.0/src/lib.rs:245-294).
- **Fit:** full.
- **Traps:**
  - The `psl` crate (2.1.271) always applies private rules, so `foo.github.io` → `foo.github.io`
    where tldts gives `github.io`. Do not use psl here.
  - Pin the PSL snapshot to tldts 7.4.10's list for recordings; results drift with list
    updates.

### ssh2 ^1.17.0
- **Use:** server/src/realtime/environment-custom-image-terminal-ws.ts:424-478. A client with
  `username` only (auth method "none", Daytona-style), `hostHash: "sha256"` with a
  `hostVerifier`, `readyTimeout` 20 s and keepalive 15 s × 3. It opens
  `shell({ term, cols, rows }, { env })`.
- **Rust:** russh 0.66.0 (warp-tech, 2026-12-04): `authenticate_none`, `request_pty`,
  `set_env`, `request_shell`, `window_change`, and `check_server_key` for host verification.
- **Fit:** full.
- **Trap:** ssh2's `hostHash: "sha256"` passes the **hex** sha256 of the raw host-key blob. In
  russh, compute `hex(sha256(key.to_bytes()))` to match the stored fingerprints. It is not the
  base64 `SHA256:` OpenSSH form.

---

## Webhooks, analytics, telemetry

### svix 1.76.1
- **Use:** server/src/services/agentmail-api.ts:2, :185-190. `new Webhook(secret).verify(body, headers)`
  for AgentMail webhooks.
- **Rust:** svix 2.11.2 (official, svix/svix-webhooks, 2026-11-30), `svix::webhooks::Webhook::new(secret)?.verify(payload, &headers)`.
- **Fit:** full. Same `whsec_` secret format and 5-minute tolerance.

### posthog-node 5.38.2
- **Use:** server/src/services/posthog-direct/transport.ts:64-71, Cloud only.
  `new PostHog(token, { host, flushAt: 50, flushInterval: 10_000, disableGeoip: true })`, then
  `capture` (with `$groupidentify` sent as a capture, :149-161), `flush` and `shutdown`.
- **Rust:** `posthog` 1.17.0, the official SDK; `posthog-rs` 1.17.0 is now a compatibility shim
  (posthog-rs-1.17.0/Cargo.toml:24). It has `flush_at`, `flush_interval_ms` and `disable_geoip`
  (posthog-1.17.0/src/client/transport_queue.rs:192, :422;
  src/client/stateful/producer.rs:155-294).
- **Fit:** full.

### @opentelemetry/api ^1.9.0, resources 2.10.0, otlp-transformer 0.221.0 (+ optional peers)
- **Use:**
  - `trace.getTracer`, spans, `SpanStatusCode` and context in 12 files (timing helpers,
    `plugin-worker-manager.ts:74`).
  - server/src/instrumentation.ts:477-530 lazily loads the optional `sdk-node`,
    `auto-instrumentations-node` and the OTLP exporters (grpc, http/protobuf or http/json,
    :360-388) when the operator sets an endpoint.
  - `otlp-transformer`'s `ProtobufTraceSerializer`/`ProtobufLogsSerializer` build a test
    payload for a user's collector (server/src/services/agent-observability-test.ts:3, :55-93).
- **Rust:** opentelemetry, opentelemetry_sdk and opentelemetry-otlp 0.33.1 (grpc-tonic,
  http-proto and http-json), tracing-opentelemetry 0.34.0, and opentelemetry-proto 0.33.1 + prost
  for the test payload.
- **Fit:** full.
- **Trap:** Node auto-instrumentation produces http, express and pg spans with specific names.
  Rust spans will be named differently; that is not part of the bar, but dashboards keyed on
  names break.

### @sentry/node 10.71.0 (optional peer, not in the task list)
- **Use:** server/src/sentry.ts:544-579. Dynamic import, gated on exact-version.
- **Rust:** sentry 0.49.6. **Fit:** full.

---

## Cloud SDKs

### @aws-sdk/client-s3 ^3.1141.0
- **Use:** 5 files. `S3Client` with `endpoint`, `forcePathStyle` and `maxSockets`
  (server/src/storage/s3-provider.ts:139-153). Commands used:
  - Put/Get/Head/Delete Object
  - ListObjectsV2, ListObjectVersions, ListMultipartUploads
  - Create/UploadPart/Complete/Abort multipart (server/src/storage/s3-multipart.ts:1)

  Custom middleware handles timeout retries and credential refresh
  (s3-request-timeout-retry.ts, s3-credential-refresh.ts). `S3Client` is also used only to borrow
  the default credential chain (server/src/secrets/aws-secrets-manager-provider.ts:221-224).
- **Rust:** aws-sdk-s3 1.163.0 + aws-config 1.13.4.
- **Fit:** full.
- **Trap:** both SDKs now send default CRC32 flexible checksums. S3-compatible stores (older
  MinIO, R2, Ceph) can reject them. Match the JS client's
  `requestChecksumCalculation`/`responseChecksumValidation` behaviour and keep `force_path_style`.

### Secrets Manager (hand-rolled, no npm dep)
- **Use:** server/src/secrets/aws-secrets-manager-provider.ts:177-206, :308, :418. Hand-written
  SigV4 with `x-amz-target: secretsmanager.*`.
- **Rust:** aws-sdk-secretsmanager 1.130.0, or keep the request shape and sign with aws-sigv4
  1.6.6. **Fit:** full.

### @aws-sdk/client-sts ^3.1171.0, @aws-sdk/client-signin ^3.1171.0
- **Use:** server/src/services/connectors/aws/mcp-credentials.ts:7-8, :171-194:
  AssumeRoleWithWebIdentity, AssumeRole, GetFederationToken and Signin's
  `CreateOAuth2TokenWithIAM`.
- **Rust:** aws-sdk-sts 1.130.0 and aws-sdk-signin 1.38.0 (both awslabs/aws-sdk-rust, Nov 2026).
  **Fit:** full.

### @vercel/connect 2.3.3
- **Use:** server/src/services/vercel-connect.ts:1-17: `getConnectorMetadata`,
  `startAuthorization`, `getTokenResponse`, `revokeToken`, `deleteTokenCacheEntry` and the
  error classes.
- **What it is:** a thin HTTP client (Apache-2.0, github.com/vercel/vercel `packages/connect`).
  Its endpoints:
  - `GET /v1/connect/connectors/…`
  - `POST /v1/connect/authorize/…`
  - `POST /v1/connect/install/…`
  - `POST`/`DELETE /v1/connect/token/…`

  It authenticates with a Vercel OIDC token from `@vercel/oidc` (`dist/connector.js:14-18`,
  `token.js:58-85`, `authorization.js:17-37`).
- **Rust:** reqwest. Read `VERCEL_OIDC_TOKEN` as `@vercel/oidc` does, including its refresh path.
- **Fit:** full. **Trap:** the in-process token cache that `deleteTokenCacheEntry` clears must
  be reproduced.

### @1password/sdk 0.5.0
- **Use:**
  - server/src/services/connectors/onepassword/sdk.ts:1-25:
    `createClient({ auth: serviceAccountToken, integrationName, integrationVersion })`, then:
    - `vaults.list`
    - `items.list/get/create/put/archive/delete`
    - `secrets.resolve(op://…)`
  - It runs in a `worker_thread` (onepassword/client.ts:39-42; worker.ts:1-7).
  - The JSON result goes back to the MCP tool with the token redacted.
- **What it is:** a JS wrapper over a closed-source **WASM** core (`@1password/sdk-core` →
  `nodejs/core_bg.wasm`). 1Password publishes SDKs for **Go, JavaScript and Python** only
  (https://www.1password.dev/sdks). Service-account access has no public REST API. The
  Connect server REST API is a different, self-hosted product. The crates.io hits
  (`onepassword-sdk-unofficial` 0.3.1, 1,074 dl; `corteq-onepassword` 0.1.5) are tiny and
  unofficial.
- **Fit:** none.
- **Options:**
  - (a) Shell out to the official `op` CLI with `OP_SERVICE_ACCOUNT_TOKEN`. It covers every
    operation used, but its JSON shapes differ from the SDK's, and those shapes reach MCP
    tool results.
  - (b) Keep a Node worker running `@1password/sdk`, like the ADR-009 plugin workers; Node is
    required only when the 1Password connector is configured.
  - (c) Host `core_bg.wasm` in wasmtime 51 and reimplement the wasm-bindgen JS glue. This is
    fragile and probably against the licence.

---

## AI provider SDKs

### ai 7.0.130, @ai-sdk/openai 4.0.86, @ai-sdk/anthropic 4.0.78, @ai-sdk/google 4.0.93, @ai-sdk/xai 5.0.20, @ai-sdk/amazon-bedrock 5.0.113, @openrouter/ai-sdk-provider 3.1.0
- **Use:** 3 files, all non-streaming and single-shot.
  1. server/src/services/fast-response-provider.ts:96-160, :229-270.
     - `generateText({ model, system, prompt, maxOutputTokens, maxRetries: 0, abortSignal, providerOptions })`
       over six routes.
     - Routes: OpenAI Responses or Chat; Anthropic Messages (apiKey or Bearer); Google
       `:generateContent`; xAI `/v1/responses`; Bedrock (`/model/{id}/converse` with an
       **API key** as Bearer); OpenRouter `/chat/completions` with
       `extraBody.provider.sort = "latency"`, `reasoning: { effort: "low", exclude: true }` and
       `usage.include`.
     - Per-provider reasoning or thinking options at :232-252.
     - A guarded `fetch` adds OpenRouter attribution headers, strips auth when `auth: "none"`,
       and sets `redirect: "error"` (:102-116).
  2. server/src/services/prompt-injection-provider.ts:77-117 (OpenRouter `generateText`).
  3. server/src/services/decision-model-provider.ts:44-90. `experimental_decide` with
     `createOpenAI().decisionModel()` hits OpenAI **`POST /decisions`**
     (@ai-sdk/openai dist/index.js:35-140, request body `{ model, input, questions[] }`).
     `createOpenRouter().evaluationModel()` hits OpenRouter `/decisions`
     (@openrouter/ai-sdk-provider dist/index.js:5734).

  All three salvage token usage from `APICallError.responseBody` on failure
  (decision-model-provider.ts:73-80; prompt-injection-provider.ts:108-110).
- **Rust options:**
  - async-openai 0.43.0, which is OpenAI only.
  - genai 0.7.7 and rig-core 0.47.2, multi-provider. None supports `/decisions`, Bedrock
    API-key Bearer auth, OpenRouter's `extraBody` and attribution, or raw-body capture on errors
    together.
  - aws-sdk-bedrockruntime 1.158.0 exists, but SigV4-first.
- **Fit:** partial; no crate covers the set.
- **Recommendation:** per ADR-011, thin reqwest clients for the five wire protocols actually
  used: OpenAI Responses/Chat (also xAI and OpenRouter), Anthropic Messages, Gemini
  generateContent, Bedrock Converse and `/decisions`. Each is one non-streaming POST, about
  100–200 lines each, with `redirect::Policy::none()`.
- **Traps:**
  - The `ai` SDK normalises usage (`inputTokens`/`outputTokens`, cached and reasoning tokens) and
    `finishReason` (`"stop"` gates verdict parsing at prompt-injection-provider.ts:101). Port
    `providerUsageReceipt` with the SDK's per-provider mapping.
  - OpenRouter's `usage.cost` comes from `providerMetadata.openrouter.usage.cost`
    (decision-model-provider.ts:31).
  - The SDK's zod response schemas reject malformed answers. The TS code relies on that
    rejection to classify `invalid_output`, so the Rust clients must reject the same shapes.

---

## MCP

### @modelcontextprotocol/sdk ^1.31.0
- **Use:** 42 files, almost all `CallToolResult`/`Tool` types from `sdk/types.js` (38
  `CallToolResult` imports). Real runtime use is in 3 files:
  - stdio `Server` + `ListTools`/`CallTool` handlers in packages/mcp-server/src/index.ts;
  - `McpServer` + stdio in server/src/google-workspace-rest-tools/server.ts;
  - stateless Streamable HTTP with
    `new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })`
    per request (server/src/routes/public-mcp.ts:178-181).
- **Rust:** rmcp 3.12.1 (official modelcontextprotocol/rust-sdk, 2026-12-02, 35M dl). Its
  `StreamableHttpServerConfig` has `legacy_session_mode` and `json_response`
  (rmcp-3.12.1/src/transport/streamable_http_server/tower.rs:219-236), plus a stdio transport.
- **Fit:** full.
- **Trap: protocol version.**
  - The TS SDK 1.31.0's `LATEST_PROTOCOL_VERSION` is `2025-11-25`; it supports `2025-06-18`,
    `2025-03-26`, `2024-11-05` and `2024-10-07` (sdk dist/esm/types.js).
  - rmcp 3.12 defines `LATEST = V_2026_07_28` (rmcp-3.12.1/src/model.rs:176), the
    no-`initialize`, sessionless revision.
  - A client offering 2026-07-28 would get a different handshake from Rust than from Node.
    Cap the advertised versions to the TS list, or accept the newer protocol as an approved
    difference.
  - Also check that `isError` tool results and JSON-RPC error codes (`McpError`, `ErrorCode`)
    serialise identically.

---

## Chat platforms

### chat 4.39.0, @chat-adapter/{slack,discord,teams,telegram,github} 4.39.0, @discordjs/ws 1.2.3
- **Use:**
  - `chat` is imported by 58 server files. Those files total about 44.8k lines; with
    `services/chat-channels/**` the chat subsystem is about 80k lines.
  - From `chat`: `Chat` (instantiated once, server/src/services/chat-sdk-runtime.ts:2197) and the
    `Thread`, `Message`, `Attachment`, `Author`, `Card`/`Button`/`Actions`/`Modal*` and event
    types. Utilities: `parseMarkdown`, `stringifyMarkdown`, `markdownToPlainText`,
    `convertEmojiPlaceholders`.
  - From the adapters:
    - `createGitHubAdapter`, `createDiscordAdapter`, `createTeamsAdapter` and
      `createTelegramAdapter` (chat-sdk-runtime.ts:1406-1503);
    - a subclassed `SlackAdapter` (server/src/services/chat-channels/slack/adapter.ts:6) and
      `verifySlackSignature` (chat-sdk-runtime.ts:20);
    - `cardToBlockKit` (slack/cards.ts:1);
    - the per-platform `*FormatConverter`s (chat-publication-text-parts.ts:1-2,
      chat-publication-stream.ts:1, chat-discord.ts:1).
  - `@discordjs/ws` has no direct import. It is the Discord gateway used inside the Discord
    adapter (discord.js), pinned and bundled (server/package.json:128-138).
- **What it is:**
  - Vercel's Chat SDK (github.com/vercel/chat). The core depends on unified/remark (mdast).
  - The adapters wrap `@slack/web-api` + `@slack/socket-mode`, `discord.js` +
    `discord-interactions`, `@microsoft/teams.*`, `@octokit/rest` + `@octokit/auth-app`, and a
    hand-rolled Telegram client (package.json `dependencies` of each).
- **Paperclip patches them heavily** via pnpm `patchedDependencies` (package.json:116-126):

  | Patch | Lines |
  |---|---|
  | discord | 3,518 |
  | slack | 563 |
  | telegram | 238 |
  | teams | 141 |
  | github | 99 |
  | `@discordjs/ws` (connection-epoch / destroy races, patches/@discordjs__ws@1.2.3.patch) | 1,168 |

- **Rust:**

  | Need | Crate | Status |
  |---|---|---|
  | `chat` core (thread model, cards, markdown converters) | none | Port into an in-house crate. Markdown AST via `markdown` 1.0.0 (wooorm, mdast-compatible) or comrak 1.3.0 |
  | Slack | slack-morphism 2.34.0 | Active, 2026-11-16: Web API, Events, Block Kit models, signature verification |
  | Discord | twilight-gateway / twilight-http / twilight-model 0.18.0 | Active, 2026-11-01. serenity 0.12.5 is the alternative, last release 2025-12 |
  | Telegram | frankenstein 0.54.0 (2026-11-28), or reqwest | teloxide 0.17.0 had no release since 2025-07 |
  | GitHub | octocrab 0.55.0 | App auth, REST |
  | Microsoft Teams | **none** | Microsoft ships Teams SDKs for JS, .NET and Python only. Port Bot Framework REST + JWT validation (jsonwebtoken 12) by hand |

- **Fit:** none for `chat`. Partial for each platform.
- **Traps:**
  - The **outgoing message text** comes from the SDK's format converters: markdown → Slack
    mrkdwn, Discord markdown, Teams HTML or markdown, Telegram entities. This is user-visible,
    and the published text is often stored and compared for edits and replacements
    (publication-replacement.ts). Converters must be ported exactly from the patched 4.39.0
    sources, not rewritten.
  - remark's GFM parse differs from comrak and pulldown-cmark on edge cases. Use the mdast-based
    `markdown` crate.
  - The patches encode many production bug fixes, such as Discord gateway reconnect epochs and
    the Slack adapter changes. Each has to be re-derived.
  - Discord gateway resume, identify rate limits and sharding must match the patched
    `@discordjs/ws` behaviour.
- **Risk:** the largest single item in this file.

### @photon-ai/advanced-imessage 2.2.0 (+ @grpc/grpc-js 1.14.5, nice-grpc 2.1.17, nice-grpc-common 2.0.4)
- **Use:**
  - 7 files under server/src/services/photon/ use `createGrpcClient`, `GrpcAdvancedIMessage`,
    `TypedEventStream`, `LiveEvent`, `CatchUpEvent`, `decodeCatchUpEvent`, `IMessageError`, …
  - `@grpc/grpc-js` is used directly in server/src/services/photon/recovery-transport.ts:1-30
    for a raw `/photon.imessage.v1.EventService/CatchUpEvents` stream. It has a hand-written
    protobuf varint reader for frames the SDK drops.
  - nice-grpc and nice-grpc-common have no imports; they are peer deps of the Photon SDK.
- **What it is:** an MIT SDK over gRPC. It **ships its `.proto` files**:
  `proto/photon/imessage/v1/*.proto`, 16 files covering message, chat, event, attachment, group,
  poll, location and address services.
- **Rust:** tonic 0.14.9 + prost 0.14.6 + tonic-build, generated from the shipped protos.
- **Fit:** full.
- **Trap:** the SDK's TS-side event decoding (`decodeCatchUpEvent`, typed event union) is
  hand-written logic over the protos. Its mapping and the "sequence-only / new-variant frame"
  retention must be ported, not just the stubs.

---

## Database driver

### postgres ^3.4.9 (postgres.js, patched)
- **Use:** 5 files in packages/db:
  - `postgres(url, { max: 1, onnotice })` (packages/db/src/client.ts:23), with
    `idle_timeout`/`connect_timeout` (client.ts:268-269) and `end({ timeout })`;
  - the backup library: `sql.unsafe`, `COPY … TO STDOUT` and `.cursor(n)`
    (packages/db/src/backup-lib.ts:543-1133).
  - patches/postgres@3.4.9.patch (264 lines) fixes pipeline, reserve and close races.
- **Rust:** sqlx 0.9.1, fixed by ADR-008 (rust/DECISIONS.md:73): `PgConnection::copy_out_raw`
  and `fetch` streams for the cursor.
- **Fit:** full.
- **Traps:**
  - postgres.js accepts connection strings that `new URL()` rejects. An empty string falls back
    to `PG*` env vars (client.ts:36-49). sqlx's `PgConnectOptions::from_str` is URL-strict;
    use `PgConnectOptions::new()`, which reads `PG*` env, as the fallback.
  - Backup output must stay byte-compatible with existing backups, so restore works both ways.
    Type text formatting must come from Postgres (`::text`), as backup-lib.ts:664 already does.

---

## Out-of-scope or no-op entries found during the scan
- `@agentclientprotocol/*`, `acpx`, `opencode-ai`, `@openai/codex`, `better-auth`, `drizzle-orm`,
  `embedded-postgres`: owned by other researchers.
- `react-markdown`, `remark-gfm` in paperclip-runner: used only by
  packages/paperclip-runner/devtools/issue-thread/src/ThreadItems.tsx:2-3, a devtools UI. They
  stay JS.
- `vite`: dynamic import for dev mode only (server/src/app.ts:1301), not ported (ADR-003).
- `@github/copilot-*` optionalDependencies of server: agent tool binaries (ADR-006).

---

## Decisions needed (fit none or partial)

1. **zod: how do validation errors and MCP tool schemas stay identical?**
   Recommended: an in-house zod-v4-compatible issue builder, golden-tested against recorded
   400 bodies. Also freeze every `z.toJSONSchema` output as JSON generated from the TS build
   and embed it.

2. **Chat SDK (`chat` + 5 adapters + patched `@discordjs/ws`): port, or keep in Node?**
   Recommended: port the core and converters into an in-house `paperclip-chat` crate.
   - Use slack-morphism, twilight 0.18, octocrab and frankenstein (or reqwest).
   - Hand-port Teams (Bot Framework REST + JWT).
   - Schedule it as its own wave after the core API.

   Alternative: run the chat runtime as a Node sidecar like ADR-009 plugin workers. Ask
   whether that is acceptable as an interim step.

3. **@1password/sdk: no Rust SDK exists. Which fallback?**
   Recommended: (b) a Node worker running the existing `@1password/sdk` code, loaded only when
   the 1Password connector is configured, as ADR-009 does for plugins. This keeps the MCP
   result shapes identical. (a) The `op` CLI is the pure-Rust option if Node must go; it
   changes the result JSON.

4. **commander → clap: may `--help` text and usage-error wording differ, or must they match
   byte for byte?**
   Recommended: exit codes and error lines must match (map clap errors to commander's text and
   exit 1). `--help` output may differ, recorded as an approved ADR-004 exception. Otherwise
   build a commander-style help renderer.

5. **@clack/prompts → cliclack: cliclack writes to stderr, clack to stdout. Patch it, or accept
   the difference?**
   Recommended: a thin wrapper or fork of cliclack that writes `log.*`, `note`, `intro` and
   `outro` to stdout, so non-interactive stdout matches.

6. **sharp → image + resvg: PNG bytes (avatars, org chart) and stored asset sha256s will differ.
   Accept?**
   Recommended: yes. Compare images by decoded pixels within a tolerance in `app record`, and
   bundle a font for resvg so org chart text renders the same everywhere.

7. **three (ClipLab avatar renderer): port the geometry to Rust, or embed a JS engine?**
   Recommended: port `renderer.ts` and `svg-snapshot.ts` with glam, with a golden-SVG test per
   appearance and pose (the artwork is frozen per PROVENANCE.md). Also drop `three` from the
   CLI's published dependencies; it is dead weight there today.

8. **ajv → jsonschema: plugin config `fieldErrors` messages will differ. Map them to ajv's
   wording?**
   Recommended: yes, a ~30-keyword message mapper. The runner's keyword and instancePath
   checks port directly.

9. **dotenv: use dotenvy, or port dotenv's parser?**
   Recommended: port dotenv's parser. dotenvy's `$VAR` substitution and missing backtick quotes
   would silently change existing `.env` values (ADR-005).

10. **AI SDKs: no crate covers OpenAI `/decisions`, Bedrock API-key auth, OpenRouter extras and
    error-body usage capture. OK to write five thin reqwest clients?**
    Recommended: yes (ADR-011), one module per wire protocol, with recorded request and
    response fixtures from the TS app.

11. **heif2jpeg via libheif-rs `embedded-libheif`: LGPL-3.0 code would be statically linked
    into the binary. Acceptable?**
    Recommended: build libheif as a separate small helper executable, or link it dynamically,
    to keep LGPL obligations simple. That also keeps the current crash isolation.

12. **rmcp's protocol version: cap at the TS SDK's 2025-11-25, or allow 2026-07-28?**
    Recommended: cap to the TS SDK's supported list until cutover (ADR-014), then lift.

13. **detect-port has no crate. OK to hand-write its "+10 ports, then random" algorithm?**
    Recommended: yes, about 40 lines with unit tests.
