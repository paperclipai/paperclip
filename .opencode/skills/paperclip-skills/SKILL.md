---
name: paperclip-skills
description: >-
  Work with Paperclip's four skill layers: the app-shipped catalog under
  packages/skills-catalog, a company's skill library (import, create, versions,
  updates, audit, forks, sharing), agent desired-skill assignment and runtime
  materialization, and repo-shipped runtime skills. Use when authoring,
  installing, syncing, auditing, or debugging an agent skill.
  Trigger paths: `packages/skills-catalog/`, `server/src/routes/company-skills.ts`, `skills/`.
---

# Paperclip Skills

"Skill" means four different things in this repository. Confusing them is the most common failure.
Establish the layer before editing anything.

## Purpose and scope

This skill covers the catalog, company skill library, agent assignment/runtime sync, and repo-shipped
runtime skills. It defers adapter skill-delivery mechanics to `paperclip-adapters` and permissions to
`paperclip-governance`. This `.opencode/skills/` collection is an OpenCode skill set for maintainers — it
is not installed into agents by Paperclip.

## Activation and collaboration

Load this skill when adding a catalog skill, importing/syncing company skills, debugging why an agent did
not load a skill, or auditing skill contents. Load `paperclip-adapters` when the adapter's
`listSkills`/`syncSkills` or materialization is the failing layer. Read
[references/skill-systems.md](references/skill-systems.md) for the four layers and their tables, and
[references/authoring-and-delivery.md](references/authoring-and-delivery.md) for authoring, packaging,
auditing, and delivery rules.

## Verified source map

```text
packages/skills-catalog/                       app-shipped catalog
  catalog/bundled/{docs,paperclip-operations,product,quality,software-development}/
  catalog/optional/*
  generated/catalog.json                       built manifest
  scripts/build-catalog-manifest.ts             builds catalog.json
  scripts/validate-catalog.ts                   validates frontmatter/paths
  src/catalog-builder.ts, src/frontmatter.ts
server/src/routes/company-skills.ts            catalog + library + versions + tests + social
server/src/routes/company-skill-policy.ts      company skill policy
server/src/routes/mcp-skills.ts                skill surface for MCP clients
server/src/services/skill-*.ts                 packages, sources, snapshots, audits, imports
server/src/services/skills-catalog.ts          catalog serving
packages/db/src/schema/company_skills.ts       company_skills, versions, stars, comments,
                                               test inputs/templates/runs, receipts
packages/db/src/schema/company_skill_sources.ts skill sources and import budgets
packages/db/src/schema/company_skill_policies.ts
skills/                                        repo-shipped runtime skills (paperclip, board, …)
skills-releases/{v,v7-roster}/                 versioned skill releases
docs/guides/agent-developer/writing-a-skill.md
docs/guides/agent-developer/skills-store.md
```

## Verified commands

```bash
pnpm --filter @paperclipai/skills-catalog validate
pnpm --filter @paperclipai/skills-catalog build:manifest
pnpm --filter @paperclipai/skills-catalog test
paperclipai skills browse --kind bundled
paperclipai skills search --query <text>
paperclipai skills inspect <catalogRef>
paperclipai skills install <catalogRef> -C <companyId> [--as <slug>] [--force]
paperclipai skills list -C <companyId>
paperclipai skills import <source> -C <companyId>
paperclipai skills create -C <companyId> --name "<name>" [--slug <slug>] [--body-file <path>]
paperclipai skills scan-projects -C <companyId>
paperclipai skills check -C <companyId> [skillRef]
paperclipai skills update -C <companyId> --all
paperclipai skills audit -C <companyId> [skillRef]
paperclipai skills agent list <agentRef> -C <companyId>
paperclipai skills agent sync <agentRef> -C <companyId> --skill <ref> --mode add|remove|replace
```

## Execution workflow

1. **Classify the layer.** Catalog package, company library row, agent desired set, or runtime delivery.
2. **Catalog:** add a directory with `SKILL.md` (+ optional `references/`, `scripts/`, `assets/`), rebuild
   `generated/catalog.json`, run `validate`, then the package tests.
3. **Library:** import from a pinned source, install from the catalog, or create a local skill. Inspect
   what was imported (files, trust level, inventory) before assigning it.
4. **Authoring:** frontmatter `name` + a `description` that states what it does *and when to use it*; the
   description is the routing index. Keep the body procedural and ground every path/command.
5. **Assign:** `skills agent sync` with `add`/`remove`/`replace`; `replace` is destructive. Then inspect
   the snapshot entries and warnings.
6. **Diagnose delivery:** adapter supports skills? `requiresMaterializedRuntimeSkills`? runtime sync
   preference enabled? file inventory complete? trust level allowed by company policy?
7. **Test:** catalog tests, company skill test runs where available, and the relevant package suites.

## Guardrails and verification

- **Never conflate layers.** Editing `skills/paperclip/` does not change the app catalog; `catalog/` is not
  a company library; `.opencode/skills/` is not installed into agents.
- **Description is the contract.** Agents route on `name` + `description`. A vague description means the
  skill never activates; an over-broad one means it activates wrongly.
- **No hidden execution.** Importing never executes scripts, hooks, installers, or builds. Trust level is
  derived from files (`markdown_only`, `assets`, `scripts_executables`); `--force` discards local edits or
  soft audit holds but never a hard-stop finding.
- **Pinned sources.** Git-backed imports must resolve to a 40-character commit SHA. A branch cannot change
  what agents run until the source is refreshed.
- **Read-only origins.** GitHub originals are read-only; fork/copy to edit.
- **Company scope and sharing.** `private`, `company`, `public_link` are real visibility boundaries.
- **Don't smuggle secrets or instructions.** Skills are prompt content: no credentials, no `.env` values,
  no attempt to override the agent's core instructions or governance.
- **Verify paths and commands.** Catalog validation checks frontmatter and file references; a green build
  is not proof a skill activates. Confirm with `skills agent list` after sync.
