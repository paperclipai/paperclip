import type { Agent } from "@paperclipai/shared";
import type {
  MinichatContextKind,
  MinichatContextParam,
  MinichatMessage,
  MinichatPageContext,
} from "@/components/minichat/types";

export type {
  MinichatContextKind,
  MinichatContextParam,
  MinichatMessage,
  MinichatPageContext,
};

export type MinichatHostPageId =
  | "record"
  | "database"
  | "agent_config"
  | "routine"
  | "skill";

export interface MinichatScenarioConfig {
  page: MinichatHostPageId;
  context: MinichatPageContext;
  initialMessages: MinichatMessage[];
  suggestedPrompt: string;
  simulatedReply: (userText: string, agent: Agent, ctx: MinichatPageContext | null) => {
    body: string;
    workSummary: string;
  };
}

export const MINICHAT_SCENARIOS: Record<MinichatHostPageId, MinichatScenarioConfig> = {
  record: {
    page: "record",
    context: {
      kind: "record",
      kindLabel: "Record",
      entityTitle: "Acme Corp — Enterprise Renewal",
      entityId: "rec_01j9x4k8m2",
      pageUrl: "/PAP/records/crm/accounts?record=rec_01j9x4k8m2",
      params: [
        { label: "Database", value: "crm/accounts", mono: true },
        { label: "Record", value: "Acme Corp — Enterprise Renewal" },
        { label: "Record ID", value: "rec_01j9x4k8m2", mono: true },
        { label: "Stage", value: "Negotiation" },
        { label: "ARR", value: "$148,000", mono: true },
      ],
    },
    initialMessages: [
      {
        id: "rec-1",
        author: "user",
        body: "Can you check their renewal blockers and draft a short follow-up note for the account owner?",
        timestamp: "2:14 PM",
        pageContext: {
          kind: "record",
          kindLabel: "Record",
          entityTitle: "Acme Corp — Enterprise Renewal",
          entityId: "rec_01j9x4k8m2",
          pageUrl: "/PAP/records/crm/accounts?record=rec_01j9x4k8m2",
          params: [
            { label: "Database", value: "crm/accounts", mono: true },
            { label: "Record", value: "Acme Corp — Enterprise Renewal" },
            { label: "Record ID", value: "rec_01j9x4k8m2", mono: true },
            { label: "Stage", value: "Negotiation" },
            { label: "ARR", value: "$148,000", mono: true },
          ],
        },
      },
      {
        id: "rec-2",
        author: "agent",
        body: "I inspected **Acme Corp — Enterprise Renewal** (`crm/accounts`). Two blockers are open: SOC-2 addendum sign-off and SSO seat count confirmation. I drafted a concise follow-up note ready to send.",
        timestamp: "2:14 PM",
        workSummary: "Read record · 2 tools · 4s",
      },
    ],
    suggestedPrompt: "Update the Next Step field to 'Send SOC-2 addendum by Friday' and link PAP-412.",
    simulatedReply: (_text, _agent, ctx) => ({
      body: ctx
        ? `Done — I updated **${ctx.entityTitle}** and appended the follow-up note in \`${ctx.params[0]?.value ?? "records"}\`.`
        : "Got it — I noted that in our chat without attaching a specific record.",
      workSummary: ctx ? "Updated record · 2 tools · 3s" : "Replied · 1s",
    }),
  },
  database: {
    page: "database",
    context: {
      kind: "database",
      kindLabel: "Database",
      entityTitle: "CRM / Accounts",
      entityId: "crm/accounts",
      pageUrl: "/PAP/records/crm/accounts?view=pipeline&filter=stage%3Dnegotiation",
      params: [
        { label: "Database", value: "crm/accounts", mono: true },
        { label: "View", value: "Pipeline (Table)" },
        { label: "Active Filter", value: "Stage = Negotiation" },
        { label: "Visible Rows", value: "14 records", mono: true },
      ],
    },
    initialMessages: [
      {
        id: "db-1",
        author: "user",
        body: "Which accounts in this filtered view haven't been touched in over 10 days?",
        timestamp: "3:02 PM",
        pageContext: {
          kind: "database",
          kindLabel: "Database",
          entityTitle: "CRM / Accounts",
          entityId: "crm/accounts",
          pageUrl: "/PAP/records/crm/accounts?view=pipeline&filter=stage%3Dnegotiation",
          params: [
            { label: "Database", value: "crm/accounts", mono: true },
            { label: "View", value: "Pipeline (Table)" },
            { label: "Active Filter", value: "Stage = Negotiation" },
            { label: "Visible Rows", value: "14 records", mono: true },
          ],
        },
      },
      {
        id: "db-2",
        author: "agent",
        body: "Three Negotiation accounts in `crm/accounts` have been quiet for >10 days:\n- **Northwind Logistics** (14d · $92k)\n- **Helios Bio** (12d · $64k)\n- **Kestrel Labs** (11d · $41k)",
        timestamp: "3:02 PM",
        workSummary: "Queried crm/accounts · 1 tool · 2s",
      },
    ],
    suggestedPrompt: "Add a 'Last Touch' formula column or flag those three as At Risk.",
    simulatedReply: (_text, _agent, ctx) => ({
      body: ctx
        ? `I flagged the 3 stale rows in **${ctx.entityTitle}** as **At Risk** and left a summary note on each.`
        : "Happy to help — let me know which database you want me to query.",
      workSummary: ctx ? "Updated 3 records · 2 tools · 4s" : "Replied · 1s",
    }),
  },
  agent_config: {
    page: "agent_config",
    context: {
      kind: "agent_config",
      kindLabel: "Agent config",
      entityTitle: "CodexCoder",
      entityId: "agent-codex",
      pageUrl: "/PAP/agents/codex-coder/configuration",
      defaultAgentId: "agent-codex",
      defaultAgentReason: "This agent",
      params: [
        { label: "Agent", value: "CodexCoder" },
        { label: "Tab", value: "Harness & Runtime" },
        { label: "Adapter", value: "codex_local", mono: true },
        { label: "Model", value: "gpt-5.4 · medium", mono: true },
      ],
    },
    initialMessages: [
      {
        id: "cfg-1",
        author: "user",
        body: "Why did your last two runs hit the tool-call budget so early?",
        timestamp: "11:40 AM",
        pageContext: {
          kind: "agent_config",
          kindLabel: "Agent config",
          entityTitle: "CodexCoder",
          entityId: "agent-codex",
          pageUrl: "/PAP/agents/codex-coder/configuration",
          params: [
            { label: "Agent", value: "CodexCoder" },
            { label: "Tab", value: "Harness & Runtime" },
            { label: "Adapter", value: "codex_local", mono: true },
            { label: "Model", value: "gpt-5.4 · medium", mono: true },
          ],
        },
      },
      {
        id: "cfg-2",
        author: "agent",
        body: "My runtime is capped at 40 turns per heartbeat and I'm running full-repo searches before scoping to `packages/shared`. Adding a workspace-scope hint to my instructions will cut turns by ~60%.",
        timestamp: "11:41 AM",
        workSummary: "Inspected config & 2 runs · 2 tools",
      },
    ],
    suggestedPrompt: "Draft the instruction patch for my review.",
    simulatedReply: () => ({
      body: "Here's a 3-line addition for `AGENTS.md` that scopes searches to the active package first. Want me to apply it to my draft instructions?",
      workSummary: "Prepared instruction diff · 2s",
    }),
  },
  routine: {
    page: "routine",
    context: {
      kind: "routine",
      kindLabel: "Routine",
      entityTitle: "Daily Support Triage",
      entityId: "rtn_01j8p2q9",
      pageUrl: "/PAP/routines/rtn_01j8p2q9",
      defaultAgentId: "agent-qa",
      defaultAgentReason: "Routine owner",
      params: [
        { label: "Routine", value: "Daily Support Triage" },
        { label: "Schedule", value: "Weekdays · 9:00 AM PT" },
        { label: "Assignee", value: "QAChecker" },
        { label: "Last Run", value: "Succeeded · 18m ago" },
      ],
    },
    initialMessages: [
      {
        id: "rtn-1",
        author: "user",
        body: "Skip weekend escalations in this routine and summarize P1s in #support-ops.",
        timestamp: "9:22 AM",
        pageContext: {
          kind: "routine",
          kindLabel: "Routine",
          entityTitle: "Daily Support Triage",
          entityId: "rtn_01j8p2q9",
          pageUrl: "/PAP/routines/rtn_01j8p2q9",
          params: [
            { label: "Routine", value: "Daily Support Triage" },
            { label: "Schedule", value: "Weekdays · 9:00 AM PT" },
            { label: "Assignee", value: "Researcher" },
            { label: "Last Run", value: "Succeeded · 18m ago" },
          ],
        },
      },
      {
        id: "rtn-2",
        author: "agent",
        body: "Updated the **Daily Support Triage** instructions to exclude Saturday/Sunday P2–P3 threads and post a P1 digest to `#support-ops` at 9:00 AM PT.",
        timestamp: "9:22 AM",
        workSummary: "Updated routine · 1 tool · 2s",
      },
    ],
    suggestedPrompt: "Run a dry-run against yesterday's queue to verify the filter.",
    simulatedReply: () => ({
      body: "Dry-run complete: 2 P1 threads matched (`#4419`, `#4423`), 5 weekend P3s skipped.",
      workSummary: "Simulated routine · 2 tools · 3s",
    }),
  },
  skill: {
    page: "skill",
    context: {
      kind: "skill",
      kindLabel: "Skill",
      entityTitle: "paperclip-records",
      entityId: "skill_paperclip_records",
      pageUrl: "/PAP/skills/paperclip-records",
      params: [
        { label: "Skill", value: "paperclip-records", mono: true },
        { label: "Source", value: "Company library" },
        { label: "Assigned", value: "4 agents" },
        { label: "File", value: "SKILL.md", mono: true },
      ],
    },
    initialMessages: [
      {
        id: "skl-1",
        author: "user",
        body: "Does this skill tell agents to prefer upsert_record over update_record when syncing external IDs?",
        timestamp: "4:18 PM",
        pageContext: {
          kind: "skill",
          kindLabel: "Skill",
          entityTitle: "paperclip-records",
          entityId: "skill_paperclip_records",
          pageUrl: "/PAP/skills/paperclip-records",
          params: [
            { label: "Skill", value: "paperclip-records", mono: true },
            { label: "Source", value: "Company library" },
            { label: "Assigned", value: "4 agents" },
            { label: "File", value: "SKILL.md", mono: true },
          ],
        },
      },
      {
        id: "skl-2",
        author: "agent",
        body: "Yes — section 3 of `paperclip-records/SKILL.md` specifies `upsert_record` with `externalRef` for idempotent syncs, though it doesn't show an example with `expectedGeneration`.",
        timestamp: "4:18 PM",
        workSummary: "Read SKILL.md · 1 tool · 2s",
      },
    ],
    suggestedPrompt: "Add a short concurrency example using expectedGeneration.",
    simulatedReply: () => ({
      body: "Added a concise `expectedGeneration` example to `paperclip-records/SKILL.md` and bumped the draft revision.",
      workSummary: "Edited skill · 1 tool · 2s",
    }),
  },
};
