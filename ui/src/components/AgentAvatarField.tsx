import { useEffect, useRef, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { MAX_AGENT_AVATAR_BYTES, type Agent } from "@paperclipai/shared";
import { agentsApi } from "../api/agents";
import { queryKeys } from "../lib/queryKeys";
import { agentRouteRef } from "../lib/utils";
import { bytesToBase64 } from "../lib/zip";

export function AgentAvatarField({ agent, blockedReason, onError, children }: {
  agent: Pick<Agent, "id" | "companyId" | "name" | "urlKey" | "appearance" | "status">;
  blockedReason?: string | null;
  onError: (message: string | null) => void;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const shownAgentId = useRef(agent.id);
  useEffect(() => { shownAgentId.current = agent.id; }, [agent.id]);
  const setAvatar = useMutation({
    mutationFn: async ({ target, file }: { target: typeof agent; file: File | null }) => {
      if (file && file.size > MAX_AGENT_AVATAR_BYTES) throw new Error("Use an image of at most 512 KiB.");
      return agentsApi.setAvatar(target.companyId, target.id, file && bytesToBase64(new Uint8Array(await file.arrayBuffer())));
    },
    onMutate: () => onError(null),
    onSuccess: (_, { target }) => {
      queryClient.invalidateQueries({ predicate: query => query.queryKey.some(part => part === target.id || part === target.companyId), refetchType: "none" });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(target.companyId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.configRevisions(target.id) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(target.id) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agentRouteRef(target)) });
      queryClient.invalidateQueries({ queryKey: queryKeys.workTimeline(target.companyId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.liveRuns(target.companyId) });
      queryClient.invalidateQueries({ queryKey: ["costs", target.companyId] });
    },
    onError: (err, { target }) => {
      if (target.id === shownAgentId.current) onError(err instanceof Error ? err.message : "Could not update the avatar");
    },
  });
  if (agent.status === "terminated" || agent.status === "pending_approval") {
    return <div className="relative shrink-0">{children}</div>;
  }
  return (
    <div className="relative shrink-0">
      <button type="button" aria-label={`Upload ${agent.name} avatar image`} title={blockedReason ?? "Upload avatar image"}
        className="block cursor-pointer rounded-full hover:ring-2 hover:ring-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
        disabled={setAvatar.isPending} onClick={() => blockedReason ? onError(blockedReason) : input.current?.click()}>
        {children}
      </button>
      <input ref={input} type="file" accept="image/png,image/jpeg,image/webp" className="sr-only" tabIndex={-1} aria-hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) setAvatar.mutate({ target: agent, file });
        }} />
      {agent.appearance?.customAvatarAssetId ? (
        <button type="button" disabled={setAvatar.isPending}
          onClick={() => blockedReason ? onError(blockedReason) : setAvatar.mutate({ target: agent, file: null })}
          className="absolute left-1/2 top-full -translate-x-1/2 whitespace-nowrap text-xs text-muted-foreground hover:text-foreground disabled:opacity-60">
          Remove image
        </button>
      ) : null}
    </div>
  );
}
