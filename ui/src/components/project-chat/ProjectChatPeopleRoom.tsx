import { useLayoutEffect, useRef, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { ProjectChatActivity, ProjectChatEntry } from "./ProjectChatEntry";
import { ProjectChatPeopleComposer } from "./ProjectChatPeopleComposer";
import { useProjectChatRecipient, useProjectChatTimeline } from "./project-chat-room";

export function ProjectChatPeopleRoom({ mobile, children }: { mobile: boolean; children: ReactNode }) {
  const timeline = useProjectChatTimeline();
  const recipient = useProjectChatRecipient();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const newestId = timeline?.entries.at(-1)?.id;
  useLayoutEffect(() => {
    const list = scrollRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [newestId]);
  if (!timeline || !recipient) return null;
  return (
    <div className="mx-auto flex h-full min-h-0 w-full max-w-3xl flex-col gap-3 px-4 pb-4">
      <div ref={scrollRef} className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto py-4">
        {timeline.hasOlder ? (
          <Button variant="ghost" size="sm" className="self-center" disabled={timeline.loadingOlder} onClick={() => void timeline.loadOlder()}>
            {timeline.olderError ? "Try loading older messages again" : "Load older messages"}
          </Button>
        ) : null}
        {timeline.entries.map((entry) => <ProjectChatEntry key={entry.id} entry={entry} />)}
        <div className="flex flex-col items-start gap-3">{children}</div>
      </div>
      <div>
        <ProjectChatActivity />
        <ProjectChatPeopleComposer key={recipient.draftKey} mobile={mobile} />
      </div>
    </div>
  );
}
