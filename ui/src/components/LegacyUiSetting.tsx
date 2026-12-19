import { useState } from "react";
import { saveLegacyUi, uiRefresh } from "@/lib/ui-refresh";
import { Card } from "@/components/ui/card";
import { ToggleSwitch } from "@/components/ui/toggle-switch";

export function LegacyUiSetting() {
  const [failed, setFailed] = useState(false);
  return (
    <Card id="experimental-legacy-ui" className="block scroll-mt-4 bg-transparent p-5">
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1.5">
          <h3 id="legacy-ui-title" className="text-sm font-medium">Legacy UI</h3>
          <p id="legacy-ui-description" className="text-sm text-muted-foreground">
            Use the previous colors, typography and agent portraits.
            This setting applies to this browser and reloads the page.
          </p>
        </div>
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
      </div>
      {failed && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          Couldn’t save Legacy UI. Allow site storage in your browser and try again.
        </p>
      )}
    </Card>
  );
}
