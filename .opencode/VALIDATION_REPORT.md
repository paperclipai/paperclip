# Validation Report

Static and dry-run validation of the OpenCode skill collection in `.opencode/`.

- **Repository:** `hkdidj38-pixel/paperclip` (this checkout)
- **Branch:** `arena/0ad836ef-paperclip`, branched from `629281b1e8a4bae014d682a99aa6cd790508414d`
  (the brief called this branch `Z`; `Z` does not exist locally and is not on `origin`)
- **Date:** 2026-11-28
- **Scope:** `.opencode/SKILLS_INDEX.md`, `.opencode/VALIDATION_REPORT.md`, `.opencode/skills/**`
- **Writes outside `.opencode/`:** none

## 1. Inventory

| Metric | Result |
| --- | --- |
| Skills | 13 |
| `SKILL.md` files | 13 |
| Reference files | 27 |
| Cited repository paths checked | 470 |
| Relative links checked | 27 |
| Command lines checked | 220 |
| Unresolved paths or links | 0 |
| Unknown root/package scripts | 0 |
| Unknown CLI command groups | 0 |

Per skill:

| Skill | SKILL.md lines | References |
| --- | --- | --- |
| `paperclip-core` | 122 | `architecture.md`, `conventions.md`, `commands.md` |
| `paperclip-database` | 104 | `schema-and-migrations.md`, `client-and-testing.md` |
| `paperclip-api-routes` | 108 | `route-patterns.md`, `authz-and-contracts.md` |
| `paperclip-issues` | 114 | `domain-model.md`, `api-and-cli.md` |
| `paperclip-heartbeat` | 116 | `run-lifecycle.md`, `scheduling-and-idle.md` |
| `paperclip-agent-runtime` | 111 | `runtime-and-sessions.md`, `workspaces-and-environments.md` |
| `paperclip-adapters` | 115 | `adapter-contract.md`, `authoring-workflow.md` |
| `paperclip-plugins` | 109 | `plugin-architecture.md`, `plugin-authoring.md` |
| `paperclip-governance` | 120 | `permissions-and-approvals.md`, `budgets-costs-and-secrets.md` |
| `paperclip-skills` | 110 | `skill-systems.md`, `authoring-and-delivery.md` |
| `paperclip-ui` | 102 | `ui-architecture.md`, `design-and-testing.md` |
| `paperclip-cli` | 108 | `cli-architecture.md`, `adding-and-testing-commands.md` |
| `paperclip-verify-release` | 115 | `verification-lanes.md`, `release-and-deploy.md` |

Every `SKILL.md` is under 150 lines. No empty `scripts/` or `assets/` directories were created: the
collection is documentation and routing, so those folders would have been placeholders.

## 2. Structure checks

Automated checks on every `SKILL.md`:

| Check | Result |
| --- | --- |
| YAML frontmatter present | 13/13 |
| `name` present and equal to the directory ID | 13/13 |
| `description` present, intent-shaped | 13/13 |
| Exactly six `##` sections in required order | 13/13 |
| Under 150 lines | 13/13 |
| Relative links resolve | 27/27 |
| No non-skill folders directly under `.opencode/skills/` | pass |
| No files written outside `.opencode/` | pass |

Required section order: Purpose and scope, Activation and collaboration, Verified source map, Verified
commands, Execution workflow, Guardrails and verification.

### Depth spot-check

A static path check cannot prove that a reference file is technically deep. Spot-checking the heartbeat
references shows concrete code-level anchors rather than prose summaries:

- `references/run-lifecycle.md` names `heartbeat_runs` columns (`scope_kind`, `issue_id`,
  `invocation_source`), `HEARTBEAT_RUN_STATUSES` with its source line, the terminal/cancellable status
  partitions in `recovery.ts`, and dispatch policy functions.
- `references/scheduling-and-idle.md` names `decideWakeAdmission`, `decidePreDrain`,
  `decideQueuedCommentAction`, `decideWakeOutcome`, `decideReleaseRecovery`, the
  `DELIVERY_QUEUES.routineSchedules` / `issueMonitors` / `agentTimers` registrations, and the exact
  test suites for recovery and watchdogs.

The reference filenames are domain-shaped (`run-lifecycle.md`, `scheduling-and-idle.md`) rather than the
generic `workflows.md` / `implementation.md` placeholders; the latter do not exist in this collection.

## 3. Greptile P2 accuracy fixes

All six findings were re-verified against the source before editing, and every change is inside
`.opencode/`.

| # | Finding | Applied fix | Ground truth |
| --- | --- | --- | --- |
| 1 | Invalid run-control HTTP routes | Replaced the invalid agent-heartbeat and run-stop POST routes with `POST /api/agents/{id}/wakeup` and board-only `POST /api/heartbeat-runs/{runId}/cancel` | `server/src/routes/agents.ts:6603`, `server/src/routes/agents.ts:7466`, `docs/api/agents.md` |
| 2 | Plugin manifest omitted granted capabilities and job | Added `secrets.read-ref`, `http.outbound`, `jobs.schedule`, and declared `nightly-sync` with a cron schedule matching `ctx.jobs.register` | `packages/shared/src/types/plugin.ts:78`, `:719`, `:752` |
| 3 | `config.tokenRef` is `unknown`, so `ctx.secrets.resolve` fails typecheck | Added an `EnvSecretRefBinding` guard (`readSecretRef`) and a matching `secret_ref` config example | `packages/plugins/sdk/src/types.ts:737`, `packages/shared/src/types/secrets.ts:35` |
| 4 | Drizzle example used index columns it never defined | Added `scopeId`, `metric`, `windowKind`, `isActive` with the schema's exact column types; aligned the unique index name | `packages/db/src/schema/budget_policies.ts` |
| 5 | Route-test snippet had the wrong path, an invalid actor-header call, and no imports | Changed the request to `/api/companies/${companyId}/mine`, removed the header-setting call, and added `supertest`, `vitest`, harness, and router imports | `server/src/__tests__/helpers/route-test-harness.ts:122` |
| 6 | Quickstart comment named the wrong embedded database engine | Changed it to embedded PostgreSQL; the compose file runs one container with the embedded database | `docker/docker-compose.quickstart.yml` |

Post-fix audit:

- 13/13 `SKILL.md` files retain `name` + `description`, the six-section order, and 102–123 lines.
- 470 cited paths and 27 relative links resolve; 220 command lines match manifests/scripts/CLI groups.
- `grep` finds zero occurrences of the four stale forms above in `.opencode/skills/` and
  `.opencode/SKILLS_INDEX.md`.
- `git diff --name-only HEAD` lists only `.opencode/` files.

## 4. Path validation

Method: extract inline-code tokens that look like repository paths, strip `:line` suffix, expand globs,
then require the file or directory to exist. Also resolve every relative Markdown link against its own
file's directory.

- **470** repository paths checked across `SKILL.md`, frontmatter descriptions, and `references/` files.
- **0** missing.
- **27** relative links checked; **0** broken.
- `.opencode/SKILLS_INDEX.md`: **140** additional path citations checked; **0** missing.

Fixes made during validation (all inside `.opencode/`):

- Corrected runner documentation paths to `packages/paperclip-runner/docs/…`.
- Replaced a non-existent workspace-compaction doc path with the real
  `doc/workspace-repositories.md` section.
- Corrected catalog script paths to `packages/skills-catalog/scripts/…`.
- Replaced non-existent `rules/design-review.mdc` with `rules/ui-render-cost.mdc`.
- Replaced glob-only watchdog/coordinator test citations with real suites.
- Fixed `paperclipai heartbeat run` (the group is `heartbeat`, not `heartbeat-run`).
- Removed build-output paths (`ui/dist`, `server/ui-dist`) as source citations; they are generated and
  not committed.

## 5. Command validation

Method:

- `pnpm <script>` → must exist in root `package.json`.
- `pnpm --filter <pkg> <script>` → package must exist in the workspace and expose that script.
- `paperclipai <group>` / `npx paperclipai <group>` → group must be registered in `cli/src`.
- `./scripts/<x>` and `node scripts/<x>` → file must exist.
- `docker compose -f <file>` → compose file must exist.

Result: **220** command lines checked, **0** errors. Template placeholders (`<pkg>`, `<name>`,
`plugin-my-plugin`) are intentionally exempt and documented as placeholders.

Read-only dry runs actually executed (no dependencies required):

| Command | Result |
| --- | --- |
| `node --version` | `v22.22.3` (below the repo policy, see §7) |
| `node scripts/check-no-git-push.mjs` | pass — no unapproved `git push` in adapter/runtime code |
| `node scripts/check-node-version-policy.mjs` | pass — policy is Node >= 24.11.0, `@types/node` 24.x |
| `node scripts/check-forbidden-tokens.mjs` | pass — no forbidden tokens |
| `node scripts/check-token-gates.mjs` | pass — 1,262 files, all four token gates clean |
| `node scripts/check-module-boundaries.mjs` | pass — feature module boundaries valid |
| `node scripts/check-maps.mjs` | pass — 35 areas, 192 capability IDs, references valid |

These checks exercise the repository, not the skills. They confirm the repository state the skills
describe is internally consistent (contracts, tokens, maps, module boundaries).

## 6. Coverage mapping

| Capability | Skill |
| --- | --- |
| Repository map, invariants, conventions, canonical commands | `paperclip-core` |
| Drizzle schema, migrations, snapshots, embedded Postgres, DB tests | `paperclip-database` |
| Express routes, services, authz wiring, validation, errors, contracts | `paperclip-api-routes` |
| Task/issue lifecycle, checkout, documents, interactions, CLI surface | `paperclip-issues` |
| Queue admission, dispatch tiers, run lifecycle, retries, recovery, routines, idle work | `paperclip-heartbeat` |
| Legacy vs native runtime, sessions, completion contracts, environments, workspaces, Runner | `paperclip-agent-runtime` |
| Adapter contract, execution/result, env test, skills, UI parser, registration | `paperclip-adapters` |
| Plugin manifest/capabilities, worker/UI, jobs/webhooks/tools, storage, install | `paperclip-plugins` |
| Permissions, approvals, budgets/costs, secrets, tool access, trust policy, audit | `paperclip-governance` |
| Catalog, company skill library, agent sync, imports/audit, repo runtime skills | `paperclip-skills` |
| Board UI, API client, design tokens, adapter forms, plugin slots, tests | `paperclip-ui` |
| `paperclipai` command architecture, client context/auth, adding commands, tests | `paperclip-cli` |
| Verification selection/lanes, typecheck/build/e2e, release channels, Docker, rollback | `paperclip-verify-release` |

No capability in the Phase 1 inventory is left without an owning skill, and no skill duplicates another's
ownership. Explicitly excluded: features that do not exist in this checkout (for example a public plugin
marketplace), and a copy of `skills/paperclip/` runtime content.

## 7. Known limitations and environment constraints

1. **No package manager or dependencies.** The sandbox has Node `v22.22.3`, no `pnpm`, and no
   `node_modules`. The repo requires Node `>=24.11.0` and pnpm 9+. Therefore these could not run:
   `pnpm verify`, `pnpm typecheck`, `pnpm build`, `pnpm test:run`, `pnpm test:e2e`,
   `pnpm test:storybook-visual`, `pnpm test:runner-*`, `pnpm --filter … build/test`, catalog
   `build:manifest`/`validate` (needs `tsx`), and any `paperclipai` command execution.
2. **No live instance.** No server, database, embedded Postgres, browser, Docker daemon, or provider
   credentials were available, so no behavioral or API-response validation was possible.
3. **Command validation is structural, not executional.** A command that exists in `package.json` or the
   CLI registry may still fail at runtime for environment reasons.
4. **Line numbers can drift.** Line references (for example `services/heartbeat.ts:889`) were checked on
   this checkout and may shift with later edits. Skill bodies also name files and symbols so the mapping
   survives drift.
5. **Branch naming.** The brief's branch `Z` is not present; this session's branch is
   `arena/0ad836ef-paperclip`. The collection is branch-independent, but the report records the actual
   base.
6. **Partial features are documented as-is.** Where the checkout exposes experimental or partially
   wired behavior (native remote workspace storage, plugin marketplace scope), the skills say so instead
   of promising it.
7. **Template placeholders.** Commands like `pnpm --filter @paperclipai/adapter-<name> build` and
   `@paperclipai/plugin-my-plugin` are intentionally not real packages; they were exempted from the
   existence check and labeled as templates.
8. **Static path extraction.** The validator only checks tokens that begin with known repository
   prefixes. Symbols, table names, environment variable names, and prose references are validated by
   inspection, not by the path checker.

## 8. Cleanup

- `/tmp/youtube-agent-skill` (reference repository) was removed at the end of authoring.
- `git status --short` shows only `?? .opencode/`; no tracked file, test, config, or script was modified.
- No credentials, tokens, `.env` values, or secret material appear in any skill file.

## 9. Reproduce

The checks in this report are reproducible with an authoring-time extractor: parse each `SKILL.md`
frontmatter and headings, resolve every relative Markdown link, extract repository-path code spans
(including those in the frontmatter `description`), and verify each path with the filesystem. Command checks compare `pnpm` scripts against `package.json`
files, CLI groups against `cli/src/**/*.ts`, and script/compose references against the filesystem.

With a full checkout (Node 24.11+, pnpm 9+, dependencies installed), run the repository gates used here:

```bash
node scripts/check-no-git-push.mjs
node scripts/check-node-version-policy.mjs
node scripts/check-forbidden-tokens.mjs
node scripts/check-token-gates.mjs
node scripts/check-module-boundaries.mjs
node scripts/check-maps.mjs
pnpm verify
```
