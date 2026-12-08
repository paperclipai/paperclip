import { ToggleField, help } from "../../components/agent-config-primitives";
import { configFieldsForSection } from "../config-sections";
import { InstructionsFileField } from "../instructions-file-field";
import type { AdapterConfigFieldsProps } from "../types";

const instructionsFileHint =
  "Absolute path to a markdown file (e.g. AGENTS.md) that defines this agent's behavior. Prepended to the Copilot prompt at runtime.";

export function CopilotLocalConfigFields({
  section,
  isCreate,
  values,
  set,
  config,
  eff,
  mark,
  hideInstructionsFile,
}: AdapterConfigFieldsProps) {
  return configFieldsForSection(
    section,
    <>
      {!hideInstructionsFile && (
        <InstructionsFileField
          hint={instructionsFileHint}
          isCreate={isCreate}
          values={values}
          set={set}
          config={config}
          eff={eff}
          mark={mark}
        />
      )}
      <ToggleField
        label="Skip permissions"
        hint={help.dangerouslySkipPermissions}
        checked={
          isCreate
            ? values!.dangerouslySkipPermissions
            : eff("adapterConfig", "dangerouslySkipPermissions", config.dangerouslySkipPermissions !== false)
        }
        onChange={(v) =>
          isCreate ? set!({ dangerouslySkipPermissions: v }) : mark("adapterConfig", "dangerouslySkipPermissions", v)
        }
      />
    </>,
  );
}
