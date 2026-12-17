import { useState } from "react";
import { saveUiRefresh, uiRefresh } from "@/lib/ui-refresh";
import { Card } from "@/components/ui/card";
import { ToggleSwitch } from "@/components/ui/toggle-switch";

export function UiRefreshSetting() {
  const [failed, setFailed] = useState(false);
  return (
    <Card id="experimental-ui-refresh" className="block scroll-mt-4 bg-transparent p-5">
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1.5">
          <h3 id="ui-refresh-title" className="text-sm font-medium">UI Refresh</h3>
          <p id="ui-refresh-description" className="text-sm text-muted-foreground">
            Try the new colors, typography and 3D agent portraits in light and dark mode.
            This setting applies to this browser and reloads the page.
          </p>
        </div>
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
      </div>
      {failed && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          Couldn’t save UI Refresh. Allow site storage in your browser and try again.
        </p>
      )}
    </Card>
  );
}
