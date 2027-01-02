import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { HIDDEN_SETTINGS_ENV_KEY } from "../settings-visibility.js";
import { NATIVE_PLAN_REVIEW_DIRECTIVE, buildPaperclipTaskMarkdown } from "./task-markdown.js";

const issue = {
  id: "task-1",
  identifier: "TEST-1",
  title: "Inspect the evidence",
};

describe("heartbeat task markdown rendering", () => {
  it("tells agents on ordinary tasks when to offer a routine, only while routine offers are enabled", () => {
    for (const nativeRunner of [true, false]) {
      const markdown = buildPaperclipTaskMarkdown({ issue, nativeRunner, routineSuggestionsEnabled: true })!;
      expect(markdown).toContain("Routine offer:");
      expect(markdown).toContain("POST /api/issues/task-1/routine-suggestions");
      expect(markdown).toContain("Do not offer for one-off work");
      expect(markdown).toContain("just before finish_task");
      expect(buildPaperclipTaskMarkdown({ issue, nativeRunner })).not.toContain("Routine offer:");
    }
    // Chats, Ask and Plan work are not repeatable task completions.
    expect(buildPaperclipTaskMarkdown({ issue: { ...issue, conversationAgentId: "agent-1" }, routineSuggestionsEnabled: true }))
      .not.toContain("Routine offer:");
    for (const workMode of ["ask", "planning"]) {
      expect(buildPaperclipTaskMarkdown({ issue: { ...issue, workMode }, routineSuggestionsEnabled: true })).not.toContain("Routine offer:");
    }
  });

  it("carries signup context and proposal boundaries into every onboarding chat turn, including legacy greeting runs", () => {
    const input = { issue: { ...issue, conversationAgentId: "agent", description: '{"initialIdea":"Launch a newsletter"}' },
      nativeRunner: true, coordinatorWorkspace: true, onboardingChat: true };
    const greeting = buildPaperclipTaskMarkdown({ ...input, onboardingGreeting: true });
    expect(greeting).toContain("Welcome turn:");
    expect(greeting).toContain("Return only the conversational welcome");
    for (const includeDescription of [true, false]) {
      const followup = buildPaperclipTaskMarkdown({ ...input, includeDescription });
      expect(followup).toContain("Launch a newsletter");
      expect(followup).toContain("use the task description submitted with the starting-point card");
      expect(followup).toContain("concrete goal and clear exit criteria");
      expect(followup).toContain("begin a structured interview only when they request");
      expect(followup).toContain('interactionKind: "suggest_tasks"');
      expect(followup).toContain("acceptance creates the task atomically");
      expect(followup).toContain("omit projectId from the suggestion");
      expect(followup).not.toContain("Coordinating from this conversation:");
      expect(followup).toContain("An explicit task-creation request authorizes creating it directly");
      expect(followup).not.toContain("Welcome turn:");
    }
    expect(buildPaperclipTaskMarkdown({ issue })).not.toContain("Onboarding conversation:");
  });
  it("hands public evidence only to the goals interview and keeps task guidance on later turns", () => {
    const input = { issue: { ...issue, conversationAgentId: "agent" }, onboardingChat: true,
      responsibilitiesEnabled: false, interviewLookup: { sources: "https://example.test/team", name: "Ada", domain: "example.test" } };
    const interview = buildPaperclipTaskMarkdown({ ...input, onboardingStartingPoint: "interview" });
    expect(interview).toContain("https://example.test/team");
    expect(interview).toContain("Is that you?");
    expect(interview).toContain("Slack, Gmail, GitHub and Notion");
    expect(interview).toContain('use “Other apps” for the custom answer and “Name any other tools” for its placeholder');
    expect(interview).toContain("Keep the daily-apps question optional so the card shows its Skip button");
    expect(interview).toContain("do not add a Skip choice or mention skipping in option labels, placeholders, or prefilled answers");
    expect(interview).toContain("observable definition of done");
    expect(interview).toContain('interactionKind: "suggest_tasks"');
    const resumed = buildPaperclipTaskMarkdown({ ...input, includeDescription: false });
    expect(resumed).toContain("continue from the answers already given");
    expect(resumed).toContain("Keep the daily-apps question optional so the card shows its Skip button");
    for (const choice of ["do_task", "show_capabilities"]) {
      const other = buildPaperclipTaskMarkdown({ ...input, onboardingStartingPoint: choice });
      expect(other).not.toContain("https://example.test/team");
      expect(other).not.toContain("Is that you?");
    }
  });
  it.each([true, false])("keeps native task clarification in the current task on full and resumed assignments (description=%s)", (includeDescription) => {
    const markdown = buildPaperclipTaskMarkdown({
      issue: { ...issue, description: "Write a blog post about our launch." },
      nativeRunner: true,
      includeDescription,
    });

    expect(markdown).toContain("Task clarification directive:");
    expect(markdown).toContain("Inspect the available task description, plan, conversation, prior answers, and relevant references before asking");
    expect(markdown).toContain("ask one focused question at a time in this task");
    expect(markdown).toContain('interactionKind: "questions", payload.questionSet');
    expect(markdown).toContain('answerMode: "text" with no options or customAnswer');
    expect(markdown).not.toContain("payload.questions");
    expect(markdown).toContain('continuationPolicy: "wake_assignee"');
    expect(markdown).toContain("omit resolverPolicy");
    expect(markdown).not.toContain('resolverPolicy: "human_only"');
    expect(markdown).toContain("stable idempotencyKey");
    expect(markdown).toContain("do not send the user to a separate chat or create a replacement task");
    expect(markdown).toContain("Reuse an existing relevant pending question");
    expect(markdown).toContain("an unanswered question is not consent");
    expect(markdown).toContain("A human-dismissed request is deferred to history");
    expect(markdown).toContain("Do not invent material user intent or success criteria");
  });

  it("tells a native Plan-mode run that Paperclip opens the one plan review card", () => {
    const planning = { issue: { ...issue, workMode: "planning" } };
    expect(buildPaperclipTaskMarkdown({ ...planning, nativeRunner: true })).toContain(NATIVE_PLAN_REVIEW_DIRECTIVE);
    // Adapters keep their own approval flow, and an accepted plan is executed.
    expect(buildPaperclipTaskMarkdown({ ...planning, nativeRunner: false })).not.toContain(NATIVE_PLAN_REVIEW_DIRECTIVE);
    expect(buildPaperclipTaskMarkdown({ ...planning, nativeRunner: true, acceptedPlanContinuation: true,
      taskPlan: { documentId: "plan", revisionId: "revision", revisionNumber: 1, body: "Do it." } })).not.toContain(NATIVE_PLAN_REVIEW_DIRECTIVE);
  });

  it("preserves execution of a clear accepted plan without imposing clarification", () => {
    const markdown = buildPaperclipTaskMarkdown({
      issue: { ...issue, workMode: "planning" },
      nativeRunner: true,
      acceptedPlanContinuation: true,
      taskPlan: { documentId: "plan", revisionId: "revision", revisionNumber: 1, body: "Write a 300-word launch post for customers using the supplied brief." },
    });

    expect(markdown).toContain("If the outcome and success criteria are clear enough to act, proceed without a setup checklist or ritual questions");
    expect(markdown).toContain("When a missing decision materially changes the outcome");
    expect(markdown).toContain("Implement the accepted plan on this issue");
    expect(markdown).toContain("Write a 300-word launch post for customers using the supplied brief.");
  });

  it.each([
    { nativeRunner: false, coordinatorWorkspace: true, conversationAgentId: null },
    { nativeRunner: undefined, coordinatorWorkspace: false, conversationAgentId: null },
    { nativeRunner: true, coordinatorWorkspace: false, conversationAgentId: "coordinator" },
    { nativeRunner: true, coordinatorWorkspace: true, conversationAgentId: "coordinator" },
  ])("does not add native task clarification to adapter or standing-chat assignments: %j", ({ conversationAgentId, ...input }) => {
    expect(buildPaperclipTaskMarkdown({ issue: { ...issue, conversationAgentId }, ...input }))
      .not.toContain("Task clarification directive:");
  });

  it("tells a chat agent the person's time zone only when it is known", () => {
    const chat = { id: "chat", identifier: null, title: "Chat", conversationAgentId: "coordinator" };
    const line = "The person's time zone is America/Chicago (from their browser). Read times and dates they give";
    expect(buildPaperclipTaskMarkdown({ issue: chat, personTimeZone: "America/Chicago" })).toContain(line);
    expect(buildPaperclipTaskMarkdown({ issue: chat, personTimeZone: "America/Chicago" })).toContain("save schedules such as routine triggers with that timezone; say the zone when you report a schedule.");
    expect(buildPaperclipTaskMarkdown({ issue: chat, personTimeZone: null })).not.toContain("The person's time zone is");
    expect(buildPaperclipTaskMarkdown({ issue: chat })).not.toContain("The person's time zone is");
    expect(buildPaperclipTaskMarkdown({ issue, personTimeZone: "America/Chicago" })).not.toContain("The person's time zone is");
  });

  it("makes an agent the coordinator only in its opted-in native conversation, never in a task", () => {
    const issue = { id: "chat", identifier: null, title: "Chat", conversationAgentId: "coordinator" };
    const classic = buildPaperclipTaskMarkdown({ issue, nativeRunner: true });
    expect(classic).not.toContain("Coordinating from this conversation:");
    const optedIn = buildPaperclipTaskMarkdown({ issue, nativeRunner: true, coordinatorWorkspace: true });
    expect(optedIn).toContain("Coordinating from this conversation:");
    expect(buildPaperclipTaskMarkdown({ issue: { ...issue, conversationAgentId: null }, nativeRunner: true, coordinatorWorkspace: true }))
      .not.toContain("Coordinating from this conversation:");
    expect(buildPaperclipTaskMarkdown({ issue, nativeRunner: false, coordinatorWorkspace: true }))
      .not.toContain("Coordinating from this conversation:");
  });
  it("gives a standing chat real company page paths instead of a /<prefix>/ placeholder it could copy into a link", () => {
    const chat = { id: "chat", identifier: "COM-12", title: "Chat", conversationAgentId: "ceo" };
    const markdown = buildPaperclipTaskMarkdown({ issue: chat, nativeRunner: true, coordinatorWorkspace: true })!;
    expect(markdown).not.toContain("/<prefix>/");
    expect(markdown).toContain("profile settings at /COM/company/settings/instance/profile");
    expect(markdown).toContain("/COM/issues/<identifier>");
    // Without an identifier the prefix is unknown, so the documented placeholder stays.
    expect(buildPaperclipTaskMarkdown({ issue: { ...chat, identifier: null } })).toContain("/<prefix>/issues/<identifier>");
  });
  it("states the company link prefix to a chat whose own identifier is not numbered", () => {
    const chat = { id: "4f0b6b22-0000-4000-8000-000000000000", identifier: null, title: "Chat", conversationAgentId: "ceo" };
    const markdown = buildPaperclipTaskMarkdown({ issue: chat, nativeRunner: true, companyPrefix: "COM" })!;
    expect(markdown).toContain("Company link prefix: COM.");
    expect(markdown).not.toContain("This conversation's own task identifier gives it");
    expect(buildPaperclipTaskMarkdown({ issue: chat, nativeRunner: true })).not.toContain("Company link prefix:");
    expect(buildPaperclipTaskMarkdown({ issue: { ...chat, conversationAgentId: null }, companyPrefix: "COM" })).not.toContain("Company link prefix:");
  });
  it("tells a chat agent about a saved description it is not shown", () => {
    const chat = { id: "chat", identifier: null, title: "Chat", conversationAgentId: "ceo", description: "The server is at http://127.0.0.1:9/." };
    const notice = "This conversation has a saved description that is not shown here.";
    for (const includeDescription of [true, false]) {
      const markdown = buildPaperclipTaskMarkdown({ issue: chat, nativeRunner: true, includeDescription })!;
      expect(markdown).toContain(`${notice} Read it with get_task_context before you say that a detail is missing`);
      expect(markdown).not.toContain(chat.description);
    }
    expect(buildPaperclipTaskMarkdown({ issue: chat })).toContain(`${notice} Read it from this issue before`);
    for (const description of [undefined, null, "  "]) {
      expect(buildPaperclipTaskMarkdown({ issue: { ...chat, description }, nativeRunner: true })).not.toContain(notice);
    }
    expect(buildPaperclipTaskMarkdown({ issue: chat, nativeRunner: true, onboardingChat: true })).not.toContain(notice);
    expect(buildPaperclipTaskMarkdown({ issue: { ...chat, conversationAgentId: null }, nativeRunner: true })).not.toContain(notice);
  });
  it("does not present another agent's issue as the addressee's assignment", () => {
    const issue = { id: "issue-1", identifier: "PAP-18", title: "Build the core", description: "Ship it." };
    const owner = buildPaperclipTaskMarkdown({ issue });
    expect(owner?.endsWith("Use this task context as the current assignment.")).toBe(true);

    const addressee = buildPaperclipTaskMarkdown({ issue, addressedInteraction: { id: "card-1" } });
    expect(addressee).not.toContain("Use this task context as the current assignment.");
    expect(addressee?.endsWith(
      'This task belongs to another agent. Use this context only to answer the question card "card-1" addressed to you; it is not your assignment.',
    )).toBe(true);
  });

  it("keeps a stage follow-up wake answer-only for the called agent", () => {
    const issue = { id: "issue-1", identifier: "PAP-18", title: "Build the core", description: "Ship it." };
    const markdown = buildPaperclipTaskMarkdown({ issue, executionStageFollowUp: true });
    expect(markdown).toContain("Stage follow-up directive:");
    expect(markdown).not.toContain("Use this task context as the current assignment.");
    expect(markdown?.endsWith(
      "This task belongs to the human approver in its current stage. Use this context only to answer the follow-up comment; it is not your assignment.",
    )).toBe(true);
  });

  it.each([
    { name: "planning mode with a provisional title", issue: { workMode: "planning", titleNeedsGeneration: true } },
    { name: "an accepted plan", issue: { workMode: "planning" }, extra: {
      interaction: { kind: "request_confirmation", status: "accepted" },
      acceptedPlan: { documentId: "doc-1", revisionId: "rev-1", revisionNumber: 2 } } },
    { name: "a rejected plan", issue: { workMode: "planning" }, extra: { planReview: { status: "rejected", reason: "Too broad." } } },
    { name: "ask mode", issue: { workMode: "ask" } },
    { name: "skill test mode", issue: { workMode: "skill_test" } },
    { name: "a chat conversation", issue: { conversationAgentId: "agent-owner" } },
    { name: "a native runner with a required review", issue: { executionPolicy: { qualityReview: { required: true } } },
      extra: { nativeRunner: true, coordinatorWorkspace: true } },
  ])("gives an addressee no owner-work directives for $name", ({ issue: overrides, extra }) => {
    const issue = { id: "issue-1", identifier: "PAP-18", title: "Build the core", description: "Ship it.", ...overrides };
    const taskPlan = { documentId: "doc-1", revisionId: "rev-1", revisionNumber: 2, body: "1. Build. 2. Test." };
    const owner = buildPaperclipTaskMarkdown({ issue, taskPlan, ...extra });
    const addressee = buildPaperclipTaskMarkdown({ issue, taskPlan, ...extra, addressedInteraction: { id: "card-1" } })!;

    const ownerWork = [
      "Task question guidance:", "Task clarification directive:", "Requested quality review:", "Task title directive:",
      "Chat mode directive:", "Ask mode directive:", "Planning mode directive:", "Skill test mode directive:",
      "Accepted plan directive:", "Rejected plan review directive:", "- Approved plan:", "Use this plan as assignment context",
    ];
    for (const directive of ownerWork) expect(addressee, directive).not.toContain(directive);
    expect(ownerWork.some((directive) => owner?.includes(directive))).toBe(true);
    expect(addressee).toContain("Addressed question directive:");
    expect(addressee).toContain('answer the question card "card-1"');
    expect(addressee).toContain('- Issue: "PAP-18"');
    if (!overrides.conversationAgentId) {
      expect(addressee).toContain("Ship it.");
      expect(addressee).toContain("Reference only: this plan belongs to the task owner.");
    }
  });

  it("points a standing chat at the responsibility tools, or says the feature is off", () => {
    const chat = { id: "chat", identifier: "RUN-1", title: "Chat", conversationAgentId: "ceo" };
    const enabled = buildPaperclipTaskMarkdown({ issue: chat, nativeRunner: true, responsibilitiesEnabled: true })!;
    expect(enabled).toContain("Areas and responsibilities:");
    expect(enabled).toContain("read them first with list_responsibilities");
    expect(enabled).toContain("Do not ask the person what their responsibilities are or where they are written down before reading them");
    expect(enabled).toContain("/RUN/responsibilities");
    const app = readFileSync(new URL("../../../../ui/src/App.tsx", import.meta.url), "utf8");
    expect(app).toMatch(/path="responsibilities"/);
    const off = buildPaperclipTaskMarkdown({ issue: chat, nativeRunner: true, responsibilitiesEnabled: false })!;
    expect(off).toContain("Areas and responsibilities are turned off on this instance");
    expect(off).toContain("[Experimental settings](/RUN/company/settings/instance/experimental)");
    for (const setting of ["instance.experimental", "instance.experimental.enableResponsibilities", "company.secrets"]) {
      vi.stubEnv(HIDDEN_SETTINGS_ENV_KEY, setting);
      try {
        const hidden = buildPaperclipTaskMarkdown({ issue: chat, nativeRunner: true, responsibilitiesEnabled: false })!;
        const secretsHidden = setting === "company.secrets";
        expect(hidden.includes("the hosting operator controls them"), setting).toBe(!secretsHidden);
        expect(hidden.includes("/company/settings/instance/experimental)"), setting).toBe(secretsHidden);
        expect(hidden.includes("the hosting operator controls saved secrets here"), setting).toBe(secretsHidden);
        expect(hidden.includes("link the company's secrets at /RUN/company/settings/secrets"), setting).toBe(!secretsHidden);
      } finally { vi.unstubAllEnvs(); }
    }
    expect(off).toContain("A saved secret value is never shown again");
    expect(off).toContain("/RUN/company/settings/secrets");
    expect(off).not.toContain("list_responsibilities");
    expect(buildPaperclipTaskMarkdown({ issue: chat, nativeRunner: true })).not.toContain("Areas and responsibilities");
    expect(buildPaperclipTaskMarkdown({ issue: { ...chat, conversationAgentId: null }, nativeRunner: true, responsibilitiesEnabled: true }))
      .not.toContain("Areas and responsibilities");
  });

  it("returns null without a task or a nonempty wake comment", () => {
    expect(buildPaperclipTaskMarkdown({ issue: null })).toBeNull();
    expect(buildPaperclipTaskMarkdown({
      issue: null,
      wakeComments: [{ id: "empty", body: " \n " }],
    })).toBeNull();
  });

  it("renders comment-only context in order without changing the input", () => {
    const input = {
      issue: null,
      wakeComments: [
        Object.freeze({ id: "first", body: "  First request.  " }),
        Object.freeze({ id: "empty", body: "  " }),
        Object.freeze({ id: "last", body: "\nLatest request.\n" }),
      ],
    };
    const before = structuredClone(input);
    const markdown = buildPaperclipTaskMarkdown(input)!;

    expect(markdown).toContain("Pending wake comments (oldest to newest):");
    expect(markdown.indexOf('("first")')).toBeLessThan(markdown.indexOf('("last")'));
    expect(markdown).toContain("\nFirst request.\n");
    expect(markdown).toContain("\nLatest request.\n");
    expect(markdown).not.toContain('("empty")');
    expect(input).toEqual(before);
    expect(buildPaperclipTaskMarkdown(input)).toBe(markdown);
  });

  it("quotes task scalars and keeps embedded code fences inside the description", () => {
    const description = "First line.\n````text\nQuoted instruction.\n````\nLast line.";
    const title = 'A "quoted" title\nwith a second line';
    const markdown = buildPaperclipTaskMarkdown({
      issue: { ...issue, title, description },
    });

    expect(markdown).toContain(`- Title: ${JSON.stringify(title)}`);
    expect(markdown).toContain(`Issue description:\n\`\`\`\`\`text\n${description}\n\`\`\`\`\``);
  });

  it("keeps the nearest six ancestors and reports omitted ancestor context", () => {
    const markdown = buildPaperclipTaskMarkdown({
      issue,
      ancestors: Array.from({ length: 7 }, (_, index) => ({
        id: `ancestor-${index + 1}`,
        title: `Ancestor title ${index + 1}`,
      })),
    });

    expect(markdown).toContain("- Parent: ancestor-1 Ancestor title 1");
    expect(markdown).toContain("- Ancestor 6: ancestor-6 Ancestor title 6");
    expect(markdown).not.toContain("ancestor-7");
    expect(markdown).toContain("[ancestor context truncated after 6 entries]");
  });

  it("points the follow-up directive at the wake comment when the wake payload carries its text", () => {
    const input = {
      issue: { id: "issue-48", identifier: "PAP-48", title: "Two small files", workMode: "standard", description: "Two small files are needed." },
      wakeComment: { id: "comment-latest", body: "append three to w1.txt" },
    };
    const assignment = buildPaperclipTaskMarkdown({ ...input, includeWakeComments: false })!;
    expect(assignment).toContain('Follow-up directive:');
    expect(assignment).toContain('Latest wake comment: "comment-latest", shown in the wake payload.');
    expect(assignment).not.toMatch(/Latest wake comment:\n\n/);
    expect(assignment).not.toContain("append three to w1.txt");
    const legacy = buildPaperclipTaskMarkdown(input)!;
    expect(legacy).toContain("Latest wake comment:\n```text\nappend three to w1.txt\n```");
  });

  it.each([true, false])("retains attachment-only wakes with hidden comment bodies (native=%s)", (nativeRunner) => {
    const contentPath = "/api/attachments/attachment-1/content";
    const markdown = buildPaperclipTaskMarkdown({
      issue: null,
      nativeRunner,
      includeWakeComments: false,
      wakeComments: [{
        id: "comment-file",
        body: "  ",
        attachments: [{
          id: "attachment-1",
          filename: "evidence.txt",
          contentType: "text/plain",
          byteSize: 42,
          contentPath,
        }],
      }],
    });

    expect(markdown).toContain('Latest wake comment: "comment-file" has attachments only; see the attachment directive.');
    expect(markdown).not.toContain("shown in the wake payload");
    expect(markdown).toContain('Attachments on wake comment "comment-file":');
    expect(markdown).toContain('"filename":"evidence.txt"');
    expect(markdown).toContain("Attachment directive:");
    if (nativeRunner) {
      expect(markdown).not.toContain(contentPath);
      expect(markdown).toContain("read_task_attachment");
    } else {
      expect(markdown).toContain(contentPath);
      expect(markdown).toContain("PAPERCLIP_API_KEY");
    }
  });

  it("keeps a rejected plan from granting execution through an older acceptance", () => {
    const markdown = buildPaperclipTaskMarkdown({
      issue: { ...issue, workMode: "planning" },
      acceptedPlanContinuation: true,
      interaction: { kind: "request_confirmation", status: "accepted" },
      acceptedPlan: { revisionId: "old-approved-revision", revisionNumber: 1 },
      planReview: { status: "rejected", reason: "Revise the scope.\n```\nQuoted feedback.\n```" },
    });

    expect(markdown).toContain("Rejected plan review directive:");
    expect(markdown).toContain("Make the plan only. Do not write code or perform implementation work.");
    expect(markdown).toContain("This is not approval to implement or hand off execution tasks.");
    expect(markdown).toContain("````text\nRevise the scope.");
    expect(markdown).not.toContain("Implement the accepted plan");
    expect(markdown).not.toContain("old-approved-revision");
  });

  it("renders the Code Mode directive only for eligible nativeRunner runs with codeModeEnabled and tailors write advice by workMode", () => {
    const standard = buildPaperclipTaskMarkdown({
      issue: { ...issue, workMode: "standard" },
      nativeRunner: true,
      codeModeEnabled: true,
    })!;
    expect(standard).toContain("Code Mode directive:");
    expect(standard).toContain("Code Mode (`run_paperclip_script`) is enabled.");
    expect(standard).toContain("batch-updating");
    expect(standard).toContain("`await paperclip.<toolName>(...)`");
    expect(standard).toContain("`Promise.all`");

    const chat = buildPaperclipTaskMarkdown({
      issue: { ...issue, conversationAgentId: "agent-1" },
      nativeRunner: true,
      codeModeEnabled: true,
    })!;
    expect(chat).toContain("Code Mode directive:");
    expect(chat).toContain("batch-updating");

    for (const workMode of ["planning", "ask"] as const) {
      const readOnlyMarkdown = buildPaperclipTaskMarkdown({
        issue: { ...issue, workMode },
        nativeRunner: true,
        codeModeEnabled: true,
      })!;
      expect(readOnlyMarkdown).toContain("Code Mode directive:");
      expect(readOnlyMarkdown).toContain("enabled in read-only mode");
      expect(readOnlyMarkdown).toContain("`readOnly: true`");
      expect(readOnlyMarkdown).not.toContain("batch-updating");
    }

    const askChat = buildPaperclipTaskMarkdown({
      issue: { ...issue, workMode: "ask", conversationAgentId: "agent-1" },
      nativeRunner: true,
      codeModeEnabled: true,
    })!;
    expect(askChat).toContain("enabled in read-only mode");
    expect(askChat).not.toContain("batch-updating");

    for (const omitted of [
      { issue, nativeRunner: true },
      { issue, nativeRunner: true, codeModeEnabled: false },
      { issue, nativeRunner: false, codeModeEnabled: true },
      { issue, codeModeEnabled: true },
      { issue, nativeRunner: true, codeModeEnabled: true, codeModeToolAvailable: false },
      { issue: { ...issue, workMode: "skill_test" }, nativeRunner: true, codeModeEnabled: true },
      {
        issue: { ...issue, conversationAgentId: "agent-1" },
        nativeRunner: true,
        codeModeEnabled: true,
        onboardingGreeting: true,
      },
    ]) {
      expect(buildPaperclipTaskMarkdown(omitted)).not.toContain("Code Mode directive:");
    }
  });
});
