import type { AgentAppearance, AgentAvatarSize, AgentAvatarView, CharacterState } from "@paperclipai/shared";
import { agentAvatarUrl } from "@/lib/agent-avatar-url";
import { uiRefresh } from "@/lib/ui-refresh";

export function staticAgentAvatar(
  appearance: AgentAppearance,
  size: AgentAvatarSize,
  scale: 1 | 2,
  pose: CharacterState = "rest",
  muted = false,
  view: AgentAvatarView = uiRefresh ? "portrait" : "front",
) {
  const mirrored = uiRefresh && view === "portrait" && !appearance.customAvatarAssetId;
  const sourceSize = mirrored && size < 48 ? 48 : size;
  return {
    src: agentAvatarUrl(appearance, sourceSize, scale, pose, muted, "transparent", view),
    transform: mirrored ? "scaleX(-1)" : undefined,
  };
}
