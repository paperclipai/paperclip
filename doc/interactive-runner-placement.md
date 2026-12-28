# Interactive Runner placement

An agent's default adapter is part of its ordinary execution configuration.
A request for interactive assignment delivery must not change that adapter or
fall back to ordinary execution when the interactive client is unavailable.

A shared placement contract normalizes the configured capability. Provider protocols
remain in the external-agent module. Pairing, current
binding authorization, native effects and heartbeat dispatch use that check.
It recognizes the existing `paperclip_runner` placements `openai_dot`, `grok_bot`
and `muse`. It does not grant authority to a binding or to a run. Company scope,
operator and grant checks, readiness, budgets, Stop, controller leases and fencing
remain with their existing services.

For source-level selection preparation, heartbeat recognizes an optional
`runnerProfileJson.interactiveAssignment.provider` request before native admission.
An explicit request must match an existing supported placement. Otherwise it
fails with `interactive_client_unavailable` or `interactive_provider_mismatch`.
This field has no public writer or user interface in this draft. It must not be
written by a production caller until versioned admission and recovery coverage
are complete. When a native execution already exists, its admitted provider
continues to determine placement, including after configuration changes.

Local Codex, Claude, Gemini and Grok adapters remain unavailable for this
interactive route. A provider string in a local adapter configuration does not
prove a compatible interactive client. A separate route for an existing local
agent needs a supported client contract, explicit binding selection and an
authorized admission writer. Idle receipt, conversation association, readiness
and renewal, durable deduplication, terminal completion and recovery must be
proved before that route is enabled. A working MCP connection or an OAuth
callback listener does not prove an idle event consumer.

This draft is a selection and dispatch guard for issue #27524. It does not
implement an idle receiver, open a listener, enable local-adapter pairing or
claim that the issue is fixed.
