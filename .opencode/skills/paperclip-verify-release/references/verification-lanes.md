# Verification lanes

Policy: `AGENTS.md` §7 "Verification Before Hand-off". Selection: `scripts/local-verify.mjs`.

## 1. `pnpm verify`

`pnpm verify` runs `node scripts/ensure-workspace-package-links.mjs && node scripts/local-verify.mjs`.

Selection:

- Diffs committed, staged, unstaged, and untracked changes against the merge base with local
  `origin/master` (or `master`); override with `--base <ref>`.
- Applies the same conservative dependency policy as CI: dependents and shared inputs widen the selection;
  some files retain extra tests conservatively.
- Reuses a passing result when the input fingerprint is unchanged; `--no-cache` forces fresh execution.
- Runs jobs (Vitest invocations) rather than one monolithic suite, so a failure names the failing lane.
- Checks SDK public-input pins: a change to `packages/shared/src`, the plugin SDK source, or an SDK build
  input must refresh `tests/runner-e2e/source-sdk-public-inputs.json` and `report-lock.json`, or verify
  fails early.

Exit codes:

| Code | Meaning |
| --- | --- |
| 0 | Selected local Vitest checks passed (cached or fresh) |
| 1 | Failure, stale SDK pins, input changed mid-run, or interrupted |
| 2 | Broader verification required; local selection is insufficient |

Exit 2 prints required CI coverage when known. Per `AGENTS.md`, do not automatically follow it with a full
local run: either run the specific focused checks that close the gap and rely on required CI, or explicitly
run `pnpm verify --full`.

Flags: `--base REF`, `--explain` (print selection JSON; exits 2 for broad plans), `--full`, `--no-cache`,
`--help`.

## 2. Test lanes

| Lane | Command | When |
| --- | --- | --- |
| Selected | `pnpm verify` | Default before hand-off |
| Full local Vitest | `pnpm verify --full` | Explicit qualification only |
| General partition | `pnpm test:run:general` | Reproduce a CI general-lane failure |
| Serialized partition | `pnpm test:run:serialized` | Serialized-only suites |
| All tests | `pnpm test:run` | Broad local suite |
| Package/project | `pnpm --filter <pkg> exec vitest run` or `pnpm exec vitest run --config ui/vitest.config.ts <path>` | Iterating |
| E2E | `pnpm test:e2e` | UI/cross-page flows, explicit CI verification |
| Release smoke | `pnpm test:release-smoke` | Release flow changes |
| Storybook visual | `pnpm test:storybook-visual` | Visual changes; update with `:update` intentionally |
| Runner recovery | `pnpm test:runner-recovery` | Native replacement/stopped-turn work |
| Runner acceptance | `pnpm test:runner-acceptance` | Runner acceptance changes |
| Runner e2e unit | `pnpm test:e2e:runner:unit` | Runner e2e harness units |
| Full runner e2e | `pnpm test:e2e:runner` | Heavy, opt-in container/host environment |

`vitest.config.ts` declares 21 projects: `packages/shared`, `packages/skills-catalog`, `packages/db`,
`packages/adapter-utils`, nine adapter packages, `packages/plugins/sdk`,
`packages/plugins/create-paperclip-plugin`, `packages/plugins/sandbox-providers/daytona`, `server`, `ui`,
`cli`.

## 3. Static and build gates

```bash
pnpm typecheck                 # workspace typecheck (low-memory script)
pnpm build                     # workspace build (preflight links first)
pnpm check:tokens              # forbidden tokens
pnpm check:token-gates         # palette/motion/character sync
pnpm check:no-git-push         # no-remote-git contract
pnpm check:module-boundaries   # runtime/module import boundaries
pnpm check:node-version        # Node policy
node scripts/check-maps.mjs    # feature map + agent access map
pnpm build:feature-catalog     # regenerate feature catalog when features change
```

`pnpm build` and `pnpm typecheck` run `preflight:workspace-links` first; do not skip it when diagnosing
resolution errors.

## 4. Choosing the smallest sufficient proof

| Change | Minimum local | Likely CI supplement |
| --- | --- | --- |
| Pure docs/markdown | `pnpm verify` (often selects nothing) | none |
| Shared type/constant | `pnpm verify` + `pnpm typecheck` | affected packages |
| Server route/service | `pnpm verify` + `pnpm typecheck` | server suite, DB-backed tests |
| DB schema/migration | `pnpm verify`, `pnpm typecheck`, migration compatibility check | DB matrix, staging checks |
| Adapter package | package typecheck/build + `pnpm verify` | adapter lane |
| Runner/native | `pnpm test:runner-recovery`, `pnpm test:runner-acceptance` | runner e2e, chaos |
| UI | UI Vitest + typecheck, `test:e2e` when flows change | browser lane, visual |
| Release tooling | `pnpm test:release-registry`, `pnpm verify`, dry-run | release-verify workflow |

## 5. Evidence hygiene

- Record command, revision (`git rev-parse`), environment, and result.
- Re-run after edits, rebases, dependency changes, or generated-file updates.
- Do not cite a previous run for a different tree.
- If a lane is unavailable locally (missing pnpm install, no Docker, no embedded Postgres), say so
  explicitly and require the CI lane instead of claiming coverage.

## 6. CI references

`.github/workflows/ci-routing.yml`, `ci-profile.yml`, `pr.yml`, `pr-trusted.yml`, `merge-queue-checks.yml`,
`e2e.yml`, `storybook-visual`, `release-verify.yml`, `release.yml`, `release-smoke.yml`,
`canary-finalize.yml`, `docker.yml`, `runner-*.yml`. The release-verify workflow accepts a ref/SHA and can
build daemons without publishing.
