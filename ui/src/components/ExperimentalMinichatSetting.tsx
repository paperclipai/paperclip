import { useState } from "react";
import {
  saveExperimentalMinichat,
  useExperimentalMinichat,
} from "@/lib/experimental-minichat";
import { ExperimentalSettingCard } from "@/components/ExperimentalSettingCard";
import { ToggleSwitch } from "@/components/ui/toggle-switch";

export function ExperimentalMinichatSetting() {
  const enabled = useExperimentalMinichat();
  const [failed, setFailed] = useState(false);
  return (
    <ExperimentalSettingCard
      id="experimental-minichat"
      title="Minichat"
      titleId="experimental-minichat-title"
      toggle={
        <ToggleSwitch
          checked={enabled}
          aria-labelledby="experimental-minichat-title"
          aria-describedby="experimental-minichat-description"
          onCheckedChange={(next) => {
            try {
              saveExperimentalMinichat(next);
              setFailed(false);
            } catch {
              setFailed(true);
            }
          }}
        />
      }
    >
      <p id="experimental-minichat-description">
        Add a compact floating chat trigger to Records, Databases, Agent config, Routines, and Skills. Messages go straight to your 1:1 agent chat with quiet, hover-inspectable page context attached.
      </p>
      <p className="text-xs">
        Applies immediately in this browser. Zero network or bundle overhead while disabled.
      </p>
      {failed && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          Couldn’t save Minichat setting. Allow site storage in your browser and try again.
        </p>
      )}
    </ExperimentalSettingCard>
  );
}
