import { useCallback, useMemo, useRef, useState } from "react";
import {
  createDocumentAnchorSelector,
  createDocumentSuggestionPatch,
  projectMarkdownToText,
  resolveProjectionRange,
  type DocumentAnnotationAnchorSelector,
  type DocumentAnnotationComment,
  type DocumentAnnotationThreadWithComments,
  type DocumentSuggestionPatch,
} from "@paperclipai/shared";
import type { MentionOption } from "@/components/MarkdownEditor";
import type { DocumentEditorMode, DocumentReviewController } from "@/components/document-editor/review/types";

export const VIEWER_ID = "user-viewer";
const WRITER = { id: "agent-writer", name: "Writer", title: "Content writer", status: "idle" };
const REVIEWER = { id: "agent-reviewer", name: "Reviewer", title: "Editor", status: "idle" };
const ANALYST = { id: "agent-analyst", name: "Analyst", title: "Data analyst", status: "paused" };
const AGENTS = [WRITER, REVIEWER, ANALYST];
const NOW = new Date("2026-12-30T15:00:00Z");

export const SAMPLE_DOCUMENT = `# Winter launch plan

The winter release goes to every customer on Monday. This page holds the plan, the open questions and who does what.

> [!TIP]
> Reply to a comment to ask an agent for a change.

## Goals

- Cut the time from signup to first task to **under two minutes**
- Move every workspace to the *new billing page*
- Keep support answers below <mark data-color="yellow">four hours</mark>

## Schedule

| Step | Owner | Status |
| --- | --- | --- |
| Freeze the release branch | Writer | <span data-dropdown="To do\\|Doing\\|Done">Done</span> |
| Test the upgrade path | Reviewer | <span data-dropdown="To do\\|Doing\\|Done">Doing</span> |
| Send the announcement | Writer | <span data-dropdown="To do\\|Doing\\|Done">To do</span> |

The announcement goes out on <time datetime="2027-01-12">Jan 12, 2027</time>.[^1]

## Checklist

- [x] Write the release notes
- [ ] Check the pricing table
- [ ] Record the two minute demo

<details>
<summary>What happens if the upgrade fails</summary>

The workspace stays on the old version and the owner gets a message.

</details>

## How it works

\`\`\`mermaid
flowchart LR
  Signup --> Workspace --> Task
\`\`\`

\`\`\`ts
export const isReady = (steps: Step[]) => steps.every((step) => step.done);
\`\`\`

[^1]: The date moves when the upgrade test finds a blocker.
`;

export const MENTIONS: MentionOption[] = [
  { id: "agent:writer", name: "Writer", kind: "agent", agentId: WRITER.id },
  { id: "agent:reviewer", name: "Reviewer", kind: "agent", agentId: REVIEWER.id },
  { id: "project:launch", name: "Winter launch", kind: "project", projectId: "project-launch" },
] as MentionOption[];

const NO_UNSENT_COMMENTS: ReadonlySet<string> = new Set();
const ANSWER_DELAY_MS = 4_000;

let nextId = 0;
const createId = (prefix: string) => `${prefix}-${(nextId += 1)}`;

function comment(threadId: string, body: string, author: { agentId?: string; userId?: string }, askedAgentId?: string): DocumentAnnotationComment {
  return {
    id: createId("comment"),
    companyId: "company",
    threadId,
    issueId: "task",
    documentId: "document",
    body,
    authorType: author.agentId ? "agent" : "user",
    authorAgentId: author.agentId ?? null,
    authorUserId: author.userId ?? null,
    createdByRunId: null,
    issueCommentId: null,
    askedAgentId: askedAgentId ?? null,
    reactions: [],
    createdAt: NOW,
    updatedAt: NOW,
  } as DocumentAnnotationComment;
}

function thread(
  author: { agentId?: string; userId?: string },
  input: { selector?: DocumentAnnotationAnchorSelector | null; suggestion?: DocumentSuggestionPatch; body?: string; askedAgentId?: string },
): DocumentAnnotationThreadWithComments {
  const id = createId("thread");
  return {
    id,
    companyId: "company",
    issueId: "task",
    documentId: "document",
    documentKey: "plan",
    kind: input.suggestion ? "suggestion" : input.selector ? "comment" : "document",
    suggestion: input.suggestion ?? null,
    suggestionOutcome: null,
    status: "open",
    anchorState: "active",
    anchorConfidence: "exact",
    selectedText: input.selector?.quote.exact ?? "",
    prefixText: input.selector?.quote.prefix ?? "",
    suffixText: input.selector?.quote.suffix ?? "",
    createdByAgentId: author.agentId ?? null,
    createdByUserId: author.userId ?? null,
    createdAt: NOW,
    updatedAt: NOW,
    comments: input.body ? [comment(id, input.body, author, input.askedAgentId)] : [],
  } as unknown as DocumentAnnotationThreadWithComments;
}

function selectorFor(markdown: string, exact: string): DocumentAnnotationAnchorSelector {
  const projection = projectMarkdownToText(markdown);
  const start = projection.text.indexOf(exact);
  return createDocumentAnchorSelector(projection, resolveProjectionRange(projection, start, start + exact.length)!);
}

export function suggestionFor(markdown: string, original: string, replacement: string): DocumentSuggestionPatch {
  const start = markdown.indexOf(original);
  return createDocumentSuggestionPatch(markdown, start, start + original.length, replacement);
}

export function sampleThreads(markdown: string): DocumentAnnotationThreadWithComments[] {
  return [
    thread({ agentId: REVIEWER.id }, {
      selector: selectorFor(markdown, "under two minutes"),
      body: "Last month the median was 3 min 40 s. Is two minutes for everyone, or for the median?",
    }),
    thread({ agentId: WRITER.id }, {
      suggestion: suggestionFor(markdown, "on Monday", "on Tuesday"),
      body: "Monday is a holiday in two of our regions.",
    }),
    thread({ userId: "user-sam" }, { body: "The plan is clear. Please add the rollback steps before Friday." }),
  ];
}

function withAnswer(entry: DocumentAnnotationThreadWithComments, questionId: string, body: string): DocumentAnnotationThreadWithComments {
  const agentId = entry.comments.find(({ id }) => id === questionId)!.askedAgentId!;
  const answer = comment(entry.id, body, { agentId });
  return {
    ...entry,
    comments: [
      ...entry.comments.map((item) =>
        item.id === questionId ? { ...item, answerCommentId: answer.id, question: { agentId, state: "answered" as const } } : item),
      answer,
    ],
  };
}

export function askedThreads(markdown: string): DocumentAnnotationThreadWithComments[] {
  const ask = (exact: string, agent: { id: string; name: string }, text: string) => thread({ userId: VIEWER_ID }, {
    selector: selectorFor(markdown, exact),
    body: `[@${agent.name}](agent://${agent.id}) ${text}`,
    askedAgentId: agent.id,
  });
  const withState = (entry: DocumentAnnotationThreadWithComments, state: "working" | "unanswered" | "unsent") => ({
    ...entry,
    comments: entry.comments.map((item) => ({ ...item, question: { agentId: item.askedAgentId!, state } })),
  });
  const answered = ask("under two minutes", WRITER, "Is this for the median or for everyone?");
  return [
    withAnswer(answered, answered.comments[0]!.id, "For the median. 9 of 10 people should finish in under four minutes."),
    withState(ask("open questions", REVIEWER, "Which of these block the launch?"), "working"),
    withState(ask("Check the pricing table", WRITER, "Who checked this last?"), "unanswered"),
    withState(ask("Checklist", REVIEWER, "Is anything missing here?"), "unsent"),
  ];
}

export function useStoryDocument(initial: string, initialThreads: DocumentAnnotationThreadWithComments[] = [], startMode: DocumentEditorMode = "editing") {
  const [value, setValue] = useState(initial);
  const [mode, setMode] = useState<DocumentEditorMode>(startMode);
  const [threads, setThreads] = useState(initialThreads);
  const latest = useRef(threads);
  latest.current = threads;
  const change = useCallback((id: string, update: (current: DocumentAnnotationThreadWithComments) => DocumentAnnotationThreadWithComments) => {
    setThreads((current) => current.map((entry) => (entry.id === id ? update(entry) : entry)));
  }, []);
  const review = useMemo<DocumentReviewController>(() => {
    const add = (entry: DocumentAnnotationThreadWithComments) => {
      setThreads((current) => [...current, entry]);
      return entry;
    };
    const viewer = { userId: VIEWER_ID };
    return {
      threads,
      currentUserId: VIEWER_ID,
      createComment: async (input) => add(thread(viewer, input)),
      reply: async (id, body, askedAgentId) => {
        const added = comment(id, body, viewer, askedAgentId);
        change(id, (entry) => ({ ...entry, comments: [...entry.comments, added] }));
        return added;
      },
      setStatus: async (id, status) => change(id, (entry) => ({ ...entry, status })),
      toggleReaction: (id, commentId, reaction, present) =>
        change(id, (entry) => ({
          ...entry,
          comments: entry.comments.map((item) => {
            if (item.id !== commentId) return item;
            const others = (item.reactions ?? []).filter((existing) => existing.reaction !== reaction);
            return {
              ...item,
              reactions: present
                ? [...others, { reaction, count: 1, reactedByMe: true, actors: [{ actorType: "user", agentId: null, userId: VIEWER_ID }] }]
                : others,
            };
          }),
        })),
      createSuggestion: async (suggestion) => add(thread(viewer, { suggestion })),
      updateSuggestion: async (id, suggestion) => change(id, (entry) => ({ ...entry, suggestion })),
      decideSuggestion: async (id, suggestionOutcome) => change(id, (entry) => ({ ...entry, status: "resolved", suggestionOutcome })),
      acceptSuggestions: async (suggestions, markdown) => {
        const ids = suggestions.map(({ id }) => id);
        setThreads((current) => current.map((entry) =>
          ids.includes(entry.id) ? { ...entry, status: "resolved", suggestionOutcome: "accepted" } : entry));
        setValue(markdown);
        return true;
      },
      copyThreadLink: () => undefined,
      resolveAuthor: ({ agentId, userId }) => {
        const agent = AGENTS.find(({ id }) => id === agentId);
        if (agent) return { name: agent.name, kind: "agent", agent };
        return { name: userId === VIEWER_ID ? "You" : "Sam Rivera", kind: "user" };
      },
      askAgent: {
        agents: AGENTS.map((agent) => ({ id: agent.id, name: agent.name, title: agent.title, status: agent.status, avatar: agent })),
        defaultAgentId: WRITER.id,
        address: (agentId, body) => `[@${AGENTS.find(({ id }) => id === agentId)?.name}](agent://${agentId}) ${body}`,
        send: async ({ id }, question) => {
          setTimeout(() => change(id, (entry) => withAnswer(entry, question.id, "Yes. The upgrade test ran twice this week and both runs passed.")), ANSWER_DELAY_MS);
        },
        unsentCommentIds: NO_UNSENT_COMMENTS,
        chatHref: (agentId) => `/chats/${agentId}`,
      },
    };
  }, [change, threads]);
  return { value, setValue, mode, setMode, review };
}
