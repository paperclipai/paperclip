import { useState } from "react";
import {
  saveExperimentalProjectBasedChats,
  useExperimentalProjectBasedChats,
} from "@/lib/experimental-project-based-chats";
import { ExperimentalSettingCard } from "@/components/ExperimentalSettingCard";
import { ToggleSwitch } from "@/components/ui/toggle-switch";

export function ExperimentalProjectBasedChatsSetting() {
  const enabled = useExperimentalProjectBasedChats();
  const [failed, setFailed] = useState(false);
  return (
    <ExperimentalSettingCard
      id="experimental-project-based-chats"
      title="Project-based chats"
      titleId="experimental-project-based-chats-title"
      toggle={
        <ToggleSwitch
          checked={enabled}
          aria-labelledby="experimental-project-based-chats-title"
          aria-describedby="experimental-project-based-chats-description"
          onCheckedChange={(next) => {
            try {
              saveExperimentalProjectBasedChats(next);
              setFailed(false);
            } catch {
              setFailed(true);
            }
          }}
        />
      }
    >
      <p id="experimental-project-based-chats-description">
        Open projects directly into one chat for everyone in the project, with the project’s tasks sidebar open by default. Choose the agent for each message in the message box. This browser remembers your last choice and the sidebar for each project.
      </p>
      <p className="text-xs">
        Applies immediately in this browser. Project settings remain reachable from the header menu.
      </p>
      {failed && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          Couldn’t save Project-based chats setting. Allow site storage in your browser and try again.
        </p>
      )}
    </ExperimentalSettingCard>
  );
}
