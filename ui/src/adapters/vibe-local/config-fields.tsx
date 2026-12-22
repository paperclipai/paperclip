import { uiStyle } from "@/lib/ui-refresh";
import { configFieldsForSection } from "../config-sections";
import type { AdapterConfigFieldsProps } from "../types";
import { DraftInput, Field } from "../../components/agent-config-primitives";
import { ChoosePathButton } from "../../components/PathInstructionsModal";

const inputClass =
  `w-full rounded-md border ${uiStyle("border-border px-2.5 py-1.5 bg-transparent outline-none text-sm font-mono placeholder:text-muted-foreground/40", "field-outline px-2.5 py-1.5 bg-transparent text-sm font-mono")}`;

const APPROVAL_POLICIES = ["accept-edits", "ask", "smart-approve", "auto-approve"] as const;

export function VibeLocalConfigFields({
  section,
  isCreate,
  values,
  set,
  config,
  eff,
  mark,
  hideInstructionsFile,
  managedSandboxOnly,
}: AdapterConfigFieldsProps) {
  const current = isCreate
    ? String(values?.adapterSchemaValues?.approvalPolicy ?? "accept-edits")
    : eff("adapterConfig", "approvalPolicy", String(config.approvalPolicy ?? "accept-edits"));
  const vibeHome = isCreate
    ? String(values?.adapterSchemaValues?.vibeHome ?? "")
    : eff("adapterConfig", "vibeHome", String(config.vibeHome ?? ""));
  return configFieldsForSection(section, (
    <>
      {!hideInstructionsFile && !managedSandboxOnly && (
        <Field
          label="Agent instructions file"
          hint="Markdown file prepended to each run prompt. Relative paths resolve from the working directory."
        >
          <div className="flex items-center gap-2">
            <DraftInput
              value={isCreate ? values?.instructionsFilePath ?? "" : eff("adapterConfig", "instructionsFilePath", String(config.instructionsFilePath ?? ""))}
              onCommit={(value) => isCreate
                ? set?.({ instructionsFilePath: value })
                : mark("adapterConfig", "instructionsFilePath", value || undefined)}
              immediate
              className={inputClass}
              placeholder="/absolute/path/to/AGENTS.md"
            />
            <ChoosePathButton />
          </div>
        </Field>
      )}
      {!managedSandboxOnly && (
        <Field
          label="Vibe home"
          hint="Absolute path to this agent's VIBE_HOME. Leave empty for a private per-agent home under the Paperclip instance root. Point this at an existing home to reuse its config.toml model aliases."
        >
          <DraftInput
            value={vibeHome}
            onCommit={(value) => {
              const next = value.trim();
              if (isCreate) {
                set?.({ adapterSchemaValues: { ...values?.adapterSchemaValues, vibeHome: next } });
              } else {
                mark("adapterConfig", "vibeHome", next || undefined);
              }
            }}
            immediate
            className={inputClass}
            placeholder="/absolute/path/to/vibe-home"
          />
        </Field>
      )}
      <Field
        label="Approval policy"
        hint="Tool-approval policy passed to vibe as --approval-policy. Defaults to accept-edits; auto-approve runs every tool call without prompting."
      >
        <select
          className={inputClass}
          value={current}
          onChange={(event) => {
            const next = event.target.value;
            if (isCreate) {
              set?.({
                adapterSchemaValues: { ...values?.adapterSchemaValues, approvalPolicy: next },
              });
            } else {
              mark("adapterConfig", "approvalPolicy", next);
            }
          }}
        >
          {APPROVAL_POLICIES.map((policy) => (
            <option key={policy} value={policy}>
              {policy}
            </option>
          ))}
        </select>
      </Field>
    </>
  ));
}
