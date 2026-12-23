import { piLocalFallbackConfigFields } from "@paperclipai/adapter-pi-local/ui";
import type { AdapterConfigFieldsProps } from "../types";
import {
  Field,
  DraftInput,
} from "../../components/agent-config-primitives";
import { ChoosePathButton } from "../../components/PathInstructionsModal";

const inputClass =
  "w-full rounded-md border border-border px-2.5 py-1.5 bg-transparent outline-none text-sm font-mono placeholder:text-muted-foreground/40";
const instructionsFileHint =
  "Absolute path to a markdown file (e.g. AGENTS.md) that defines this agent's behavior. Injected into the system prompt at runtime.";

export function PiLocalConfigFields({
  isCreate,
  values,
  set,
  config,
  eff,
  mark,
  hideInstructionsFile,
}: AdapterConfigFieldsProps) {
  const { fallbackModel, fallbackThinking } = piLocalFallbackConfigFields;
  const readFallback = (key: keyof typeof piLocalFallbackConfigFields) => String(
    isCreate ? values?.adapterSchemaValues?.[key] ?? "" : eff("adapterConfig", key, config[key] ?? "") ?? "",
  );
  const writeFallback = (key: keyof typeof piLocalFallbackConfigFields, input: string) => {
    const value = input.trim() || undefined;
    if (isCreate) set?.({ adapterSchemaValues: { ...values?.adapterSchemaValues, [key]: value } });
    else mark("adapterConfig", key, value);
  };
  return (
    <>
      {!hideInstructionsFile && (
        <Field label="Agent instructions file" hint={instructionsFileHint}>
          <div className="flex items-center gap-2">
            <DraftInput
              value={isCreate
                ? values!.instructionsFilePath ?? ""
                : eff("adapterConfig", "instructionsFilePath", String(config.instructionsFilePath ?? ""))}
              onCommit={(v) => isCreate
                ? set!({ instructionsFilePath: v })
                : mark("adapterConfig", "instructionsFilePath", v || undefined)}
              immediate
              className={inputClass}
              placeholder="/absolute/path/to/AGENTS.md"
            />
            <ChoosePathButton />
          </div>
        </Field>
      )}
      <Field label={fallbackModel.label} hint="Optional. Retry once with this model after a terminal provider failure.">
        <DraftInput
          value={readFallback("fallbackModel")}
          onCommit={(v) => writeFallback("fallbackModel", v)}
          immediate
          className={inputClass}
          placeholder={fallbackModel.placeholder}
        />
      </Field>
      <Field label={fallbackThinking.label} hint="Optional thinking override for the fallback attempt only.">
        <select
          aria-label={fallbackThinking.label}
          className={inputClass}
          value={readFallback("fallbackThinking")}
          onChange={(event) => writeFallback("fallbackThinking", event.target.value)}
        >
          <option value="">No override</option>
          {fallbackThinking.values.map((level) => <option key={level} value={level}>{level}</option>)}
        </select>
      </Field>
    </>
  );
}
