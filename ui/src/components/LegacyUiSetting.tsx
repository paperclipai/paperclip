import { useState } from "react";
import { saveLegacyUi, uiRefresh } from "@/lib/ui-refresh";
import { ExperimentalSettingCard } from "@/components/ExperimentalSettingCard";
import { ToggleSwitch } from "@/components/ui/toggle-switch";

export function LegacyUiSetting() {
  const [failed, setFailed] = useState(false);
  return (
    <ExperimentalSettingCard
      id="experimental-legacy-ui"
      title="Legacy UI"
      titleId="legacy-ui-title"
      toggle={
        <ToggleSwitch
          checked={!uiRefresh}
          aria-labelledby="legacy-ui-title"
          aria-describedby="legacy-ui-description"
          onCheckedChange={(enabled) => {
            try {
              saveLegacyUi(enabled);
            } catch {
              setFailed(true);
              return;
            }
            window.location.reload();
          }}
        />
      }
    >
      <p id="legacy-ui-description">
        Use the previous colors, typography and agent portraits.
        This setting applies to this browser and reloads the page.
      </p>
      {failed && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          Couldn’t save Legacy UI. Allow site storage in your browser and try again.
        </p>
      )}
    </ExperimentalSettingCard>
  );
}
