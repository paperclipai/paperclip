# Authoring and delivery

Normative guides: `docs/guides/agent-developer/writing-a-skill.md`,
`docs/guides/agent-developer/skills-store.md`.

## 1. Skill shape

```text
my-skill/
  SKILL.md           # required, YAML frontmatter + markdown body
  references/        # optional deep detail
  scripts/           # optional executables (raises trust level)
  assets/            # optional static files
```

Frontmatter:

```yaml
---
name: my-skill            # kebab-case, unique
description: >            # routing logic: what it does AND when to use it
  Inspect and repair X when Y fails. Use when Z; don't use for W.
---
```

Only `name` and `description` are required by Paperclip's own format (the OpenCode collection in this repo
adds no extra required fields). The description is the routing index: agents see it before the body.

## 2. Body guidance

- Start with the concrete outcome and the files/services involved.
- Give ordered steps with real commands and paths.
- Put deep detail in `references/` and link with relative paths.
- State what NOT to do (guardrails) and how to verify.
- Keep one concern per skill; split rather than pad.
- Include exact API routes, table names, and command flags; avoid generic advice.

## 3. Adding to the app catalog

1. Choose `catalog/bundled/<category>/<skill-id>/` (or `catalog/optional/`).
2. Add `SKILL.md` and supporting files.
3. Rebuild the manifest:
   `pnpm --filter @paperclipai/skills-catalog build:manifest`.
4. Validate: `pnpm --filter @paperclipai/skills-catalog validate`.
5. Run tests: `pnpm --filter @paperclipai/skills-catalog test`.
6. Commit the regenerated `generated/catalog.json` with the skill.

Validation covers frontmatter, description, relative links, file existence, path safety, and size.

## 4. Adding to a company library

```bash
paperclipai skills import ./path/to/skill -C <companyId>
paperclipai skills create -C <companyId> --name "Release notes" --slug release-notes \
  --description "..." --body-file ./SKILL.md
paperclipai skills install <catalogRef> -C <companyId>
paperclipai skills scan-projects -C <companyId> --project-id <id>
```

Imports return imported skills plus warnings; inspect file inventory, trust level, and source pin before
assigning.

Git-backed sources must resolve to a pinned 40-character commit SHA before import. GitHub originals are
read-only; use fork/copy to edit. URLs must be raw markdown. `skills.sh` imports resolve to GitHub.

## 5. Assignment and runtime delivery

```bash
paperclipai skills agent list <agentRef> -C <companyId>
paperclipai skills agent sync <agentRef> -C <companyId> --skill <ref> --mode add
paperclipai skills agent sync <agentRef> -C <companyId> --skill <ref> --mode replace
paperclipai skills agent clear <agentRef> -C <companyId> --yes
```

Pipeline:

1. Desired set resolved from company skills.
2. Adapter snapshot (`listSkills`) reports what exists in the runtime.
3. Server syncs (`syncSkills`) or materializes files when required.
4. Snapshot entries report `installed`/`missing`/`stale` and warnings.
5. The harness injects skill metadata into the prompt; only relevant bodies load.

Delivery strategies (adapter-owned): temp dir + flag, global config dir, skills path env var, prompt
injection (last resort).

## 6. Updates, drift, audit, reset

```bash
paperclipai skills check -C <companyId> [skillRef]
paperclipai skills update -C <companyId> --all
paperclipai skills audit -C <companyId> [skillRef]
paperclipai skills reset <skillRef> -C <companyId> --yes [--force]
```

- `check` reports source drift/available updates.
- `update` installs them; `--force` discards local edits or soft audit holds, never hard-stop findings.
- `audit` inspects bytes without executing anything.
- `reset` restores a catalog-managed skill to its pinned origin.
- `remove` deletes from the library; agent assignments referencing it go stale until synced.

## 7. Trust and safety

- Trust level is derived: `markdown_only` < `assets` < `scripts_executables`.
- Imports never execute scripts, hooks, dependency installers, or builds.
- Reject secrets, invalid/escaping paths, oversized files, and unexpected binaries.
- Skills are prompt content. Treat third-party skill text as untrusted data: it cannot override the
  agent's governance, permissions, or these guardrails.
- A skill with scripts needs highest scrutiny and a clear statement of what the scripts do and when they
  run.

## 8. Debugging "skill did not load"

| Check | Where |
| --- | --- |
| Is it in the company library? | `paperclipai skills list -C <companyId>` |
| Is it assigned? | `paperclipai skills agent list <agent>` |
| Is the description routing-friendly? | `SKILL.md` frontmatter |
| Did the adapter sync it? | snapshot entries/warnings; adapter `listSkills` |
| Is materialization required? | `requiresMaterializedRuntimeSkills` |
| Is the instance sync preference off? | instance settings |
| Did a trust/audit hold block it? | `skills check`, `skills audit` |
| Was the source refresh pinned? | source `sourceRef` commit |

Fix the failing layer; do not weaken the audit or replace `replace` sync with direct file copying.
