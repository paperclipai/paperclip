# Supersede unstarted install suites

A deployment can start a test routine through its bearer webhook. Use
`always_enqueue` so separate installs create separate occurrences. The caller
sends `installId`, `commit` and `imageDigest` and uses the install ID as the
webhook idempotency key. This change accepts `ci-<run>-<attempt>` install IDs.

An optional nonsecret environment setting, `PAPERCLIP_POST_INSTALL_SUITE_POLICY`,
selects one company, routine and webhook trigger as JSON with `companyId`,
`routineId` and `triggerId`. Missing or invalid policy preserves stock behavior.
No deployment identifiers are built into Core.

When a matching event creates its occurrence, the existing routine transaction
locks older linked tasks and runs. It cancels only occurrences that have never
started. The latest occurrence and active work remain. Findings are retained.
A replay keeps the existing occurrence. Pausing the routine or disabling the
webhook remains the shutoff. Remove the setting to restore stock concurrency.
