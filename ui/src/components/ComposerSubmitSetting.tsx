import { describeError } from "@/api/errors";
import { ExperimentalSettingCard } from "@/components/ExperimentalSettingCard";
import { Button } from "@/components/ui/button";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { useCompany } from "@/context/CompanyContext";
import { useSubmitWithModEnter } from "@/hooks/useComposerSubmitKey";
import { useSaveWorkspacePreference } from "@/hooks/useWorkspacePreference";
import { composerSubmitKeyLabel } from "@/lib/composer-submit";
import { enterKeyLabel } from "@/lib/keyboardShortcuts";

/** Personal choice of the key that sends messages. */
export function ComposerSubmitSetting() {
  const { selectedCompanyId } = useCompany();
  const { viewer, value } = useSubmitWithModEnter();
  const saving = useSaveWorkspacePreference(viewer);
  const readError = value === undefined ? viewer.error : null;
  return (
    <ExperimentalSettingCard
      id="composer-submit"
      title={`Use ${composerSubmitKeyLabel("mod-enter")} to send`}
      titleId="composer-submit-title"
      toggle={
        <ToggleSwitch
          checked={value === true}
          disabled={value === undefined || saving.isSaving || !viewer.userId || !selectedCompanyId}
          aria-labelledby="composer-submit-title"
          aria-describedby="composer-submit-description"
          onCheckedChange={(submitWithModEnter) => {
            if (!selectedCompanyId) return;
            // The hook keeps the failure for the alert below.
            void saving.save(selectedCompanyId, { submitWithModEnter }).catch(() => {});
          }}
        />
      }
    >
      <p id="composer-submit-description">
        {enterKeyLabel()} adds a new line instead of sending. On mobile, it always adds a new line
        and you send with the send button.
      </p>
      {saving.error ? (
        <p role="alert" className="text-destructive">
          {describeError(saving.error, { action: "save your send shortcut" }).body}
        </p>
      ) : null}
      {readError ? (
        <div role="alert" className="flex items-center gap-2 text-destructive">
          <span>{describeError(readError, { action: "load your send shortcut" }).body}</span>
          <Button variant="ghost" size="sm" onClick={() => { void viewer.retry(); }}>Retry</Button>
        </div>
      ) : null}
    </ExperimentalSettingCard>
  );
}
