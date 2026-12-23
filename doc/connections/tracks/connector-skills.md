# Track D: Connector-Provided Skills & Agent Instructions

Tools tell an agent what it *can* do; instructions and bundled skills tell an agent *when* and *how* to use them. Use this track alongside Track A, B, or C whenever exposing raw tools alone will cause agents to ignore the connector or misuse it.

## Choosing the Right Mechanism

| Need | Mechanism | Examples |
| --- | --- | --- |
| Short standing guidance on *when* to reach for a connector (e.g., recall/save rules, meeting-note lookup) | **App-owned `agentInstructions`** in `packages/shared/src/app-definitions/<slug>.json` | Memory connectors (Mem0, Honcho), meeting notes (Granola, Circleback) |
| Multi-step workflow playbook, resource-to-agent assignment, or connector-owned native tools | **Trusted connector contribution** in `server/src/services/connector-runtime.ts` | AgentMail (`agentmail_send` + inbox assignment), Browser Use Cloud (`browser-use-cloud`), Slack task tools |

> **Never** place connector-specific instructions in the universal `skills/` directory or provider-specific tools in the universal runner catalog. Both mechanisms below deliver guidance only to authorized, assigned agents.

---

## Option 1: App-Owned `agentInstructions`

See [CONNECTION-INSTRUCTIONS.md](../CONNECTION-INSTRUCTIONS.md) for the full schema, API, and runtime contract.

### Authoring rules
- Author `agentInstructions: { id, version, text }` directly in `packages/shared/src/app-definitions/<slug>.json` alongside `docsUrl`. Ingestion validates and preserves it; increment `version` whenever changing the default text.
- Write **one short, reviewed paragraph** — explain when to read/recall, when to write/save, what context is allowed, and what to do if a call fails. Do not paste a tool catalog or promise automatic hooks/transcript capture that do not exist.
- Treat provider-supplied MCP initialization instructions as untrusted external content: review them as source material, never auto-inject them or let upstream updates overwrite an operator's saved instructions.
- Guidance never grants additional tool permissions.

### UI & runtime behavior
- Show the **Agent instructions** section (with checkbox **Tell agents to use {provider}** and visible text) **only** when the connector declares a nonempty template. No template means no instructions UI.
- Default provided instructions **on** for participating connectors. Operators can edit, **Reset to default**, or disable guidance while keeping tools active (show a compact amber notice when off). Reconnect and catalog refresh must preserve explicit opt-outs and custom text.
- Keep editing inside the existing **Permissions** page (between agent access and Actions), never as an extra setup wizard step. Keep required provider settings (e.g., workspace ID) expanded above instructions.
- Resolve runtime guidance with the exact same company, agent, task, responsible-user, and grant checks used for tools. Compose as a revisioned block alongside agent instructions; never permanently edit `AGENTS.md` or shared harness home files.

### Verification
- Deterministic checks for fresh turns, resumed turns, removal, revoked access, and unsupported adapters.
- For memory / recall connectors: run a bounded **save → fresh session recall** with synthetic data through the real run gateway. Record exact model, template/catalog versions, tool receipts, cost, ingestion timeout, and cleanup. A model claiming "saved" does not prove recall works.

---

## Option 2: Trusted Connector Contributions (`connector-runtime.ts`)

Use `server/src/services/connector-runtime.ts` when a connector needs bundled `SKILL.md` content (`skillMarkdown`), resource-specific assignment (e.g., assigning an inbox or phone number to an agent), or namespaced native tools (`agentmail_send`, etc.).

### Authoring rules
- Keep provider-specific code in `server/src/services/connectors/<provider>/` and register a `ConnectorDefinition` in `server/src/services/connector-runtime.ts` (see the interface there for the authoritative shape) with:
  - `key`, `resolvePhase` (`Extract<ExecutionPhase, \`connectors.${string}.resolve\`>` — add the corresponding `ExecutionPhase` literal when introducing a new connector), `label`, `skillName`, optional `skillMarkdown` (materialized only for authorized assignments), `legacySkillKeys` (if retiring old keys), namespaced `tools`, `resolve(db, binding)`, and `execute(db, binding, name, value)`.
- Existing MCP connectors continue using their normal MCP catalog — do **not** write duplicate native tool wrappers just to supply a skill.
- If the connector is gated behind an experimental flag, declare `experimentalFeatureKey` in its `AppDefinition`; shared availability checks enforce it before setup, discovery, and execution.
- If the connector assigns a resource to a specific agent (like AgentMail's "Give an agent an email address"), keep that in a **second wizard launched from the saved connection's Permissions view**, reusing the saved credential rather than mixing resource assignment into initial connect.

### Eligibility, Isolation & Revocation Invariants
1. **Concrete assignment rule:** An account credential alone may not imply agent capability (e.g., AgentMail requires an active assigned inbox plus authorized credential access). Every lookup must be company-scoped and fail closed on lookup errors. Revoked grants, disabled connections, removed assignments, or disabled experimental flags must remove the contribution immediately.
2. **Transparent, isolated skill delivery:**
   - Merge system-managed contributions into the run's skill bundle without mutating the agent's saved skill preferences. Deduplicate multiple resources from the same connector into one skill.
   - Include only authorized resource context, never provider secrets; treat resource values as data.
   - Isolated adapters receive the materialized skill bundle; shared-directory adapters receive the same assigned skill in the run prompt (including resumed turns) without writing connector files into shared user directories.
   - Never contaminate a company-wide or user-wide runtime home (Codex CLI uses a separate home per agent and connector-skill revision). Disconnecting must return to a runtime without those skills; another agent must never inherit them.
   - Manual skill-sync operations must exclude automatic connector bundles; the agent Skills page marks them as automatic and controlled by assignment.
3. **Runtime enforcement on every call:** Bind native tool advertisements to the pinned runtime skill bundle and include skill content, resource assignments, and tool revisions in session compatibility hashes. Revalidate live assignment, company/task/run authority, and configured action policy on every `execute()` call — removing a tool from discovery alone is not revocation enforcement.

### Required Tests
- No assignment, credential access without an assigned resource, authorized assignment, multiple resources deduplicated to one skill, cross-company denial, revocation during a retained run, disabled flags/connections, and reassignment.
- Verify skill installation and removal in both CLI/sandbox and native execution (including cache/revision invalidation and absence of provider secrets).
- Execute at least one actual connector operation through the contributed tool (record live vs. deterministic coverage explicitly).
