import { useEffect, useMemo, useRef, useState } from "react";
import type { Agent, IssueAssigneeAdapterOverrides } from "@paperclipai/shared";
import type { AdapterModel } from "@/api/agents";
import { AgentAvatar } from "@/components/AgentAvatar";
import type { InlineEntityOption } from "@/components/InlineEntitySelector";
import { ComposerRunSettingsPicker } from "@/components/task-chat/ComposerRunSettingsPicker";
import {
  EFFORT_LABELS,
  mergeComposerRunSettings,
  readComposerRunSettings,
  type ComposerRunSettings,
} from "@/components/task-chat/composer-run-settings";

export interface RoutineAgentRunSettingsChange {
  assigneeAgentId: string | null;
  assigneeAdapterOverrides: IssueAssigneeAdapterOverrides | null;
}

export interface RoutineAgentRunSettingsPickerProps {
  companyId: string;
  agents: readonly Agent[];
  assigneeAgentId: string | null;
  overrides: IssueAssigneeAdapterOverrides | null | undefined;
  onChange: (next: RoutineAgentRunSettingsChange) => void;
  unassignedLabel?: string;
  hideUnassignedOption?: boolean;
  disabled?: boolean;
  mobile?: boolean;
  modelOptionsOverride?: readonly (AdapterModel & { detail?: string })[];
  initialOpen?: boolean;
  initialView?: "settings" | "agents" | "models";
}

export function formatRoutineAdapterOverridesSummary(
  overrides: IssueAssigneeAdapterOverrides | null | undefined,
  adapterType?: string,
): string | null {
  if (!overrides?.adapterConfig) return null;
  const parsed = adapterType
    ? readComposerRunSettings(overrides, adapterType)
    : (() => {
      const cfg = overrides.adapterConfig ?? {};
      const effortRaw = cfg.modelReasoningEffort ?? cfg.reasoningEffort ?? cfg.effort ?? cfg.thinking ?? cfg.variant;
      return {
        model: typeof cfg.model === "string" ? cfg.model : null,
        effort: typeof effortRaw === "string" ? effortRaw : null,
        fast: cfg.fastMode === true,
      };
    })();
  const parts: string[] = [];
  if (parsed.model) parts.push(parsed.model);
  if (parsed.effort) parts.push(EFFORT_LABELS[parsed.effort] ?? parsed.effort);
  if (parsed.fast) parts.push("Fast");
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function RoutineAgentRunSettingsPicker({
  companyId,
  agents,
  assigneeAgentId,
  overrides,
  onChange,
  unassignedLabel = "No default agent",
  hideUnassignedOption = false,
  disabled = false,
  mobile,
  modelOptionsOverride,
  initialOpen = false,
  initialView = "settings",
}: RoutineAgentRunSettingsPickerProps) {
  const agentMap = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);
  const options = useMemo<InlineEntityOption[]>(
    () =>
      agents.map((agent) => ({
        id: `agent:${agent.id}`,
        label: agent.name,
        searchText: `${agent.name} ${agent.role} ${agent.title ?? ""}`,
      })),
    [agents],
  );
  const [draftSelection, setDraftSelection] = useState<{
    assigneeAgentId: string | null;
    overrides: IssueAssigneeAdapterOverrides | null | undefined;
  }>({ assigneeAgentId, overrides });
  const draftRef = useRef(draftSelection);
  draftRef.current = draftSelection;

  useEffect(() => {
    if (disabled) return;
    const next = { assigneeAgentId, overrides };
    draftRef.current = next;
    setDraftSelection(next);
  }, [assigneeAgentId, overrides, disabled]);

  const assigneeValue = draftSelection.assigneeAgentId ? `agent:${draftSelection.assigneeAgentId}` : "";

  const handleAssigneeChange = (value: string) => {
    if (disabled) return;
    const nextAgentId = value.startsWith("agent:") ? value.slice(6) : null;
    if (nextAgentId === draftRef.current.assigneeAgentId) return;
    const nextDraft = { assigneeAgentId: nextAgentId, overrides: null };
    draftRef.current = nextDraft;
    setDraftSelection(nextDraft);
    onChange({
      assigneeAgentId: nextAgentId,
      assigneeAdapterOverrides: null,
    });
  };

  const handleSettingsChange = (next: ComposerRunSettings | null) => {
    if (disabled || next === null) return;
    const current = draftRef.current;
    const currentAgent = current.assigneeAgentId ? agentMap.get(current.assigneeAgentId) : undefined;
    const merged = mergeComposerRunSettings(current.overrides, currentAgent?.adapterType, next);
    const nextDraft = { assigneeAgentId: current.assigneeAgentId, overrides: merged };
    draftRef.current = nextDraft;
    setDraftSelection(nextDraft);
    onChange({
      assigneeAgentId: current.assigneeAgentId,
      assigneeAdapterOverrides: merged,
    });
  };

  return (
    <div className="w-fit max-w-full">
      <ComposerRunSettingsPicker
        companyId={companyId}
        assigneeValue={assigneeValue}
        currentAssigneeValue={assigneeValue}
        options={options}
        agents={agentMap}
        overrides={draftSelection.overrides}
        settings={null}
        rememberTaskSettings={false}
        rememberEffort={false}
        unassignedLabel={unassignedLabel}
        hideUnassignedOption={hideUnassignedOption}
        popoverSide="bottom"
        popoverAlign="start"
        onAssigneeChange={handleAssigneeChange}
        onSettingsChange={handleSettingsChange}
        disabled={disabled}
        mobile={mobile}
        modelOptionsOverride={modelOptionsOverride}
        initialOpen={initialOpen}
        initialView={initialView}
        renderAssigneeIdentity={(value, _label, placement) => {
          const id = value.startsWith("agent:") ? value.slice(6) : "";
          const optionAgent = id ? agentMap.get(id) : undefined;
          if (!optionAgent) return null;
          return <AgentAvatar agent={optionAgent} size={placement === "option" ? 20 : 16} className="shrink-0" />;
        }}
      />
    </div>
  );
}
