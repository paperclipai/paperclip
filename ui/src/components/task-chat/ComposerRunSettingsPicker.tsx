import { uiStyle } from "@/lib/ui-refresh";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type Ref } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Check, ChevronDown, Plus, RotateCcw, Search, UserRound, X, Zap } from "lucide-react";
import { aiRuntimeConnectionBindingSchema, type Agent, type IssueAssigneeAdapterOverrides } from "@paperclipai/shared";
import { agentDisplayAdapterType, getAdapterLabel } from "@/adapters/adapter-display-registry";
import { agentsApi, type AdapterModel } from "@/api/agents";
import { useHarnessPolicy } from "@/hooks/useHarnessPolicy";
import { queryKeys } from "@/lib/queryKeys";
import { ACCOUNT_BOUND_MODEL_DISCOVERY_QUERY_OPTIONS, nativeTaskModelCatalogOptions } from "@/lib/native-model-catalog";
import { captureComposerModelCacheOwner, composerModelCacheScope, readCachedComposerModels, writeCachedComposerModels } from "@/lib/composer-model-cache";
import { cn } from "@/lib/utils";
import { useMobileEntityPickerViewportStyle } from "@/hooks/useMobileEntityPickerViewportStyle";
import { confirmTaskEffortModel, getLastComposerEffort, readRecentTaskRunSettings, rememberComposerEffort, rememberTaskRunSettings } from "@/lib/recent-composer-effort";
import { getCompanyRecentAssigneeSelectionIds, trackRecentAssigneeSelection } from "@/lib/recent-assignees";
import { orderItemsBySelectedAndRecent } from "@/lib/recent-selections";
import type { InlineEntityOption } from "@/components/InlineEntitySelector";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  composerCatalogProvider, composerDefaultModel, composerEfforts, composerFastAvailable, DEFAULT_COMPOSER_RUN_SETTINGS,
  EFFORT_LABELS, readComposerRunSettings, supportsComposerModel,
  type ComposerRunSettings,
} from "./composer-run-settings";
import "./composer-run-settings.css";

interface Props {
  companyId: string;
  assigneeValue: string;
  currentAssigneeValue: string;
  options: InlineEntityOption[];
  agents: ReadonlyMap<string, Agent>;
  overrides?: IssueAssigneeAdapterOverrides | null;
  settings: ComposerRunSettings | null;
  rememberTaskSettings?: boolean;
  /** When false, never auto-restore or overwrite the company-wide last composer effort. */
  rememberEffort?: boolean;
  onSettingsChange: (settings: ComposerRunSettings | null) => void;
  onAssigneeChange: (value: string) => void;
  /** Conversations keep their agent identity; only model/effort is editable here. */
  allowAssigneeChange?: boolean;
  /** Label shown when no assignee is selected (defaults to "No assignee"). */
  unassignedLabel?: string;
  /** Omit the unassigned option from the assignee picker (e.g. when an agent is required). */
  hideUnassignedOption?: boolean;
  /** Desktop popover placement; defaults to top/end for the bottom-right composer. */
  popoverSide?: "top" | "bottom" | "left" | "right";
  popoverAlign?: "start" | "center" | "end";
  disabled?: boolean;
  mobile?: boolean;
  triggerRef?: Ref<HTMLButtonElement>;
  /** Storybook can supply a fixed catalog; the app loads it for the selected harness. */
  modelOptionsOverride?: readonly (AdapterModel & { detail?: string })[];
  renderAssigneeIdentity?: (value: string, label: string, placement: "trigger" | "option") => ReactNode;
  /** Initial presentation state for embedded examples; ordinary composers start closed. */
  initialOpen?: boolean;
  initialView?: "settings" | "agents" | "models";
  initialModelSearch?: string;
  initialAssigneeSearch?: string;
  compactAvatarOnly?: boolean;
  onOpenChange?: (open: boolean) => void;
}

const PICKER_HARNESS_LABEL_OVERRIDES: Record<string, string> = {
  antigravity_runtime: "Antigravity",
  muse: "Muse",
  claude_managed: "Claude Managed",
  aws_agentcore: "AWS AgentCore",
};

const NO_ASSIGNEE_OPTION: InlineEntityOption = { id: "", label: "No assignee", searchText: "Unassigned" };
const RECENT_ASSIGNEE_LIMIT = 5;

function harnessLabel(agent: Agent | undefined): string {
  if (!agent) return "Choose an agent";
  if (!agent.adapterType) return "";
  const displayType = agentDisplayAdapterType(agent);
  const providerKey = displayType === "paperclip_runner" && typeof agent.adapterConfig?.provider === "string"
    ? agent.adapterConfig.provider
    : displayType;
  const harness = PICKER_HARNESS_LABEL_OVERRIDES[providerKey] ?? getAdapterLabel(displayType);
  const provider = composerCatalogProvider(agent);
  return provider === "openrouter" ? `${harness} · OpenRouter` : harness;
}

function unavailableModelReason(agent: Agent | undefined): string {
  if (!agent) return "Choose an agent to select its model and effort.";
  if (agent.adapterType === "paperclip_runner" && agent.adapterConfig.provider === "muse") return "Muse chooses its model and effort. Paperclip has no per-task override.";
  if (agent.adapterType === "paperclip_runner" && agent.adapterConfig.provider === "claude_duet") return "Manage model and effort in Claude Duet.";
  if (agent?.adapterType === "process") return "This agent runs a command. Its harness does not expose a model or effort setting.";
  if (agent?.adapterType === "http") return "This agent calls an HTTP endpoint. The destination service chooses its model.";
  return "This gateway chooses its model remotely; Paperclip has no per-task model setting for it.";
}

function AnimatedBody({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => setHeight(element.getBoundingClientRect().height);
    measure();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return <div className="composer-run-settings-height" style={{ height: height ?? "auto" }}><div ref={ref}>{children}</div></div>;
}

export function ComposerRunSettingsPicker({
  companyId, assigneeValue, currentAssigneeValue, options, agents, overrides,
  settings, rememberTaskSettings = false, rememberEffort = true, onSettingsChange, onAssigneeChange, allowAssigneeChange = true,
  unassignedLabel = NO_ASSIGNEE_OPTION.label, hideUnassignedOption = false,
  popoverSide = "top", popoverAlign = "end",
  disabled = false, mobile: mobileProp, triggerRef, modelOptionsOverride, renderAssigneeIdentity,
  initialOpen = false, initialView = "settings", initialModelSearch = "", initialAssigneeSearch = "",
  compactAvatarOnly = false, onOpenChange: onOpenChangeProp,
}: Props) {
  const [open, setOpen] = useState(initialOpen);
  const [requestedView, setView] = useState<"settings" | "agents" | "models">(initialView);
  const [modelSearch, setModelSearch] = useState(initialModelSearch);
  const [assigneeSearch, setAssigneeSearch] = useState(initialAssigneeSearch);
  const [highlightedAssignee, setHighlightedAssignee] = useState(0);
  const [narrow, setNarrow] = useState(() => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(max-width: 639px)").matches);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(max-width: 639px)");
    const update = () => setNarrow(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  const mobile = mobileProp ?? narrow;
  const mobileViewportStyle = useMobileEntityPickerViewportStyle();
  const agentId = assigneeValue.startsWith("agent:") ? assigneeValue.slice(6) : "";
  const agent = agents.get(agentId);
  const harnessPolicy = useHarnessPolicy();
  const modelSupported = supportsComposerModel(agent) && Boolean(agent && harnessPolicy.isCloudHarnessAllowed(agent.adapterType, agent.adapterConfig));
  const view = (requestedView === "models" && !modelSupported) || (requestedView === "agents" && !allowAssigneeChange)
    ? "settings"
    : requestedView;
  const provider = composerCatalogProvider(agent);
  const providerControlsModel = agent?.adapterType === "paperclip_runner" && !supportsComposerModel(agent);
  useEffect(() => {
    if (providerControlsModel && settings !== null) onSettingsChange(null);
  }, [providerControlsModel, settings, onSettingsChange]);
  const binding = aiRuntimeConnectionBindingSchema.safeParse(agent?.runtimeConfig?.aiConnection).data;
  const poolId = binding?.mode === "router" ? binding.connectionId : undefined;
  const nativeCatalog = nativeTaskModelCatalogOptions(agent);
  const acpxAgent = agent?.adapterType === "paperclip_runner" && provider === "acpx" && typeof agent.adapterConfig.acpxAgent === "string" ? agent.adapterConfig.acpxAgent : undefined;
  const preferenceScope = rememberTaskSettings && agent && modelSupported
    ? JSON.stringify([companyId, agentId, agent.adapterType, provider, acpxAgent, poolId])
    : null;
  const hasTaskOverrides = Boolean(rememberTaskSettings && overrides);
  const remembered = useMemo(
    () => preferenceScope && !hasTaskOverrides ? readRecentTaskRunSettings(preferenceScope) : undefined,
    [preferenceScope, hasTaskOverrides, settings],
  );
  const modelCacheScope = agent && modelSupported
    ? composerModelCacheScope({
      adapterType: agent.adapterType,
      environmentId: agent.defaultEnvironmentId ?? null,
      provider,
      poolId,
      nativeCatalog,
      acpxAgent,
    })
    : null;
  const cachedModels = useMemo(
    () => (modelCacheScope && !modelOptionsOverride ? readCachedComposerModels(companyId, modelCacheScope) : undefined),
    [companyId, modelCacheScope, modelOptionsOverride],
  );
  const requestModelsOnOpen = Boolean(agent && modelSupported && open && view !== "agents" && !modelOptionsOverride);
  const requestNativeModels = Boolean(nativeCatalog && requestModelsOnOpen);
  const { data: fetchedModels = [], isPending: modelsPending, isFetching: modelsFetching, refetch: refreshModels } = useQuery({
    queryKey: agent && modelSupported
      ? [...queryKeys.agents.adapterModels(companyId, agent.adapterType, agent.defaultEnvironmentId ?? null, provider), poolId ?? null, nativeCatalog ?? null, acpxAgent ?? null]
      : ["agents", "composer-models", "none"],
    queryFn: async () => {
      const ownerAtStart = captureComposerModelCacheOwner();
      const result = await agentsApi.adapterModels(companyId, agent!.adapterType, {
        environmentId: agent!.defaultEnvironmentId ?? null, provider, poolId, acpxAgent, ...nativeCatalog,
      });
      if (modelCacheScope) writeCachedComposerModels(companyId, modelCacheScope, result, ownerAtStart);
      return result;
    },
    ...(nativeCatalog ? ACCOUNT_BOUND_MODEL_DISCOVERY_QUERY_OPTIONS : {}),
    ...(cachedModels ? { initialData: cachedModels, initialDataUpdatedAt: 0 } : {}),
    enabled: Boolean(agent && modelSupported && !modelOptionsOverride && (!nativeCatalog || requestNativeModels)),
  });
  useEffect(() => {
    if (requestModelsOnOpen) void refreshModels({ cancelRefetch: false });
  }, [requestModelsOnOpen, modelCacheScope, companyId, refreshModels]);
  // The server resolves instance-declared models first and otherwise returns the
  // adapter's curated catalog. Do not replace a declared Codex list locally.
  const models: readonly (AdapterModel & { detail?: string })[] = modelOptionsOverride
    ?? fetchedModels;
  const catalogPending = modelsPending && !modelOptionsOverride;
  const catalogLoading = (modelsPending || modelsFetching) && !modelOptionsOverride;
  const base = assigneeValue === currentAssigneeValue
    ? readComposerRunSettings(overrides, agent?.adapterType)
    : DEFAULT_COMPOSER_RUN_SETTINGS;
  const rememberedModel = remembered?.model ?? null;
  const selected = settings ?? { ...base, model: rememberedModel ?? base.model };
  const configuredModel = composerDefaultModel(agent);
  const model = selected.model ?? configuredModel;
  const modelName = models.find((item) => item.id === model)?.label ?? model ?? "";
  const catalogIds = models.map((item) => item.id);
  const effortValidatedForModel = remembered?.effort && remembered.effortModel === model;
  const knownEffortModels = effortValidatedForModel
    ? [...catalogIds, model]
    : catalogIds;
  const choices = composerEfforts(agent, model, knownEffortModels);
  const effort = selected.effort && choices.includes(selected.effort) ? selected.effort : null;
  const agentSettings = readComposerRunSettings({ adapterConfig: agent?.adapterConfig }, agent?.adapterType);
  const keepsAgentEffort = !poolId && (agent?.adapterType !== "paperclip_runner" || !selected.model || selected.model === agentSettings.model);
  const defaultEffort = keepsAgentEffort && agentSettings.effort && choices.includes(agentSettings.effort) ? agentSettings.effort : null;
  const shownEffort = effort ?? defaultEffort;
  const effortIndex = shownEffort ? choices.indexOf(shownEffort) + 1 : 0;
  const effortMin = defaultEffort ? 1 : 0;
  const effortFill = choices.length > effortMin ? (effortIndex - effortMin) / (choices.length - effortMin) * 100 : 100;
  const effortLabel = effort ? EFFORT_LABELS[effort] ?? effort
    : defaultEffort ? `${EFFORT_LABELS[defaultEffort] ?? defaultEffort} (agent default)` : "Default";
  const fastAvailable = composerFastAvailable(agent, model);
  const preferredEffort = hasTaskOverrides
    ? undefined
    : remembered
      ? remembered.effort
      : rememberEffort
        ? getLastComposerEffort(companyId)
        : undefined;
  const restoredEffort = preferredEffort && choices.includes(preferredEffort) ? preferredEffort : null;
  // A delayed result may fill in effort for the draft settings we supplied.
  // Replacing those settings with a user edit or recovered draft cancels it.
  const pendingEffort = useRef<{ scope: string; settings: ComposerRunSettings } | null>(null);
  useEffect(() => {
    if (!modelSupported || hasTaskOverrides || (!rememberEffort && !rememberTaskSettings)) return;
    if (settings) {
      const pending = pendingEffort.current;
      if (!restoredEffort || pending?.settings !== settings || pending.scope !== preferenceScope) return;
    } else if (base.effort || (!rememberedModel && !restoredEffort)) {
      return;
    }
    if (preferenceScope && remembered && restoredEffort) {
      confirmTaskEffortModel(preferenceScope, remembered, model);
    }
    const next = { model: selected.model, effort: restoredEffort, fast: selected.fast };
    pendingEffort.current = preferenceScope && catalogLoading && preferredEffort && !restoredEffort
      ? { scope: preferenceScope, settings: next }
      : null;
    onSettingsChange(next);
  }, [settings, modelSupported, hasTaskOverrides, base.effort, rememberedModel, restoredEffort, catalogLoading, preferredEffort, preferenceScope, remembered, model, selected.model, selected.fast, onSettingsChange]);
  const changed = Boolean(selected.model || selected.effort || selected.fast);
  const assigneeOptions = useMemo(() => {
    if (!open || view !== "agents") return [];
    const agentOptions: InlineEntityOption[] = [];
    const peopleOptions: InlineEntityOption[] = [];
    const available = new Set<string>();
    for (const item of options) {
      const { id } = item;
      if (!id) continue;
      available.add(id);
      if (id.startsWith("agent:")) agentOptions.push(item);
      else peopleOptions.push(item);
    }
    const recentIds = [...new Set(getCompanyRecentAssigneeSelectionIds(companyId))]
      .filter((id) => available.has(id));
    return orderItemsBySelectedAndRecent(
      [
        ...agentOptions,
        ...peopleOptions,
        ...(hideUnassignedOption ? [] : [{ ...NO_ASSIGNEE_OPTION, label: unassignedLabel }]),
      ],
      null,
      recentIds,
      RECENT_ASSIGNEE_LIMIT,
    );
  }, [open, view, options, companyId, hideUnassignedOption, unassignedLabel]);
  const assigneeQuery = assigneeSearch.trim().toLowerCase();
  const filteredAssignees = !assigneeQuery ? assigneeOptions : assigneeOptions.filter((item) => {
    const optionAgent = agents.get(item.id.startsWith("agent:") ? item.id.slice(6) : "");
    return `${item.label} ${item.searchText ?? ""} ${optionAgent?.role ?? ""} ${harnessLabel(optionAgent)}`
      .toLowerCase().includes(assigneeQuery);
  });
  const query = modelSearch.trim();
  const filteredModels = models.filter((item) =>
    `${item.label} ${item.id}`.toLowerCase().includes(query.toLowerCase()));
  const exactMatch = models.some((item) => item.id.toLowerCase() === query.toLowerCase());
  const needsProvider = agent && (["opencode_local", "pi_local", "kimi_local"].includes(agent.adapterType)
    || (agent.adapterType === "paperclip_runner" && provider === "opencode"));
  const manualValid = query.length > 0 && !/\s/.test(query)
    && (!needsProvider || /^[^/]+\/.+[^/]$/.test(query))
    && (provider !== "openrouter" || /^openrouter\/[^/]+\/.+[^/]$/.test(query));

  const previousAgentId = useRef(agentId);
  useEffect(() => {
    if (previousAgentId.current === agentId) return;
    previousAgentId.current = agentId;
    setView((current) => current === "agents" ? "agents" : "settings");
    setModelSearch("");
  }, [agentId]);

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    onOpenChangeProp?.(next);
    if (!next) { setView("settings"); setModelSearch(""); setAssigneeSearch(""); }
  };
  const chooseAssignee = (value: string) => {
    if (disabled) return;
    if (value) trackRecentAssigneeSelection(value, companyId);
    if (value !== assigneeValue) {
      onAssigneeChange(value);
      onSettingsChange(null);
    }
    onOpenChange(false);
  };
  const saveSelection = (next: ComposerRunSettings, effortModel: string, effortPreference = next.effort) => {
    if (disabled) return;
    if (preferenceScope) rememberTaskRunSettings(preferenceScope, next.model, effortPreference, effortModel);
    onSettingsChange(next);
  };
  const chooseModel = (value: string | null) => {
    if (disabled) return;
    const effortModel = value ?? configuredModel;
    const nextChoices = composerEfforts(agent, effortModel, knownEffortModels);
    const preferred = selected.effort ?? preferredEffort;
    const next = { model: value, effort: preferred && nextChoices.includes(preferred) ? preferred : null, fast: false };
    if (preferenceScope && catalogLoading && preferred && !nextChoices.length) {
      const validatedEffortModel = choices.includes(preferred) ? model : remembered?.effortModel ?? "";
      pendingEffort.current = { scope: preferenceScope, settings: next };
      saveSelection(next, validatedEffortModel, preferred);
    } else {
      saveSelection(next, effortModel);
    }
    setView("settings");
    setModelSearch("");
  };
  const reset = () => {
    if (disabled) return;
    if (rememberEffort) rememberComposerEffort(companyId, null);
    saveSelection(DEFAULT_COMPOSER_RUN_SETTINGS, configuredModel);
  };
  const closeButton = mobile ? <DialogClose asChild><button type="button" aria-label="Close picker" className="grid size-8 place-items-center rounded-md text-muted-foreground hover:bg-accent"><X className="size-4" /></button></DialogClose> : null;
  const Trigger = mobile ? DialogTrigger : PopoverTrigger;
  const modelTrigger = <button ref={allowAssigneeChange ? undefined : triggerRef} type="button" disabled={disabled} aria-label="Select model and effort" aria-haspopup="dialog" aria-expanded={open && view !== "agents"} onClick={() => { setView("models"); if (allowAssigneeChange) onOpenChange(true); }}
    className="flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-full px-2.5 text-muted-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50">
    <span data-testid="task-chat-composer-model-label" className="min-w-0 truncate text-foreground/70">{open ? "Select model" : modelName || "Default"}</span>
    {!open && effort ? <span className="hidden shrink-0 sm:inline">{effortLabel}</span> : null}
    <ChevronDown className="size-3 shrink-0" aria-hidden />
  </button>;
  const AssigneeHeader = allowAssigneeChange ? "button" : "div";
  const assigneeDisplayLabel = assigneeValue
    ? options.find((item) => item.id === assigneeValue)?.label ?? agent?.name ?? "Unassigned"
    : unassignedLabel;
  const compactAvatarContent = renderAssigneeIdentity?.(assigneeValue, agent?.name ?? "Unassigned", "trigger") ?? (
    <UserRound className="size-4 text-muted-foreground" aria-hidden />
  );
  const compactAvatarTrigger = (allowAssigneeChange || modelSupported) ? (
    <Trigger asChild>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label={allowAssigneeChange ? `Select assignee (${assigneeDisplayLabel})` : `Select model and effort (${assigneeDisplayLabel})`}
        title={assigneeDisplayLabel}
        data-testid={allowAssigneeChange ? "task-chat-composer-assignee" : "task-chat-composer-model"}
        onClick={() => {
          if (allowAssigneeChange) {
            setView("agents");
            setHighlightedAssignee(0);
          } else {
            setView("models");
          }
        }}
        className="flex size-8 shrink-0 items-center justify-center rounded-full hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
      >
        {compactAvatarContent}
      </button>
    </Trigger>
  ) : assigneeValue ? (
    <span
      data-testid="task-chat-composer-assignee"
      title={assigneeDisplayLabel}
      className="flex size-8 shrink-0 items-center justify-center rounded-full"
    >
      {compactAvatarContent}
    </span>
  ) : null;
  const triggers = compactAvatarOnly ? (
    <div data-testid="task-chat-composer-selection" className="flex shrink-0 items-center">
      {compactAvatarTrigger}
    </div>
  ) : <div data-testid="task-chat-composer-selection" className="flex min-w-0 max-w-full items-center rounded-full bg-muted text-xs font-medium">
    {allowAssigneeChange ? <Trigger asChild><button ref={triggerRef} type="button" disabled={disabled} aria-label="Select assignee" data-testid="task-chat-composer-assignee"
      onClick={() => { setView("agents"); setHighlightedAssignee(0); }}
      className="flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-full px-2.5 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50">
      {renderAssigneeIdentity?.(assigneeValue, agent?.name ?? "Unassigned", "trigger")}
      <span data-testid="task-chat-composer-assignee-label" className="min-w-0 truncate">{assigneeDisplayLabel}</span>
      {!modelSupported ? <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden /> : null}
    </button></Trigger> : null}
    {modelSupported ? <>
      {allowAssigneeChange ? <><span className="text-muted-foreground" aria-hidden>·</span>{modelTrigger}</> : <Trigger asChild>{modelTrigger}</Trigger>}
    </> : null}
  </div>;

  const body = view === "settings" ? <div className="min-h-0 overflow-y-auto overscroll-contain touch-pan-y p-3" data-testid="composer-run-settings-view">
    <div className="flex items-center gap-2">
      <AssigneeHeader type={allowAssigneeChange ? "button" : undefined} disabled={allowAssigneeChange ? disabled : undefined} aria-label={allowAssigneeChange ? "Choose assignee" : undefined} onClick={allowAssigneeChange ? () => setView("agents") : undefined}
        className={cn("flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 py-1 text-left", allowAssigneeChange && "hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50")}>
        {renderAssigneeIdentity?.(assigneeValue, agent?.name ?? "Unassigned", "option") ?? <span className="grid size-6 shrink-0 place-items-center rounded-md bg-secondary text-xs font-semibold text-secondary-foreground">{agent?.name.slice(0, 1) ?? "?"}</span>}
        <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{agent?.name ?? options.find((item) => item.id === assigneeValue)?.label ?? "Unassigned"}</span><span className="block truncate text-xs text-muted-foreground">{harnessLabel(agent)}</span></span>
        {allowAssigneeChange ? <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden /> : null}
      </AssigneeHeader>
      {!choices.length && modelSupported ? <button type="button" aria-label="Reset to agent default" title="Reset to agent default" disabled={disabled || !changed} onClick={reset} className="grid size-8 place-items-center rounded-md text-muted-foreground hover:bg-accent disabled:opacity-40"><RotateCcw className="size-4" /></button> : null}
      {closeButton}
    </div>
    {modelSupported ? <>
      <button type="button" disabled={disabled} aria-label="Choose exact model" onClick={() => setView("models")} className="mt-3 flex w-full items-center gap-2 rounded-md px-1 py-1 text-left hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50">
        <span className="min-w-0 flex-1"><span className="block text-xs text-muted-foreground">Model</span><span className="block truncate text-sm font-medium">{modelName || "Default"}</span></span><ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      </button>
      {choices.length ? <div className="mt-3">
        <div className="flex items-center gap-2">
          {fastAvailable ? <button type="button" disabled={disabled} aria-label="Fast mode" aria-pressed={selected.fast} title="Fast mode" onClick={() => { if (!disabled) onSettingsChange({ ...selected, fast: !selected.fast }); }} className={cn("grid size-8 shrink-0 place-items-center rounded-md hover:bg-accent disabled:opacity-40", selected.fast ? "composer-run-settings-accent bg-accent" : "text-muted-foreground")}><Zap className="size-4" /></button> : <span className="size-8 shrink-0" aria-hidden />}
          <label htmlFor="composer-run-effort" data-testid="selected-effort" className="composer-run-settings-accent min-w-0 flex-1 text-center text-sm font-medium">{effortLabel}</label>
          <button type="button" aria-label="Reset to agent default" title="Reset to agent default" disabled={disabled || !changed} onClick={reset} className="grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent disabled:opacity-40"><RotateCcw className="size-4" /></button>
        </div>
        <input id="composer-run-effort" type="range" min={effortMin} max={choices.length} step={1} value={effortIndex} disabled={disabled} aria-label={agent?.adapterType === "pi_local" ? "Thinking" : "Effort"} aria-valuetext={effortLabel}
          onChange={(event) => {
            if (disabled) return;
            const nextEffort = Number(event.target.value) === 0 ? null : choices[Number(event.target.value) - 1]!;
            if (rememberEffort) rememberComposerEffort(companyId, nextEffort);
            saveSelection({ ...selected, effort: nextEffort }, model);
          }}
          className="composer-run-effort-range mt-3 w-full disabled:opacity-50" style={{ "--fill": `${effortFill}%` } as CSSProperties} />
      </div> : null}
    </> : agent ? <div className="mt-3 rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground" data-testid="model-unavailable">{unavailableModelReason(agent)}</div> : null}
  </div> : view === "agents" ? <div className="composer-run-settings-list-view p-2">
    <div className="flex items-center gap-2 px-1 py-1.5"><span className="min-w-0 flex-1 text-xs font-semibold">Choose assignee</span>{closeButton}</div>
    <div className="relative mt-2"><Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" aria-hidden /><input autoFocus type="search" aria-label="Search assignees" placeholder="Search assignees…" value={assigneeSearch} onChange={(event) => { setAssigneeSearch(event.target.value); setHighlightedAssignee(0); }} onKeyDown={(event) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setHighlightedAssignee((current) => filteredAssignees.length ? (current + (event.key === "ArrowDown" ? 1 : -1) + filteredAssignees.length) % filteredAssignees.length : 0); }
      if (event.key === "Enter" && filteredAssignees.length) { event.preventDefault(); chooseAssignee(filteredAssignees[Math.min(highlightedAssignee, filteredAssignees.length - 1)]!.id); }
    }} className={`h-9 w-full rounded-md border ${uiStyle("border-border bg-background pl-8 pr-2 text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring", "field-outline bg-background pl-8 pr-2 text-sm")}`} /></div>
    <div className="mt-2 min-h-0 max-h-60 overflow-y-auto overscroll-contain touch-pan-y" role="listbox" aria-label="Assignees">{filteredAssignees.map((item, index) => {
      const optionAgent = agents.get(item.id.startsWith("agent:") ? item.id.slice(6) : "");
      return <button key={item.id} type="button" role="option" disabled={disabled} aria-selected={item.id === assigneeValue} onMouseEnter={() => setHighlightedAssignee(index)} onClick={() => chooseAssignee(item.id)} className={cn("flex w-full items-center gap-2 rounded-md px-2 py-2 text-left focus-visible:outline-none disabled:opacity-50", highlightedAssignee === index ? "bg-accent" : "hover:bg-accent")}>{renderAssigneeIdentity?.(item.id, item.label, "option")}<span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{item.label}</span>{optionAgent ? <span className="block truncate text-xs text-muted-foreground">{optionAgent.role}</span> : null}</span>{optionAgent ? <span className="truncate text-xs text-muted-foreground">{harnessLabel(optionAgent)}</span> : null}{item.id === assigneeValue ? <Check className="composer-run-settings-accent size-4" /> : null}</button>;
    })}{!filteredAssignees.length ? <p className="px-2 py-2 text-xs text-muted-foreground">No matches.</p> : null}</div>
  </div> : <div className="composer-run-settings-list-view p-2">
    <div className="flex items-center gap-2 px-1 py-1.5"><button type="button" aria-label="Back to selection" onClick={() => setView("settings")} className="grid size-7 place-items-center rounded-md hover:bg-accent"><ArrowLeft className="size-4" /></button><span className="min-w-0 flex-1"><span className="block text-xs font-semibold">Choose model</span><span className="block truncate text-xs text-muted-foreground">{harnessLabel(agent)}</span></span>{closeButton}</div>
    <div className="relative mt-2"><Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" aria-hidden /><input autoFocus type="search" aria-label="Search or paste a model ID" placeholder="Search or paste a model ID" value={modelSearch} onChange={(event) => setModelSearch(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && manualValid && !exactMatch) chooseModel(query); }} className={`h-9 w-full rounded-md border ${uiStyle("border-border bg-background pl-8 pr-2 text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring", "field-outline bg-background pl-8 pr-2 text-sm")}`} /></div>
    <div className="mt-2 min-h-0 max-h-60 overflow-y-auto overscroll-contain touch-pan-y" role="listbox" aria-label="Models">
      {!query ? <button type="button" role="option" disabled={disabled} aria-selected={selected.model === null} onClick={() => chooseModel(null)} className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left hover:bg-accent disabled:opacity-50"><span className="min-w-0 flex-1"><span className="block text-sm font-medium">Use agent default</span><span className="block truncate text-xs text-muted-foreground">{models.find((item) => item.id === configuredModel)?.label || configuredModel || "Default"}</span></span>{selected.model === null ? <Check className="composer-run-settings-accent size-4" /> : null}</button> : null}
      {filteredModels.map((item) => <button type="button" role="option" disabled={disabled} aria-selected={selected.model === item.id} key={item.id} onClick={() => chooseModel(item.id)} className="flex w-full items-center gap-3 rounded-md px-2.5 py-2 text-left text-sm transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none disabled:opacity-50"><span className="min-w-0 flex-1"><span className="block truncate font-medium">{item.label}</span><span className="block truncate font-mono text-xs text-muted-foreground">{item.id}</span></span>{item.detail || item.id === configuredModel ? <span className="shrink-0 text-xs text-muted-foreground">{item.detail ?? "Agent default"}</span> : null}{selected.model === item.id ? <Check className="composer-run-settings-accent size-4 shrink-0" /> : null}</button>)}
      {catalogPending ? <p className="px-2.5 py-2 text-xs text-muted-foreground">Loading models…</p> : null}
      {!catalogPending && !filteredModels.length && query ? <p className="px-2.5 py-2 text-xs text-muted-foreground">No catalog match.</p> : null}
    </div>
    {query && !exactMatch ? <div className="mt-2 border-t border-border pt-2"><button type="button" disabled={disabled || !manualValid} onClick={() => chooseModel(query)} className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm hover:bg-accent disabled:opacity-40"><Plus className="size-4 shrink-0" aria-hidden /><span className="min-w-0 flex-1 truncate">Use exact ID <span className="font-mono font-semibold">{query}</span></span></button>{!manualValid ? <p className="px-2.5 text-xs text-destructive">{provider === "openrouter" ? "Use openrouter/provider/model with no spaces." : "Model IDs cannot contain spaces."}</p> : null}</div> : null}
    <p className="px-2.5 pb-1 pt-2 text-xs text-muted-foreground">{provider === "openrouter" ? "Custom IDs: openrouter/provider/model. Provider access is checked when the run starts." : "Custom model IDs can be pasted here. Provider access is checked when the run starts."}</p>
  </div>;

  // The desktop portal needs its own scroll lock inside the new-task dialog.
  return mobile ? <Dialog open={open} onOpenChange={onOpenChange}>{triggers}<DialogContent aria-describedby={undefined} showCloseButton={false} style={mobileViewportStyle} className="composer-mobile-dialog gap-0 overflow-hidden p-0" data-testid="composer-mobile-dialog"><DialogTitle className="sr-only">{view === "agents" ? "Select assignee" : modelSupported ? "Select model and effort" : "Agent run settings"}</DialogTitle><AnimatedBody>{body}</AnimatedBody></DialogContent></Dialog>
    : <Popover modal open={open} onOpenChange={onOpenChange}><PopoverAnchor asChild>{triggers}</PopoverAnchor><PopoverContent side={popoverSide} align={popoverAlign} sideOffset={8} className="w-80 max-w-full p-0 shadow-sm" data-testid="composer-model-popover"><AnimatedBody>{body}</AnimatedBody></PopoverContent></Popover>;
}
