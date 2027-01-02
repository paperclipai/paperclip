---
title: Skills
summary: Company skill library listing, slim gallery list view, and lightweight editor autocomplete view
---

Company skills provide reusable instructions and tool workflows that agents and users can invoke via `/` slash commands.

## List Company Skills

```
GET /api/companies/{companyId}/skills
```

Returns all visible skills in the company library. By default (when `view` is omitted), each item is a full `CompanySkillListItem` supporting `q`, `sort`, `categories`, `scope`, `include`, `folderId`, and `includeSubtree` query parameters. For agents with `low_trust_review` or `denied` trust resolution, `folderId` and `folderPath` are redacted to `null` on skill list and detail responses, and queries filtered by `folderId` return `[]`.

Optional view query parameter:

| Parameter | Value | Description |
|-----------|-------|-------------|
| `view` | `autocomplete` | Returns a lightweight `{ id, key, name, slug, description }[]` projection sorted by `(name ASC, key ASC)` instead of full `CompanySkillListItem` objects. `description` is normalized to a single-line preview by collapsing whitespace and truncating to at most 120 Unicode codepoints with a trailing `…` when longer; `null` or whitespace-only descriptions return `null`. Enforces the same `assertCompanyAccess` and project-scoped skill source visibility predicates as the default list, and repairs missing bundled skills if needed. Unsupported `view` values return `400 Bad Request`. |
| `view` | `list` | Returns slim `CompanySkillListItem[]` records optimized for gallery cards while supporting the same `q`, `sort`, `categories`, `scope`, `include`, `folderId`, and `includeSubtree` query parameters, visibility predicates, and `attachedAgentCount` semantics as the default list. Omits `fileInventory` (returning `[]`), projects only the scalar `metadata` keys needed to derive source and catalog fields, and normalizes `description` to a single-line preview truncated to at most 280 Unicode codepoints with a trailing `…` when longer (matching against the full untruncated `description` whenever `q` is supplied). Unsupported `view` values return `400 Bad Request`. |

### Conditional Responses

`GET /api/companies/{companyId}/skills` (default, `view=list`, and `view=autocomplete`) sets `Cache-Control: private, no-cache` and a weak `ETag` (`W/"..."`). Clients sending a matching `If-None-Match` header receive `304 Not Modified`.
