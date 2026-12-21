import { uiStyle } from "@/lib/ui-refresh";
import { configFieldsForSection } from "../config-sections";
import type { AdapterConfigFieldsProps } from "../types";
import { Field } from "../../components/agent-config-primitives";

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
}: AdapterConfigFieldsProps) {
  const current = isCreate
    ? String(values?.adapterSchemaValues?.approvalPolicy ?? "accept-edits")
    : eff("adapterConfig", "approvalPolicy", String(config.approvalPolicy ?? "accept-edits"));
  return configFieldsForSection(section, (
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
  ));
}
