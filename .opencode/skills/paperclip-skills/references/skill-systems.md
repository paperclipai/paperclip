# The four skill systems

## 1. App-shipped catalog (`packages/skills-catalog/`)

Skills that ship with Paperclip and can be installed into a company library.

```text
catalog/bundled/docs/
catalog/bundled/paperclip-operations/
catalog/bundled/product/
catalog/bundled/quality/
catalog/bundled/software-development/
catalog/optional/
generated/catalog.json
```

- Each skill is a directory with `SKILL.md` and optional supporting files.
- `packages/skills-catalog/scripts/build-catalog-manifest.ts` walks the catalog and writes `generated/catalog.json` with
  frontmatter, paths, categories, tags, and kind (`bundled` / `optional`).
- `packages/skills-catalog/scripts/validate-catalog.ts` rejects malformed frontmatter, missing descriptions, broken relative
  links, missing files, and unsafe sizes.
- `src/catalog-builder.ts` and `src/frontmatter.ts` hold the build/parse logic.
- Bundled skills are installed by default/visible; optional skills are curated but not always installed.
- Some optional skills are deliberately thin wrappers that point at an external live playbook instead of
  vendoring it.

## 2. Company skill library (`company_skills`)

Per-company installed skills. Main columns:

```text
id, companyId, folderId, key, slug, name, description, markdown,
sourceType, sourceLocator, sourceRef, trustLevel, compatibility,
fileInventory, iconUrl, color, tagline, authorName, homepageUrl,
categories[], sharingScope, accessSourceId, publicShareToken,
forkedFromSkillId, forkedFromCompanyId, starCount, installCount, forkCount,
currentVersionId, metadata, createdAt, updatedAt
```

Source types and trust:

| Source type | Badge | Origin |
| --- | --- | --- |
| `catalog` | Paperclip / catalog | Bundled catalog install (pinned) |
| `github` | GitHub | Repo import pinned to a 40-char commit |
| `skills_sh` | skills.sh | Registry import resolving to GitHub |
| `url` | URL | Raw markdown URL |
| `local_path` | Local | In-app creation or project workspace scan |

Trust levels are derived from files, not declared:

- `markdown_only` — only `.md`.
- `assets` — markdown + static files (images/PDFs), no executable code.
- `scripts_executables` — any script; highest scrutiny.

Supporting tables:

| Table | Purpose |
| --- | --- |
| `company_skill_versions` | Immutable content versions |
| `company_skill_mutation_receipts` | Idempotency for skill mutations |
| `company_skill_stars`, `company_skill_comments` | Social surface |
| `company_skill_test_inputs` | Saved test inputs |
| `company_skill_test_run_templates` | Reusable test-run configuration |
| `company_skill_test_runs` | Actual test executions |
| `skill_package_deletions` | Pending package file cleanup |
| `company_skill_repository_snapshots` | Repo snapshot metadata |
| `company_skill_sources`, `project_skill_sources`, `company_skill_source_entries` | Import sources and discovered entries |
| `company_skill_import_budgets` | Import budget accounting |
| `company_skill_policies` | Per-company default effect (`allow`/`deny`) + rules |

Sharing scopes: `private`, `company`, `public_link` (tokenized public share).

Update semantics: `check` reports drift/updates; `update` installs them; `reset` restores a catalog-managed
skill to its pinned origin; `--force` discards local edits or soft audit holds but hard-stop findings still
fail. Forking creates an independent local copy.

## 3. Agent desired skills and runtime sync

- An agent has a desired set of company skills (`agent_skill_assignments` / desired-skill state) and a
  runtime snapshot.
- Sync modes: `add` (merge, keep others), `remove` (delete only named), `replace` (destructive overwrite).
- `skills agent list <agent>` returns entries with state (`available`, `configured`, `installed`,
  `missing`, `stale`, `external`), origin (`company_managed`, `user_installed`, `external_unknown`),
  desired/managed flags, and warnings.
- The adapter decides delivery (`listSkills` / `syncSkills`); the server materializes files when the
  adapter requires it (`requiresMaterializedRuntimeSkills`).
- An instance-level preference governs whether the company library is pushed down to agents at all.

## 4. Repo-shipped runtime skills (`skills/`)

Operational skills for agents running against a Paperclip instance:

```text
skills/paperclip/                    main operational skill (+ references/, scripts/)
skills/paperclip-board/
skills/paperclip-create-agent/
skills/paperclip-converting-plans-to-tasks/
skills/para-memory-files/
skills/agentmail/, skills/slack/, skills/complain/, skills/suggestion-box/
skills-releases/paperclip/{v,v7-roster}/   versioned releases with releases.json
```

These are read by agents at runtime (for example through an agent's instructions bundle or a skills
directory) and are released separately from the app-shipped catalog. Do not edit them as part of catalog
work.

## 5. API and CLI surface

Company skill routes (under the company-skills router):

- Catalog: `GET /api/skills/catalog`, `/api/skills/catalog/:id`, `/api/skills/catalog/:id/files`.
- Library: `GET/POST /api/companies/:companyId/skills`, `GET/DELETE .../skills/:skillId`,
  `GET .../files`, `GET .../versions`, `GET .../update-status`, `GET .../update-diff`,
  `POST .../reset`, `POST .../fork-precheck`.
- Import/sources: `POST .../skills/import`, `.../skills/install-catalog`, `scan-projects`,
  `skill-sources/*` (discover, preview, create, refresh, branches, settings, delete).
- Tests: `GET/POST .../skills/:skillId/test-inputs`, `.../test-runs`, `.../skill-test-run-templates`,
  cancel/delete runs.
- Social: star/unstar, comments.
- Agent sync: `GET /api/agents/:agentId/skills`, `POST /api/agents/:agentId/skills/sync`.

CLI mirrors these under `paperclipai skills` and `paperclipai skill` (single-skill file reads/updates).
