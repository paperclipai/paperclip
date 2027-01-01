import type { ChatShare, ChatShareItem } from "@paperclipai/shared";
import { Paperclip } from "lucide-react";
import { AgentIdentity } from "@/components/AgentIdentity";
import { Identity } from "@/components/Identity";
import { MarkdownBody } from "@/components/MarkdownBody";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import type { CompanyUserProfile } from "@/lib/company-members";
import { cn } from "@/lib/utils";
import { resolveSharedMessageImageSrc } from "./share-image-src";

export type ChatShareAgentRef = { id: string; name: string };

/** The task the share came from; opens at the first shared message when there is one. */
export function chatShareSourceTaskPath(share: Pick<ChatShare, "issueId" | "issueIdentifier" | "items">): string {
  const first = share.items[0];
  const anchor = first?.type === "comment" ? `#comment-${first.sourceId}` : "";
  return `/issues/${share.issueIdentifier ?? share.issueId}${anchor}`;
}

function SharedComment({
  item,
  users,
  agentById,
}: {
  item: ChatShareItem;
  users: ReadonlyMap<string, CompanyUserProfile>;
  /** Agents by id: one lookup for the whole thread, not a scan for each shared comment. */
  agentById: ReadonlyMap<string, ChatShareAgentRef>;
}) {
  const { snapshot } = item;
  const agentId = snapshot.authorAgentId;
  const user = snapshot.authorUserId ? users.get(snapshot.authorUserId) : undefined;
  return (
    <div className="border border-border/60 rounded-md p-3" data-chat-share-item={item.type}>
      <div className="flex items-center justify-between gap-2 mb-1">
        {agentId ? (
          <AgentIdentity agent={agentById.get(agentId) ?? { id: agentId, name: "Agent" }} size="sm" />
        ) : (
          <Identity name={user?.label ?? "User"} avatarUrl={user?.image} size="sm" />
        )}
        {snapshot.createdAt ? (
          <span className="shrink-0 text-xs text-muted-foreground">{new Date(snapshot.createdAt).toLocaleString()}</span>
        ) : null}
      </div>
      <MarkdownBody className={cn("text-sm", ANALYTICS_WORK_CONTENT_CLASS)} resolveImageSrc={resolveSharedMessageImageSrc}>
        {snapshot.body ?? ""}
      </MarkdownBody>
      {snapshot.attachments.length > 0 ? (
        <ul className="mt-2 space-y-1" aria-label="Attachments">
          {snapshot.attachments.map((attachment, index) => (
            <li key={`${attachment.name}:${index}`} className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
              <Paperclip className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span className={cn("truncate", ANALYTICS_WORK_CONTENT_CLASS)}>{attachment.name}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function SharedArtifact({ item }: { item: ChatShareItem }) {
  return (
    <div
      className="flex min-w-0 items-center gap-2 border border-border/60 rounded-md px-3 py-2 text-sm"
      data-chat-share-item={item.type}
    >
      <span className={cn("min-w-0 truncate", ANALYTICS_WORK_CONTENT_CLASS)}>{item.snapshot.title ?? "Untitled"}</span>
      {item.snapshot.detail ? <span className="shrink-0 text-xs text-muted-foreground">{item.snapshot.detail}</span> : null}
    </div>
  );
}

/** The shared messages and artifacts of one share, in the order they were picked. */
export function ChatShareItems({
  items,
  users,
  agentById,
}: {
  items: readonly ChatShareItem[];
  users: ReadonlyMap<string, CompanyUserProfile>;
  /** Agents by id: one lookup for the whole thread, not a scan for each shared comment. */
  agentById: ReadonlyMap<string, ChatShareAgentRef>;
}) {
  return (
    <div className="space-y-2">
      {items.map((item) =>
        item.type === "comment" ? (
          <SharedComment key={item.id} item={item} users={users} agentById={agentById} />
        ) : (
          <SharedArtifact key={item.id} item={item} />
        ),
      )}
    </div>
  );
}
