import { useState } from "react";
import {
  saveExperimentalPinnedAgentGrid,
  useExperimentalPinnedAgentGrid,
} from "@/lib/experimental-pinned-agent-grid";
import { ExperimentalSettingCard } from "@/components/ExperimentalSettingCard";
import { ToggleSwitch } from "@/components/ui/toggle-switch";

export function ExperimentalPinnedAgentGridSetting() {
  const enabled = useExperimentalPinnedAgentGrid();
  const [failed, setFailed] = useState(false);
  return (
    <ExperimentalSettingCard
      id="experimental-pinned-agent-grid"
      title="Pinned agent grid"
      titleId="experimental-pinned-agent-grid-title"
      toggle={
        <ToggleSwitch
          checked={enabled}
          aria-labelledby="experimental-pinned-agent-grid-title"
          aria-describedby="experimental-pinned-agent-grid-description"
          onCheckedChange={(next) => {
            try {
              saveExperimentalPinnedAgentGrid(next);
              setFailed(false);
            } catch {
              setFailed(true);
            }
          }}
        />
      }
    >
      <p id="experimental-pinned-agent-grid-description">
        Show an agent avatar grid at the top of the sidebar, above New task. Pin any agents you want, drag to reorder them, automatically surface agents with unread messages, or add agents with +.
      </p>
      <p className="text-xs">
        Applies immediately in this browser. Uses your existing pinned agent chats.
      </p>
      {failed && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          Couldn’t save Pinned agent grid setting. Allow site storage in your browser and try again.
        </p>
      )}
    </ExperimentalSettingCard>
  );
}
