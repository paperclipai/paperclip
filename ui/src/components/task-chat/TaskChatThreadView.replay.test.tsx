// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it } from "vitest";
import { REPLAY_WORK_CONTENT_ATTRIBUTE } from "@/lib/analytics/privacy";
import { replayLeaks } from "@/lib/analytics/replay-recording.test-utils";
import { ThemeProvider } from "../../context/ThemeContext";
import { TaskChatThreadView } from "./TaskChatThreadView";
import type { TaskChatInteractionItem, TaskChatItem } from "./task-chat-model";

const items: TaskChatItem[] = [
  { id: "brief", kind: "brief" },
  { id: "reply", kind: "message", author: "agent", authorName: "CEO", text: "Drafted the launch checklist" },
  { id: "inbound", kind: "message", author: "human", authorName: "Sam", sourceChannel: "imessage-photon", text: "Texted from my phone" },
  { id: "live", kind: "message", author: "agent", authorName: "CEO", streaming: true, text: "Writing the rollout notes" },
  { id: "failed", kind: "marker", variant: "interrupted", label: "Pulled the Globex inbox thread" },
  { id: "ask", kind: "interaction", interaction: {} } as TaskChatInteractionItem,
];

function render(replayMask: boolean) {
  document.body.innerHTML = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <ThemeProvider>
        <TaskChatThreadView
          items={items}
          scroll={false}
          replayMask={replayMask}
          header={<p>Header from Slack</p>}
          renderBrief={() => <p>Ship the Q3 launch plan</p>}
          renderInteraction={() => <p>Grant access to the Globex drive</p>}
          tail={<p>Live tail output</p>}
        />
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

describe("TaskChatThreadView session replay", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    document.documentElement.removeAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE);
  });

  it("masks every row, the header and the tail, and masks the description and messages by default", () => {
    render(true);
    for (const text of [
      "Ship the Q3 launch plan",
      "Drafted the launch checklist",
      "Texted from my phone",
      "Writing the rollout notes",
      "Pulled the Globex inbox thread",
      "Grant access to the Globex drive",
      "Header from Slack",
      "Live tail output",
    ]) {
      expect(replayLeaks(text), text).toEqual({ rendered: true, recorded: false });
    }
  });

  it("shows the description and whole messages when the company holds no Google or Slack data", () => {
    document.documentElement.setAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE, "visible");
    render(true);
    expect(replayLeaks("Ship the Q3 launch plan")).toEqual({ rendered: true, recorded: true });
    expect(replayLeaks("Drafted the launch checklist")).toEqual({ rendered: true, recorded: true });
  });

  it("keeps external-channel messages, streaming text, markers, interactions, the header and the tail masked", () => {
    document.documentElement.setAttribute(REPLAY_WORK_CONTENT_ATTRIBUTE, "visible");
    render(true);
    for (const text of [
      "Texted from my phone",
      "Writing the rollout notes",
      "Pulled the Globex inbox thread",
      "Grant access to the Globex drive",
      "Header from Slack",
      "Live tail output",
    ]) {
      expect(replayLeaks(text), text).toEqual({ rendered: true, recorded: false });
    }
  });
});
