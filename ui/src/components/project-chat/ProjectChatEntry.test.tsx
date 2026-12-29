// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, ProjectChatLane, ProjectChatTimelineEntry } from "@paperclipai/shared";
import { ProjectChatActivity, ProjectChatEntry } from "./ProjectChatEntry";
import {
  ProjectChatIdentityContext,
  ProjectChatRecipientContext,
  ProjectChatTimelineContext,
  projectChatQuote,
  projectChatWindowStart,
  type ProjectChatRecipient,
  type ProjectChatTimeline,
} from "./project-chat-room";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/components/AgentAvatar", () => ({ AgentAvatar: () => <span data-testid="avatar" /> }));
vi.mock("@/components/task-chat/TaskChatBubble", () => ({
  TaskChatMessageBody: ({ item }: { item: { text: string } }) => <p>{item.text}</p>,
}));

const mayer = { id: "mayer", name: "Mayer" } as Agent;
const select = vi.fn();
const retry = vi.fn();

const entry = (patch: Partial<ProjectChatTimelineEntry> = {}): ProjectChatTimelineEntry => ({
  id: "entry-1",
  kind: "message",
  laneId: "lane-1",
  author: { type: "user", id: "sam", name: "Sam" },
  recipient: { type: "agent", id: "mayer", name: "Mayer" },
  body: "Write the copy",
  replyTo: null,
  attachments: [],
  createdAt: "2026-01-05T09:00:00.000Z",
  ...patch,
});
const lane = (patch: Partial<ProjectChatLane>): ProjectChatLane => ({
  issueId: "lane-1", agentId: "mayer", agentName: "Mayer", userId: "sam", userName: "Sam",
  mine: false, working: false, needsRetry: false, pendingQuestions: 0, ...patch,
});

describe("shared project chat entries", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    select.mockReset();
    retry.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function show(children: ReactNode, timeline: Partial<ProjectChatTimeline> = {}) {
    const recipient = { value: "people", label: "", agents: [mayer], draftKey: "", select } as unknown as ProjectChatRecipient;
    act(() => root.render(
      <ProjectChatIdentityContext.Provider value={{ companyId: "c", projectId: "p", currentUserId: "dana", agentById: new Map([["mayer", mayer]]) }}>
        <ProjectChatRecipientContext.Provider value={recipient}>
          <ProjectChatTimelineContext.Provider value={{ entries: [], otherLanes: [], failed: false, retry, ...timeline } as unknown as ProjectChatTimeline}>
            {children}
          </ProjectChatTimelineContext.Provider>
        </ProjectChatRecipientContext.Provider>
      </ProjectChatIdentityContext.Provider>,
    ));
  }
  const label = () => container.querySelector('[data-testid="project-chat-recipient-label"]')?.textContent;

  it.each([
    ["another person's message", entry(), "to Mayer"],
    ["an agent's answer to someone else", entry({ author: { type: "agent", id: "mayer", name: "Mayer" }, recipient: { type: "user", id: "sam", name: "Sam" } }), "to Sam"],
    ["an agent's answer to you", entry({ author: { type: "agent", id: "mayer", name: "Mayer" }, recipient: { type: "user", id: "dana", name: "Dana" } }), "to you"],
    ["your own message", entry({ author: { type: "user", id: "dana", name: "Dana" } }), "To Mayer"],
    ["a message to people", entry({ laneId: null, recipient: { type: "people", id: null, name: null } }), "to people only"],
  ])("says who %s is for", (_name, value, expected) => {
    show(<ProjectChatEntry entry={value} />);
    expect(label()).toBe(expected);
  });

  it("sends a reply to the agent of that conversation, and to people when no agent took part", () => {
    show(<ProjectChatEntry entry={entry()} />);
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Reply to Sam"]')!.click());
    expect(select).toHaveBeenLastCalledWith("agent:mayer", "> Sam: Write the copy\n\n");
    show(<ProjectChatEntry entry={entry({ laneId: null, recipient: { type: "people", id: null, name: null } })} />);
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Reply to Sam"]')!.click());
    expect(select.mock.lastCall?.[0]).toBe("people");
  });

  it("lets only the person who was asked answer a question", () => {
    const question = entry({ kind: "question", questionStatus: "pending", body: "Which colour?", author: { type: "agent", id: "mayer", name: "Mayer" }, recipient: { type: "user", id: "sam", name: "Sam" } });
    show(<ProjectChatEntry entry={question} />);
    expect(container.querySelector("button")).toBeNull();
    show(<ProjectChatEntry entry={{ ...question, recipient: { type: "user", id: "dana", name: "Dana" } }} />);
    act(() => container.querySelector("button")!.click());
    expect(select).toHaveBeenCalledWith("agent:mayer");
    show(<ProjectChatEntry entry={{ ...question, questionStatus: "answered", recipient: { type: "user", id: "dana", name: "Dana" } }} />);
    expect(container.querySelector("button")).toBeNull();
  });

  it("points only you to your failed message and open question in another conversation", () => {
    show(<ProjectChatActivity />, { otherLanes: [lane({ needsRetry: true, pendingQuestions: 1, working: true })] });
    expect(container.querySelectorAll("button")).toHaveLength(0);
    expect(container.textContent).toContain("Sam");
    show(<ProjectChatActivity />, { otherLanes: [lane({ mine: true, needsRetry: true, pendingQuestions: 1 })] });
    const buttons = container.querySelectorAll("button");
    expect(buttons).toHaveLength(2);
    act(() => buttons[0]!.click());
    expect(select).toHaveBeenCalledWith("agent:mayer");
  });

  it("offers to load again when other messages are missing, and stays hidden otherwise", () => {
    show(<ProjectChatActivity />, { otherLanes: [lane({})] });
    expect(container.querySelector('[data-testid="project-chat-activity"]')).toBeNull();
    show(<ProjectChatActivity />, { failed: true });
    act(() => container.querySelector("button")!.click());
    expect(retry).toHaveBeenCalledOnce();
  });

  it("shortens long quotes and never shows history older than what has loaded for everyone", () => {
    expect(projectChatQuote(null, `${"a".repeat(300)}\n\nb`)).toBe(`> Board: ${"a".repeat(199)}…\n\n`);
    expect(projectChatWindowStart(10, { windowStart: 20 })).toBe(20);
    expect(projectChatWindowStart(30, { windowStart: 20 })).toBe(30);
    expect(projectChatWindowStart(10, null)).toBe(10);
  });
});
