// @vitest-environment jsdom

import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { projectsApi } from "@/api/projects";
import type { TaskChatComposer } from "@/components/task-chat/TaskChatComposer";
import { ProjectChatPeopleComposer } from "./ProjectChatPeopleComposer";
import { ProjectChatIdentityContext, ProjectChatRecipientContext, type ProjectChatRecipient } from "./project-chat-room";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Creation = NonNullable<ComponentProps<typeof TaskChatComposer>["creation"]>;
let creation: Creation;

vi.mock("@/api/projects", () => ({ projectsApi: { postChatMessage: vi.fn() } }));
vi.mock("@/context/ToastContext", () => ({ useToastActions: () => ({ pushToast: vi.fn() }) }));
vi.mock("@/components/task-chat/TaskChatComposer", () => ({
  TaskChatComposer: (props: { creation: Creation }) => {
    creation = props.creation;
    return null;
  },
}));

let root: Root;
const post = vi.mocked(projectsApi.postChatMessage);
const show = () => {
  root = createRoot(document.createElement("div"));
  act(() => root.render(
    <QueryClientProvider client={new QueryClient()}>
      <ProjectChatIdentityContext.Provider value={{ companyId: "company-1", projectId: "project-1", currentUserId: "user-1", agentById: new Map() }}>
        <ProjectChatRecipientContext.Provider value={{ draftKey: "paperclip:project-chat-draft:people" } as ProjectChatRecipient}>
          <ProjectChatPeopleComposer mobile={false} />
        </ProjectChatRecipientContext.Provider>
      </ProjectChatIdentityContext.Provider>
    </QueryClientProvider>,
  ));
};
const type = (text: string) => act(() => creation.onChange(text));
const send = () => act(async () => { await creation.onSubmit(creation.value, "standard", null).catch(() => {}); });
const requestIds = () => post.mock.calls.map(([, message]) => message.clientRequestId);

beforeEach(() => {
  sessionStorage.clear();
  post.mockReset();
  show();
});
afterEach(() => act(() => root.unmount()));

it("holds the recipient after a lost response, also over a reload, and sends again with the same id", async () => {
  type("Lunch at 12?");
  post.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await send();
  expect(creation).toMatchObject({ value: "Lunch at 12?", awaitingConfirmation: true });
  act(() => root.unmount());
  show();
  expect(creation).toMatchObject({ value: "Lunch at 12?", awaitingConfirmation: true });
  post.mockResolvedValueOnce({} as never);
  await send();
  expect(creation).toMatchObject({ value: "", awaitingConfirmation: false });
  expect(new Set(requestIds()).size).toBe(1);
});

it("frees the recipient when the server refuses the message or the person clears it", async () => {
  type("Lunch?");
  post.mockRejectedValueOnce(new ApiError("Archived", 409, {}));
  await send();
  expect(creation).toMatchObject({ value: "Lunch?", awaitingConfirmation: false });
  post.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await send();
  expect(creation.awaitingConfirmation).toBe(true);
  type("");
  expect(creation.awaitingConfirmation).toBe(false);
  type("Lunch?");
  post.mockResolvedValueOnce({} as never);
  await send();
  expect(new Set(requestIds()).size).toBe(3);
});

it("confirms the first message before it sends changed text", async () => {
  type("Lunch at 12?");
  post.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await send();
  type("Lunch at 1?");
  post.mockResolvedValue({} as never);
  await send();
  expect(creation).toMatchObject({ value: "Lunch at 1?", awaitingConfirmation: false });
  await send();
  expect(creation.value).toBe("");
  expect(post.mock.calls.map(([, message]) => message.body)).toEqual(["Lunch at 12?", "Lunch at 12?", "Lunch at 1?"]);
  const [first, second, third] = requestIds();
  expect(second).toBe(first);
  expect(third).not.toBe(first);
});
