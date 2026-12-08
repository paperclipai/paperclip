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
  if (hideInstructionsFile) return null;
  return configFieldsForSection(
    section,
    <InstructionsFileField
      hint={instructionsFileHint}
      isCreate={isCreate}
      values={values}
      set={set}
      config={config}
      eff={eff}
      mark={mark}
    />,
  );
}
