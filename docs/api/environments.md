---
title: Environments API
summary: Company-scoped access rules for environment lease listing and lookup
---

Execution environments can be shared at the instance level while individual runtime leases belong to a specific company.

## List Leases for an Environment

`GET /api/environments/:id/leases`

Query parameters:

- `status` (optional) — filter leases by status (for example `active`).
- `companyId` (optional) — filter leases to a single company UUID.

Access rules:

- **Instance administrators and `local_trusted` implicit board callers** can list leases across all companies (or filter by any `companyId`).
- **Company-scoped board callers** receive only leases whose `companyId` belongs to a company they have access to.
- Requesting a `companyId` outside the caller's authorized companies returns `403 Forbidden`.
- Requesting an unknown environment returns `404 Not Found`.

## Get an Environment Lease

`GET /api/environment-leases/:leaseId`

Access rules:

- **Instance administrators and `local_trusted` implicit board callers** can read any lease.
- **Company-scoped board callers** can read only leases belonging to companies they have access to. Leases belonging to other companies return `404 Not Found` (`{ "error": "Environment lease not found" }`), matching the response for a nonexistent lease ID.
