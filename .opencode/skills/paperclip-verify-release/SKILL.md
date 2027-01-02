---
name: paperclip-verify-release
description: >-
  Choose and run Paperclip's verification lanes, interpret `pnpm verify` exit
  codes, run focused Vitest/typecheck/build/e2e/runner suites, and understand
  release channels, versioning, release/dry-run workflows, Docker images,
  deployment modes, and rollback. Use before hand-off, when CI fails, or when
  preparing, qualifying, or rolling back a release.
  Trigger paths: `scripts/local-verify.mjs`, `doc/RELEASING.md`, `.github/workflows/`.
---

# Paperclip Verification and Release

Verify the smallest thing that proves the change, then let CI cover the rest. Release work is gated,
channel-based, and never improvised from a laptop.

## Purpose and scope

This skill covers verification selection, test/build/check lanes, and the release/deploy model. It defers
database and schema checks to `paperclip-database` and runner-specific suites to
`paperclip-agent-runtime`.

## Activation and collaboration

Load this skill before declaring work done, when `pnpm verify` returns 2, when a CI lane fails, or when
asked about releases, channels, Docker, or rollback. Read
[references/verification-lanes.md](references/verification-lanes.md) for selection and lane detail, and
[references/release-and-deploy.md](references/release-and-deploy.md) for channels, workflows, and deploy
modes.

## Verified source map

```text
AGENTS.md                          verification policy, invariants, definition of done
scripts/local-verify.mjs           affected-file Vitest selection + cache
scripts/local-verify/{inputs,plan,run}.mjs
scripts/run-vitest-stable.mjs      stable Vitest runner (general/serialized modes)
scripts/typecheck-low-memory.mjs   repo typecheck lane
vitest.config.ts                   21 projects (packages, server, ui, cli)
tests/e2e/, tests/release-smoke/, tests/storybook-visual/, tests/runner-e2e/
scripts/release.sh, scripts/release-lib.sh, scripts/create-github-release.sh
scripts/rollback-latest.sh, scripts/build-npm.sh, scripts/confirm-canary-publication.sh
.github/workflows/release.yml, release-verify.yml, release-smoke.yml, canary-finalize.yml, docker.yml
doc/RELEASING.md, doc/DEVELOPING.md, doc/DEPLOYMENT-MODES.md, doc/DOCKER.md
Dockerfile, docker/docker-compose*.yml
```

## Verified commands

```bash
pnpm verify                          # affected Vitest selection; 0 pass, 1 fail, 2 broad coverage required
pnpm verify --base origin/master --explain
pnpm verify --no-cache
pnpm verify --full                   # full local Vitest suite
pnpm typecheck
pnpm --filter <pkg> typecheck
pnpm test:run:general
pnpm test:run:serialized
pnpm exec vitest run --config ui/vitest.config.ts
pnpm build
pnpm test:e2e
pnpm test:release-smoke
pnpm test:storybook-visual
pnpm test:runner-recovery
pnpm test:runner-acceptance
pnpm test:e2e:runner:unit
pnpm check:tokens
pnpm check:token-gates
pnpm check:no-git-push
pnpm check:module-boundaries
pnpm check:node-version
node scripts/check-maps.mjs
./scripts/release.sh canary --dry-run
./scripts/release.sh stable --dry-run
./scripts/rollback-latest.sh <version> --dry-run
docker compose -f docker/docker-compose.quickstart.yml up --build
```

## Execution workflow

1. Identify changed paths and the packages/tests they touch. Use `pnpm verify --explain` to inspect
   selection before running a broad lane.
2. Run `pnpm verify`. Exit 0 is a local Vitest pass for the selection, not full CI coverage.
3. Exit 2 means broader verification is required: add focused suites (typecheck/build/e2e/runner) that
   address the gap, or explicitly run `pnpm verify --full`. Do not reflexively run the full suite.
4. Run `pnpm typecheck` (and a package typecheck when iterating) plus `pnpm build` when the change affects
   build output, packaging, or generated artifacts.
5. Run browser/runner/release-smoke lanes only when the change touches them or you are qualifying CI or a
   release.
6. Record evidence: scope, revision, environment, result. Re-run after edits or a rebase; expired evidence
   does not count.
7. For release questions, read `doc/RELEASING.md`, use the documented workflow, and dry-run first. Never
   publish, tag, or move a dist-tag from a local session.

## Guardrails and verification

- **Evidence, not optimism.** Report exactly which commands ran and their results. A skipped lane is not a
  pass. Local selection never replaces required CI, release qualification, browser acceptance, or
  platform-specific checks.
- **Exit 2 is information.** It says the local selection cannot prove the change. Follow `AGENTS.md`; do
  not silently escalate to a full run or ignore it.
- **Don't rewrite the gates.** Do not edit `scripts/local-verify`, Vitest projects, or CI workflows to make
  a change pass.
- **Generated files are part of the change.** Lockfile, catalog manifests, feature catalog, schema
  snapshots, and maps are regenerated with their scripts, not hand-edited.
- **Release is channeled.** Canary → nightly → beta → stable; stable needs a soaked beta or a recorded
  `skip_soak_justification`. Rollback only moves `latest`; it does not unpublish.
- **Dry-run first.** `scripts/release.sh <channel> --dry-run` prints the version/actions. Never run a
  publishing release, force-push a tag, or move `latest` without explicit operator intent.
- **Deployment modes are security boundaries.** `local_trusted` and `authenticated + private/public` differ
  in reachability and auth; do not weaken a mode to make a test pass.
- **No secrets in CI logs or command output.** Redact tokens, kubeconfigs, npm credentials, and install
  scripts' env.
- **Definition of done.** The smallest proving checks pass, required CI covers the final revision, and the
  hand-off states what ran, what didn't, and why.
