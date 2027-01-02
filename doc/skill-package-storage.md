# Installed skill package storage

Installed repository and editable-skill contents can live in the configured storage
backend instead of PostgreSQL JSONB. The database keeps company-scoped package
identities, storage receipts, source tracking, versions, permissions and run pins.
The original repository tree, wrappers, binary bytes and executable flags retain
their existing behavior. New Git packages also retain an immutable restore recipe;
locally authored/edited packages and unproven legacy packages keep a durable copy.

## Source synchronization

Company creation publishes the bundled distribution and release pins before
assignments can reference them. The creating transaction saves inline versions
because a separate uploader cannot see the company until commit. The existing
package worker can convert them without changing their IDs. Startup reconciliation
publishes changed bundles for existing companies. A process shares one successful
read of its immutable distribution. Restart the server to pick up a new distribution.

Repository sync checks the tracked ref or pinned commit before fetching a
snapshot. GitHub installation, scheduled refresh and manual updates share the
same publication path. Standalone URL and catalog imports retain their own
source policy and update checks. Project access still controls selection.

The Core host reconciles linked folders at startup, when links change and
after native filesystem events settle for 200 ms. A periodic scan covers
missed events and unavailable watches. Set `PAPERCLIP_LOCAL_SKILL_POLL_SECONDS`
to change the default of 60 seconds. At `0`, polling is off and a missed
event requires another event, an explicit refresh or a restart. The worker
processes up to four links concurrently and stops waiting after 30 seconds
per link. A blocked filesystem call can outlive that deadline. Core skips
that link until the call settles, then retries on the next event or poll.
Explicit refreshes have no background deadline. Project roots
and permissions are resolved again on refresh. Only link directories on the
host that owns them. Servers sharing a database must agree on the contents
of any linked paths they can access.

First install and explicit saves return after publication. Ordinary reads,
including run preparation, use the last committed version while a new one
is being prepared. A legacy link without a version must reconcile before it
can run. Changes to supporting files and executable bits count as changes
even when `SKILL.md` is unchanged. A confirmed deletion under an accessible
parent removes an unused link or marks it unavailable while it is referenced.
Cleanup confirms absence before the deletion transaction. If a publisher
is busy, or the installation changed during the check, cleanup defers to
the next scan.

A successful scan that confirms removal retires unpinned delivery. Existing
pins keep their exact contents subject to Paperclip access checks. A failed
refresh or loss of upstream access leaves the last publication available
without an age limit. Plugin manifest changes and uninstall follow the same
rule. Connector assignments are checked separately on each run. Static tool
definitions belong to the asset, while assigned resources travel in connection
instructions and count toward the instructions budget.

## Installed content authority

Paperclip-owned skills use `sourceType: managed`, `sourceLocator: null`, and an
immutable `currentVersionId`. Creation, edits, deletion of files, forks and restores
prepare verified packages before a short transaction publishes the version, head,
metadata and audit. A competing head returns `409`; it never overwrites another
writer's files. Acknowledged saves survive cache loss. Studio submits the version it
read and preserves unsaved text on a conflict.

The server selects authorized versions in a batch. For a Runner using its
environment's installed company-wide skills, one statement reads the driver,
company setting, bindings, current versions and package receipts. Project
restrictions, missing installs and explicit assignments can require further
queries. A pin follows its skill ID across renames.

Repository entrypoints share one archive. Each version records its entrypoint
path and the exact discovery wrapper generated from that file at publication.
The original tree goes under `.paperclip-repository/` so relative links still
work. An adjacent `agents/openai.yaml` is also copied to the skill root.
The v1 asset digest covers all paths, sizes, hashes and executable modes,
including the wrapper and policy. Two skills from one archive therefore have
distinct runtime identities. A repository checkpoint reuses the source
version's file mappings. Editable forks own a standalone portable copy.

The Runner, directory adapters and installed audits use one publisher.
It computes this identity from the selected version and its
verified package manifest before opening the archive. If a small, single-file
manifest is absent from memory, installation can batch one query for selected
current versions' catalog Markdown. Core uses it only if it reproduces the
complete saved content hash and manifest receipt. Otherwise the archive and
manifest remain authoritative. The catalog shortcut is independent of origin.

On a miss, Core checks the compressed size and SHA-256 before extraction.
Entrypoints in one preparation can borrow the same archive. Up to eight small
archives (256 KiB each) can stay in memory for that preparation. Larger
archives stream into private temporary files removed after the scope and all
active readers finish. Each installer
extracts only its projected files directly into private staging under the
digest lock, checks their hashes and modes, adds the saved wrapper and any
policy alias, then renames the sealed tree into place and commits the manifest
last. Inline versions, repository versions without saved wrappers and archive
recovery use their existing verified readers.

An authorized file preview can read a version file without mounting a bundle.
Agent settings only probe installations whose package manifest and wrapper
are already available locally. Cold entries wait for an actual run.

The instance runtime asset directory must be private to Core. Isolate
mutually untrusted users from the server OS identity. A process running as
the directory owner can change read-only modes and modify nested files. A completed
read-only directory and matching manifest identify an installed skill even
after restart. Warm preparation checks the root and manifest without
walking, copying or hashing the tree. It does not detect changes inside a
nested directory until the file is used. The assigned skill reader checks
requested bytes against the admitted manifest. For a missing or damaged
versioned file it can reauthorize the pin, reinstall once and retry. Generated
connector and MCP assets use the same publisher with their current contents.
A retained remote session can skip a transfer when its files match the full
digest for that launch.

Recovery checks access, saved version IDs and the reconstructed v1 asset digest.
Active or recovering run pins block whole-skill deletion, even after the agent
assignment is detached.

See [ephemeral web-server operation](skill-ephemeral-web-servers.md) for the one-time
installation conversion, rollback boundary and qualification procedure.

## Automatic package upgrade

No data-migration command is required. The normal schema upgrade applies migration
0415 (`0415_zippy_zemo.sql`). External writes and automatic conversion are enabled by default. Startup
restores pending work from indexed `migration_at` / `maintenance_at` columns. The
shared delivery coordinator converts four snapshots and four versions per batch,
reading one legacy body at a time. It verifies the hash, uploads, reads the objects
back, validates extraction, then clears the legacy JSONB. Version IDs, revision numbers
and run pins stay unchanged. Failures retain the original bytes and retry after an hour.
Bundled releases also receive packages. They retain their inline inventory
for release validation and compatibility with older servers.

The nullable `repository_wrapper` column supports rolling upgrades. At worker
startup, Core schedules versions with missing representations on the existing
migration queue. Each pass queues at most four versions in primary key order
and resumes after the last ID. It leaves deferred retries on their existing
deadlines. It fills wrappers from the verified pinned archive and
leaves labels, authorship, IDs and run pins intact. A missing version body
or repository entrypoint causes a reported failure and retry. Conversion
never substitutes the current head. Older publishers can still write versions
without wrappers. Readers use the pinned original until the next startup or
an operator runs the versions phase. Inline versions remain readable if
conversion commits between the metadata and content reads.

`PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED=false` is an explicit compatibility override
for a coordinated rolling upgrade: it disables new external writes and automatic
package maintenance. All processes must support the new reader before allowing
external-only writes or clearing old payloads. Once automatic conversion runs, this
reader is the rollback floor; an older binary needs rehydrated database contents.
Use durable, backed-up local storage or S3-compatible storage for authored packages.
The extracted cache is not that storage backend.

Managed file and folder deletion publishes a new inventory. It requires no local
rollback copy. Unused uploads follow the existing orphan/deletion machinery; a
post-commit cache or notification failure cannot undo a committed save. Only the
explicit linked-local compatibility adapter retains filesystem rollback handling.

Create idempotency receipts retain the original response projection and immutable
version identity in `company_skill_mutation_receipts`; file-save receipts keep their
existing activity receipt shape. Retries reauthorize access. Deleted identities do
not transfer their receipts to a skill recreated with the same name. Skill bodies
remain in packages/versions rather than activity logs.

The optional `server/scripts/migrate-skill-packages.ts` command remains available for
diagnostics and controlled batches. It defaults to dry run, supports
`--phase=snapshots|versions|orphans|deletions|installations|eligibility|verification`, `--company=<uuid>`, `--limit=1..50`,
`--after=<uuid>`, `--apply` and `--clear-legacy`. It is not part of normal installation
or compatible routine upgrade. The installations phase is the one-time legacy
conversion boundary described in the linked runbook. Never point it at another instance's database/storage configuration.

New package-backed versions retain their complete path/kind/encoding index in
`package_file_map`, including identity mappings. Library and version listing read
this metadata without downloading manifests or archives. The bounded `versions`
phase also backfills older null indexes from verified manifests without changing
version IDs or content; include that phase in legacy conversion. Old null indexes
remain readable during conversion, with a cold manifest read when needed.

## Acquisition and retention

A missing package follows this order: verified local files, stored archive, legacy DB
contents, then an authorized exact-commit Git fetch. A new Git recipe records repository
identity, the original source, a full commit SHA, packager version, the precise included
file manifest (paths, encodings, modes, sizes and hashes), and the content hash. It is
loaded only on a cold miss, never with warm metadata queries. Recovery reads exactly
those files without rerunning discovery or today's filtering rules. A reused repository
name, wrong commit, changed file/mode/hash, missing original commit, or revoked source
credentials fails explicitly; it never substitutes the latest branch. Concurrent misses
coalesce and failed acquisition has a persisted five-minute backoff.

After 30 days, unused Git packages with a verified recipe can lose their cached archive
and extracted copy while retaining their identity, manifest and recipe. Current library
versions, explicit agent pins, active runs and unresolved recovery keep their packages.
A source/version change schedules another eligibility check; packages held by a run or
pin are also reconsidered on restart. This is conservative retention, not an immediate
promise to purge on unassignment. Legacy packages without a provable recipe and authored
or edited copies retain their durable bytes as long as a version references them.
A shared package remains durable when any referencing version lacks its own immutable
repository reference. This also conservatively retains per-skill Git imports without
repository projections. Authored preparation permanently marks the storage receipt as
durable, including when it joins a concurrent Git upload. Expiry checks that marker in
its update, so a later Git import cannot weaken an authored version's retention.

Runtime assets expire after 30 days without use. A coalesced hourly filesystem
lease protects preparation through durable run pinning. Cleanup shares the
publication lock and preserves assets referenced by active or recovering
native inputs and directory adapter run snapshots. The optional
`skillAssetDigests` array in the latter records content identities for
retention only. Authorization and recovery still use the saved version IDs.
See [recoverable disk cleanup](recoverable-disk-cleanup.md#skill-version-caches).

Package/version publication and deletion use transaction-aware work notifications;
local asset use signals its filesystem worker. Both reuse the delivery coordinator,
restore deadlines on startup, pause in drain/standby, and stop on shutdown. With no
pending conversion, retry, or eligible cache deadline they perform no recurring work.
Compatible servers resolve the durable head on each content operation and use
transactional publication checks. Content correctness needs no process-local
invalidation. Maintenance wake delivery across instances remains owned by the
delivery coordinator; startup reconstructs pending deadlines. No permanent
skills-specific DB listener is added.
Conversion retains authoritative legacy bytes until verification succeeds. Conversion
retries and cache/deletion dates are optional maintenance eligibility; they may wait
until the next ingress wake, including with package storage disabled. They do not
block idle sleep or claim an external Cloud alarm or measured host suspension.
Each object-deletion receipt has a 30-second storage deadline. Shutdown cancels
pending delete/existence requests; incomplete cleanup retains the receipt for retry.

## Execution and cache behavior

If an installation disappears during its access lease, concurrent requests in
one server share the same per-digest publication used on a cold start. Each
waiter rechecks its own required files. A failed publisher can be retried.
Separate processes still coordinate publication and cleanup on disk.

- New packages store one gzip tar archive and one manifest per company/content hash.
  The manifest contains paths, kinds, encodings, executable flags, byte sizes and
  SHA-256 values. PostgreSQL stores keys, hashes, sizes and ownership metadata.
- Preparation uses metadata-only version/package queries. Multiple selected versions
  are batched, and a shared repository descriptor is read once per preparation.
- Selection reads current permissions and installed versions. It never scans
  linked folders or refreshes source inventories. The final read restricts public
  rows to `access_source_id IS NULL` so concurrent scope changes fail closed.
- A cold package download is coalesced in process. Ordinary reads need
  no company-wide cache lock. The archive and each extracted
  file are verified before atomic publication. Extraction rejects unexpected entries,
  path escapes, links, duplicate paths, wrong sizes, modes and digests.
- Mutable source directories and generic runtime assets still require full
  tree verification. Immutable skill installations use the digest lock for
  publication, repair and cleanup. A subsequent installation or the retention
  worker clears staging left by a crash. Completed directories retain their
  existing access leases and active run pins.
- Concurrent cold package I/O is limited to two operations, with a queue of at most 32.
  Cached version inventories and file previews have a separate two-reader, 32-waiter
  bound, so slow storage cannot prevent verified local reads. Both queues honor deadlines
  and cancellation; an overloaded local-read queue does not trigger a storage download.
  Identical cold version/file reads are coalesced. Verified scratch restores repopulate
  the shared cache under the package publication lock, so subsequent reads
  reuse local bytes. Eviction verification runs outside that publication lock.
  Cold administrative responses also have a two-response, 32-waiter bound held
  through post-fill cleanup, so decoded inventories cannot accumulate behind storage work.
  Caller-scoped metadata is read before taking that permit. Acquisition and cleanup
  use a private database connection, so queued transaction readers cannot deadlock
  the ordinary pool, including instances configured with one connection.
  Legacy repository bodies load only inside the I/O limit, including when deriving
  a missing manifest. Waiting readers retain metadata rather than repository contents.
  Packages share the Git scanner's limits of 10,000 files and 100 MiB decoded bytes.
  Recovery splits reads within the Git reader's 9,990-file and 61 MiB batch limits.
  Individual manifests are limited to 48 MiB; the manifest cache holds 16 MiB of serialized data.
  Runtime readers use the saved wrapper and the shared manifest directly.
  The stat/digest cache holds
  at most 128,000 file records, with 24 concurrent file checks.
  Native skill asset manifests hold at most 32,000 file records and 128 entries.
- Shared extracted packages target 512 MiB and 64 directories per company, trimming
  on cold fills only, with at most two eviction attempts and a ten-second storage
  verification budget per fill. This is a soft limit during a storage outage: cleanup preserves
  the last recoverable copy. Runtime bundles use the separate retention policy above.
  Abandoned package staging directories receive a one-hour crash grace.
- Internal package caches, their files, and containing directories cannot be
  imported as local skill sources. Fork the installed skill to retain its original
  access restrictions.

Each entrypoint still has a self-contained runtime tree, and remote staging can
duplicate those trees. This change does not introduce a new runner transport format
or cross-entrypoint asset deduplication.

## Publication, cleanup, and backups

Source imports prepare and verify packages before opening their publication
transaction. Generic authoring calls can arrive inside an existing edit/idempotency
transaction; these retain that serialization lock during upload and use an independent
package connection to avoid a one-connection pool deadlock. No upload happens on the
unchanged warm preparation path.

Uploads use unique attempt keys. An incomplete attempt has a durable claim with a
ten-minute crash expiry. When an attempt fails or is cancelled, it expires only its
own unpublished claim so a retry can use fresh keys immediately. This cleanup has
a one-second client deadline and a transaction-local statement timeout. Cleanup
queued behind a busy pool skips its write after that deadline. If the database is
unavailable, the original crash expiry remains. Concurrent preparation on another
connection or replica waits for the receipt or an expired claim within its existing
three-minute request deadline. These reads stop when the request settles or is cancelled;
they add no idle background polling. An ambiguous database result never triggers
deletion of a possibly successful upload. A database trigger records
retired keys in `skill_package_deletions`, including company cascades. Promotion of
an upload to a published receipt does not enqueue its objects for deletion.

The maintenance phases `orphans` and `deletions` have the same dry-run/cursor controls.
`orphans` only removes unreferenced snapshot rows older than one day whose upload
claim is settled. Foreign keys protect referenced versions. `deletions` rechecks that
no live receipt owns the keys, deletes the two objects, confirms absence, then removes
the deletion receipt. Failed attempts have at least one hour of grace; retired
published objects have 30 days. These phases also run automatically from their saved
deadlines. Do not apply a blanket bucket lifecycle rule: authored packages and legacy
packages without exact restore recipes still require durable retention.

Database backups must be paired with object backups/history. Do not process deletion
receipts while a retained database backup outside the 30-day window still needs those
objects; extend receipt deadlines or retain object versions according to that backup
policy. A storage provider/bucket/prefix change requires copying and verifying the
objects first. The current storage facade does not find objects in an old bucket.

## Verification

`skill-package-store.test.ts` exercises real PostgreSQL/local storage, cold/warm
reads, same-size edits, offline historical restoration, missing durable objects,
upload recovery, company-deletion receipts, cancellation and resumable migration.
A reader that obtained its descriptor before the legacy clear pass follows the new
receipt, including when its old manifest is already cached. Existing source,
version-cache, retention, concurrency, authoring and runtime-context suites preserve
their original behavior checks. `runtime-context.test.ts` checks warm asset reuse,
source edits and repair through the normal native context builder. Additional recovery,
worker-lifecycle and asset-retention tests cover exact-commit restoration, automatic
conversion, persisted retry, idle/drain behavior and rebuilding expired native copies.

The native preparation benchmark accepts `--package-store=external` and
`--native-assets=true`. It reports elapsed time, PostgreSQL wire response bytes,
root-pool query count, object GET count/bytes, process RSS and preparation spans.
Use `--snapshot-file=<inventory.json>` for a representative saved package,
`--actor=agent --staging-shape=true` for authorization and unrelated-library load,
and `--network-delay-ms=5` for an emulated database delay. Synthetic local timings
are regression evidence, not a claim about deployed Railway latency.


To generate the same-size synthetic fixture without copying a private repository:

```sh
python3 - <<'PYTHON'
import hashlib, json
files = [{"path": "skills/diagnostic/SKILL.md", "kind": "skill", "content":
          "---\nname: diagnostic\ndescription: Native preparation benchmark\n---\nUse the bundled repository.\n"}]
for i in range(1348):
    text = hashlib.shake_256(str(i).encode()).hexdigest(8300)
    content = "\n".join(text[n:n + 64] for n in range(0, len(text), 64))[:16600]
    files.append({"path": f"assets/{i}.txt", "kind": "reference", "content": content})
with open("/tmp/skill-package-benchmark.json", "w") as output:
    json.dump(files, output, separators=(",", ":"))
PYTHON
pnpm --filter @paperclipai/server exec tsx scripts/benchmark-native-skill-preparation.ts --snapshot-file=/tmp/skill-package-benchmark.json --package-store=external --native-assets=true --actor=agent --staging-shape=true --network-delay-ms=5 --selected-skills=10 --warm-runs=20
```

The fixture generator reproduces the recorded file counts and JSON size, with new
synthetic content. Use `--selected-skills=1`, `2`, or `10` for comparable cases.

## Measured results, 2026-10-28

[Recorded samples](plans/2026-10-28-skill-package-performance-results.json) use a
synthetic 1,349-file, 22,799,129-byte JSON inventory. The multi-skill cases add one
entrypoint per additional selected skill. Each case includes native asset preparation,
fresh agent authorization, 155 unrelated library skills, and 5 ms of database network
delay in each direction. The table summarizes all 20 numbered warm samples; a fresh
service instance in the same process was measured separately.

| Selected skills | Warm median | Warm p95 | PostgreSQL response bytes | Ordinary queries | Object GETs |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 245 ms | 326 ms | 19,288 | 5 | 0 |
| 2 | 298 ms | 332 ms | 20,312 | 5 | 0 |
| 10 | 573 ms | 674 ms | 28,536 | 5 | 0 |

All warm cases transferred zero package file-content bytes through SQL and zero
object bytes. Query counts exclude the dedicated advisory-lock connection; wire bytes
include the measured proxy traffic. Cold preparation fetched one manifest and one
archive, about 13.45 MB total, even with ten selected entrypoints. Cold elapsed times
were 3.7, 6.3 and 11.0 seconds respectively. These local samples ran alongside other
verification work and do not establish production latency or a CPU reduction against
an unchanged baseline.

Median process CPU per warm preparation was 83/175/820 ms for 1/2/10 skills; filesystem
checks run concurrently, so CPU can exceed wall time. Process peak RSS was about
887/937/1,235 MB, including the application, synthetic fixture and cold allocations;
these are not incremental cache-memory measurements. Allocated instance file bytes
were about 97/152/596 MB. Runtime/native tree duplication remains visible here and is
a separate optimization. Cache budgets also mean sufficiently large selected sets or
many active companies can evict metadata/digests and require new hashing or asset
assembly; the warm timing is not a constant-time guarantee for arbitrary workloads.

The real S3-compatible proof used a disposable loopback MinIO server built from its
official `RELEASE.2025-04-22T22-12-26Z` source. An 18,008,626-byte archive containing
22 files (18,000,095 decoded bytes) passed multipart upload, independent read-back
verification and cold restoration. `server/scripts/verify-skill-package-s3.ts` repeats
this test against a loopback endpoint and creates/deletes its own bucket and database.
No production storage or Railway instance was changed.


Workspace typecheck, build, migration checks and focused integration tests passed.
The attempted full repository test run did not complete cleanly: parallel shards
reported fixture setup timeouts and assertions, then were stopped for isolation.
The affected skill concurrency assertion and sampled recovery/workspace failures passed
on isolated reruns. The remaining broad inventory is not claimed as verified; see the
[implementation record](plans/2026-10-28-skill-package-storage.md#implementation-verification-record).

## Automatic lifecycle follow-up verification

The final implementation passed 30 focused package/recovery/worker/native tests,
then 15 package/worker tests including two additional regressions for missing stored
objects with a live receipt and retaining unproven historical bytes. Source-sync,
version-retention and native integrations passed 73 tests. The idle-safety suite also
passed. Full workspace typecheck/build passed; the final server was rebuilt after the
manifest normalization fix. Migrations and map checks passed.

The shared PostgreSQL test-template path timed out (and exited a standalone benchmark
before measurement). The passing final runs used the supported
`PAPERCLIP_TEST_POSTGRES_TEMPLATE=0` fresh-cluster path. Earlier retirement assertions
caught PostgreSQL JSONB key reordering; manifest serialization now preserves its v1
wire encoding after a DB round trip. An empty native cache startup case was also fixed.

The final 20-sample warm runs measured:

| Selected skills | Median | p95 | SQL response bytes | Ordinary queries | Object reads |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 256 ms | 302 ms | 19,423 | 5 | 0 |
| 10 | 691 ms | 816 ms | 28,969 | 5 | 0 |

All warm samples still transfer zero package bodies through SQL and zero object bytes.
The larger restore recipe stays out of those queries. Ten-skill cold preparation was
slower on this busy host; the raw receipts retain that result as well as warm samples.
The earlier full repository test attempt remains incomplete; this follow-up does not
claim a clean full-suite result, deployed Railway measurements, or a live agent run.

### Administrative version reads

Version lists, current-version summaries, and test-run detail return file names/kinds
without bodies. Diff and restore fetch only the selected version through its existing
single-version endpoint. History uses the package IDs from the selected versions
to fetch receipts in one batch. Versions with a file map already have an index.
Support inspection reads the requested stored version without Git recovery.

Pinned versions can outlive an upgrade. Keep the inline reader until all retained
versions have packages. A file map can expose a subset under different names.
History, installation and recovery use the same mapping when reading those files.
The package manifest supplies the byte counts, hashes and executable modes.
Repository versions still need their entrypoint wrapper. Runners that lack archive
support and mappings that expose only part of an archive use directory delivery.

Package preparation renews a 24-hour publication grace. Publication and retirement
lock the same package row and recheck its receipt/current references before commit;
a prepared receipt retired before publication cannot silently become current.
