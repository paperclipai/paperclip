import { staticAgentAvatar } from "@/lib/static-agent-avatar";
import { useState } from "react";
import { resolveAgentAppearance, type AgentAppearance, type AgentAvatarSize, type AgentAvatarView, type CharacterState } from "@paperclipai/shared";
import { cn } from "@/lib/utils";
import { deriveInitials } from "./Identity";
import { useAvatarInitials } from "./ui/avatar-initials";

const loadedPresetUrls = new Set<string>();

export type AvatarAgent = { id?: string; name?: string; appearance?: AgentAppearance | null; avatarUrl?: string | null };
export const avatarSizeClasses: Record<AgentAvatarSize, string> = {
  16: "size-4", 20: "size-5", 24: "size-6", 32: "size-8", 40: "size-10", 48: "size-12",
  64: "size-16", 96: "size-24", 128: "size-32", 256: "size-64", 512: "size-128",
};
export interface AgentAvatarProps {
  agent?: AvatarAgent | null;
  appearance?: AgentAppearance | null;
  size?: AgentAvatarSize;
  name?: string;
  label?: string;
  pose?: CharacterState;
  view?: AgentAvatarView;
  muted?: boolean;
  className?: string;
}

export function useUploadedAvatarFallback(appearance: AgentAppearance): { appearance: AgentAppearance; onError?: () => void } {
  const [failedAssetId, setFailedAssetId] = useState<string>();
  const { customAvatarAssetId, ...preset } = appearance;
  return !customAvatarAssetId || customAvatarAssetId === failedAssetId
    ? { appearance: preset, onError: undefined }
    : { appearance, onError: () => setFailedAssetId(customAvatarAssetId) };
}

export function AgentAvatar({ agent, appearance, size = 24, name, label, pose = "rest", view, muted = false, className }: AgentAvatarProps) {
  const uploaded = useUploadedAvatarFallback(resolveAgentAppearance(appearance ?? agent?.appearance, agent?.id));
  const identity = uploaded.appearance;
  const { src, transform } = staticAgentAvatar(identity, size, 1, pose, muted, view);
  const { src: src2x } = staticAgentAvatar(identity, size, 2, pose, muted, view);
  const srcSet = src2x !== src ? `${src} 1x, ${src2x} 2x` : undefined;
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const initials = useAvatarInitials(deriveInitials(name ?? agent?.name ?? "Agent"));
  return (
    <span data-slot="agent-avatar" className={cn("relative inline-flex shrink-0 items-center justify-center align-middle", avatarSizeClasses[size], className)}
      role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      {failedUrl === src ? <span className="text-xs text-muted-foreground">{initials}</span> :
        <img src={src} srcSet={srcSet} alt="" width={size} height={size} draggable={false}
          decoding={identity.customAvatarAssetId ? "async" : "sync"} loading={loadedPresetUrls.has(src) ? "eager" : "lazy"}
          onLoad={identity.customAvatarAssetId ? undefined : () => { loadedPresetUrls.add(src); }}
          style={transform ? { transform } : undefined}
          className="size-full object-contain" onError={uploaded.onError ?? (() => setFailedUrl(src))} />}
    </span>
  );
}
