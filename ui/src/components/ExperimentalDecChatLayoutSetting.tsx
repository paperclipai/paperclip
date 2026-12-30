import { useState } from "react";
import {
  saveExperimentalDecChatLayout,
  useExperimentalDecChatLayout,
} from "@/lib/experimental-dec-chat-layout";
import { ExperimentalSettingCard } from "@/components/ExperimentalSettingCard";
import { ToggleSwitch } from "@/components/ui/toggle-switch";

export function ExperimentalDecChatLayoutSetting() {
  const enabled = useExperimentalDecChatLayout();
  const [failed, setFailed] = useState(false);
  return (
    <ExperimentalSettingCard
      id="experimental-dec-chat-layout"
      title="Experimental Dec chat layout"
      titleId="experimental-dec-chat-layout-title"
      toggle={
        <ToggleSwitch
          checked={enabled}
          aria-labelledby="experimental-dec-chat-layout-title"
          aria-describedby="experimental-dec-chat-layout-description"
          onCheckedChange={(next) => {
            try {
              saveExperimentalDecChatLayout(next);
              setFailed(false);
            } catch {
              setFailed(true);
            }
          }}
        />
      }
    >
      <p id="experimental-dec-chat-layout-description">
        Show a pinned agent avatar grid at the top of the sidebar above New task (pin agents, drag to reorder, auto-surface unread, or add with +), and replace the desktop agent chat sidebar list with a top-navigation agent picker while keeping the 3D agent watching your cursor for the active conversation.
      </p>
      <p className="text-xs">
        Applies immediately in this browser. Uses your existing pinned agent chats, and clicking Chat still opens your default agent first.
      </p>
      {failed && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          Couldn’t save Experimental Dec chat layout. Allow site storage in your browser and try again.
        </p>
      )}
    </ExperimentalSettingCard>
  );
}
