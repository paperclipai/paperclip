import { configFieldsForSection } from "../config-sections";
import type { AdapterConfigFieldsProps } from "../types";
import {
  Field,
  DraftInput,
  help,
} from "../../components/agent-config-primitives";

const inputClass =
  "w-full rounded-md border border-border px-2.5 py-1.5 bg-transparent outline-none text-sm font-mono placeholder:text-muted-foreground/40";

/**
 * AtomCode needs almost no adapter-specific form: provider credentials live in
 * ~/.atomcode/config.toml, so the only fields worth surfacing are the binary
 * path, an optional provider override, and extra CLI args.
 */
export function AtomCodeLocalConfigFields({
  section,
  isCreate,
  values,
  set,
  config,
  eff,
  mark,
}: AdapterConfigFieldsProps) {
  return configFieldsForSection(section, (
    <>
      <Field configSection="advanced" label="Command" hint={help.command}>
        <DraftInput
          value={
            isCreate
              ? values!.command
              : eff("adapterConfig", "command", String(config.command ?? ""))
          }
          onCommit={(v) =>
            isCreate
              ? set!({ command: v })
              : mark("adapterConfig", "command", v || undefined)
          }
          immediate
          className={inputClass}
          placeholder="atomcode"
        />
      </Field>
      <Field
        configSection="configuration"
        label="Provider"
        hint="AtomCode provider name (--provider). Leave blank to use default_provider from ~/.atomcode/config.toml."
      >
        <DraftInput
          value={
            isCreate
              ? ""
              : eff("adapterConfig", "provider", String(config.provider ?? ""))
          }
          onCommit={(v) =>
            isCreate
              ? set!({ adapterSchemaValues: { ...(values!.adapterSchemaValues ?? {}), atomcodeProvider: v } })
              : mark("adapterConfig", "provider", v || undefined)
          }
          immediate
          className={inputClass}
          placeholder="e.g. AtomGit-Auto"
        />
      </Field>
      <Field
        configSection="advanced"
        label="Extra args (comma-separated)"
        hint="Additional CLI arguments appended to the AtomCode invocation."
      >
        <DraftInput
          value={isCreate ? values!.extraArgs : eff("adapterConfig", "extraArgs", Array.isArray(config.extraArgs) ? (config.extraArgs as string[]).join(", ") : "")}
          onCommit={(v) => {
            const parsed = v
              .split(",")
              .map((item) => item.trim())
              .filter(Boolean);
            if (isCreate) set!({ extraArgs: v });
            else mark("adapterConfig", "extraArgs", parsed.length > 0 ? parsed : undefined);
          }}
          immediate
          className={inputClass}
          placeholder="e.g. --max-rounds, 20"
        />
      </Field>
    </>
  ));
}
