import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bell, BellMinus } from "lucide-react";
import { CHAT_UPDATE_LEVELS, type ChatSettings, type ChatUpdateLevel } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useToastActions } from "@/context/ToastContext";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";

const LEVELS: Record<ChatUpdateLevel, { label: string; detail: string; icon: typeof Bell }> = {
  results: { label: "Results", detail: "Finished work, and anything that needs you", icon: Bell },
  needs_me: { label: "Only when needed", detail: "Questions, approvals and failures", icon: BellMinus },
};

/** How much this chat writes on its own about the tasks it started. */
export function ChatUpdateLevelMenu({ conversationIssueId }: { conversationIssueId: string }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const queryKey = queryKeys.issues.chatSettings(conversationIssueId);
  const settings = useQuery({ queryKey, queryFn: () => issuesApi.chatSettings(conversationIssueId), staleTime: 60_000 });
  const save = useMutation({
    mutationFn: (updateLevel: ChatUpdateLevel) => issuesApi.updateChatSettings(conversationIssueId, { updateLevel, updateNote: null }),
    onMutate: (updateLevel) => {
      const previous = queryClient.getQueryData<ChatSettings>(queryKey);
      if (previous) queryClient.setQueryData<ChatSettings>(queryKey, { ...previous, updateLevel, updateNote: null });
      return { previous };
    },
    onSuccess: (saved) => queryClient.setQueryData(queryKey, saved),
    onError: (error, _level, context) => {
      queryClient.setQueryData(queryKey, context?.previous);
      pushToast({ title: "Setting not saved", body: error instanceof Error ? error.message : "Try again.", tone: "error" });
    },
  });
  if (!settings.data || !LEVELS[settings.data.updateLevel]) return null;
  const { updateLevel, updateNote } = settings.data;
  const Icon = LEVELS[updateLevel].icon;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" aria-label={`Chat updates: ${LEVELS[updateLevel].label}`} data-testid="chat-update-level">
          <Icon className="size-4" aria-hidden />{LEVELS[updateLevel].label}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuLabel>Tell me in the chat</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={updateLevel} onValueChange={(value) => save.mutate(value as ChatUpdateLevel)}>
          {[...CHAT_UPDATE_LEVELS].map((level) => (
            <DropdownMenuRadioItem key={level} value={level}>
              <span className="min-w-0"><span className="block">{LEVELS[level].label}</span>
                <span className="block text-xs text-muted-foreground">{LEVELS[level].detail}</span></span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {updateNote ? <p className={cn("border-t border-border px-2 py-2 text-xs text-muted-foreground", ANALYTICS_WORK_CONTENT_CLASS)}>You asked: “{updateNote}”</p> : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
