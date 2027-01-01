---
title: Company Storage Backends API
summary: Company-scoped BYO cloud object storage configuration and live round-trip probing
---

Companies can configure a dedicated Bring-Your-Own (BYO) cloud object storage backend (`s3` for AWS S3 and S3-compatible endpoints, or `azure_blob` for Azure Blob Storage) so attachments, artifacts, skill packages, runner checkpoints/backups, git restore points, workspace snapshots, and run logs for that company are stored in the customer's bucket or container.

## Authorization & Experimental Gate

All four endpoints are scoped to `/api/companies/:companyId/storage-backend` and enforce:

- **Board authentication (`assertBoard`)** — agent API keys cannot read or modify company storage backend configuration.
- **Company access (`assertCompanyAccess`)** — the caller must have board access to `:companyId`.
- **Instance administrator (`requireInstanceAdmin`)** — the caller must be an instance administrator (or `local_trusted` implicit board caller).
- **Experimental feature gate (`enableByocStorage`)** — `enableByocStorage` defaults to `false` in Experimental Settings. When `enableByocStorage` is `false`, all four operations (`GET`, `PUT`, `POST /probe`, and `DELETE`) return `422 Unprocessable Entity` (`code: "byoc_storage_disabled"`).

All secret credentials are stored in `company_secrets` (never in plaintext config JSON) and are redacted from all responses and `activity_log` entries.

## Get Company Storage Backend Status

`GET /api/companies/:companyId/storage-backend`

Returns whether BYO object storage is enabled on the instance, the company's current `effectiveProvider` (`"local_disk"`, `"s3"`, or `"azure_blob"`), and a redacted `backend` summary (`null` when unconfigured).

## Configure or Update a Company Storage Backend

`PUT /api/companies/:companyId/storage-backend`

Configures or updates the company's BYO object storage backend and records a `company.storage_backend.upserted` activity log entry.

### Supported Providers & Credential Inputs

1. **AWS S3 / S3-compatible (`provider: "s3"`):**
   - `config`: `{ bucket, region, endpoint?, forcePathStyle?, keyPrefix? }`. Custom `endpoint` URLs must use `https://` and resolve only to public network addresses; DNS resolution is validated on preflight/save and pinned at connection time so private or link-local addresses are rejected.
   - Authentication: supply either inline `credentials: { accessKeyId, secretAccessKey, sessionToken? }` (staged as fresh revision-scoped `company_secrets` references before atomically updating the backend row) or `secretRefs: { accessKeyIdSecretId, secretAccessKeySecretId, sessionTokenSecretId? }` referencing active secrets owned by `:companyId`. Omitting both on an update to an existing `s3` row reuses the currently bound `secretRefs`.

2. **Azure Blob Storage (`provider: "azure_blob"`):**
   - `config`: `{ authMode: "shared_key" | "entra_service_principal", containerUrl, accountName?, containerName?, tenantId?, clientId?, keyPrefix? }`. `containerUrl` must target `https://<account>.blob.core.windows.net/<container>`.
   - Authentication:
     - `authMode: "shared_key"`: supply `credentials: { accountKey }` (base64 storage account key) or `secretRefs: { accountKeySecretId }`.
     - `authMode: "entra_service_principal"`: require `config.tenantId` and `config.clientId`, and supply `credentials: { clientSecret }` or `secretRefs: { clientSecretSecretId }`.

### Common Fields & Preflight Probe Behavior

- `status` (optional, default `"active"`) — `"active"` or `"disabled"`.
- `fallbackReadDefault` (optional, default `true`) — when `true`, `getObject` and `headObject` fall back on `404` / `NoSuchKey` **reads only** to the instance default storage provider so historical objects written prior to BYO activation remain readable. All new writes (`putFile` and active run-log writes) go strictly to the customer's BYO backend and fail closed if the BYO bucket/container is unreachable.
- `skipPreflightProbe` (optional, default `false`) — when `status === "active"` and `skipPreflightProbe` is `false`, `PUT` executes the live round-trip probe (`<companyId>/.paperclip-storage-probe/<uuid>`) **before** staging secrets or updating the database row. If the bucket/container or credentials fail write, read-back SHA-256 verification, or delete, `PUT` fails closed with `422 Unprocessable Entity` (`code: "storage_backend_probe_failed"`) without modifying existing active storage.

## Probe a Company Storage Backend

`POST /api/companies/:companyId/storage-backend/probe`

Executes a live round-trip verification (`putObject` -> `getObject` SHA-256 verification -> `deleteObject`) under `<companyId>/.paperclip-storage-probe/<uuid>` and logs `company.storage_backend.probed`.

- Accepting `{}` (empty JSON object) probes the company's currently saved backend configuration and updates `lastProbedAt` (or returns `404 Not Found` if no backend is saved).
- Accepting a full `s3` or `azure_blob` payload probes candidate configuration/credentials without persisting changes.

Returns `{ ok: true, provider, objectKey, verifiedSha256, latencyMs, probedAt }` on success, or `422 Unprocessable Entity` (`code: "storage_backend_probe_failed"`) on failure.

## Disable or Delete a Company Storage Backend

- **Disabling (`PUT` with `status: "disabled"`)** retains the saved configuration and secret references in inactive state while immediately reverting `effectiveProvider` and new writes/reads for `:companyId` back to the instance default storage provider.
- **Deleting (`DELETE /api/companies/:companyId/storage-backend`)** removes the `company_storage_backends` row for `:companyId`, logs `company.storage_backend.deleted`, returns `{ deleted: boolean }`, and routes subsequent storage operations for `:companyId` to the instance default storage provider. Objects already written into the customer's external bucket or container are not deleted by removing the configuration row.
