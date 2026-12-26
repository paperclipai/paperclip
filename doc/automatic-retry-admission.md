# Automatic retry admission

Automatic run starts use the existing company brake and an additional agent outage gate. Both gates must admit the work. The agent gate does not replace company limits, budgets, approvals, pause controls, or person-origin checks.

The agent gate opens after two recent automatic runs for the same company and agent fail with the same structured unreachable code. The current window is 15 minutes. Supported codes are `workspace_discovery_unreachable` and `model_service_unreachable`. Authentication, quota, and safeguard failures do not open this gate. The Codex adapter maps the exact workspace discovery failure only from a failed terminal turn. Text from tools, ordinary messages, and reconnect notices does not qualify.

One probe can run while the gate is open. The reservation has a 60-second lease. A running bound probe still excludes another probe after the lease expires. Recovery-created probes bind to the new run inside the run insertion transaction, before queue publication. Start-only retries bind to their existing run ID. Unused or failed reservations release their claims.

A successful run for the same agent closes the gate. Another agent's success does not close it. Denied work stores its wake deadline in PostgreSQL. The existing dispatch scheduler reads these deadlines on startup and resumes eligible work without a separate polling service. Producers register a dispatch notification before they save a hold in the same transaction. An existing future wake at or before the denied deadline needs no write or notification; dispatch will check admission again at that wake. A new, earlier or expired deadline registers a notification before saving its replacement. Dispatch reads at most 256 due wakes per batch. It keeps the exact PostgreSQL timestamp for acknowledgement and clears the batch in one write. A changed deadline survives an old acknowledgement.

The additive database migration creates `scoped_outage_brakes` and its reservation functions. Apply the migration before the new server code starts. An older server can ignore this table. Keep the table during an application rollback; it contains coordinator state and does not replace run history. The fixed window and lease values are implementation constants, not new configuration settings.

Tests cover failure matching, admission rollback, concurrent PostgreSQL reservations, creation binding, and start-only binding. Deployment acceptance must also verify a real outage, process restart, successful recovery, and the existing company limits.
