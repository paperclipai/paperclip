import { useState } from "react";
import { saveUiRefresh, uiRefresh } from "@/lib/ui-refresh";
import { ExperimentalSettingCard } from "@/components/ExperimentalSettingCard";
import { ToggleSwitch } from "@/components/ui/toggle-switch";

export function UiRefreshSetting() {
  const [failed, setFailed] = useState(false);
  return (
    <ExperimentalSettingCard
      id="experimental-ui-refresh"
      title="UI Refresh"
      titleId="ui-refresh-title"
      toggle={
        <ToggleSwitch
          checked={uiRefresh}
          aria-labelledby="ui-refresh-title"
          aria-describedby="ui-refresh-description"
          onCheckedChange={(enabled) => {
            try {
              saveUiRefresh(enabled);
            } catch {
              setFailed(true);
              return;
            }
            window.location.reload();
          }}
        />
      }
    >
      <p id="ui-refresh-description">
        Try the new colors, typography and 3D agent portraits in light and dark mode.
        This setting applies to this browser and reloads the page.
      </p>
      {failed && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          Couldn’t save UI Refresh. Allow site storage in your browser and try again.
        </p>
      )}
    </ExperimentalSettingCard>
  );
}
