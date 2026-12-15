import { useRef, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { MAX_AGENT_AVATAR_BYTES, type Agent } from "@paperclipai/shared";
import { agentsApi } from "../api/agents";
import { queryKeys } from "../lib/queryKeys";
import { agentRouteRef } from "../lib/utils";
import { bytesToBase64 } from "../lib/zip";

export function AgentAvatarField({ agent, onError, children }: {
  agent: Pick<Agent, "id" | "companyId" | "name" | "urlKey" | "appearance">;
  onError: (message: string | null) => void;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const setAvatar = useMutation({
    mutationFn: async (file: File | null) => {
      if (file && file.size > MAX_AGENT_AVATAR_BYTES) throw new Error("Use an image of at most 512 KiB.");
      return agentsApi.setAvatar(agent.companyId, agent.id, file && bytesToBase64(new Uint8Array(await file.arrayBuffer())));
    },
    onMutate: () => onError(null),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(agent.companyId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.configRevisions(agent.id) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.id) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agentRouteRef(agent)) });
    },
    onError: (err) => onError(err instanceof Error ? err.message : "Could not update the avatar"),
  });
  return (
    <div className="relative shrink-0">
      <button type="button" aria-label={`Upload ${agent.name} avatar image`} title="Upload avatar image"
        className="block rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
        disabled={setAvatar.isPending} onClick={() => input.current?.click()}>
        {children}
      </button>
      <input ref={input} type="file" accept="image/png,image/jpeg,image/webp" className="sr-only" tabIndex={-1} aria-hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) setAvatar.mutate(file);
        }} />
      {agent.appearance?.customAvatarAssetId ? (
        <button type="button" disabled={setAvatar.isPending} onClick={() => setAvatar.mutate(null)}
          className="absolute left-1/2 top-full -translate-x-1/2 whitespace-nowrap text-xs text-muted-foreground hover:text-foreground disabled:opacity-60">
          Remove image
        </button>
      ) : null}
    </div>
  );
}
