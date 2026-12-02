import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUp } from "lucide-react";
import type { Agent, Issue } from "@paperclipai/shared";
import { agentChatsApi } from "@/api/agentChats";
import { agentsApi } from "@/api/agents";
import { issuesApi } from "@/api/issues";
import { usePrimaryAgentPresentation } from "@/components/primary-agent/PrimaryAgentPresentation";
import { Button } from "@/components/ui/button";
import { useAccountBoundMutation } from "@/hooks/useAccountBoundMutation";
import { agentChatUnavailableReason } from "@/lib/agent-chat-availability";
import { queryKeys } from "@/lib/queryKeys";
import { contextualChatMessage, useChatRailPageContext } from "./pageContext";

function defaultChatAgent(agents: Agent[] | undefined, primaryAgentId: string | null | undefined) {
  return agents?.find(agent => agent.id === primaryAgentId
    && agent.status !== "terminated" && agent.status !== "pending_approval");
}

interface Draft {
  text: string;
  body: string;
  agentId: string;
  requestId: string;
  sentChat?: Issue;
}

export function ChatRailComposer({ companyId, userId, onPin, onStarted }: {
  companyId: string;
  userId: string | null;
  onPin: (issueId: string) => Promise<unknown>;
  onStarted: (chat: Issue) => void;
}) {
  const [text, setText] = useState("");
  const draft = useRef<Draft | null>(null);
  const client = useQueryClient();
  const primary = usePrimaryAgentPresentation(companyId);
  const agents = useQuery({ queryKey: queryKeys.agents.list(companyId), queryFn: () => agentsApi.list(companyId) });
  const agent = defaultChatAgent(agents.data, primary?.primaryAgentId);
  const context = useChatRailPageContext(companyId, userId);
  const send = useAccountBoundMutation({
    mutationFn: async (draft: Draft, { assertCurrentAccount }) => {
      if (!draft.sentChat) {
        const title = draft.text.split("\n")[0]!.trim().slice(0, 80);
        const chat = await agentChatsApi.startThread(companyId, draft.agentId, draft.requestId, title);
        assertCurrentAccount();
        await issuesApi.addComment(chat.id, draft.body, undefined, undefined, undefined, draft.requestId);
        assertCurrentAccount();
        draft.sentChat = chat;
        client.setQueryData<Issue[]>(queryKeys.agentChats.history(companyId, userId), previous =>
          [chat, ...(previous ?? []).filter(item => item.id !== chat.id)]);
        void client.invalidateQueries({ queryKey: queryKeys.agentChats.history(companyId, userId) });
      }
      await onPin(draft.sentChat.id);
      return draft.sentChat;
    },
    onSuccess: onStarted,
  });
  const unavailable = agent ? agentChatUnavailableReason(agent) : null;
  const waiting = agents.isPending || primary?.loading || context.loading;
  const canStart = !!agent && !waiting && !context.error && !unavailable && !!text.trim();
  const canSend = !send.isPending && (!!draft.current?.sentChat || canStart);
  const placeholder = agent ? `Ask ${agent.name}…` : "Ask an agent…";

  function submit() {
    if (!canSend) return;
    const message = text.trim();
    if (!draft.current || (!draft.current.sentChat && draft.current.text !== message)) {
      if (!agent) return;
      draft.current = { text: message, body: contextualChatMessage(message, context.page), agentId: agent.id, requestId: crypto.randomUUID() };
    }
    send.mutate(draft.current);
  }

  return (
    <form className="flex min-h-0 flex-1 flex-col justify-end gap-3 p-4" onSubmit={event => {
      event.preventDefault();
      submit();
    }}>
      <div className="flex flex-col gap-2 rounded-lg border border-border bg-background p-3 focus-within:ring-1 focus-within:ring-ring">
        <textarea
          data-chat-rail-focus
          rows={3}
          value={text}
          aria-label={placeholder}
          placeholder={placeholder}
          disabled={!!draft.current?.sentChat}
          readOnly={send.isPending}
          className="w-full resize-none bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          onChange={event => setText(event.target.value)}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            submit();
          }}
        />
        <div className="flex min-w-0 items-center gap-2">
          {context.page && <span className="min-w-0 truncate rounded-md bg-muted px-2 py-1 text-xs text-muted-foreground" title={context.page.kind}>
            {context.page.title}
          </span>}
          <Button type="submit" size="icon-sm" className="ml-auto shrink-0" disabled={!canSend} aria-label={draft.current?.sentChat ? "Retry pin" : "Send message"}>
            <ArrowUp aria-hidden />
          </Button>
        </div>
      </div>
      {waiting && <p role="status" className="text-xs text-muted-foreground">Loading chat context…</p>}
      {context.error && <p role="alert" className="text-xs text-destructive">
        Couldn’t load page context. <button type="button" className="underline" onClick={() => void context.retry()}>Retry</button>
      </p>}
      {!waiting && !agent && <p role="status" className="text-xs text-muted-foreground">
        {primary?.error ?? agents.error?.message ?? "Choose a primary agent in Agent settings to start a chat."}
      </p>}
      {unavailable && <p className="text-xs text-muted-foreground">{unavailable}</p>}
      {send.error && <p role="alert" className="text-xs text-destructive">
        {draft.current?.sentChat ? "Message sent. Couldn’t pin the chat. " : ""}{send.error.message}
      </p>}
    </form>
  );
}
