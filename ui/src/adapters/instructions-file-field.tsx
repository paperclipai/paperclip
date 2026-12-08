import { DraftInput, Field } from "../components/agent-config-primitives";
import { ChoosePathButton } from "../components/PathInstructionsModal";
import type { AdapterConfigFieldsProps } from "./types";

const inputClass =
  "w-full rounded-md border border-border px-2.5 py-1.5 bg-transparent outline-none text-sm font-mono placeholder:text-muted-foreground/40";

type InstructionsFileFieldProps = Pick<
  AdapterConfigFieldsProps,
  "isCreate" | "values" | "set" | "config" | "eff" | "mark"
> & { hint: string };

export function InstructionsFileField({
  hint,
  isCreate,
  values,
  set,
  config,
  eff,
  mark,
}: InstructionsFileFieldProps) {
  return (
    <Field label="Agent instructions file" hint={hint}>
      <div className="flex items-center gap-2">
        <DraftInput
          value={
            isCreate
              ? values!.instructionsFilePath ?? ""
              : eff(
                  "adapterConfig",
                  "instructionsFilePath",
                  String(config.instructionsFilePath ?? ""),
                )
          }
          onCommit={(v) =>
            isCreate
              ? set!({ instructionsFilePath: v })
              : mark("adapterConfig", "instructionsFilePath", v || undefined)
          }
          immediate
          className={inputClass}
          placeholder="/absolute/path/to/AGENTS.md"
        />
        <ChoosePathButton />
      </div>
    </Field>
  );
}
