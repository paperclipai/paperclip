# Release and deployment

Normative doc: `doc/RELEASING.md`. Deploy: `doc/DEPLOYMENT-MODES.md`, `doc/DOCKER.md`,
`doc/INSTALLING.md`.

## 1. Versioning (CalVer, semver-safe)

| Channel | Form | Example |
| --- | --- | --- |
| stable | `YYYY.MDD.P` | `2026.318.0` |
| canary | `YYYY.MDD.P-canary.N` | `2026.318.1-canary.3` |
| nightly | `YYYY.MDD.P-nightly.N` | `2026.318.1-nightly.0` |
| beta | `YYYY.MDD.P-beta.N` | `2026.318.1-beta.0` |

`MDD` is UTC month + zero-padded day (`2026.303.0` for March 3, not `2026.33.0`). No leading zeros in
the middle slot and no four numeric segments. A promotion republishes the exact source commit; the version
dates the promotion, not the original build.

Canary number `N` = 100 × commit position on `master` (`git rev-list --count HEAD`) + run attempt − 1.
Each commit owns a range of 100, so reruns/overlaps cannot take another commit's number.

## 2. Channels

`stable` → npm `latest`; `beta` → `beta`; `nightly` → `nightly`; `canary` → `canary`. Docker uses the same
names: `ghcr.io/paperclipai/paperclip:{latest,beta,nightly,canary}`.

`paperclipai channels` (or `--json`) shows the channels and the channel this install follows.

## 3. Release surfaces

A stable release is done only when all four are handled:

1. **Verification** — the exact SHA passes typecheck, tests, build.
2. **npm** — `paperclipai` and public workspace packages published (user-facing CLI last).
3. **GitHub** — git tag + GitHub Release.
4. **Website/announcements** — stable changelog published/announced.

Canary/nightly/beta cover (1) and (2) plus an internal tag; they never create GitHub Releases and never
need changelog generation.

## 4. Core invariants

- Canaries publish from `master`, on the exact push SHA.
- Nightly republishes a commit that already shipped a canary (`canary/v*` tag) and only after release smoke
  passes against that published canary.
- Beta republishes a commit that already shipped a nightly (`nightly/v*` tag), behind the `npm-beta`
  approval gate, and re-smokes the published beta.
- Stable publishes from an explicitly chosen source ref that soaked as a beta ≥ 3 days earlier, unless a
  written `skip_soak_justification` is supplied.
- Tags point at the original source commit; never a generated release commit.
- Stable notes end at `releases/vYYYY.MDD.P.md`; during beta soak they live at
  `releases/beta/v<beta-version>.md`.
- Docker `:latest` moves only on stable; `:canary`, `:nightly`, `:beta` move on their lanes.
- One canary publishes at a time; newer pending pushes replace older pending ones.

## 5. Workflows and scripts

`.github/workflows/release.yml` (manual `workflow_dispatch`: `channel`, `source_ref`, `stable_date`,
`skip_soak_justification`, `dry_run`) is the normal path. Companion workflows:
`canary-finalize.yml`, `release-verify.yml` (verify a ref/SHA, optionally build daemons without
publishing), `release-smoke.yml`, `docker.yml`, `docker-merge-group.yml`.

Local helpers:

```bash
./scripts/release.sh canary --dry-run
./scripts/release.sh nightly --dry-run     # HEAD must carry canary/v*
./scripts/release.sh beta --dry-run        # HEAD must carry nightly/v*
./scripts/release.sh stable --dry-run
./scripts/release.sh stable                # emergency/manual only
PUBLISH_REMOTE=public-gh ./scripts/create-github-release.sh YYYY.MDD.P
./scripts/rollback-latest.sh <version> --dry-run
```

Other flags: `--date YYYY-MM-DD`, `--skip-verify`, `--print-version`, `--notes-file PATH`,
`--defer-registry-confirmation`, `--from-candidate` (beta only).

## 6. Rollback

Rollback does **not** unpublish. It moves the npm `latest` dist-tag back to a previous stable:

```bash
./scripts/rollback-latest.sh 2026.318.0 --dry-run
./scripts/rollback-latest.sh 2026.318.0
```

Then fix forward with a new stable patch slot or release date. Docker `:latest` movement follows stable
publication, so a rollback is not a Docker rollback by itself.

## 7. Failure playbooks (summary)

`doc/RELEASING.md` covers: canary publishes but smoke fails (do not run stable); nightly skipped/failed;
tag push rejected for workflow permissions; bad beta during soak; stable npm publish succeeds but tag/GitHub
release fails; `latest` broken after stable publish. Read the specific playbook before acting; never
improvise a tag or dist-tag move.

## 8. Deployment modes

| Mode | Exposure | Human auth | Use |
| --- | --- | --- | --- |
| `local_trusted` | n/a | none | Single-operator local |
| `authenticated` | `private` | login | LAN/VPN/Tailscale |
| `authenticated` | `public` | login | Internet-facing/cloud |

Binds: `loopback`, `lan` (0.0.0.0), `tailnet` (detected Tailscale IP), `custom`. `authenticated + public`
requires an explicit public URL and stricter doctor checks. `local_trusted` withholds implicit board access
from requests inside an agent run's process tree.

## 9. Docker

```bash
docker compose -f docker/docker-compose.quickstart.yml up --build   # embedded PostgreSQL, :3100
docker compose -f docker/docker-compose.yml up --build              # server + PostgreSQL 17
docker compose -f docker/docker-compose.untrusted-review.yml run --rm --service-ports review
```

- Quickstart persists to `./data/docker-paperclip`; override with `PAPERCLIP_PORT` and
  `PAPERCLIP_DATA_DIR` (relative to `docker/`).
- Full stack uses named volumes (`pgdata`, `paperclip-data`) and health-checks Postgres.
- Keep the compose environment file at `chmod 600` and out of version control.
- `PAPERCLIP_TOOL_ACTION_SIGNING_SECRET` should be independent of `BETTER_AUTH_SECRET`; when unset the
  server derives it. Rotate only after outstanding approvals resolve.
- Set `PAPERCLIP_PUBLIC_URL` for non-local domains.
- `docker/Dockerfile.onboard-smoke`, `docker/agent-runtime/`, `docker/daytona-runner/`,
  `docker/ecs-task-definition.json` support CI/smoke and runtime images.

## 10. Release verification and smoke

- `release-verify.yml` verifies the exact ref (typecheck/tests/build; optional daemon build).
- Release smoke: `pnpm test:release-smoke` (Playwright) and `test:canary-onboarding-smoke`.
- Release registry/tooling tests: `pnpm test:release-registry`.
- Smoke checks run against the published artifact, not the working tree; a local build is not a release
  proof.
