import { uiStyle } from "@/lib/ui-refresh";
import { selectOnboardingModel } from "../lib/onboarding-model-selection";
import { claimOnboardingOffer } from "../lib/onboarding-auto-open";
import {
  canContinueWithoutAgent,
  continueWithoutAgentPath,
  heldSetupAgentIdFor,
  heldSetupDraft,
} from "../lib/onboarding-continue-without-agent";
import { useQueryView } from "@/components/QueryView";
import type { AgentRunner, AgentRunnerChoice, AiConnectionBinding } from "@paperclipai/shared";
import { needsClaudeSetupQualification, qualifyClaudeSetup } from "../lib/qualify-claude-setup";
import { blocksAgentCreate, resolveOnboardingRunner, resolveOnboardingUpdateRunner, runOnboardingConnectionTest } from "../lib/onboarding-connection-test";
import { agentComputerAwaitsHire, agentComputerHostsLogin, useAgentComputerLogin } from "../lib/agent-computer-login";
import { agentHarnessType, ANTIGRAVITY_GENERATED_MODEL_CATALOG, parseManagedAiHarnessChoiceId } from "@paperclipai/shared";
import { adapterAvailabilityQueryOptions } from "../adapters/adapters-query";
import { adaptersApi, type AdapterInfo } from "../api/adapters";
import { useAgentPrewarm } from "../hooks/useAgentPrewarm";
import { healthApi } from "@/api/health";
import { authApi } from "@/api/auth";
import { cloudInferenceApi } from "@/api/cloud-inference";
import {
  FREE_INFERENCE_ONBOARDING_VARIANT,
  getCloudTrialOnboardingVariant,
  shouldSkipEarlyOnboardingSetupDraft,
  type CloudTrialInferenceStatusCompat,
} from "@/lib/cloud-trial-gate";
import { aiConnectionsQueryOptions } from "@/lib/ai-connections-query";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { aiProviderForAdapter } from "./ai-connections/AiConnectionField";
import {
  buildManagedAiHarnessAdapterConfig,
  findOnboardingAutoAssignManagedHarness,
  isManagedPluginConnection,
  managedAiHarnessBinding,
  type ManagedAiHarnessOption,
} from "./ai-connections/managed-harness";
import { useConnectionModelsState } from "./ai-connections/useConnectionModels";
import {
  useManagedAiHarnessChoices,
  useOnboardingAutoAssignManagedHarness,
} from "./new-agent/ManagedAiHarnessTiles";
import { OnboardingCloudProviderSetup, OnboardingGatewaySetup } from "./onboarding/OnboardingGatewaySetup";
import { OnboardingManagedHarnessStep } from "./onboarding/OnboardingManagedHarnessStep";
import { AppLogo } from "@/pages/apps/AppLogo";
import { randomAgentAppearance, resolveAgentAppearance, agentAppearanceSchema } from "@paperclipai/shared";
import { OnboardingCharacter } from "./onboarding/OnboardingCharacter";
import { useCallback, useEffect, useState, useMemo, useRef } from "react";
import type { CSSProperties } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AnimatePresence, MotionConfig, motion } from "motion/react";
import type {
  AdapterEnvironmentTestResult,
  Agent,
  AgentRole,
  ClaudeOAuthTokenStatusResponse,
  Environment,
  InstanceSettings,
} from "@paperclipai/shared";
import { AGENT_ROLE_LABELS, preferredLoginEnvironmentId, environmentLoginRequiresAgent, environmentSupportsLoginPty, resolveCloudTrialModel } from "@paperclipai/shared";
import { ModelDropdown } from "./AgentConfigForm";
import { CONNECT_SOURCE_NAMES } from "./AdapterLoginChrome";
import { matchesAdapterLoginTarget } from "./useAdapterLoginCancellation";
import {
  beatDelay,
  capsuleHeroMotion,
  capsuleRoomEnter,
  capsuleRoomExit,
  heroRoomArrival,
  heroRoomMotion,
  ledeMotion,
  stepContentMotion,
  titleSwapMotion,
} from "./onboarding/onboarding-motion";
import {
  ProviderAuthStep,
  type ProviderAuthAdapterType,
  type ProviderAuthPhase,
  type ProviderConnection,
} from "./provider-auth/ProviderAuthStep";
import { Label } from "./ui/label";
import { Input } from "./ui/input";
import { useLocation, useNavigate, useParams } from "@/lib/router";
import { useDialog } from "../context/DialogContext";
import { useCompany } from "../context/CompanyContext";
import { ApiError } from "../api/client";
import { companiesApi } from "../api/companies";
import { useCompanyListQuery } from "../api/companies-query";
import { agentsApi } from "../api/agents";
import { approvalsApi } from "../api/approvals";
import { agentChatsApi } from "../api/agentChats";
import { environmentsApi } from "../api/environments";
import { companyEnvironmentsQuery } from "../lib/company-environments-query";
import { instanceSettingsApi } from "../api/instanceSettings";
import {
  resolveAdapterTestEnvironmentId,
  resolveLocalDefaultEnvironmentId,
  resolveManagedSandboxEnvironmentId,
} from "../lib/adapter-test-environment";
import { queryKeys } from "../lib/queryKeys";
import { createUuid } from "../lib/uuid";
import { Dialog, DialogPortal } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { cn } from "../lib/utils";
import { getUIAdapter, listUIAdapters } from "../adapters";
import { useDisabledAdaptersSync, useAdapterRegistryLoaded } from "../adapters/use-disabled-adapters";
import { useAdapterCapabilities } from "../adapters/use-adapter-capabilities";
import { getAdapterDisplay } from "../adapters/adapter-display-registry";
import { buildFixedClaudeOAuthBinding, CLAUDE_OAUTH_TOKEN_ENV_KEY } from "./environment-variables-editor/model";
import { defaultCreateValues } from "./agent-config-defaults";
import { onboardingDraftStorage, restoreOnboardingState } from "../lib/onboarding-state";
import { buildNewAgentRuntimeConfig, buildOnboardingAgentRuntimeConfig } from "../lib/new-agent-runtime-config";
import { DEFAULT_CODEX_LOCAL_BYPASS_APPROVALS_AND_SANDBOX } from "@paperclipai/adapter-codex-local";
import {
  canGoBackFromOnboardingStep,
  canJumpToOnboardingStep,
  companyPrefixFromOnboardingPath,
  resolveRouteOnboardingOptions,
} from "../lib/onboarding-route";
import { useDeploymentHealth } from "../hooks/useDeploymentHealth";
import { useHarnessPolicy } from "../hooks/useHarnessPolicy";
import {
  AGENT_ARC_STEP_LABELS,
  AGENT_ARC_WIZARD_STEPS,
  ONBOARDING_STEP_LABELS,
  ONBOARDING_WIZARD_STEPS,
  Stepper,
  agentArcStepFor,
  onboardingStepPositionFor,
} from "./onboarding/Stepper";
import { AgentPreview } from "./onboarding/AgentPreview";
import { ModelSourceTiles, type CredentialMode } from "./onboarding/ModelSourceTiles";
import {
  getAntigravityAvailability,
  resolveCoreModelSources,
  toCoreModelSourceTile,
} from "./onboarding/core-model-sources";
import { useMobileOnboardingViewport } from "./onboarding/useMobileOnboardingViewport";
import { OnboardingStepBannerSlot } from "./onboarding/OnboardingStepBannerSlot";
import { FooterNav } from "./onboarding/FooterNav";
import { OnboardingHeading } from "./onboarding/OnboardingPrimitives";
import { DEFAULT_AGENT_ROLE } from "../lib/onboarding-agent-role";
import { Badge } from "@/components/ui/badge";
import {
  captureOnboardingAdvancedToggled,
  captureOnboardingApiKeySubmitted,
  captureOnboardingCredentialModeSwitched,
  captureOnboardingLaunchClicked,
  captureOnboardingModelSourceSelected,
  captureOnboardingOAuthProgress,
  captureOnboardingStepCompleted,
  captureOnboardingStepFailed,
  captureOnboardingStepNavigated,
  captureOnboardingStepSubmitted,
  captureOnboardingTrialCtaClicked,
  onboardingAnalyticsStepFor,
  useOnboardingAnalytics,
  type OnboardingAnalyticsOutcome,
} from "@/lib/analytics/onboarding-analytics";
import { useFeatureFlag } from "@/lib/analytics/use-feature-flag";
import { ArrowRight, Check, Loader2, Sparkles } from "lucide-react";

/** PostHog Experiment flag key for the onboarding step 2 ("Connect a model") heading copy test. */
export const ONBOARDING_CONNECT_MODEL_HEADING_FLAG = "onboarding-connect-model-heading";

export function connectModelHeadingForVariant(variant: string): string {
  return variant === "test" ? "Give your Agent a Brain" : "Connect a model";
}

// Keep exact step numbers (1, 3, 4, 5) to preserve telemetry WIZARD_STEPS and saved localStorage drafts.
type Step = 1 | 3 | 4 | 5;
type AdapterType = string;

const ONBOARDING_ADAPTER_TYPES = new Set<ProviderAuthAdapterType>([
  "claude_local",
  "codex_local",
  "grok_local",
  "antigravity_runtime",
]);

function isOnboardingAdapterType(value: string): value is ProviderAuthAdapterType {
  return ONBOARDING_ADAPTER_TYPES.has(value as ProviderAuthAdapterType);
}

function restoreOnboardingAdapterType(
  savedAdapterType: unknown,
  provider?: unknown,
  savedCopilot?: unknown,
  acpxAgent?: unknown,
): AdapterType {
  if (savedAdapterType === "paperclip_runner" && (provider === "antigravity" || (provider === "acpx" && acpxAgent === "antigravity"))) {
    return "antigravity_runtime";
  }
  if (savedAdapterType === "paperclip_runner" && savedCopilot !== true && (provider === undefined || provider === "codex")) return "codex_local";
  return typeof savedAdapterType === "string" && isOnboardingAdapterType(savedAdapterType)
    ? savedAdapterType
    : "claude_local";
}

/** True when `value` is a plain object, so callers can spread it as env config. */
function isEnvRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ANTHROPIC_API_KEY_ENV_KEY = "ANTHROPIC_API_KEY";

/**
 * True when the adapter configuration carries a non-empty ANTHROPIC_API_KEY.
 * The server rejects that key together with the fixed Claude login binding
 * (see `assertClaudeOAuthBindingInvariant` in `server/src/services/secrets.ts`).
 * This checks the built configuration first, so onboarding never sends a
 * hire the server would reject.
 */
function adapterConfigHasAnthropicApiKey(config: Record<string, unknown>): boolean {
  if (!isEnvRecord(config.env)) return false;
  const binding = config.env[ANTHROPIC_API_KEY_ENV_KEY];
  if (typeof binding === "string") return binding.trim().length > 0;
  if (!isEnvRecord(binding)) return false;
  if (binding.type === "plain") {
    return typeof binding.value === "string" && binding.value.trim().length > 0;
  }
  return binding.type === "secret_ref" || binding.type === "user_secret_ref";
}

/**
 * The environment variable each source reads its key from.
 *
 * Named rather than described in the field above it, because the customer knows
 * which key they are holding and does not know where this step will put it. The
 * mapping already existed in this file as prose inside the environment-check
 * hint; this is the same knowledge, in a form the key field can use.
 */
const API_KEY_ENV_KEYS: Record<string, string> = {
  claude_local: ANTHROPIC_API_KEY_ENV_KEY,
  codex_local: "OPENAI_API_KEY",
  grok_local: "XAI_API_KEY",
  antigravity_runtime: "GEMINI_API_KEY",
};

function apiKeyEnvKeyFor(adapterType: string): string {
  return API_KEY_ENV_KEYS[adapterType] ?? "API_KEY";
}

export { ONBOARDING_STORAGE_KEY } from "../lib/onboarding-state";

const INCOMPLETE_ONBOARDING_STATE_MESSAGE =
  "Onboarding state is incomplete. Please restart onboarding and try again.";

/**
 * Thin gate in front of {@link OnboardingWizardInner}. The inner component's
 * ~20 `useState(saved?.x ?? default)` initializers only read `saved` on their
 * very first render, so it must never mount before the restored draft is
 * final, otherwise every field locks to its default and the draft is lost
 * for good. restoreOnboardingState requires the SETTLED companies list (see
 * its JSDoc), so when a saved blob exists we wait for `companiesLoading` to
 * clear before computing `saved` and mounting the inner component at all.
 */
export function OnboardingWizard() {
  // Deliberately does not call `useCompany()`. The list it exposes is the
  // shared cache, which is what this gate must not trust - see below.

  // Parsed once (not re-parsed by the cleanup effect below) so the restored
  // value and the "should we wipe the blob" decision always agree.
  const rawBlob = useMemo(() => {
    const raw = onboardingDraftStorage.read();
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return null; // malformed: treated as stale below
    }
  }, []);
  // The ownership gate is closed after the initial validation succeeds, or
  // when no validation is needed. A later company-list invalidation is
  // ordinary background work. If it unmounted the inner wizard then, all of
  // its live useState values would be reconstructed from `rawBlob` above —
  // the value from page load, not the draft the customer just typed — and a
  // successful organization submission would appear to do nothing.
  //
  // A failed validation must remain retryable. A later successful fetch needs
  // to remount the wizard with the now-authorized draft, rather than keeping
  // the defaults it showed while ownership was unknown.
  const [initialDraftValidationComplete, setInitialDraftValidationComplete] = useState(
    rawBlob === undefined || rawBlob === null,
  );

  // Whether this account owns the company the draft names is an authorization
  // question, and the answer has to be about the account asking now.
  //
  // The shared company cache could not answer it at all: one entry for every
  // account, served for thirty seconds after a switch with no loading state and
  // no error, so a check that trusted "not loading, no error" handed one
  // account's draft to the next. The entry is keyed by account now, and that
  // trap is gone with it.
  //
  // What survives is smaller and still worth a request. A cached list is the
  // right account's but can be thirty seconds old, so a company created moments
  // ago in another tab is missing from it — and missing reads as "you do not own
  // this", which deletes the draft rather than withholding it. So this still
  // asks for a list fetched for this mount.
  const companiesQuery = useCompanyListQuery({
    staleTime: 0,
    // Only a *parseable* saved draft poses the question. Without one there is
    // nothing to authorize, and this must not add a request to every wizard
    // mount - nor make the cleanup of unreadable junk wait on an endpoint that
    // has no bearing on whether it is junk.
    enabled: rawBlob !== undefined && rawBlob !== null,
  });

  // Decidable only with a list that succeeded, actually arrived, and that the
  // server was willing to give us.
  //
  // Whose list it is stopped being a question here: the entry is keyed by
  // account, so the previous account's list is unreachable rather than merely
  // rejected. What the checks still answer is whether there is an answer at all,
  // and the reason that matters is the *destructive* branch below — an
  // undecidable draft is withheld and recoverable, but a draft judged
  // not-yours is deleted.
  //
  // `isSuccess`: React Query keeps the last good `data` through a failed
  // refetch, and a retained list is not evidence about now.
  //
  // `staleTime: 0` on the query, still: a cached list is the right account's but
  // can be thirty seconds old, and a company created moments ago in another tab
  // would be missing from it — which reads as "this draft belongs to a company
  // you do not own" and deletes it.
  //
  // `unauthorized`: the query folds 401 and 403 into
  // `{ companies: [], unauthorized: true }` rather than throwing, so an auth
  // blip arrives as a *successful* fetch of an empty list and would otherwise
  // read as "this account owns nothing" and delete the draft.
  const ownershipDecidable =
    companiesQuery.isSuccess &&
    companiesQuery.data !== undefined &&
    !companiesQuery.data.unauthorized;

  const { saved, staleStateDetected } = useMemo(() => {
    if (rawBlob === undefined) return { saved: null, staleStateDetected: false };
    // Unreadable, so junk regardless of who owns what. Judged before the
    // ownership check rather than after it, so clearing it does not wait on a
    // company request that cannot change the answer.
    if (rawBlob === null) return { saved: null, staleStateDetected: true };
    // Not decidable yet, or not decidable at all. Either way: restore nothing,
    // delete nothing. A draft withheld is recoverable on the next load; a
    // draft deleted, or one handed to the wrong account, is not.
    if (!ownershipDecidable) return { saved: null, staleStateDetected: false };
    const restored = restoreOnboardingState(rawBlob, companiesQuery.data!.companies);
    return { saved: restored, staleStateDetected: restored === null };
  }, [rawBlob, ownershipDecidable, companiesQuery.data]);

  // A discarded/malformed state should not sit in storage waiting to confuse
  // the next onboarding attempt (e.g. a different signed-in user).
  useEffect(() => {
    if (!staleStateDetected) return;
    onboardingDraftStorage.clear();
  }, [staleStateDetected]);

  // A saved blob exists and its *initial* verification fetch is still in
  // flight: wait, rather than mount the inner wizard with a premature and
  // unrecoverable guess at the draft. Its ~20 `useState(saved?.x ?? default)`
  // initializers only read `saved` once. After that first mount this is a
  // background refetch, which must not tear down the customer's live state.
  //
  // `isFetching`, not `isLoading`. `isLoading` is false whenever the cache
  // holds retained data, so a refetch over a warm cache would mount the wizard
  // while ownership was still undecidable - and with the wizard open, the
  // persist effect would overwrite the customer's own draft with defaults
  // before the answer arrived. `isFetching` covers the refetch too.
  //
  // While in flight, not on failure. The companies query sets `retry: false`,
  // so a failed fetch stays failed; and with no companies the dashboard offers
  // a "Get Started" button wired to onboarding, which a gate that returned null
  // here would make do nothing at all.
  //
  // Mounting does not cost the draft. The persist effect that would overwrite
  // it is itself gated on `effectiveOnboardingOpen`, so a mounted-but-closed
  // wizard writes nothing. If the wizard is open the customer is onboarding
  // right now, which supersedes the draft anyway.
  const waitForInitialDraftValidation =
    !initialDraftValidationComplete && rawBlob !== undefined && companiesQuery.isFetching;

  useEffect(() => {
    if (
      !initialDraftValidationComplete &&
      ownershipDecidable &&
      !companiesQuery.isFetching
    ) {
      setInitialDraftValidationComplete(true);
    }
  }, [initialDraftValidationComplete, ownershipDecidable, companiesQuery.isFetching]);

  if (waitForInitialDraftValidation) {
    return null;
  }

  return <OnboardingWizardInner saved={saved} />;
}

function OnboardingWizardInner({
  saved,
}: {
  saved: Record<string, unknown> | null;
}) {
  const {
    onboardingOpen,
    onboardingOptions,
    closeOnboarding,
    onboardingRouteDismissed: routeDismissed,
    setOnboardingRouteDismissed: setRouteDismissed,
  } = useDialog();
  const { companies, setSelectedCompanyId, loading: companiesLoading } = useCompany();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const { companyPrefix: matchedCompanyPrefix } = useParams<{ companyPrefix?: string }>();
  // This component renders beside `<Routes>`, not inside it (`App.tsx`), so it
  // has no route match and `useParams()` gives nothing. Read the prefix from
  // the pathname, which `useLocation()` supplies without a match. The param is
  // kept first so a future move inside the route tree needs no change here.
  const companyPrefix =
    matchedCompanyPrefix ?? companyPrefixFromOnboardingPath(location.pathname);
  // Hosts that manage company creation externally forbid POST /companies here,
  // so the route below never resolves into the create wizard there.
  const deploymentHealth = useDeploymentHealth();
  const companyCreationLocalDisabled =
    (deploymentHealth?.features?.companyCreation?.mode ?? "local") !== "local";
  const managedRuntime = deploymentHealth?.features?.managedRuntime === true;
  const trialInferenceAvailable = deploymentHealth?.features?.trialInferenceAvailable === true;
  const mobileOnboardingViewport = useMobileOnboardingViewport();

  // Support opening the wizard from a route (e.g. /onboarding or an existing
  // company's "add agent" entry point) in addition to the dialog context.
  const routeOnboardingOptions =
    companyPrefix && companiesLoading
      ? null
      : resolveRouteOnboardingOptions({
          pathname: location.pathname,
          companyPrefix,
          companies,
          cloudManaged: companyCreationLocalDisabled,
        });
  const effectiveOnboardingOpen =
    onboardingOpen || (routeOnboardingOptions !== null && !routeDismissed);
  const effectiveOnboardingOptions = onboardingOpen
    ? onboardingOptions
    : routeOnboardingOptions ?? {};

  // Sync disabled adapter types only when the wizard is visible. The wizard is
  // mounted globally, including on /auth, where protected adapter routes are
  // expected to reject signed-out browsers.
  const disabledTypes = useDisabledAdaptersSync({ enabled: effectiveOnboardingOpen });
  const adapterRegistryLoaded = useAdapterRegistryLoaded({ enabled: effectiveOnboardingOpen });
  const harnessPolicy = useHarnessPolicy();
  const { data: allAdapters } = useQuery({
    queryKey: queryKeys.adapters.all,
    queryFn: () => adaptersApi.list(),
    enabled: effectiveOnboardingOpen,
    staleTime: 5 * 60 * 1000,
  });

  // A fresh run opens on step 1 — "Name your organization". The Build / Grow
  // front door and its own step 0 are gone: there is one path now, so the
  // wizard drops the customer straight onto the first real question.
  const initialStep = effectiveOnboardingOptions.initialStep ?? 1;
  const existingCompanyId = effectiveOnboardingOptions.companyId;

  const [step, setStep] = useState<Step>((saved?.step as Step) ?? initialStep);
  const connectModelHeadingVariant = useFeatureFlag(
    ONBOARDING_CONNECT_MODEL_HEADING_FLAG,
    "control",
    { trackExposure: effectiveOnboardingOpen && step === 4 },
  );
  const connectModelHeading = connectModelHeadingForVariant(connectModelHeadingVariant);
  const onboardingStepLabels = useMemo(
    () => [
      ONBOARDING_STEP_LABELS[0],
      ONBOARDING_STEP_LABELS[1],
      connectModelHeading,
      ONBOARDING_STEP_LABELS[3],
    ] as const,
    [connectModelHeading],
  );
  const agentArcStepLabels = useMemo(
    () => [
      AGENT_ARC_STEP_LABELS[0],
      connectModelHeading,
      AGENT_ARC_STEP_LABELS[2],
    ] as const,
    [connectModelHeading],
  );
  // The step this run *entered* on, which bounds how far back it can walk.
  // Captured once, when the wizard opens, for the same reason the step itself
  // is: it derives from queries, so a live read would move the floor under a
  // customer mid-flow — and here that would quietly re-open the "create a
  // company" step to a run that already holds one.
  const [entryStep, setEntryStep] = useState<number>((saved?.step as Step) ?? initialStep);
  /**
   * A page that opens straight onto the agent step — a cloud-managed
   * workspace arriving from Cloud's naming screen, or a reload — plays the
   * hand-off's second half on its first frames rather than mounting cold: the
   * first paint holds the naming step's layout (hero room and content closed),
   * the next frame opens them. `arrival` is fixed for the mount; `arrived`
   * flips once. See heroRoomArrival.
   */
  const arrival = entryStep === 3 && beatDelay(1) > 0;
  const [arrived, setArrived] = useState(!arrival);
  useEffect(() => {
    if (arrived) return;
    const frame = requestAnimationFrame(() => setArrived(true));
    return () => cancelAnimationFrame(frame);
  }, [arrived]);
  // The step before this render's, for choosing an entrance that matches
  // where the capsule came from; updated after paint, so during the render
  // in which the step just changed it still names the departed step.
  const lastStep = useRef(step);
  useEffect(() => { lastStep.current = step; }, [step]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modelOpen, setModelOpen] = useState(false);

  // Step 1
  const [companyName, setCompanyName] = useState((saved?.companyName as string) ?? "");

  // Step 3
  const [agentName, setAgentName] = useState((saved?.agentName as string) ?? "");
  const [agentAppearance, setAgentAppearance] = useState(() => agentAppearanceSchema.safeParse(saved?.agentAppearance).data ?? randomAgentAppearance());
  const [agentRole, setAgentRole] = useState<AgentRole>(
    (saved?.agentRole as AgentRole) || DEFAULT_AGENT_ROLE,
  );
  const savedCopilotDraft = saved?.adapterType === "paperclip_runner" && saved?.onboardingCopilot === true;
  const [adapterType, setAdapterType] = useState<AdapterType>(() =>
    restoreOnboardingAdapterType(saved?.adapterType, saved?.runnerProvider, saved?.onboardingCopilot),
  );
  const [runner, setRunner] = useState<AgentRunnerChoice>(() => savedCopilotDraft ? "auto" : saved?.runner === "legacy" || saved?.runner === "paperclip"
    ? saved.runner : saved?.adapterType === "paperclip_runner" && (saved?.runnerProvider === undefined || ["codex", "claude", "acpx"].includes(String(saved?.runnerProvider))) ? "paperclip" : "auto");
  const [openedClaudeSessionId, setOpenedClaudeSessionId] = useState<string | null>(() =>
    saved?.step === 4 && saved.adapterType === "claude_local" && saved.credentialMode === "subscription"
      && typeof saved.createdCompanyId === "string" && (!existingCompanyId || existingCompanyId === saved.createdCompanyId)
      && typeof saved.openedClaudeSessionId === "string" ? saved.openedClaudeSessionId : null);
  const [sourcePicked, setSourcePicked] = useState(Boolean(openedClaudeSessionId));
  const [selectedManagedHarnessKey, setSelectedManagedHarnessKey] = useState<string | null>(null);
  const [desktopNudgeDismissedFor, setDesktopNudgeDismissedFor] = useState<string | null>(null);
  const [pluginStepBannerActive, setPluginStepBannerActive] = useState(false);
  const modelSourceContainer = useRef<HTMLDivElement>(null);
  const [setupNameConflict, setSetupNameConflict] = useState<string | null>(null);
  const [gatewayConnection, setGatewayConnection] = useState<{
    companyId: string; adapterType: string; binding: AiConnectionBinding;
  }>();
  const savedNativeRunnerDraft = saved?.adapterType === "paperclip_runner" && !savedCopilotDraft;
  const [model, setModel] = useState(
    savedCopilotDraft || (savedNativeRunnerDraft && saved?.runnerProvider !== undefined && !["codex", "claude", "acpx"].includes(String(saved.runnerProvider))) ? "" : (saved?.model as string) ?? "",
  );
  const [adapterEnvResult, setAdapterEnvResult] =
    useState<AdapterEnvironmentTestResult | null>(null);
  const [adapterEnvError, setAdapterEnvError] = useState<string | null>(null);
  const [adapterEnvLoading, setAdapterEnvLoading] = useState(false);
  const [forceUnsetAnthropicApiKey, setForceUnsetAnthropicApiKey] =
    useState(false);
  const [unsetAnthropicLoading, setUnsetAnthropicLoading] = useState(false);
  const [credentialMode, setCredentialMode] = useState<CredentialMode>("subscription");
  const [connectPhase, setConnectPhase] = useState<ProviderAuthPhase>(openedClaudeSessionId ? "ready" : "idle");
  const connectedProviderRef = useRef<ProviderConnection | null>(null);
  const step4PrimarySubmitRef = useRef<(() => void) | null>(null);
  const lastStep4EnterAtRef = useRef(0);

  // Created entity IDs — pre-populate from existing company when skipping step 1
  const [createdCompanyId, setCreatedCompanyId] = useState<string | null>(
    existingCompanyId ?? (saved?.createdCompanyId as string) ?? null
  );
  const [connectAnalyticsOverride, setConnectAnalyticsOverride] = useState<{
    outcome: OnboardingAnalyticsOutcome;
    adapterType: string;
    provider: string;
  } | null>(null);
  const onboardingAnalytics = useOnboardingAnalytics({
    open: effectiveOnboardingOpen,
    step,
    connectOutcome: connectAnalyticsOverride?.outcome ?? (credentialMode === "api" ? "api_key" : "subscription"),
    companyId: createdCompanyId,
    provider: connectAnalyticsOverride?.provider ?? aiProviderForAdapter(adapterType),
    adapterType: connectAnalyticsOverride?.adapterType ?? adapterType,
    role: agentRole,
    connectPhase: sourcePicked ? connectPhase : "idle",
    hadError: Boolean(error),
    stepViewMeta: {
      savedKeysCount: 0,
      hasExistingSubscription: false,
    },
  });
  const [createdCompanyPrefix, setCreatedCompanyPrefix] = useState<
    string | null
  >((saved?.createdCompanyPrefix as string) ?? null);
  const [createdAgentId, setCreatedAgentId] = useState<string | null>((saved?.createdAgentId as string) ?? null);
  useAgentPrewarm({
    agentId: createdAgentId,
    companyId: createdCompanyId,
    source: "onboarding",
    enabled: effectiveOnboardingOpen && Boolean(createdAgentId),
  });
  const [setupAgentId, setSetupAgentIdState] = useState<string | null>((saved?.setupAgentId as string) ?? null);
  const setupAgentIdRef = useRef<string | null>(setupAgentId);
  setupAgentIdRef.current = setupAgentId;
  const setSetupAgentId = (
    next: string | null | ((current: string | null) => string | null),
  ) => {
    if (typeof next === "function") {
      setSetupAgentIdState((current) => {
        const resolved = next(current);
        setupAgentIdRef.current = resolved;
        return resolved;
      });
    } else {
      setupAgentIdRef.current = next;
      setSetupAgentIdState(next);
    }
  };
  const [setupPrepared, setSetupPrepared] = useState(false);
  const [setupError, setSetupError] = useState(false);
  const [setupAttempt, setSetupAttempt] = useState(0);
  const preparingSetup = useRef(new Set<string>());
  const earlySetupTried = useRef(new Set<string>());
  const [restoredSetup, setRestoredSetup] = useState<Agent | null>(null);
  const setupCreationRef = useRef<Promise<unknown>>(Promise.resolve());
  const setupSave = useRef<Promise<unknown>>(Promise.resolve());

  const routeCompanyIdRef = useRef<string | null>(null);
  const createdCompanyIdRef = useRef<string | null>(null);
  const creatingCompanyRef = useRef(false);
  const hiringAgentRef = useRef<number | null>(null);
  const connectAttemptRef = useRef(0);
  const adapterEnvResultAppliedStoredLoginRef = useRef(false);
  const managedProvider = aiProviderForAdapter(adapterType);
  function managedBindingForStep(override?: ProviderConnection | null): AiConnectionBinding | undefined {
    const activeConnection = override ?? connectedProviderRef.current;
    if (activeConnection?.aiConnection) return activeConnection.aiConnection;
    if (credentialMode === "api" && gatewayConnection?.companyId === createdCompanyId && gatewayConnection.adapterType === adapterType) {
      return gatewayConnection.binding;
    }
    const restoredBinding = restoredSetup?.companyId === createdCompanyId
      && agentHarnessType(restoredSetup.adapterType, restoredSetup.adapterConfig) === agentHarnessType(adapterType, {})
      ? restoredSetup.runtimeConfig?.aiConnection as AiConnectionBinding | undefined : undefined;
    if (restoredBinding?.method === (credentialMode === "api" ? "api_key" : "subscription")) return restoredBinding;
    return undefined;
  }
  const connectionModelState = useConnectionModelsState(
    effectiveOnboardingOpen && step === 4 && credentialMode === "api" && Boolean(gatewayConnection) ? createdCompanyId : null,
    gatewayConnection?.companyId === createdCompanyId && gatewayConnection.adapterType === adapterType ? gatewayConnection.binding : undefined,
    adapterType,
  );
  const connectionModels = connectionModelState.connectionModels;
  const hasGatewaySelection = credentialMode === "api" && gatewayConnection?.companyId === createdCompanyId && gatewayConnection.adapterType === adapterType;
  const connectionSelection = JSON.stringify([createdCompanyId, adapterType, runner, model, credentialMode, gatewayConnection, connectedProviderRef.current?.grantId ?? connectedProviderRef.current?.storedSessionId ?? null]);
  const connectedSelectionRef = useRef<{ agentId: string; selection: string } | null>(null);
  function rememberConnectedSelection(agentId: string) {
    connectedSelectionRef.current = { agentId, selection: connectionSelection };
  }
  if (createdAgentId && connectedSelectionRef.current?.agentId !== createdAgentId) {
    rememberConnectedSelection(createdAgentId);
  }
  const gatewayLookupFailed = hasGatewaySelection && !connectionModelState.refreshing
    && Boolean(connectionModelState.error || (!connectionModels && !connectionModelState.loading));
  const connectionModelReady = (!hasGatewaySelection && !connectionModels) || Boolean(connectionModels
    && (!hasGatewaySelection || (!connectionModelState.error && !connectionModelState.refreshing))
    && model.trim() && (connectionModels.models.length === 0 || connectionModels.models.some(entry => entry.id === model.trim())));
  createdCompanyIdRef.current = createdCompanyId;

  // The step the request wants, mirrored for the same reason. `initialStep` is
  // *derived* - from the company list - so its value changes whenever that
  // query does: a retry, a background refetch, a cache invalidation. An effect that
  // depended on it would re-run on every such change and call setStep, moving
  // a customer who is already mid-flow. Reading it through a ref breaks that
  // dependency, so the effect runs when the wizard *opens* or when the company
  // changes, and takes whatever the step is at that moment.
  const initialStepRef = useRef<Step | undefined>(undefined);
  initialStepRef.current =
    effectiveOnboardingOptions.initialStep === 2
      ? 3
      : effectiveOnboardingOptions.initialStep;
  const openingRequestRef = useRef<{ open: boolean; companyId: string | null; hasOpened: boolean } | null>(null);

  /**
   * Forget everything that describes one particular company.
   *
   * Called when the wizard stops holding a company - the route replaced it, or
   * withdrew it. Both are the same event, and clearing only part of it is what
   * lets the next company skip work it has not done: a kept goal id reads as
   * "this company's mission is already written", and the launch path would
   * link the next company's project to the previous company's goal.
   *
   * The name and the prefix are cleared here too and backfilled again from the
   * company list by the effects below, so they always describe the company in
   * hand rather than the one before it.
   */
  function clearCompanyScopedState() {
    if (openedClaudeSessionId) {
      setOpenedClaudeSessionId(null);
      setSourcePicked(false);
      setConnectPhase("idle");
    }
    setRestoredSetup(null);
    setSelectedManagedHarnessKey(null);
    dismissedLoginResumesRef.current.clear();
    setGatewayConnection(undefined);
    connectedProviderRef.current = null;
    setAgentAppearance(randomAgentAppearance());
    setCreatedCompanyPrefix(null);
    setCompanyName("");
    setCreatedAgentId(null);
    setSetupAgentId(null);
    setSetupPrepared(false);
    setSetupError(false);
  }

  // Sync step and company when onboarding opens with explicit options.
  // Only override saved state when explicit options provide values.
  //
  // The step belongs to the request that opened the wizard, not to the latest
  // value of the expression that produced it - see `initialStepRef` above for
  // why those differ. This effect is therefore keyed on the two things that
  // make a *new* request: the wizard opening, and the company changing.
  // Navigating from one company's onboarding path to another re-decides the
  // step; the same request re-deriving a fresher value does not.
  useEffect(() => {
    const routeCompanyId = effectiveOnboardingOptions.companyId ?? null;
    const previousRequest = openingRequestRef.current;
    openingRequestRef.current = { open: effectiveOnboardingOpen, companyId: routeCompanyId,
      hasOpened: previousRequest?.hasOpened === true || effectiveOnboardingOpen };
    if (!effectiveOnboardingOpen) return;
    if (previousRequest?.open && previousRequest.companyId === routeCompanyId) return;
    const initialRequest = previousRequest?.hasOpened !== true;
    const resumesRouteDraft = initialRequest && !onboardingOpen && saved !== null
      && typeof saved.step === "number" && saved.step >= 1 && saved.step <= 5
      && (routeCompanyId ? routeCompanyId === saved.createdCompanyId : !companyPrefix);
    if (initialStepRef.current && !resumesRouteDraft) {
      setStep(initialStepRef.current);
      setEntryStep(initialStepRef.current);
    }
    if (!previousRequest?.open) {
      const targetEntryStep = initialStepRef.current && !resumesRouteDraft ? initialStepRef.current : step;
      const openSource = resumesRouteDraft
        ? "resume_draft"
        : !onboardingOpen
          ? "route"
          : routeCompanyId
            ? "auto_open"
            : "manual";
      onboardingAnalytics.opened(targetEntryStep, step, {
        companyId: routeCompanyId ?? createdCompanyIdRef.current,
        source: openSource,
        isMobile: mobileOnboardingViewport,
        resumedDraft: resumesRouteDraft,
        hasExistingCompany: Boolean(routeCompanyId || createdCompanyIdRef.current),
      });
    }
    if (routeCompanyId) {
      // Claim ownership only when the route *introduces* a company. A route
      // that merely names the one already in hand - the wizard created it,
      // then the user navigated to that company's onboarding path - has not
      // supplied anything, so it must not take ownership of it. Otherwise
      // navigating on to `/onboarding` would clear work the wizard did.
      if (routeCompanyId !== createdCompanyIdRef.current
        || (initialRequest && typeof saved?.createdCompanyId === "string"
          && routeCompanyId !== saved.createdCompanyId)) {
        // Read before the persist effect below rewrites the draft for this open.
        const heldSetupAgentId = heldSetupAgentIdFor(routeCompanyId, onboardingDraftStorage.read());
        setCreatedCompanyId(routeCompanyId);
        clearCompanyScopedState();
        // A skip kept this company's held setup record; resume it rather than
        // creating a second agent. The naming step re-checks it on the server.
        if (heldSetupAgentId) setSetupAgentId(heldSetupAgentId);
      }
      // Ownership is recorded either way, including when the route merely
      // names the company already in hand. Only the clearing above is
      // conditional.
      //
      // This is a deliberate change to the rule the comment above described.
      // Not recording ownership there protected wizard-created work from a
      // later `/onboarding`, but it also meant that company was never
      // withdrawn: create a company on step 1, visit its own onboarding path,
      // then go to `/onboarding`, and the wizard shows "create a company"
      // while still holding the previous one. The next confirmation then
      // writes that customer's new mission into the old company - which is
      // exactly the failure the withdrawal branch below was written to
      // prevent, reached by a path it could not see.
      //
      // Losing the step-1 progress on `/onboarding` is the better error:
      // `/onboarding` is a request to start a company, so honouring it beats
      // silently writing into a different one.
      routeCompanyIdRef.current = routeCompanyId;
      return;
    }
    if (routeCompanyIdRef.current || (initialRequest && companyPrefix && saved?.createdCompanyId)) {
      // The route named a company and now does not - the user navigated from
      // an existing company's onboarding to `/onboarding`, or to a prefix that
      // matches nothing. Drop it. Keeping it leaves the wizard showing step 1,
      // "create a company", while still holding the previous one, so the next
      // confirmation writes into that company instead of making a new one.
      //
      // Only a company this route supplied is cleared. One the wizard created
      // itself, or restored from saved state, is left alone: the ref is null
      // in those cases, and clearing them would discard real progress.
      //
      // Withdrawing a company clears the same state that replacing one does.
      // The two are the same event - this company is no longer the wizard's -
      // and clearing only half of it leaves ids that make the *next* company
      // skip work it has not done.
      setCreatedCompanyId(null);
      routeCompanyIdRef.current = null;
      clearCompanyScopedState();
    }
  }, [effectiveOnboardingOpen, effectiveOnboardingOptions.companyId]);

  // Backfill issue prefix for an existing company once companies are loaded.
  useEffect(() => {
    if (!effectiveOnboardingOpen || !createdCompanyId || createdCompanyPrefix) return;
    const company = companies.find((c) => c.id === createdCompanyId);
    if (company) setCreatedCompanyPrefix(company.issuePrefix);
  }, [effectiveOnboardingOpen, createdCompanyId, createdCompanyPrefix, companies]);

  useEffect(() => {
    if (!effectiveOnboardingOpen || step === 1 || !createdCompanyId || companyName) return;
    const company = companies.find((c) => c.id === createdCompanyId);
    if (company) setCompanyName(company.name);
  }, [effectiveOnboardingOpen, step, createdCompanyId, companyName, companies]);

  // Persist wizard state to localStorage on every change
  useEffect(() => {
    if (!effectiveOnboardingOpen) return;
    const state = {
      step, companyName,
      agentName, agentAppearance, agentRole, adapterType, runner, model,
      // The mode, never the key: this blob is localStorage.
      credentialMode,
      openedClaudeSessionId,
      createdCompanyId, createdCompanyPrefix, createdAgentId, setupAgentId,
    };
    onboardingDraftStorage.write(JSON.stringify(state));
  }, [
    effectiveOnboardingOpen, step, companyName,
    agentName, agentAppearance, agentRole, adapterType, runner, model,
    credentialMode, openedClaudeSessionId,
    createdCompanyId, createdCompanyPrefix, createdAgentId, setupAgentId,
  ]);

  const getCapabilities = useAdapterCapabilities();
  const adapterCaps = getCapabilities(adapterType);

  // Resolve the login environment at render time, so the wizard can decide
  // whether to show the login panel before any adapter test runs. This
  // mirrors the agent configuration form's own resolution, including the
  // managed-sandbox-only redirect (see AgentConfigForm.tsx:618-640). A render
  // must not throw, so a resolver error yields no login environment rather
  // than an error boundary.
  const { data: loginEnvironmentList = [], isSuccess: loginEnvironmentsReady, isFetching: loginEnvironmentsFetching, isError: loginEnvironmentsFailed, refetch: refetchLoginEnvironments } = useQuery(
    companyEnvironmentsQuery(createdCompanyId, {
      enabled: effectiveOnboardingOpen && step === 4,
      refetchOnWindowFocus: true,
    }),
  );
  const { data: instanceSettingsForLogin, isSuccess: loginSettingsReady, isFetching: loginSettingsFetching, isError: loginSettingsFailed, refetch: refetchLoginSettings } = useQuery({
    queryKey: queryKeys.instance.settings,
    queryFn: () => instanceSettingsApi.get(),
    enabled: effectiveOnboardingOpen && step === 4,
  });
  // Wanted across the whole arc, not just the connect step. The progress strip
  // reads it too — see `enteredFromCloud` — and a value fetched only on step 4
  // would let the strip change length as the customer walked through it.
  const { data: experimentalSettingsForLogin, isSuccess: loginPolicyReady, isFetching: loginPolicyFetching, isError: loginPolicyFailed, refetch: refetchLoginPolicy } = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: () => instanceSettingsApi.getExperimental(),
    enabled: effectiveOnboardingOpen && step >= 3 && step <= 5,
  });
  const { data: onboardingSession, isPending: onboardingSessionPending } = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
    enabled: effectiveOnboardingOpen,
  });
  const sessionOnboardingVariant = onboardingSession?.onboardingVariant ?? null;
  const cloudTrialInferenceEnabled = experimentalSettingsForLogin?.enableCloudTrialInference === true;
  const cloudTrialStatusQueryEnabled =
    effectiveOnboardingOpen &&
    step >= 3 &&
    Boolean(createdCompanyId) &&
    (cloudTrialInferenceEnabled ||
      trialInferenceAvailable ||
      sessionOnboardingVariant === FREE_INFERENCE_ONBOARDING_VARIANT);
  const {
    data: cloudTrialStatusRaw,
    isPending: cloudTrialStatusPending,
    isError: cloudTrialStatusError,
  } = useQuery({
    queryKey: queryKeys.cloudInference.status(createdCompanyId ?? "__none__"),
    queryFn: () => cloudInferenceApi.getStatus(createdCompanyId!),
    enabled: cloudTrialStatusQueryEnabled,
  });
  const cloudTrialStatus = cloudTrialStatusRaw as CloudTrialInferenceStatusCompat | undefined;
  const resolvedOnboardingVariant =
    cloudTrialStatus?.onboardingVariant
      ? getCloudTrialOnboardingVariant(cloudTrialStatus)
      : sessionOnboardingVariant ?? "baseline";
  const trialConnectionsQueryEnabled =
    cloudTrialStatusQueryEnabled &&
    (cloudTrialInferenceEnabled ||
      resolvedOnboardingVariant === FREE_INFERENCE_ONBOARDING_VARIANT);
  const { data: trialConnections, isPending: trialConnectionsPending } = useQuery(
    aiConnectionsQueryOptions(createdCompanyId, { enabled: trialConnectionsQueryEnabled }),
  );
  const hasModelProvider = (trialConnections?.connections ?? []).some(
    (connection) => connection.status !== "revoked",
  );
  const cloudTrialStatusLoading =
    (cloudTrialStatusQueryEnabled && cloudTrialStatusPending) ||
    (trialConnectionsQueryEnabled && trialConnectionsPending);
  const onboardingVariantPending =
    (effectiveOnboardingOpen && onboardingSessionPending) ||
    cloudTrialStatusLoading;
  const resolvedCloudTrialModel = resolveCloudTrialModel(cloudTrialStatus?.defaultModel);
  const isFreeInferenceOnboarding =
    resolvedOnboardingVariant === FREE_INFERENCE_ONBOARDING_VARIANT &&
    !cloudTrialStatusError &&
    !hasModelProvider &&
    (!cloudTrialStatusQueryEnabled ||
      cloudTrialStatusLoading ||
      (cloudTrialStatus != null &&
        (cloudTrialStatus.status === "not_issued" ||
          cloudTrialStatus.status === "active") &&
        Boolean(resolvedCloudTrialModel)));
  const canUseCloudTrialStarter =
    cloudTrialInferenceEnabled &&
    !trialConnectionsPending &&
    !hasModelProvider &&
    Boolean(cloudTrialStatus) &&
    Boolean(resolvedCloudTrialModel) &&
    (cloudTrialStatus?.status === "not_issued" || cloudTrialStatus?.status === "active");
  const [startingCloudTrial, setStartingCloudTrial] = useState(false);
  const trackedTrialExposureCompaniesRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!effectiveOnboardingOpen || !createdCompanyId) return;
    if (step !== 4 && !(step === 3 && isFreeInferenceOnboarding)) return;
    if (trackedTrialExposureCompaniesRef.current.has(createdCompanyId)) return;
    trackedTrialExposureCompaniesRef.current.add(createdCompanyId);
    void cloudInferenceApi
      .trackTelemetry(createdCompanyId, {
        event: "onboarding_exposure",
        surface: "onboarding_wizard",
      })
      .catch(() => {
        // Best-effort analytics must never interrupt onboarding.
      });
  }, [effectiveOnboardingOpen, step, createdCompanyId, isFreeInferenceOnboarding]);

  async function handleStartWithCloudTrial(options?: { launchToChat?: boolean }) {
    if (!createdCompanyId || startingCloudTrial || loading) return;
    captureOnboardingTrialCtaClicked({ companyId: createdCompanyId });
    setStartingCloudTrial(true);
    setError(null);
    try {
      let agentId = createdAgentId;
      if (!agentId) {
        const hireName = agentName.trim() || AGENT_ROLE_LABELS[agentRole];
        const trialModel = resolveCloudTrialModel(cloudTrialStatus?.defaultModel);
        if (!trialModel) {
          setError("Starter inference is unavailable because no trial model is configured. Connect a model provider to continue.");
          if (step === 3) {
            setStep(4);
          }
          return;
        }
        await setupSave.current.catch(() => {});
        const hire = await agentsApi.hire(createdCompanyId, {
          ...(setupAgentId ? { setupAgentId } : {}),
          name: hireName,
          appearance: agentAppearance,
          role: agentRole,
          ...(restoredSetup?.companyId === createdCompanyId ? { reportsTo: restoredSetup.reportsTo } : {}),
          adapterType: "paperclip_runner",
          adapterConfig: {
            provider: "opencode",
            model: trialModel,
          },
          onboardingFirstAgent: true,
          ...(restoredSetup?.companyId === createdCompanyId && restoredSetup.defaultEnvironmentId
            ? { defaultEnvironmentId: resolvedLoginEnvironmentId }
            : {}),
          runtimeConfig: {
            ...buildNewAgentRuntimeConfig({ heartbeatEnabled: false }),
            cloudTrialInference: true,
          },
        });
        if (hire.approval) {
          await approvalsApi.approve(
            hire.approval.id,
            "Approved during onboarding starter-credit setup.",
          );
          queryClient.invalidateQueries({ queryKey: queryKeys.approvals.list(createdCompanyId) });
        }
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(createdCompanyId) });
        queryClient.invalidateQueries({ queryKey: queryKeys.cloudInference.status(createdCompanyId) });
        agentId = hire.agent.id;
        setCreatedAgentId(agentId);
      }
      setConnectAnalyticsOverride({
        outcome: "cloud_trial",
        adapterType: "paperclip_runner",
        provider: "opencode",
      });
      if (options?.launchToChat) {
        await prepareChat(createdCompanyId, agentId).issue;
        captureOnboardingStepCompleted("launch", "succeeded", {
          companyId: createdCompanyId,
          adapterType: "paperclip_runner",
          provider: "opencode",
        });
        if (!stillTheSameCompany(createdCompanyId)) return;
        onboardingAnalytics.finished();
        const prefix = createdCompanyPrefix;
        setSelectedCompanyId(createdCompanyId, { source: "route_sync" });
        reset();
        closeOnboarding();
        navigate(`${prefix ? `/${prefix}` : ""}/chats/${agentId}`, {
          state: { onboardingWelcome: true },
        });
      } else {
        setStep(5);
      }
    } catch (err) {
      if (options?.launchToChat) {
        captureOnboardingStepCompleted("launch", "failed", { companyId: createdCompanyId });
        captureOnboardingStepFailed({
          step: "launch",
          reason: "launch_failed",
          companyId: createdCompanyId,
          provider: "opencode",
          adapterType: "paperclip_runner",
        });
      } else {
        captureOnboardingStepFailed({
          step: "connect_model",
          reason: "cloud_trial_failed",
          companyId: createdCompanyId,
          provider: "opencode",
          adapterType: "paperclip_runner",
        });
      }
      setError(err instanceof Error ? err.message : "Could not start right away");
    } finally {
      setStartingCloudTrial(false);
    }
  }
  const adapterNeedsNoManagedSandbox = getCapabilities(adapterType).needsNoManagedSandbox === true;
  const loginEnvironmentResolution = useMemo(() => {
    try {
      return { environmentId: resolveAdapterTestEnvironmentId({
        agentDefaultEnvironmentId: restoredSetup?.companyId === createdCompanyId ? restoredSetup.defaultEnvironmentId : null,
        instanceDefaultEnvironmentId: instanceSettingsForLogin?.defaultEnvironmentId ?? null,
        localDefaultEnvironmentId: resolveLocalDefaultEnvironmentId(loginEnvironmentList),
        managedSandboxOnly: experimentalSettingsForLogin?.enableManagedSandboxOnly === true,
        managedSandboxEnvironmentId: resolveManagedSandboxEnvironmentId(loginEnvironmentList),
        visibleEnvironmentIds: loginEnvironmentList.map((environment) => environment.id),
        needsNoManagedSandbox: adapterNeedsNoManagedSandbox,
      }), error: null };
    } catch (error) {
      return { environmentId: null, error: error instanceof Error ? error.message : "Could not resolve the execution environment." };
    }
  }, [
    restoredSetup, createdCompanyId,
    instanceSettingsForLogin?.defaultEnvironmentId,
    loginEnvironmentList,
    experimentalSettingsForLogin?.enableManagedSandboxOnly,
    adapterNeedsNoManagedSandbox,
  ]);
  const resolvedLoginEnvironmentId = loginEnvironmentResolution.environmentId;
  const loginEnvironmentSettingsReady = loginEnvironmentsReady && loginSettingsReady && loginPolicyReady;
  const runnerDiscovery = useQuery({
    ...adapterAvailabilityQueryOptions(createdCompanyId, resolvedLoginEnvironmentId),
    enabled: Boolean(createdCompanyId) && effectiveOnboardingOpen && step === 4
      && loginEnvironmentSettingsReady,
  });
  const runnerDiscoveryView = useQueryView(runnerDiscovery);
  // Automatic selection uses native Claude/Codex on qualified execution targets and
  // silently falls back to legacy on Windows, keeping the same onboarding UI.
  const needsRunnerDiscovery = ["codex_local", "claude_local"].includes(adapterType) && runner === "auto";
  const resolvedRunner = runner === "auto"
    ? runnerDiscovery.data?.find(item => item.type === adapterType)?.defaultRunner
    : runner;
  const runnerDiscoveryReady = !needsRunnerDiscovery
    || (loginEnvironmentSettingsReady
      && runnerDiscovery.isSuccess && resolvedRunner !== undefined);
  const runnerDiscoveryError = needsRunnerDiscovery && (loginEnvironmentsFailed || loginSettingsFailed || loginPolicyFailed)
    ? "Could not load execution environment settings. Retry setup."
    : needsRunnerDiscovery && (runnerDiscoveryView.kind === "error")
      ? "Could not load runner availability. Retry setup."
    : needsRunnerDiscovery && runnerDiscovery.isSuccess && resolvedRunner === undefined
      ? "Runner availability is missing for this harness. Retry setup."
      : null;
  async function retryRunnerAvailability() {
    if (!loginEnvironmentSettingsReady) {
      await Promise.all([refetchLoginEnvironments(), refetchLoginSettings(), refetchLoginPolicy()]);
    } else {
      await runnerDiscovery.refetch();
    }
  }
  const visibleAdapterEnvError = adapterEnvError ?? runnerDiscoveryError;
  const runnerSelectionKey = JSON.stringify([createdCompanyId, resolvedLoginEnvironmentId, adapterType, runner, adapterType === "codex_local" && runner === "auto" ? undefined : resolvedRunner]);
  const runnerSelectionRef = useRef(runnerSelectionKey);
  runnerSelectionRef.current = runnerSelectionKey;
  const resolvedLoginEnvironment = useMemo(
    () =>
      loginEnvironmentList.find((environment) => environment.id === resolvedLoginEnvironmentId) ??
      null,
    [loginEnvironmentList, resolvedLoginEnvironmentId],
  );
  const claudeSetupSelectionKey = JSON.stringify([
    createdCompanyId, adapterType, runner, resolvedRunner, model, credentialMode,
    gatewayConnection, resolvedLoginEnvironmentId, resolvedLoginEnvironment?.config,
  ]);
  const claudeSetupSelectionRef = useRef(claudeSetupSelectionKey);
  claudeSetupSelectionRef.current = claudeSetupSelectionKey;
  const activeClaudeQualification = useRef<{ attempt: number; selection: string } | null>(null);
  useEffect(() => {
    const active = activeClaudeQualification.current;
    if (!active || active.selection === claudeSetupSelectionKey) return;
    activeClaudeQualification.current = null;
    connectAttemptRef.current++;
    hiringAgentRef.current = null;
    setLoading(false);
    setAdapterEnvLoading(false);
    setError("Configuration changed during setup. Connect again to test the current settings.");
  }, [claudeSetupSelectionKey]);
  const adapterSetupSelectionRef = useRef("");
  const adapterEnvErrorSelectionRef = useRef<string | null>(null);
  adapterSetupSelectionRef.current = adapterType === "codex_local" && runner === "auto" && resolvedLoginEnvironment?.driver === "sandbox"
    ? JSON.stringify([createdCompanyId, adapterType, runner, model, credentialMode,
      gatewayConnection, resolvedLoginEnvironmentId, resolvedLoginEnvironment.config]) : "";
  const { data: loginEnvironmentCapabilities } = useQuery({
    queryKey: createdCompanyId
      ? queryKeys.environments.capabilities(createdCompanyId)
      : ["environment-capabilities", "none"],
    queryFn: () => environmentsApi.capabilities(createdCompanyId!),
    enabled:
      Boolean(createdCompanyId) &&
      adapterCaps.login != null &&
      effectiveOnboardingOpen &&
      step === 4,
  });
  // A newly prepared draft can host its own login before the cached company availability includes it.
  const ownLoginCandidate = environmentLoginRequiresAgent(resolvedLoginEnvironment, loginEnvironmentCapabilities) &&
    environmentSupportsLoginPty(resolvedLoginEnvironment, loginEnvironmentCapabilities, adapterType) &&
    preferredLoginEnvironmentId(resolvedLoginEnvironment, adapterType, loginEnvironmentCapabilities?.pluginLoginTargets,
      { ownEnvironmentId: resolvedLoginEnvironmentId, allowAutomatic: false }) === resolvedLoginEnvironmentId;
  const agentSettledOnChoice = (agent: Pick<Agent, "adapterType" | "adapterConfig">) =>
    agentHarnessType(agent.adapterType, agent.adapterConfig) === adapterType
    && (!model.trim() || agent.adapterConfig?.model === model.trim());
  const loginAgentId = createdAgentId ?? setupAgentId;
  const loginAgentQuery = useQuery({
    queryKey: queryKeys.agents.detail(loginAgentId ?? "none"),
    queryFn: () => agentsApi.get(loginAgentId!, createdCompanyId!),
    enabled: ownLoginCandidate && Boolean(loginAgentId) && credentialMode !== "api"
      && effectiveOnboardingOpen && step === 4,
    refetchInterval: (query) => {
      const agent = query.state.data;
      if (query.state.status === "error") return false;
      const instanceDefault = instanceSettingsForLogin?.defaultEnvironmentId ?? null;
      return agent && (agent.lifecycleError || (agentSettledOnChoice(agent)
        && (agentComputerHostsLogin(agent, resolvedLoginEnvironmentId, instanceDefault)
          || agentComputerAwaitsHire(agent, resolvedLoginEnvironmentId, instanceDefault)))) ? false : 500;
    },
  });
  const loginAgent = loginAgentQuery.data?.id === loginAgentId ? loginAgentQuery.data : null;
  const loginAgentSettled = Boolean(loginAgent && agentSettledOnChoice(loginAgent));
  const ownLoginComputerReady = loginAgent && loginAgentSettled &&
    agentComputerHostsLogin(loginAgent, resolvedLoginEnvironmentId, instanceSettingsForLogin?.defaultEnvironmentId ?? null);
  const candidateHostId = preferredLoginEnvironmentId(resolvedLoginEnvironment, adapterType, loginEnvironmentCapabilities?.pluginLoginTargets,
    { ownEnvironmentId: ownLoginComputerReady ? resolvedLoginEnvironmentId : null });
  const loginHost = loginEnvironmentList.find(env => env.id === candidateHostId);
  const candidateSupportsPty = environmentSupportsLoginPty(
    loginHost,
    loginEnvironmentCapabilities,
    adapterType,
  );
  const localLoginHealth = useQuery({ queryKey: queryKeys.health, queryFn: healthApi.get });
  const dismissedLoginResumesRef = useRef<Set<string>>(new Set());
  const managedResumeProvider = aiProviderForAdapter(adapterType);
  const resumeLoginTarget = useMemo(() => {
    if (
      !candidateHostId ||
      (managedResumeProvider !== "anthropic" &&
        managedResumeProvider !== "openai" &&
        managedResumeProvider !== "xai" &&
        managedResumeProvider !== "google")
    ) {
      return null;
    }
    return {
      environmentId: candidateHostId,
      aiConnection: {
        provider: managedResumeProvider,
        method: "subscription" as const,
        name: `My ${CONNECT_SOURCE_NAMES[adapterType] ?? getAdapterDisplay(adapterType).label} subscription`,
        ownership: "personal" as const,
        agentIds: [] as string[],
        allAgents: true,
      },
    };
  }, [adapterType, candidateHostId, managedResumeProvider]);
  const activeOnboardingLoginSessionQuery = useQuery({
    queryKey: [
      "onboarding-active-login-session",
      createdCompanyId ?? "none",
      adapterType,
      candidateHostId ?? "none",
    ],
    queryFn: async ({ signal }) => {
      try {
        const session =
          adapterCaps.login?.panelMode === "submitted_browser_code"
            ? await agentsApi.getActiveClaudeSetupTokenLoginSession(createdCompanyId!, { signal })
            : await agentsApi.getActiveAdapterAuthLoginSession(createdCompanyId!, adapterType, { signal });
        if (!session || !resumeLoginTarget) return null;
        return matchesAdapterLoginTarget(session, resumeLoginTarget) ? session : null;
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    },
    gcTime: 0,
    staleTime: 0,
    enabled:
      effectiveOnboardingOpen &&
      step === 4 &&
      !sourcePicked &&
      !selectedManagedHarnessKey &&
      Boolean(createdCompanyId) &&
      candidateSupportsPty &&
      Boolean(resumeLoginTarget) &&
      adapterType !== "antigravity_runtime" &&
      isOnboardingAdapterType(adapterType),
  });
  useEffect(() => {
    const session = activeOnboardingLoginSessionQuery.data;
    if (!session || sourcePicked || selectedManagedHarnessKey || step !== 4) return;
    if (dismissedLoginResumesRef.current.has(session.sessionId)) return;
    setCredentialMode("subscription");
    setSourcePicked(true);
  }, [activeOnboardingLoginSessionQuery.data, selectedManagedHarnessKey, sourcePicked, step]);
  useEffect(() => {
    hiringAgentRef.current = null;
    if (step === 4) {
      setLoading(false);
      setAdapterEnvLoading(false);
    }
    return () => { connectAttemptRef.current++; };
  }, [effectiveOnboardingOpen, createdCompanyId, adapterType, credentialMode, selectedManagedHarnessKey, step]);

  const candidateRequiresAgent = environmentLoginRequiresAgent(loginHost, loginEnvironmentCapabilities);
  const loginComputer = useAgentComputerLogin({
    required: candidateRequiresAgent && candidateHostId === resolvedLoginEnvironmentId,
    agent: loginAgent,
    environmentId: candidateHostId,
    instanceDefaultEnvironmentId: instanceSettingsForLogin?.defaultEnvironmentId ?? null,
    settled: loginAgentSettled,
    holdKey: JSON.stringify([adapterType, model.trim()]),
  });
  const loginComputerReadFailed = candidateRequiresAgent && !loginComputer.ready && loginAgentQuery.isError;
  const loginComputerError = !candidateRequiresAgent || loginComputer.ready ? null
    : loginComputerReadFailed ? "Could not check your agent's computer." : loginAgent?.lifecycleError ?? null;
  const [retryingLoginComputer, setRetryingLoginComputer] = useState(false);
  async function retryLoginComputer() {
    if (!createdCompanyId || retryingLoginComputer) return;
    setRetryingLoginComputer(true);
    try {
      if (loginComputerReadFailed || !loginAgent) {
        await loginAgentQuery.refetch();
        return;
      }
      const agent = await agentsApi.retryLifecycle(loginAgent.id, createdCompanyId);
      queryClient.setQueryData(queryKeys.agents.detail(agent.id), agent);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not retry preparing your agent's computer.");
    } finally {
      setRetryingLoginComputer(false);
    }
  }

  const isAntigravity = adapterType === "antigravity_runtime";
  const requestAdapterType = isAntigravity ? "paperclip_runner" : adapterType;
  const {
    candidate: antigravityCandidate,
    available: antigravityAvailable,
  } = getAntigravityAvailability(runnerDiscovery.data ?? allAdapters, {
    harnessPolicy,
  });

  const recommendedAdapters = useMemo(
    () =>
      resolveCoreModelSources({
        adapters: runnerDiscovery.data ?? allAdapters,
        harnessPolicy,
        disabledTypes,
      }),
    [runnerDiscovery.data, allAdapters, harnessPolicy, disabledTypes],
  );
  const offeredSourceTypes = useMemo(() => new Set(recommendedAdapters.map((a) => a.type)), [recommendedAdapters]);
  const availableManagedBaseHarnesses = useMemo(() => {
    const listedAdapters = runnerDiscovery.data ?? allAdapters;
    if (listedAdapters && listedAdapters.length > 0) {
      return listedAdapters
        .filter(
          (adapter) =>
            adapter.loaded &&
            !adapter.disabled &&
            adapter.supportedRunners?.length !== 0 &&
            !disabledTypes.has(adapter.type) &&
            harnessPolicy.isCloudHarnessAllowed(adapter.type),
        )
        .map((adapter) => adapter.type);
    }
    return listUIAdapters()
      .filter(
        (adapter) =>
          !disabledTypes.has(adapter.type) &&
          harnessPolicy.isCloudHarnessAllowed(adapter.type),
      )
      .map((adapter) => adapter.type);
  }, [allAdapters, disabledTypes, harnessPolicy, runnerDiscovery.data]);
  const managedHarnesses = useManagedAiHarnessChoices({
    companyId: createdCompanyId,
    open: effectiveOnboardingOpen && step >= 3,
    availableBaseHarnesses: availableManagedBaseHarnesses,
  });
  const otherCompaniesExist = useMemo(
    () => companies.some((company) => company.id !== createdCompanyId),
    [companies, createdCompanyId],
  );
  const {
    harness: autoAssignManagedHarness,
    hasUserAiConnection: hasExistingUserAiConnection,
    hasExistingAgents: hasExistingCompanyAgents,
    isLoading: isManagedAutoAssignLoading,
  } = useOnboardingAutoAssignManagedHarness({
    companyId: createdCompanyId,
    open: effectiveOnboardingOpen && Boolean(createdCompanyId),
    availableBaseHarnesses: availableManagedBaseHarnesses,
    excludeAgentId: setupAgentId,
    otherCompaniesExist,
  });
  const [step4SkippedForManagedHarness, setStep4SkippedForManagedHarness] = useState(false);
  const [step3DiscoveringManagedHarness, setStep3DiscoveringManagedHarness] = useState(false);
  const isManagedHarnessAutoOnboarding =
    !isFreeInferenceOnboarding &&
    Boolean(autoAssignManagedHarness) &&
    !hasExistingUserAiConnection &&
    !hasExistingCompanyAgents;
  const skipConnectStepToReview = isManagedHarnessAutoOnboarding || step4SkippedForManagedHarness;
  const activeManagedHarness = useMemo(
    () =>
      selectedManagedHarnessKey
        ? managedHarnesses.find((item) => item.pluginKey === selectedManagedHarnessKey) ?? null
        : null,
    [managedHarnesses, selectedManagedHarnessKey],
  );

  const sourceSelected =
    sourcePicked &&
    (selectedManagedHarnessKey
      ? Boolean(activeManagedHarness)
      : recommendedAdapters.some((opt) => opt.type === adapterType));
  useEffect(() => {
    if (selectedManagedHarnessKey && !activeManagedHarness) {
      setSelectedManagedHarnessKey(null);
      setSourcePicked(false);
      setConnectPhase("idle");
    }
  }, [activeManagedHarness, selectedManagedHarnessKey]);

  useEffect(() => {
    if (step !== 4 || !createdCompanyId) {
      setPluginStepBannerActive(false);
    }
  }, [step, createdCompanyId]);

  const mobileDesktopHandoffAvailable = pluginStepBannerActive;
  const mobileDesktopHandoffAvailableRef = useRef(mobileDesktopHandoffAvailable);
  mobileDesktopHandoffAvailableRef.current = mobileDesktopHandoffAvailable;

  useEffect(() => {
    if (step !== 3 || !createdCompanyId || !setupAgentId || createdAgentId || setupPrepared
      || preparingSetup.current.has(createdCompanyId) || setupError) return;
    const companyId = createdCompanyId;
    const id = setupAgentId;
    preparingSetup.current.add(companyId);
    void agentsApi.get(id, companyId).then(agent => {
      if (!stillTheSameCompany(companyId) || agent.id !== id || agent.companyId !== companyId
        || agent.pauseReason !== "setup" || agent.metadata?.setupAdapterPending !== true) return;
      if (agent.name !== AGENT_ROLE_LABELS[agent.role]) setAgentName(current => current.trim() ? current : agent.name);
      setSetupPrepared(true);
    }).catch(() => {}).finally(() => {
      preparingSetup.current.delete(companyId);
      setSetupAttempt(attempt => attempt + 1);
    });
  }, [step, createdCompanyId, setupAgentId, createdAgentId, setupPrepared, setupError]);

  useEffect(() => {
    if (step !== 3 || !createdCompanyId || !adapterRegistryLoaded || setupAgentId || createdAgentId
      || setupPrepared || preparingSetup.current.has(createdCompanyId) || earlySetupTried.current.has(createdCompanyId)
      || setupError || mobileDesktopHandoffAvailable || isManagedHarnessAutoOnboarding || isManagedAutoAssignLoading
      || shouldSkipEarlyOnboardingSetupDraft({ isFreeInferenceOnboarding, onboardingVariantPending })) return;
    const companyId = createdCompanyId;
    earlySetupTried.current.add(companyId);
    preparingSetup.current.add(companyId);
    const id = createUuid();
    const creation = (async () => {
      if ((await agentsApi.list(companyId)).some(agent => agent.status !== "terminated")) return null;
      const provisionalAdapter = disabledTypes.has("process") ? recommendedAdapters[0]?.type : "process";
      if (!provisionalAdapter || !stillTheSameCompany(companyId) || mobileDesktopHandoffAvailableRef.current) return null;
      const wireAdapterType = provisionalAdapter === "antigravity_runtime" ? "paperclip_runner" : provisionalAdapter;
      const wireAdapterConfig = provisionalAdapter === "antigravity_runtime" ? { provider: "acpx", acpxAgent: "antigravity" } : {};
      setSetupAgentId(id);
      return agentsApi.create(companyId, {
        setupId: id, name: AGENT_ROLE_LABELS[agentRole], appearance: agentAppearance,
        role: agentRole, adapterType: wireAdapterType, adapterConfig: wireAdapterConfig,
        metadata: { setupAdapterPending: true },
        onboardingFirstAgent: true, runtimeConfig: buildNewAgentRuntimeConfig({ heartbeatEnabled: false }),
      });
    })().then(agent => {
      if (!agent || !stillTheSameCompany(companyId)) return;
      setSetupAgentId(agent.id);
      if (agent.pauseReason !== "setup" && agent.status !== "pending_approval") setCreatedAgentId(agent.id);
      setSetupPrepared(true);
      void queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) });
    }).catch(() => {
      if (stillTheSameCompany(companyId)) setSetupAgentId(current => current === id ? null : current);
    }).finally(() => {
      preparingSetup.current.delete(companyId);
      setSetupAttempt(attempt => attempt + 1);
    });
    setupCreationRef.current = creation;
  }, [step, createdCompanyId, adapterRegistryLoaded, setupAgentId, createdAgentId, setupPrepared, setupError, mobileDesktopHandoffAvailable, isFreeInferenceOnboarding, onboardingVariantPending, isManagedHarnessAutoOnboarding, isManagedAutoAssignLoading]);

  useEffect(() => {
    if (step !== 4 || !createdCompanyId || !agentName.trim() || !adapterRegistryLoaded
      || mobileDesktopHandoffAvailable
      || createdAgentId || setupPrepared || preparingSetup.current.has(createdCompanyId) || setupError
      || (!sourceSelected && setupNameConflict === JSON.stringify([createdCompanyId, agentName.trim().toLowerCase()]))) return;
    const companyId = createdCompanyId;
    preparingSetup.current.add(companyId);
    const id = setupAgentId ?? createUuid();
    let restoring = Boolean(setupAgentId);
    setupCreationRef.current = (async () => {
      if (!setupAgentId) {
        // Only a persisted setup ID identifies an unfinished record for reuse.
        const sameName = (await agentsApi.list(companyId)).filter(agent =>
          agent.status !== "terminated" && agent.pauseReason !== "setup"
          && agent.name.trim().toLowerCase() === agentName.trim().toLowerCase());
        const existing = sourceSelected ? sameName.find(agent => agentHarnessType(agent.adapterType, agent.adapterConfig)
          === (activeManagedHarness ? activeManagedHarness.baseHarness : agentHarnessType(adapterType))) : undefined;
        if (existing) { restoring = true; return existing; }
        // A same-name record may already be complete; choose its provider before adopting it.
        if (!sourceSelected && sameName.length) {
          setSetupNameConflict(JSON.stringify([companyId, agentName.trim().toLowerCase()]));
          return null;
        }
      }
      const provisionalAdapter = disabledTypes.has("process")
        ? (recommendedAdapters[0]?.type ?? managedHarnesses[0]?.baseHarness)
        : "process";
      if (!sourceSelected && !provisionalAdapter) throw new Error("No agent adapters are available on this instance.");
      const createAdapter = sourceSelected
        ? (activeManagedHarness ? activeManagedHarness.baseHarness : adapterType)
        : provisionalAdapter!;
      const wireCreateAdapter = createAdapter === "antigravity_runtime" ? "paperclip_runner" : createAdapter;
      const wireCreateConfig = sourceSelected && activeManagedHarness
        ? buildManagedAiHarnessAdapterConfig(activeManagedHarness)
        : createAdapter === "antigravity_runtime"
          ? { provider: "acpx", acpxAgent: "antigravity" }
          : {};
      if (!stillTheSameCompany(companyId) || mobileDesktopHandoffAvailableRef.current) return null;
      setSetupAgentId(id);
      return agentsApi.create(companyId, {
      setupId: id, name: agentName.trim() || AGENT_ROLE_LABELS[agentRole], appearance: agentAppearance,
      role: agentRole, adapterType: wireCreateAdapter,
      // The name-only record is held in setup and has no selected harness yet.
      // Apply the runner only once a real source is chosen; sending a native
      // runner with the provisional process adapter is an invalid combination.
      ...(sourceSelected && !activeManagedHarness && createAdapter !== "antigravity_runtime" ? { runner } : {}),
      adapterConfig: wireCreateConfig,
      metadata: { setupAdapterPending: !sourceSelected },
      onboardingFirstAgent: true, runtimeConfig: buildNewAgentRuntimeConfig({ heartbeatEnabled: false }),
      });
    })().then(agent => {
      if (!agent || !stillTheSameCompany(companyId)) return;
      if (agent.pauseReason === "setup" || agent.status === "pending_approval") {
        setSetupAgentId(agent.id);
        if (!restoring && agent.name) setAgentName(current => current.trim() === agentName.trim() ? agent.name : current);
        if (restoring && agent.adapterConfig) {
          setRestoredSetup(agent);
          if (!(agent.metadata?.setupAdapterPending === true && agentName.trim())) {
            setAgentName(agent.name);
            setAgentRole(agent.role);
            setAgentAppearance(resolveAgentAppearance(agent.appearance, agent.id));
          }
          const config = agent.adapterConfig;
          if (agent.metadata?.setupAdapterPending === true) {
            setRunner("auto");
            setModel("");
          } else {
            const restoredHarness = agentHarnessType(agent.adapterType, config);
            setAdapterType(restoredHarness);
            setModel(typeof config.model === "string" ? config.model : "");
            setRunner(restoredHarness !== "antigravity_runtime" && isOnboardingAdapterType(restoredHarness)
              ? agent.adapterType === "paperclip_runner" ? "paperclip" : "legacy" : "auto");
            const binding = agent.runtimeConfig?.aiConnection as AiConnectionBinding | undefined;
            if (binding) setCredentialMode(binding.method === "api_key" ? "api" : "subscription");
            else if ((config.env as Record<string, unknown> | undefined)?.[apiKeyEnvKeyFor(restoredHarness)]) setCredentialMode("api");
            else if ((config.env as Record<string, unknown> | undefined)?.[CLAUDE_OAUTH_TOKEN_ENV_KEY]
              || (config.env as Record<string, unknown> | undefined)?.CODEX_HOME) setCredentialMode("subscription");
          }
        }
      } else setCreatedAgentId(agent.id);
      setSetupPrepared(true);
      void queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) });
    }).catch(cause => {
      if (!stillTheSameCompany(companyId)) return;
      setSetupError(true);
      setError(cause instanceof Error ? cause.message : "Could not create agent setup.");
    }).finally(() => {
      preparingSetup.current.delete(companyId);
      setSetupAttempt(attempt => attempt + 1);
    });
  }, [step, createdCompanyId, agentName, adapterRegistryLoaded, sourceSelected, setupNameConflict, runnerDiscoveryReady, createdAgentId, setupPrepared, setupAttempt, mobileDesktopHandoffAvailable]);

  const connectProgress = sourceSelected && !setupPrepared && !createdAgentId && !setupError
    ? "Creating your agent…"
    : adapterEnvLoading
      ? "Testing connection…"
      : loading
        ? "Connecting…"
        : null;
  const showAdvancedSetup =
    sourceSelected &&
    !connectProgress &&
    credentialMode === "api" &&
    Boolean(createdCompanyId) &&
    (adapterType === "codex_local" || adapterType === "claude_local");

  // Snap a saved/default adapter that this instance disabled to the first visible onboarding option.
  useEffect(() => {
    if (!adapterRegistryLoaded) return;
    const visible = recommendedAdapters.filter((a) => !a.comingSoon);
    if (visible.length === 0) {
      if (!isOnboardingAdapterType(adapterType)) {
        setAdapterType("claude_local");
        setModel("");
        setSourcePicked(false);
      }
      return;
    }
    if (visible.some((a) => a.type === adapterType)) return;
    setAdapterType(visible[0].type);
    setSourcePicked(false);
    setModel("");
  }, [adapterRegistryLoaded, recommendedAdapters, adapterType]);

  // Throw the cached probe away whenever an input to buildAdapterConfig changes.
  useEffect(() => {
    if (step !== 4) return;
    if (adapterEnvResult !== null) setAdapterEnvResult(null);
    adapterEnvResultAppliedStoredLoginRef.current = false;
    if (adapterEnvError !== null && adapterEnvErrorSelectionRef.current !== adapterSetupSelectionRef.current) {
      setAdapterEnvError(null);
    }
  }, [
    step, adapterType, runner, model, credentialMode, createdCompanyId,
    gatewayConnection, resolvedLoginEnvironmentId,
    runner === "auto" ? runnerDiscovery.data?.find(item => item.type === adapterType)?.defaultRunner : undefined,
  ]);

  // Leaving step 4 puts the provider row back to a question.
  useEffect(() => {
    if (step === 4) return;
    setOpenedClaudeSessionId(null);
    setConnectPhase("idle");
    setSourcePicked(false);
    setCredentialMode("subscription");
    connectedProviderRef.current = null;
  }, [step]);

  const hasAnthropicApiKeyOverrideCheck =
    adapterEnvResult?.checks.some(
      (check) =>
        check.code === "claude_anthropic_api_key_overrides_subscription"
    ) ?? false;
  const shouldSuggestUnsetAnthropicApiKey =
    adapterType === "claude_local" &&
    adapterEnvResult?.status === "fail" &&
    hasAnthropicApiKeyOverrideCheck;

  function reset() {
    onboardingDraftStorage.clear();
    setStep(1);
    setStep4SkippedForManagedHarness(false);
    setLoading(false);
    setError(null);
    setCompanyName("");
    setAgentName("");
    setAgentAppearance(randomAgentAppearance());
    setAgentRole(DEFAULT_AGENT_ROLE);
    setAdapterType("claude_local");
    setRunner("auto");
    setModel("");
    setCredentialMode("subscription");
    setConnectPhase("idle");
    setSourcePicked(false);
    setSelectedManagedHarnessKey(null);
    connectedProviderRef.current = null;
    setGatewayConnection(undefined);
    setAdapterEnvResult(null);
    adapterEnvResultAppliedStoredLoginRef.current = false;
    setAdapterEnvError(null);
    setAdapterEnvLoading(false);
    setForceUnsetAnthropicApiKey(false);
    setUnsetAnthropicLoading(false);
    setCreatedCompanyId(null);
    setCreatedCompanyPrefix(null);
    setCreatedAgentId(null);
    setSetupAgentId(null);
    setSetupPrepared(false);
    setSetupError(false);
  }

  function navigateToStep(nextStep: Step, via: "back_button" | "step_indicator") {
    const fromStep = onboardingAnalyticsStepFor(step);
    const toStep = onboardingAnalyticsStepFor(nextStep);
    if (fromStep && toStep && fromStep !== toStep) {
      captureOnboardingStepNavigated({
        fromStep,
        toStep,
        direction: nextStep < step ? "back" : "jump",
        via,
        companyId: createdCompanyId,
      });
    }
    setStep(nextStep);
  }

  function handleClose() {
    onboardingAnalytics.dismissed(step);
    reset();
    closeOnboarding();
    // On the /onboarding route the wizard is also kept open by the route
    // itself, so closing the dialog must mark the route dismissed — otherwise
    // effectiveOnboardingOpen stays true and the wizard re-renders instead of
    // handing off to the launcher card (PAP-52).
    setRouteDismissed(true);
  }

  function handleContinueWithoutAgent() {
    if (!createdCompanyId || !canContinueWithoutAgent({ step, createdCompanyId, createdAgentId, loading })) return;
    const companyId = createdCompanyId;
    const prefix = createdCompanyPrefix;
    // The ref has the id as soon as the save starts; the state only after the next render.
    const heldSetupAgentId = setupAgentIdRef.current;
    const heldAgentName = agentName.trim();
    claimOnboardingOffer(companyId);
    setSelectedCompanyId(companyId, { source: "route_sync" });
    handleClose();
    // handleClose() discards the draft, but a provisional agent saved by the
    // naming step stays on the server. Keep its id so adding an agent later
    // resumes that record instead of stranding it.
    if (heldSetupAgentId) {
      onboardingDraftStorage.write(heldSetupDraft({
        companyId, companyPrefix: prefix, setupAgentId: heldSetupAgentId, agentName: heldAgentName,
      }));
    }
    if (routeOnboardingOptions !== null) {
      navigate(continueWithoutAgentPath(prefix));
    }
  }

  /**
   * Whether the company an async handler started for is still the one in hand.
   *
   * A route change can switch companies while a request is in flight, and the
   * switch clears the created resource ids so the new company starts clean. A
   * write that lands afterwards would put them back, and hand that company the
   * previous one's goal, project, issue or agent — which is exactly what the
   * clearing exists to prevent.
   *
   * Every async write below asks this before it attributes anything. It never
   * cancels the server work, which is done and correct either way; it declines
   * only to record it against a company it does not belong to.
   */
  function stillTheSameCompany(companyIdAtStart: string | null) {
    return createdCompanyIdRef.current === companyIdAtStart;
  }

  /**
   * Whether a just-created company can still be committed to this wizard.
   *
   * Company-list refreshes can make the surrounding app adopt the POST result
   * before the continuation runs. That is the same successful transition, not
   * a takeover. A different id still means navigation moved the wizard to a
   * different organization while the request was in flight.
   */
  function canCommitCreatedCompany(
    companyIdAtStart: string | null,
    returnedCompanyId: string,
  ) {
    const companyIdNow = createdCompanyIdRef.current;
    if (companyIdNow === companyIdAtStart || companyIdNow === returnedCompanyId) {
      return true;
    }
    setError("Organization created, but onboarding switched to another organization.");
    return false;
  }

  const chatPreparation = useRef<{ key: string; issue: ReturnType<typeof agentChatsApi.startOnboarding>; warming: boolean } | undefined>(undefined);
  const prepareChat = useCallback((companyId: string, agentId: string) => {
    const key = `${companyId}:${agentId}`;
    const current = chatPreparation.current;
    if (current?.key === key) return current;
    const preparation = { key, issue: agentChatsApi.startOnboarding(companyId, agentId), warming: false };
    chatPreparation.current = preparation;
    void preparation.issue.catch(() => {
      if (chatPreparation.current === preparation) chatPreparation.current = undefined;
    });
    return preparation;
  }, []);

  useEffect(() => {
    if (!effectiveOnboardingOpen || step !== 5 || !createdCompanyId || !createdAgentId) return;
    const preparation = prepareChat(createdCompanyId, createdAgentId);
    if (preparation.warming) return;
    preparation.warming = true;
    void preparation.issue.then(() => agentChatsApi.greet(createdCompanyId, createdAgentId))
      .catch(() => {
      });
  }, [effectiveOnboardingOpen, step, createdCompanyId, createdAgentId, prepareChat]);

  async function handleLaunchToChat() {
    if (!createdCompanyId || !createdAgentId) {
      setError(INCOMPLETE_ONBOARDING_STATE_MESSAGE);
      return;
    }
    setLoading(true);
    setError(null);
    const launchAdapterType = connectAnalyticsOverride?.adapterType ?? adapterType;
    const launchProvider = connectAnalyticsOverride?.provider ?? (managedProvider ?? adapterType);
    const launchOutcome =
      connectAnalyticsOverride?.outcome ?? (credentialMode === "api" ? "api_key" : "subscription");
    captureOnboardingLaunchClicked({
      companyId: createdCompanyId,
      adapterType: launchAdapterType,
      provider: launchProvider,
      outcome: launchOutcome,
    });
    captureOnboardingStepCompleted("review", undefined, { companyId: createdCompanyId });
    try {
      await prepareChat(createdCompanyId, createdAgentId).issue;
      captureOnboardingStepCompleted("launch", "succeeded", {
        companyId: createdCompanyId,
        adapterType: launchAdapterType,
        provider: launchProvider,
      });
      if (!stillTheSameCompany(createdCompanyId)) return;
      onboardingAnalytics.finished();
      const prefix = createdCompanyPrefix;
      const agentId = createdAgentId;
      // Route sync preserves this explicit destination over page memory.
      setSelectedCompanyId(createdCompanyId, { source: "route_sync" });
      reset();
      closeOnboarding();
      navigate(`${prefix ? `/${prefix}` : ""}/chats/${agentId}`, { state: { onboardingWelcome: true } });
    } catch (err) {
      captureOnboardingStepCompleted("launch", "failed", { companyId: createdCompanyId });
      captureOnboardingStepFailed({
        step: "launch",
        reason: "launch_failed",
        companyId: createdCompanyId,
        adapterType: launchAdapterType,
        provider: launchProvider,
      });
      setError(err instanceof Error ? err.message : "Failed to open your chat. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  function buildAdapterConfig(setupRunner?: AgentRunner, existingAgent?: Agent, bindingOverride?: AiConnectionBinding): Record<string, unknown> {
    const adapter = getUIAdapter(requestAdapterType);
    const savedAgent = existingAgent ?? restoredSetup;
    const savedConfig = savedAgent?.companyId === createdCompanyId
      && agentHarnessType(savedAgent.adapterType, savedAgent.adapterConfig) === agentHarnessType(adapterType)
      ? savedAgent.adapterConfig : {};
    const activeConnection = connectedProviderRef.current;
    const activeBinding = bindingOverride ?? managedBindingForStep();
    const antigravityModel = isAntigravity
      ? (model.trim()
        || antigravityCandidate?.model
        || (credentialMode === "api"
          ? (localLoginHealth.data?.onboardingModels?.antigravity_runtime?.[0]
            ?? ANTIGRAVITY_GENERATED_MODEL_CATALOG.apiKey.defaultModelId)
          : ""))
      : "";
    const builtConfig: Record<string, unknown> = isAntigravity
      ? {
          provider: "acpx",
          acpxAgent: "antigravity",
          acpxPermissionMode: "approve-all",
          lifecycleMode: "per_turn",
          ...(antigravityModel ? { model: antigravityModel } : {}),
        }
      : adapter.buildAdapterConfig({
          ...defaultCreateValues,
          adapterType: requestAdapterType,
          runner,
          resolvedRunner: setupRunner ?? resolvedRunner,
          model,
          dangerouslySkipPermissions: adapterType === "claude_local",
          dangerouslyBypassSandbox:
            adapterType === "codex_local"
              ? runner === "legacy" && DEFAULT_CODEX_LOCAL_BYPASS_APPROVALS_AND_SANDBOX
              : defaultCreateValues.dangerouslyBypassSandbox,
        });
    const savedEnv = { ...((savedConfig.env as Record<string, unknown>) ?? {}) };
    if (adapterType === "codex_local" && (existingAgent || activeBinding)) {
      if (credentialMode === "api" || activeBinding) delete savedEnv.CODEX_HOME;
      if (credentialMode === "subscription" || activeBinding) delete savedEnv.OPENAI_API_KEY;
    }
    if (adapterType === "claude_local") {
      if (credentialMode === "api" || activeBinding) delete savedEnv[CLAUDE_OAUTH_TOKEN_ENV_KEY];
      if (credentialMode === "subscription" || activeBinding) {
        delete savedEnv.ANTHROPIC_API_KEY;
        delete savedEnv.ANTHROPIC_AUTH_TOKEN;
      }
    }
    if (isAntigravity) {
      if (credentialMode === "api" || activeBinding) delete savedEnv.GEMINI_HOME;
      if (credentialMode === "subscription" || activeBinding) delete savedEnv.GEMINI_API_KEY;
    }
    const connectionEnv = activeConnection?.env && Object.keys(activeConnection.env).length > 0 ? activeConnection.env : undefined;
    const config = { ...savedConfig, ...builtConfig,
      ...((savedConfig.env || builtConfig.env || connectionEnv)
        ? { env: { ...savedEnv, ...((builtConfig.env as object) ?? {}), ...(connectionEnv ?? {}) } }
        : {}) };
    if (adapterType === "claude_local" && forceUnsetAnthropicApiKey) {
      const env =
        typeof config.env === "object" &&
        config.env !== null &&
        !Array.isArray(config.env)
          ? { ...(config.env as Record<string, unknown>) }
          : {};
      env.ANTHROPIC_API_KEY = { type: "plain", value: "" };
      config.env = env;
    }
    return config;
  }

  function buildSetupRuntimeConfig(existingAgent?: Agent, bindingOverride?: AiConnectionBinding) {
    const savedAgent = existingAgent ?? restoredSetup;
    const runtimeConfig = buildOnboardingAgentRuntimeConfig(
      savedAgent?.companyId === createdCompanyId ? savedAgent.runtimeConfig : {},
      { preserveExisting: Boolean(existingAgent) },
    );
    const binding = bindingOverride ?? managedBindingForStep();
    return { ...runtimeConfig, ...(binding ? { aiConnection: binding } : {}) };
  }

  const setupSnapshot = (step === 3 || step === 4) && setupPrepared && setupAgentId && !createdAgentId && !loading
    ? JSON.stringify({ name: agentName.trim() || AGENT_ROLE_LABELS[agentRole], appearance: agentAppearance,
      ...(sourceSelected && (activeManagedHarness || runnerDiscoveryReady)
        ? activeManagedHarness
          ? {
              adapterType: activeManagedHarness.baseHarness,
              runner: "auto",
              adapterConfig: buildManagedAiHarnessAdapterConfig(activeManagedHarness),
              defaultEnvironmentId: resolvedLoginEnvironmentId,
              runtimeConfig: buildSetupRuntimeConfig(undefined, managedAiHarnessBinding(activeManagedHarness)),
              metadata: { ...restoredSetup?.metadata, setupAdapterPending: false },
            }
          : {
              adapterType: requestAdapterType, ...(isAntigravity ? {} : { runner }),
              adapterConfig: buildAdapterConfig(),
              defaultEnvironmentId: resolvedLoginEnvironmentId, runtimeConfig: buildSetupRuntimeConfig(),
              metadata: { ...restoredSetup?.metadata, setupAdapterPending: false },
            }
        : {}),
    })
    : null;
  useEffect(() => {
    if (!setupSnapshot || !setupAgentId || !createdCompanyId) return;
    const companyId = createdCompanyId;
    const id = setupAgentId;
    const save = () => {
      setupSave.current = setupSave.current.catch(() => {}).then(async () => {
        if (!stillTheSameCompany(companyId) || hiringAgentRef.current !== null) return;
        const saved = await agentsApi.update(id, JSON.parse(setupSnapshot), companyId);
        if (!stillTheSameCompany(companyId)) return;
        await queryClient.cancelQueries({ queryKey: queryKeys.agents.detail(id) });
        queryClient.setQueryData(queryKeys.agents.detail(id), saved);
      });
      void setupSave.current.catch(cause => {
        if (stillTheSameCompany(companyId)) setError(cause instanceof Error ? cause.message : "Could not save agent setup.");
      });
    };
    if (step !== 3) { save(); return; }
    const timer = setTimeout(save, 400);
    return () => clearTimeout(timer);
  }, [setupSnapshot, setupAgentId, createdCompanyId, step]);

  async function runAdapterEnvironmentTest(
    adapterConfigOverride?: Record<string, unknown>,
    appliedStoredClaudeLoginBinding = false,
    isCurrent = () => true,
    onQualifiedConfig?: (config: Record<string, unknown>, adapters: AdapterInfo[], environmentId: string | null) => void,
    existingAgent?: Agent,
    onTestedConfig?: (config: Record<string, unknown>) => void,
  ): Promise<AdapterEnvironmentTestResult | null> {
    if (!runnerDiscoveryReady) return null;
    if (!createdCompanyId) {
      setAdapterEnvError(
        "Create or select an organization before testing adapter environment."
      );
      return null;
    }
    const selection = adapterSetupSelectionRef.current;
    const savedAgent = existingAgent ?? restoredSetup;
    const selectionIsCurrent = () => isCurrent() && adapterSetupSelectionRef.current === selection;
    adapterEnvErrorSelectionRef.current = null;
    setAdapterEnvLoading(true);
    setAdapterEnvError(null);
    try {
      return await runOnboardingConnectionTest(async signal => {
        const testIsCurrent = () => selectionIsCurrent() && !signal.aborted;
        let environmentList: Environment[];
        let settings: InstanceSettings;
        let managedSandboxOnly: boolean;
        try {
          const [list, generalSettings, experimentalSettings] = await Promise.all([
            queryClient.ensureQueryData(companyEnvironmentsQuery(createdCompanyId)),
            queryClient.ensureQueryData({
              queryKey: queryKeys.instance.settings,
              queryFn: () => instanceSettingsApi.get(),
            }),
            queryClient.ensureQueryData({
              queryKey: queryKeys.instance.experimentalSettings,
              queryFn: () => instanceSettingsApi.getExperimental(),
            }),
          ]);
          environmentList = list;
          settings = generalSettings;
          managedSandboxOnly = experimentalSettings?.enableManagedSandboxOnly === true;
        } catch {
          if (!testIsCurrent()) return null;
          captureOnboardingStepFailed({
            step: "connect_model",
            reason: "environment_test_failed",
            provider: managedProvider ?? adapterType,
            method: credentialMode === "api" ? "api_key" : "subscription",
          });
          setAdapterEnvError(
            "Could not load environment settings to determine which environment to test in. Retry the test.",
          );
          return null;
        }
        // Mirror the server run-time resolution, including the managed-sandbox-only
        // redirect: when the resolution lands on the local environment and the
        // policy is on, probe the managed sandbox the real run uses instead. The
        // resolver throws when no managed sandbox is available, which the outer
        // catch surfaces as a fail-closed error rather than a local host probe.
        const environmentId = resolveAdapterTestEnvironmentId({
          agentDefaultEnvironmentId: savedAgent?.companyId === createdCompanyId ? savedAgent.defaultEnvironmentId : null,
          instanceDefaultEnvironmentId: settings?.defaultEnvironmentId ?? null,
          localDefaultEnvironmentId: resolveLocalDefaultEnvironmentId(environmentList),
          managedSandboxOnly,
          managedSandboxEnvironmentId: resolveManagedSandboxEnvironmentId(environmentList),
          // The policy hides the local environment, so an instance default that
          // still points at the hidden local row names no visible environment.
          // Pass the visible ids so the resolver redirects that stale local
          // default to the managed sandbox instead of sending the hidden local id.
          visibleEnvironmentIds: environmentList.map((environment) => environment.id),
          needsNoManagedSandbox: getCapabilities(adapterType).needsNoManagedSandbox === true,
        });
        if (!testIsCurrent()) return null;
        const selectedEnvironment = environmentList.find(environment => environment.id === environmentId);
        const selectedConfig = selectedEnvironment?.config;
        if (!createdAgentId && adapterType === "codex_local" && runner === "auto"
          && selectedEnvironment?.driver === "sandbox" && typeof selectedConfig?.image === "string"
          && /^[^\s@]+@sha256:[a-f0-9]{64}$/.test(selectedConfig.image)
          && !selectedConfig.snapshot && !selectedConfig.template && !selectedConfig.templateRef) {
          const availabilityKey = queryKeys.adapters.availability(createdCompanyId, environmentId);
          const adapters = await queryClient.fetchQuery({ queryKey: availabilityKey, staleTime: 0,
            queryFn: () => adaptersApi.list({ companyId: createdCompanyId, environmentId }, { signal }) });
          if (!testIsCurrent()) return null;
          const codex = adapters.find(adapter => adapter.type === "codex_local");
          const native = adapters.find(adapter => adapter.type === "paperclip_runner");
          if (!codex || (codex.defaultRunner !== "paperclip" && codex.defaultRunner !== "legacy")
            || !codex.supportedRunners?.includes(codex.defaultRunner)) {
            throw new Error("Could not confirm Codex runner availability for this environment. Retry setup.");
          }
          if (codex.defaultRunner !== "paperclip" && !codex?.disabled && !codex?.overriddenBuiltin
            && !native?.disabled && !native?.overriddenBuiltin) {
            const probe = await environmentsApi.probe(environmentId!, createdCompanyId, { signal });
            if (!testIsCurrent()) return null;
            if (probe.ok !== true || probe.details?.platformQualificationRecorded !== true
              || typeof probe.details.leaseId !== "string" || !probe.details.leaseId) {
              throw new Error(typeof probe.details?.platformQualificationDiagnostic === "string"
                ? probe.details.platformQualificationDiagnostic
                : probe.summary || "The environment's platform qualification could not be confirmed. Retry the connection probe.");
            }
            const refreshed = await queryClient.fetchQuery({ queryKey: availabilityKey, staleTime: 0,
              queryFn: () => adaptersApi.list({ companyId: createdCompanyId, environmentId }, { signal }) });
            if (!testIsCurrent()) return null;
            const refreshedCodex = refreshed.find(adapter => adapter.type === "codex_local");
            const defaultRunner = refreshedCodex?.defaultRunner;
            if ((defaultRunner !== "paperclip" && defaultRunner !== "legacy")
              || !refreshedCodex?.supportedRunners?.includes(defaultRunner)) {
              throw new Error("Could not confirm the environment's default runner. Retry setup.");
            }
          }
        }
        if (!testIsCurrent()) return null;
        const selection = { adapterType, runner, savedAgentId: createdAgentId,
          environment: environmentList.find(environment => environment.id === environmentId) };
        const qualified = await qualifyClaudeSetup({ ...selection,
          readAdapters: () => adaptersApi.list({ companyId: createdCompanyId, environmentId }, { signal }),
          probeEnvironment: () => environmentsApi.probe(environmentId!, createdCompanyId, { signal }),
          isCurrent: testIsCurrent,
        });
        if (!testIsCurrent() || (needsClaudeSetupQualification(selection) && !qualified)) return null;
        let testedConfig = adapterConfigOverride ?? buildAdapterConfig();
        if (qualified) {
          testedConfig = buildAdapterConfig(qualified.runner);
          if (appliedStoredClaudeLoginBinding) testedConfig.env = {
            ...(isEnvRecord(testedConfig.env) ? testedConfig.env : {}), ...buildFixedClaudeOAuthBinding(),
          };
          onQualifiedConfig?.(testedConfig, qualified.adapters, environmentId);
        }
        if (isAntigravity) {
          const explicitAntigravityModel = typeof testedConfig.model === "string" && testedConfig.model.trim()
            && !["auto", "default"].includes(testedConfig.model.trim().toLowerCase())
            ? testedConfig.model.trim()
            : "";
          let resolvedAntigravityModel = explicitAntigravityModel;
          if (!resolvedAntigravityModel) {
            const preferredCandidates = localLoginHealth.data?.onboardingModels?.antigravity_runtime ?? [];
            const binding = managedBindingForStep();
            if (credentialMode === "subscription" && binding) {
              const discovered = await agentsApi.adapterModels(createdCompanyId, "paperclip_runner", {
                provider: "acpx",
                acpxAgent: "antigravity",
                aiConnection: binding,
                environmentId,
                agentId: savedAgent?.companyId === createdCompanyId && savedAgent.pauseReason !== "setup" ? savedAgent.id : undefined,
              });
              if (!testIsCurrent()) return null;
              const preferred = preferredCandidates.find((candidate) => discovered.some((entry) => entry.id === candidate));
              resolvedAntigravityModel = preferred ?? discovered[0]?.id ?? antigravityCandidate?.model ?? "";
              if (!resolvedAntigravityModel) {
                throw new Error("No Google Antigravity models are available for this Google account.");
              }
            } else {
              resolvedAntigravityModel = preferredCandidates[0]
                ?? antigravityCandidate?.model
                ?? ANTIGRAVITY_GENERATED_MODEL_CATALOG.apiKey.defaultModelId;
            }
          }
          testedConfig = { ...testedConfig, model: resolvedAntigravityModel };
        }
        const testRunner = resolveOnboardingRunner({
          runner,
          existingAgent,
          adapterType,
          environmentDriver: selectedEnvironment?.driver,
        });
        const automaticSubscription = credentialMode === "subscription"
          && isOnboardingAdapterType(adapterType);
        const tested = await selectOnboardingModel({
          explicitModel: automaticSubscription && !createdAgentId ? undefined
            : typeof testedConfig.model === "string" ? testedConfig.model : undefined,
          candidates: automaticSubscription ? localLoginHealth.data?.onboardingModels?.[adapterType] : undefined,
          signal, isCurrent: testIsCurrent,
          probe: async selectedModel => {
            const config = selectedModel ? { ...testedConfig, model: selectedModel } : testedConfig;
            const result = await agentsApi.testEnvironment(createdCompanyId, requestAdapterType, {
              adapterConfig: config,
              ...(savedAgent?.companyId === createdCompanyId ? { agentId: savedAgent.id } : {}),
              ...(["codex_local", "claude_local"].includes(adapterType) && testRunner !== "auto" ? { runner: testRunner } : {}),
              ...(managedBindingForStep() ? { aiConnection: managedBindingForStep() } : {}), environmentId,
            }, { signal });
            return result;
          },
        });
        if (!tested || !testIsCurrent()) return null;
        const result = tested.result;
        if (tested.model) testedConfig = { ...testedConfig, model: tested.model };
        if (!blocksAgentCreate(result)) onTestedConfig?.(testedConfig);
        if (!testIsCurrent()) return null;
        if (blocksAgentCreate(result)) {
          captureOnboardingStepFailed({
            step: "connect_model",
            reason: "environment_test_failed",
            provider: managedProvider ?? adapterType,
            method: credentialMode === "api" ? "api_key" : "subscription",
          });
        }
        setAdapterEnvResult(result);
        adapterEnvResultAppliedStoredLoginRef.current = appliedStoredClaudeLoginBinding;
        return result;
      });
    } catch (err) {
      if (!selectionIsCurrent()) return null;
      captureOnboardingStepFailed({
        step: "connect_model",
        reason: "environment_test_failed",
        provider: managedProvider ?? adapterType,
        method: credentialMode === "api" ? "api_key" : "subscription",
      });
      adapterEnvErrorSelectionRef.current = selection || null;
      setAdapterEnvError(
        err instanceof Error ? err.message : "Adapter environment test failed"
      );
      return null;
    } finally {
      if (isCurrent()) setAdapterEnvLoading(false);
    }
  }

  // Step 1 → 3 ("Name your organization"): create the organization, then go
  // straight to the first agent. There is no mission step between them anymore.
  //
  // No goal is written here: the mission is collected later, in the chat with
  // the first agent, so writing an empty one now would only give the
  // organization a goal it did not choose.
  async function handleCreateCompany() {
    if (createdCompanyId) {
      setStep(3);
      return;
    }
    if (creatingCompanyRef.current) return;
    creatingCompanyRef.current = true;
    setLoading(true);
    setError(null);
    const companyIdAtStart = createdCompanyIdRef.current;
    try {
      const company = await companiesApi.create({ name: companyName.trim() });
      queryClient.invalidateQueries({ queryKey: queryKeys.companies.all });
      // Nothing was in hand when this started, so "unchanged" means still
      // nothing. A route that supplied a company while the request was open has
      // taken over the wizard, and adopting the company just created would
      // fight it — and would leave the customer on a company they never
      // navigated to.
      if (!canCommitCreatedCompany(companyIdAtStart, company.id)) return;
      setCreatedCompanyId(company.id);
      // Keep the mirror current rather than waiting for the next render:
      // anything downstream that asks `stillTheSameCompany` in this tick would
      // otherwise be told no.
      createdCompanyIdRef.current = company.id;
      setCreatedCompanyPrefix(company.issuePrefix);
      setSelectedCompanyId(company.id);
      setStep(3);
    } catch (err) {
      captureOnboardingStepFailed({
        step: "name_org",
        reason: "company_create_failed",
      });
      setError(err instanceof Error ? err.message : "Failed to create organization");
    } finally {
      creatingCompanyRef.current = false;
      setLoading(false);
    }
  }


  // Step 4 → 5 ("Give it a heartbeat"): verify the connected credential, hire the
  // lead agent + seed its instructions, then advance to Review.
  async function handleGiveHeartbeat(incomingConnection?: ProviderConnection) {
    if (!createdCompanyId) return;
    if (!setupPrepared && !createdAgentId) return;
    if (incomingConnection) connectedProviderRef.current = incomingConnection;
    if (!connectionModelReady) {
      setError("Choose a model for this gateway connection before connecting your agent.");
      return;
    }
    if (createdAgentId && connectedSelectionRef.current?.selection === connectionSelection) {
      setStep(5);
      return;
    }
    if (!runnerDiscoveryReady || hiringAgentRef.current !== null) return;
    const attempt = ++connectAttemptRef.current;
    const guardClaudeSetup = adapterType === "claude_local" && runner === "auto";
    const setupSelection = claudeSetupSelectionRef.current;
    activeClaudeQualification.current = guardClaudeSetup ? { attempt, selection: setupSelection } : null;
    const isCurrent = () => connectAttemptRef.current === attempt && stillTheSameCompany(createdCompanyId)
      && runnerSelectionRef.current === runnerSelectionKey
      && (!guardClaudeSetup || claudeSetupSelectionRef.current === setupSelection);
    hiringAgentRef.current = attempt;
    setLoading(true);
    setError(null);
    let qualifiedDiscovery: { adapters: AdapterInfo[]; environmentId: string | null } | undefined;
    try {
      const managedBinding = managedBindingForStep(incomingConnection);
      const existingAgent = createdAgentId ? await agentsApi.get(createdAgentId, createdCompanyId) : undefined;
      if (!isCurrent()) return;
      const saveEnvironment =
        (existingAgent?.defaultEnvironmentId
          ? loginEnvironmentList.find((environment) => environment.id === existingAgent.defaultEnvironmentId)
          : undefined) ?? resolvedLoginEnvironment;
      const saveRunner = resolveOnboardingRunner({
        runner,
        existingAgent,
        adapterType,
        environmentDriver: saveEnvironment?.driver,
      });
      const existingRunner = saveRunner === "auto" ? undefined : saveRunner;
      const updateRunner = resolveOnboardingUpdateRunner({
        runner,
        existingAgent,
        adapterType,
        environmentDriver: saveEnvironment?.driver,
      });
      const baseAdapterConfig = buildAdapterConfig(existingRunner, existingAgent, managedBinding);
      let storedClaudeLogin: ClaudeOAuthTokenStatusResponse | null = null;
      if (
        !managedBinding && adapterType === "claude_local" &&
        !adapterConfigHasAnthropicApiKey(baseAdapterConfig)
      ) {
        try {
          storedClaudeLogin = await agentsApi.getClaudeOAuthTokenStatus(createdCompanyId);
        } catch (err) {
          if (!(err instanceof ApiError) || err.status !== 404) throw err;
          storedClaudeLogin = null;
        }
        if (!isCurrent()) return;
      }
      const shouldApplyStoredClaudeLogin = storedClaudeLogin !== null;
      let hireAdapterConfig = shouldApplyStoredClaudeLogin
        ? {
            ...baseAdapterConfig,
            env: {
              ...(isEnvRecord(baseAdapterConfig.env) ? baseAdapterConfig.env : {}),
              ...buildFixedClaudeOAuthBinding(),
            },
          }
        : baseAdapterConfig;

      const cachedUsable =
        credentialMode !== "subscription" &&
        (!isAntigravity || Boolean(hireAdapterConfig.model)) &&
        !needsClaudeSetupQualification({ adapterType, runner, savedAgentId: createdAgentId, environment: resolvedLoginEnvironment }) &&
        adapterEnvResult &&
        adapterEnvResultAppliedStoredLoginRef.current === shouldApplyStoredClaudeLogin &&
        !blocksAgentCreate(adapterEnvResult)
          ? adapterEnvResult
          : null;
      const result =
        cachedUsable ??
        (await runAdapterEnvironmentTest(hireAdapterConfig, shouldApplyStoredClaudeLogin, isCurrent,
          (config, adapters, environmentId) => { hireAdapterConfig = config; qualifiedDiscovery = { adapters, environmentId }; }, existingAgent, config => { hireAdapterConfig = config; }));
      if (!result || !isCurrent()) return;
      if (blocksAgentCreate(result)) {
        const nativeConnectionError = ["codex_local", "claude_local", "antigravity_runtime"].includes(adapterType) && result.adapterType === "paperclip_runner"
          ? result.checks.find(check => check.level === "error")?.message : undefined;
        setError(
          nativeConnectionError || (result.status === "fail"
            ? managedRuntime
              ? "Paperclip couldn't finish connecting this agent. Try connecting again."
              : "The environment test failed. Fix the reported checks before you hire this agent."
            : "No working authentication was found. Fix the reported checks before you hire this agent."),
        );
        return;
      }

      if (!agentRole || !isCurrent()) return;

      const hireName = agentName.trim() || AGENT_ROLE_LABELS[agentRole];
      if (createdAgentId && existingAgent) {
        await setupSave.current.catch(() => {});
        if (!isCurrent()) return;
        await agentsApi.update(createdAgentId, {
          adapterType: requestAdapterType,
          adapterConfig: hireAdapterConfig,
          ...(updateRunner ? { runner: updateRunner } : {}),
          runtimeConfig: buildSetupRuntimeConfig(existingAgent, managedBinding),
        }, createdCompanyId);
        if (!isCurrent()) return;
        rememberConnectedSelection(createdAgentId);
        void queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(createdCompanyId) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(createdAgentId) });
        setStep(5);
        return;
      }

      const existingAgents = setupAgentId ? null : await agentsApi.list(createdCompanyId).catch(() => null);
      if (!isCurrent()) return;
      const existing = existingAgents?.find(
        (agent) =>
          agent.id !== setupAgentId &&
          agent.name.trim().toLowerCase() === hireName.toLowerCase() &&
          agentHarnessType(agent.adapterType, agent.adapterConfig) === agentHarnessType(adapterType, hireAdapterConfig),
      );
      if (existing) {
        if (!isCurrent()) return;
        setCreatedAgentId(existing.id);
        setAgentAppearance(resolveAgentAppearance(existing.appearance, existing.id));
        queryClient.invalidateQueries({
          queryKey: queryKeys.agents.list(createdCompanyId)
        });
        setStep(5);
        return;
      }

      await setupSave.current.catch(() => {});
      if (!isCurrent()) return;
      const hire = await agentsApi.hire(createdCompanyId, {
        ...(setupAgentId ? { setupAgentId } : {}),
        name: hireName,
        appearance: agentAppearance,
        role: agentRole,
        ...(restoredSetup?.companyId === createdCompanyId ? { reportsTo: restoredSetup.reportsTo } : {}),
        adapterType: requestAdapterType,
        adapterConfig: hireAdapterConfig,
        ...(["codex_local", "claude_local"].includes(adapterType) && runner !== "auto" ? { runner } : {}),
        ...(shouldApplyStoredClaudeLogin ? { applyStoredClaudeLogin: true } : {}),
        onboardingFirstAgent: true,
        ...(restoredSetup?.companyId === createdCompanyId && restoredSetup.defaultEnvironmentId ? { defaultEnvironmentId: resolvedLoginEnvironmentId } : {}),
        runtimeConfig: buildSetupRuntimeConfig(undefined, managedBinding),
      });
      if (!isCurrent()) return;
      if (hire.approval) {
        await approvalsApi.approve(
          hire.approval.id,
          "Approved during onboarding first-agent setup."
        );
        queryClient.invalidateQueries({
          queryKey: queryKeys.approvals.list(createdCompanyId)
        });
      }
      const agent = hire.agent;
      queryClient.invalidateQueries({
        queryKey: queryKeys.agents.list(createdCompanyId)
      });

      if (!isCurrent()) return;
      setCreatedAgentId(agent.id);
      rememberConnectedSelection(agent.id);
      setStep(5);
    } catch (err) {
      if (!isCurrent()) return;
      captureOnboardingStepFailed({
        step: "connect_model",
        reason: "agent_create_failed",
        provider: managedProvider ?? adapterType,
        method: credentialMode === "api" ? "api_key" : "subscription",
      });
      setError(err instanceof Error ? err.message : "Failed to create agent");
    } finally {
      if (hiringAgentRef.current === attempt) hiringAgentRef.current = null;
      if (activeClaudeQualification.current?.attempt === attempt) activeClaudeQualification.current = null;
      if (isCurrent()) {
        if (qualifiedDiscovery) queryClient.setQueryData(
          queryKeys.adapters.availability(createdCompanyId, qualifiedDiscovery.environmentId), qualifiedDiscovery.adapters,
        );
        setLoading(false);
      }
    }
  }

  async function handleConnectManagedHarness(
    managed: ManagedAiHarnessOption,
    options?: { skippedConnectStep?: boolean },
  ) {
    if (!createdCompanyId || loading) return;
    const companyId = createdCompanyId;
    const attempt = ++connectAttemptRef.current;
    hiringAgentRef.current = attempt;
    const isCurrent = () => stillTheSameCompany(companyId) && connectAttemptRef.current === attempt;
    setLoading(true);
    setError(null);
    const hireName = agentName.trim() || AGENT_ROLE_LABELS[agentRole];
    const managedConfig = buildManagedAiHarnessAdapterConfig(managed);
    const managedBinding = managedAiHarnessBinding(managed);
    try {
      if (createdAgentId) {
        const existingAgent = await agentsApi.get(createdAgentId, companyId);
        if (!isCurrent()) return;
        await agentsApi.update(
          createdAgentId,
          {
            name: hireName,
            appearance: agentAppearance,
            adapterType: managed.baseHarness,
            runner: "auto",
            adapterConfig: managedConfig,
            ...(restoredSetup?.companyId === companyId && restoredSetup.defaultEnvironmentId
              ? { defaultEnvironmentId: resolvedLoginEnvironmentId }
              : {}),
            runtimeConfig: buildSetupRuntimeConfig(existingAgent, managedBinding),
          },
          companyId,
        );
        if (!isCurrent()) return;
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) });
        setConnectAnalyticsOverride({
          outcome: "api_key",
          adapterType: managed.baseHarness,
          provider: managed.slug,
        });
        setStep4SkippedForManagedHarness(Boolean(options?.skippedConnectStep));
        setStep(5);
        return;
      }

      await setupCreationRef.current.catch(() => {});
      await setupSave.current.catch(() => {});
      if (!isCurrent()) return;
      const resolvedSetupAgentId = setupAgentIdRef.current;
      const hire = await agentsApi.hire(companyId, {
        ...(resolvedSetupAgentId ? { setupAgentId: resolvedSetupAgentId } : {}),
        name: hireName,
        appearance: agentAppearance,
        role: agentRole,
        ...(restoredSetup?.companyId === companyId ? { reportsTo: restoredSetup.reportsTo } : {}),
        adapterType: managed.baseHarness,
        adapterConfig: managedConfig,
        onboardingFirstAgent: true,
        ...(restoredSetup?.companyId === companyId && restoredSetup.defaultEnvironmentId
          ? { defaultEnvironmentId: resolvedLoginEnvironmentId }
          : {}),
        runtimeConfig: buildSetupRuntimeConfig(undefined, managedBinding),
      });
      if (!isCurrent()) return;
      if (hire.approval) {
        await approvalsApi.approve(
          hire.approval.id,
          "Approved during onboarding first-agent setup.",
        );
        queryClient.invalidateQueries({ queryKey: queryKeys.approvals.list(companyId) });
      }
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) });
      setCreatedAgentId(hire.agent.id);
      setConnectAnalyticsOverride({
        outcome: "api_key",
        adapterType: managed.baseHarness,
        provider: managed.slug,
      });
      setStep4SkippedForManagedHarness(Boolean(options?.skippedConnectStep));
      setStep(5);
    } catch (err) {
      if (!isCurrent()) return;
      captureOnboardingStepFailed({
        step: "connect_model",
        reason: "agent_create_failed",
        companyId,
        provider: managed.slug,
        adapterType: managed.baseHarness,
      });
      setError(err instanceof Error ? err.message : "Failed to create agent");
    } finally {
      if (hiringAgentRef.current === attempt) hiringAgentRef.current = null;
      if (isCurrent()) setLoading(false);
    }
  }

  async function handleUnsetAnthropicApiKey() {
    if (!createdCompanyId || unsetAnthropicLoading) return;
    setUnsetAnthropicLoading(true);
    setError(null);
    setAdapterEnvError(null);
    setForceUnsetAnthropicApiKey(true);

    const configWithUnset = (() => {
      const config = buildAdapterConfig();
      const env =
        typeof config.env === "object" &&
        config.env !== null &&
        !Array.isArray(config.env)
          ? { ...(config.env as Record<string, unknown>) }
          : {};
      env.ANTHROPIC_API_KEY = { type: "plain", value: "" };
      config.env = env;
      return config;
    })();

    try {
      if (createdAgentId) {
        await agentsApi.update(
          createdAgentId,
          { adapterConfig: configWithUnset },
          createdCompanyId
        );
        queryClient.invalidateQueries({
          queryKey: queryKeys.agents.list(createdCompanyId)
        });
      }

      const result = await runAdapterEnvironmentTest(configWithUnset);
      if (result?.status === "fail") {
        setError(
          "Retried with ANTHROPIC_API_KEY unset in adapter config, but the environment test is still failing."
        );
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Failed to unset ANTHROPIC_API_KEY and retry."
      );
    } finally {
      setUnsetAnthropicLoading(false);
    }
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    // Something nearer the key already dealt with it. The company-name field
    // handles Enter itself and does not check for a modifier, so Cmd+Enter in
    // that field reaches both handlers — and both would start creating a
    // company. The `loading` guard below cannot catch that: `setLoading(true)`
    // has not landed while the same event is still bubbling, so the second
    // caller reads the value the first one has not written yet. Two companies,
    // one keystroke.
    if (e.defaultPrevented) return;
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      // Every button below is disabled while a request is in flight. The
      // keyboard has to honour the same rule, or a second Enter re-enters a
      // handler whose guard is a piece of state the first one has not set
      // yet — two organizations for one name, two agents for one hire.
      if (loading) return;
      if (step === 1 && companyName.trim()) {
        captureOnboardingStepSubmitted({ step: "name_org", via: "enter", companyId: createdCompanyId });
        void handleCreateCompany();
      } else if (step === 3 && agentName.trim()) {
        if (isFreeInferenceOnboarding && cloudTrialStatusLoading) return;
        captureOnboardingStepSubmitted({ step: "create_agent", via: "enter", companyId: createdCompanyId });
        if (isFreeInferenceOnboarding) {
          void handleStartWithCloudTrial({ launchToChat: true });
        } else if (isManagedHarnessAutoOnboarding && autoAssignManagedHarness) {
          void handleConnectManagedHarness(autoAssignManagedHarness, { skippedConnectStep: true });
        } else {
          setStep(4);
        }
      }
      else if (step === 4 && sourceSelected && agentName.trim() && step4PrimarySubmitRef.current) {
        lastStep4EnterAtRef.current = Date.now();
        captureOnboardingStepSubmitted({ step: "connect_model", via: "enter", companyId: createdCompanyId });
        step4PrimarySubmitRef.current();
      } else if (step === 5) handleLaunchToChat();
    }
  }

  if (!effectiveOnboardingOpen) return null;

  // The arc strip stands in for the full-length bar only when the run began on
  // the arc — the Cloud-first path, where the company already exists and step 1
  // never happens. A run that started at step 1 keeps one continuous count.

  // Back lands on whatever came before this step *for this run*, which is not
  // always `step - 1`. The run goes 1 → 3 (there is no mission step 2 between
  // naming the organization and naming the agent), so the agent step walks
  // back to step 1 rather than to a screen the customer never saw.
  function backStepFrom(current: Step): Step {
    if (current === 3) return 1;
    if (current === 5 && skipConnectStepToReview) return 3;
    return (current - 1) as Step;
  }

  const isAgentArcStep = agentArcStepFor(step) !== null;
  /**
   * True when the organization was named in Cloud rather than here.
   *
   * `enableManagedSandboxOnly` is the cloud-tenant shape — the connect step
   * already resolves its login environment through it. A tenant wearing it did
   * not ask for the organization's name, because Cloud did, so the walk the
   * customer is on is four steps and this is the second.
   *
   * A self-hosted run that enters at the agent step is a different case with
   * the same `entryStep`: an existing company that has no agents yet. There was
   * no naming screen before it, so its walk really is three, and it keeps the
   * shorter strip.
   */
  const enteredFromCloud = experimentalSettingsForLogin?.enableManagedSandboxOnly === true;
  const showsAgentArcStepper = isAgentArcStep && entryStep >= 3 && !enteredFromCloud;

  const launchStateIncomplete = step === 5 && (!createdCompanyId || !createdAgentId);
  /**
   * Whether the step hand-off plays out. Under reduced motion — and where the
   * platform cannot be asked, which `beatDelay` reads the same way — the next
   * step's content simply takes the departing one's place: a sequence that
   * holds the screen for a departure nobody sees is just a slower screen.
   */
  const stepHandoff = beatDelay(1) > 0;
  const heroRoomTarget = step === 1 || !arrived ? heroRoomMotion.closed : arrival && lastStep.current === entryStep ? heroRoomArrival : heroRoomMotion.open;
  const capsuleTarget = step === 1 || !arrived ? capsuleRoomExit : step === 3 && stepHandoff && lastStep.current === 1 ? capsuleRoomEnter : capsuleHeroMotion.animate;
  const visibleError = error ?? (launchStateIncomplete ? INCOMPLETE_ONBOARDING_STATE_MESSAGE : null);

  return (
    <Dialog
      open={effectiveOnboardingOpen}
      onOpenChange={(open) => {
        if (!open) {
          handleClose();
        }
      }}
    >
      <DialogPortal>
        {/* Plain div instead of DialogOverlay — Radix's overlay wraps in
            RemoveScroll which blocks wheel events on our custom (non-DialogContent)
            scroll container. A plain div preserves the background without scroll-locking. */}
        <div className="fixed inset-0 z-50 bg-background" />
        {/* A deliberate hook for "the wizard mounted".

            The tests that assert it opens used to prove it by finding any text
            in the document — which, with the front door mocked to null in that
            suite, was only ever the close button's screen-reader label. Removing
            the button took the proof with it, and those tests would have gone on
            passing indefinitely if it had stayed. A named anchor says what they
            mean rather than depending on whatever happens to render. */}
        <div
          data-testid="onboarding-wizard"
          className="fixed inset-0 z-50 flex"
          onKeyDown={handleKeyDown}
        >
          {/* Form column — the wizard opens directly on step 1, so there is no
              front-door choice ahead of it, and it fills the width on every
              step (the mission step's half-width split is gone). */}
          <div className="w-full flex flex-col overflow-y-auto">
            <div
              className={cn(
                // my-auto, not items-center on the column: they look identical
                // until a step is taller than the window, where centring by
                // alignment overflows in both directions and the top cannot be
                // scrolled to. Auto margins collapse to zero with no free space.
                "mx-auto my-auto shrink-0",
                // No card. The steps sit on the page ground rather than in a
                // bordered, filled frame — the frame was drawing a box around
                // content that is already the only thing on screen, and its
                // edge competed with the tiles' own strokes. The two branches
                // now differ only in measure. One element styled two ways, not
                // two wrappers, so the step content below renders exactly once.
                // Step 1 takes the arc's measure too. Its footer is now the
                // same pair, and a pair styled identically but sitting 96px
                // narrower than the next screen's makes the whole frame jump on
                // Continue — which is the thing that read as "off" to begin
                // with, and is more obvious once the buttons match.
                // 40px sides, so the column inside the 560px frame is 480px:
                // the measure the connect sequence is drawn to. The arc shares
                // one shell, so the other steps take that measure rather than
                // sitting narrower than the step between them.
                //
                // It has been both ways, and the objection that moved it last
                // time has not been retested since it moved back. A 64px inset
                // (a 432px column) was chosen because at the wider measure the
                // two model tiles stretch and the name field sits under a
                // question far narrower than itself. The connect step is now
                // drawn to 480px, so the shell followed it. If step 1 or step 3
                // reads loose, that is the reason and this is the line — but
                // narrowing the shell again would put the connect step back out
                // of step with its own design, so the fix would belong in those
                // steps' own content rather than here.
                isAgentArcStep || step === 1
                  ? "w-(--sz-560px) max-w-full px-8 py-10 sm:px-10 sm:py-11"
                  : "w-full max-w-md px-8 py-12",
                step === 4 && "pb-8 sm:pb-9",
              )}
            >
              {/* Full-length progress bar (brand .wsteps/.wstep) — segment N
                  filled once step ≥ N. Completed segments jump back.
                  Hidden for a run that entered on the agent arc: the arc strip
                  below counts that run's three steps, and showing both put two
                  progress bars on the same screen. A run that started at step 1
                  keeps this one throughout, so its count never restarts.

                  Step 2 is absent: onboarding no longer asks for the mission, so
                  a segment for it would be one the run can never fill, and the
                  count would visibly skip from 1 to 3. */}
              {!showsAgentArcStepper && (
                <Stepper
                  step={
                    isFreeInferenceOnboarding
                      ? (step === 1 ? 1 : 2)
                      : skipConnectStepToReview
                        ? (step === 1 ? 1 : step === 3 ? 2 : 3)
                        : onboardingStepPositionFor(step)
                  }
                  total={
                    isFreeInferenceOnboarding
                      ? 2
                      : skipConnectStepToReview
                        ? 3
                        : ONBOARDING_WIZARD_STEPS.length
                  }
                  labels={
                    isFreeInferenceOnboarding
                      ? (["Name your organization", "Create your first agent"] as const)
                      : skipConnectStepToReview
                        ? (["Name your organization", "Create your first agent", "Review"] as const)
                        : onboardingStepLabels
                  }
                  canJumpToStep={(target) => {
                    const targetSteps = isFreeInferenceOnboarding
                      ? [1, 3]
                      : skipConnectStepToReview
                        ? [1, 3, 5]
                        : ONBOARDING_WIZARD_STEPS;
                    return canJumpToOnboardingStep({
                      targetStep: targetSteps[target - 1]!,
                      currentStep: step,
                      entryStep,
                    });
                  }}
                  onJumpToStep={(target) => {
                    const targetSteps = isFreeInferenceOnboarding
                      ? [1, 3]
                      : skipConnectStepToReview
                        ? [1, 3, 5]
                        : ONBOARDING_WIZARD_STEPS;
                    navigateToStep(targetSteps[target - 1]! as Step, "step_indicator");
                  }}
                />
              )}

              {/* The agent arc's progress strip. Numbered 1–3 over the wizard's
                  steps 3–5, because company creation already happened in Cloud
                  and the mission step is skipped when it did. */}
              {showsAgentArcStepper && !isFreeInferenceOnboarding && (
                <Stepper
                  step={skipConnectStepToReview ? (step === 3 ? 1 : 2) : agentArcStepFor(step)!}
                  total={skipConnectStepToReview ? 2 : undefined}
                  labels={
                    skipConnectStepToReview
                      ? (["Create your first agent", "Review"] as const)
                      : agentArcStepLabels
                  }
                  canJumpToStep={(target) => {
                    const targetSteps = skipConnectStepToReview ? [3, 5] : AGENT_ARC_WIZARD_STEPS;
                    return canJumpToOnboardingStep({
                      targetStep: targetSteps[target - 1]!,
                      currentStep: step,
                      entryStep,
                    });
                  }}
                  onJumpToStep={(target) => {
                    const targetSteps = skipConnectStepToReview ? [3, 5] : AGENT_ARC_WIZARD_STEPS;
                    navigateToStep(targetSteps[target - 1]! as Step, "step_indicator");
                  }}
                />
              )}

              {/* The hero, above the heading: one character held in the same tree
                  slot across steps 3–5, so React reuses the DOM node and moving
                  between steps never replays the entrance. It is dormant while
                  the agent is being specified and wakes on Review. */}
              {(step === 1 || (step >= 3 && step <= 5)) && (
                // reducedMotion="user" defers to the OS setting, so the hero
                // arrives in place for anyone who asked for less movement. The
                // token layer zeroes the CSS durations; this covers the JS half.
                <MotionConfig reducedMotion="user">
                  {/* mb-6 continues the prototype's single rhythm past this
                      block: it groups the hero and heading, and the step's own
                      controls sit a step below on the same spacing. */}
                  {/* The gap under the agent — its name to the step's title —
                      is tighter than the step's other rows on purpose. The name
                      labels the character directly above it, so the two read as
                      one object; at the full row rhythm the name floated between
                      the character and the title and belonged to neither. 24px
                      against the 36px used elsewhere, a little over a third
                      less. `mb-9` still holds the block off the step content. */}
                  <div className="mb-9">
                    {/* The hero's room. Closed on the naming step — there is
                        no agent yet — and opened by the hand-off into the
                        agent step, the capsule springing up inside it as it
                        grows. The 24px under the name lives inside the room so
                        a closed room takes no space. A reload straight onto
                        the arc mounts it open, as before. */}
                    <motion.div
                      className="overflow-hidden"
                      initial={false}
                      animate={heroRoomTarget}
                      aria-hidden={step === 1 || undefined}
                    >
                    <motion.div
                      initial={capsuleHeroMotion.initial}
                      animate={capsuleTarget}
                      transition={capsuleHeroMotion.transition}
                      className="flex flex-col items-center gap-2 pb-6"
                    >
                      {/* Dozing and gray until the agent is actually hired.
                          Review is the first step where one exists, so that is
                          where it wakes and takes its colour — the arc's
                          payoff, not a flourish along it. The sequence itself
                          is the studio's export; see OnboardingCharacter. */}
                      <div className="relative size-(--sz-160px)">
                        <OnboardingCharacter appearance={agentAppearance} awake={step === 5} className="size-full" />
                      </div>
                      <AgentPreview agentName={agentName} agentRole="" />
                    </motion.div>
                    </motion.div>

                    <OnboardingHeading
                      center
                      // Keyed by step so the new words fade in where the old
                      // ones stood. Entrance only: the h1 keeps its line the
                      // whole time, so nothing below it moves for the swap.
                      title={
                        <motion.span key={step} {...titleSwapMotion} className="inline-block">
                          {step === 1
                            ? "What is the name of your organization?"
                            : step === 3
                              ? "Create your first agent"
                              : step === 4
                                ? connectModelHeading
                                : "Let's get started..."}
                        </motion.span>
                      }
                    />
                    {/* The lede lives outside the heading primitive so its
                        room can open and close. The agent step carries none,
                        as the prototype has it: the capsule and the heading
                        say what this is, and a sentence restating it only
                        pushes the fields down. The 8px gap sits inside the
                        clipped box so a closed lede takes no space at all.
                        The naming step carries none either: the question is
                        the whole screen, and Cloud's naming step (which most
                        walkers see instead) is drawn the same way. */}
                    <motion.div
                      className="overflow-hidden text-center"
                      initial={false}
                      animate={step === 1 || step === 3 ? ledeMotion.closed : ledeMotion.open}
                      aria-hidden={step === 1 || step === 3 || undefined}
                    >
                      <p className="pt-2 text-base leading-relaxed text-muted-foreground">
                        <motion.span key={step} {...titleSwapMotion} className="inline-block">
                          {step === 4
                            ? "Paperclip works with your subscription or API keys."
                            : `${agentName.trim() || "Your first agent"} is ready to work!`}
                        </motion.span>
                      </p>
                    </motion.div>
                  </div>
                </MotionConfig>
              )}

              {/* Step content */}
              {/* Steps 1, 3 and 4 hand their content over inside one presence:
                  the departing step fades and gives its room back before the
                  next opens its own, so the footer slides rather than jumps.
                  See stepContentMotion. */}
              {/* `initial` only for an arrival: the step's content opens its
                  room with the hero's instead of being there already. */}
              <AnimatePresence mode={stepHandoff ? "wait" : "sync"} initial={arrival}>
              {/* Step 1: name the organization — the wizard's first screen now
                  that the Build / Grow front door is gone. Its heading and
                  welcome sit in the shared block above, so the walk into the
                  agent step swaps words rather than screens. The field is the
                  agent step's field: same label, same filled surface, same
                  measure — the two questions the wizard asks present the same
                  target. */}
              {step === 1 && (
                <motion.div key="step-1" {...stepContentMotion} exit={stepHandoff ? stepContentMotion.exit : undefined} className="mx-auto flex w-full flex-col gap-9">
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="onboarding-company-name">Name</Label>
                    <Input
                      id="onboarding-company-name"
                      aria-describedby="onboarding-company-name-hint"
                      className="h-(--sz-44px) rounded-lg border-transparent bg-muted shadow-none dark:bg-muted"
                      placeholder="e.g. Acme Co., Marketing department, Bob's team"
                      value={companyName}
                      onChange={(e) => setCompanyName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && companyName.trim()) {
                          e.preventDefault();
                          void handleCreateCompany();
                        }
                      }}
                      autoFocus
                    />
                    <p id="onboarding-company-name-hint" className="text-sm text-muted-foreground">
                      You can always change this later
                    </p>
                  </div>
                </motion.div>
              )}

              {/* Step 3: the name, and only the name. The role picker went with
                  the question it was asking — a customer naming their first
                  agent is describing what it does, and the placeholder carries
                  the range of answers that fit. Hiring uses the neutral
                  `general` role; a specific one can be set later, where there
                  is context to choose it in. */}
              {step === 3 && (
                <motion.div key="step-3" {...stepContentMotion} exit={stepHandoff ? stepContentMotion.exit : undefined} className="mx-auto flex w-full flex-col gap-9">
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="onboarding-agent-name">Agent name</Label>
                    {/*
                      Filled, not outlined, and the column's full width — the
                      same field the naming step before the hand-off draws.
                      `bg-muted` is the design's field surface; the default
                      Input is a hairline border over `bg-input/30`, which on
                      this ground reads as an empty outline rather than a place
                      to type. The border is kept but made transparent so the
                      focus ring, which colours the border, still has one.
                    */}
                    <Input
                      id="onboarding-agent-name"
                      className="h-(--sz-44px) rounded-lg border-transparent bg-muted shadow-none dark:bg-muted"
                      placeholder="e.g. Chief of staff"
                      value={agentName}
                      onChange={(e) => setAgentName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.nativeEvent.isComposing && agentName.trim()) {
                          e.preventDefault();
                          if (isFreeInferenceOnboarding) {
                            if (cloudTrialStatusLoading) return;
                            void handleStartWithCloudTrial({ launchToChat: true });
                          } else if (isManagedHarnessAutoOnboarding && autoAssignManagedHarness) {
                            void handleConnectManagedHarness(autoAssignManagedHarness, { skippedConnectStep: true });
                          } else {
                            setStep(4);
                          }
                        }
                      }}
                      autoFocus
                    />
                  </div>
                </motion.div>
              )}

              {/* Step 4: Connect a model — pick a provider first, then authenticate with subscription or API key */}
              {step === 4 && (
                <motion.div key="step-4" {...stepContentMotion} exit={stepHandoff ? stepContentMotion.exit : undefined} className="space-y-6">
                  {canUseCloudTrialStarter && !sourceSelected && (
                    <div className="rounded-xl border border-border bg-card p-4 shadow-xs space-y-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="space-y-1">
                          <div className="flex items-center gap-2">
                            <Sparkles className="size-4 text-primary" />
                            <span className="text-sm font-semibold text-foreground">
                              Start right away
                            </span>
                            <Badge variant="secondary" className="rounded-full text-xs">
                              {resolvedCloudTrialModel?.split("/").pop() ?? "Starter"}
                            </Badge>
                          </div>
                          <p className="text-xs text-muted-foreground">
                            Try Paperclip right away without connecting an account. We’ll ask you to connect a model provider when it’s time to continue.
                          </p>
                        </div>
                        <Button
                          size="sm"
                          onClick={() => void handleStartWithCloudTrial()}
                          disabled={startingCloudTrial || loading}
                          className="shrink-0"
                        >
                          {startingCloudTrial ? (
                            <>
                              <Loader2 className="size-3.5 mr-1.5 animate-spin" />
                              Starting…
                            </>
                          ) : (
                            <>
                              Start free
                              <ArrowRight className="size-3.5 ml-1.5" />
                            </>
                          )}
                        </Button>
                      </div>
                    </div>
                  )}
                  <OnboardingStepBannerSlot
                    step={step}
                    companyId={createdCompanyId}
                    companyPrefix={createdCompanyPrefix}
                    isMobile={mobileOnboardingViewport}
                    hasSelectedSource={sourcePicked}
                    hasSetupAgent={Boolean(setupAgentId)}
                    hasCreatedAgent={Boolean(createdAgentId)}
                    dismissed={Boolean(createdCompanyId && desktopNudgeDismissedFor === createdCompanyId)}
                    onDismiss={() => {
                      if (createdCompanyId) setDesktopNudgeDismissedFor(createdCompanyId);
                      modelSourceContainer.current?.querySelector<HTMLElement>('[role="radio"]')?.focus();
                    }}
                    onActiveChange={setPluginStepBannerActive}
                  />
                  <div ref={modelSourceContainer}>
                    <ModelSourceTiles
                      label="Model source"
                      sources={[
                        ...managedHarnesses.map((managed) => ({
                          id: managed.choiceId,
                          label: managed.label,
                          icon: (
                            <AppLogo
                              name={managed.label}
                              brandKey={managed.slug}
                              logoUrl={managed.logoUrl}
                              darkLogoUrl={managed.darkLogoUrl}
                              size={24}
                              compact
                            />
                          ),
                        })),
                        ...recommendedAdapters.map((opt) => toCoreModelSourceTile(opt)),
                      ]}
                      mode={null}
                      selectedId={activeManagedHarness ? activeManagedHarness.choiceId : sourceSelected ? adapterType : null}
                      collapsed={sourceSelected}
                      onSelect={(id) => {
                        if (sourceSelected) return;
                        const managedPluginKey = parseManagedAiHarnessChoiceId(id);
                        if (managedPluginKey) {
                          const matched = managedHarnesses.find((item) => item.pluginKey === managedPluginKey);
                          if (!matched) return;
                          captureOnboardingModelSourceSelected({
                            adapterType: matched.baseHarness,
                            provider: matched.slug,
                            credentialMode: "api_key",
                            companyId: createdCompanyId,
                          });
                          setSelectedManagedHarnessKey(matched.pluginKey);
                          setSourcePicked(true);
                          setConnectPhase("ready");
                          setGatewayConnection(undefined);
                          connectedProviderRef.current = null;
                          setError(null);
                          setAdapterEnvResult(null);
                          setAdapterEnvError(null);
                          return;
                        }
                        captureOnboardingModelSourceSelected({
                          adapterType: id,
                          provider: aiProviderForAdapter(id) ?? id,
                          credentialMode: "subscription",
                          companyId: createdCompanyId,
                        });
                        setSelectedManagedHarnessKey(null);
                        setSourcePicked(true);
                        setAdapterType(id);
                        setCredentialMode("subscription");
                        setConnectPhase("loading");
                        setGatewayConnection(undefined);
                        connectedProviderRef.current = null;
                        setError(null);
                        setAdapterEnvResult(null);
                        setAdapterEnvError(null);
                        if (id !== adapterType) setRunner("auto");
                        if (id !== adapterType || (id === "codex_local" && model.startsWith("claude-"))) {
                          setModel("");
                        }
                      }}
                    />

                    {adapterRegistryLoaded && recommendedAdapters.length === 0 && managedHarnesses.length === 0 && (
                      <p role="status" className="text-sm text-muted-foreground">
                        Claude, Codex, Grok, and Antigravity are unavailable on this instance. Ask an administrator to enable one,
                        or exit setup and choose New Agent on the Agents page to use another provider.
                      </p>
                    )}

                    {!sourceSelected && createdCompanyId && (
                      <OnboardingCloudProviderSetup
                        companyId={createdCompanyId}
                        agentId={setupAgentId ?? undefined}
                        environmentId={resolvedLoginEnvironmentId ?? undefined}
                        disabled={loading || adapterEnvLoading}
                        onComplete={(binding) => {
                          const targetAdapter: ProviderAuthAdapterType =
                            binding.provider === "anthropic" ? "claude_local" : "codex_local";
                          setSelectedManagedHarnessKey(null);
                          setAdapterType(targetAdapter);
                          setRunner("auto");
                          setCredentialMode("api");
                          setSourcePicked(true);
                          setConnectPhase("ready");
                          setGatewayConnection({
                            companyId: createdCompanyId,
                            adapterType: targetAdapter,
                            binding,
                          });
                          setModel("");
                          setError(null);
                          setAdapterEnvResult(null);
                          setAdapterEnvError(null);
                        }}
                      />
                    )}
                  </div>

                  {sourceSelected && createdCompanyId && activeManagedHarness && (
                    <OnboardingManagedHarnessStep
                      managedHarness={activeManagedHarness}
                      preparingEnvironment={!setupPrepared && !createdAgentId && !setupError}
                      setupError={setupError}
                      loading={loading}
                      error={visibleError}
                      canSubmit={Boolean(agentName.trim())}
                      onPrimarySubmitRef={step4PrimarySubmitRef}
                      onBack={() => {
                        connectAttemptRef.current++;
                        hiringAgentRef.current = null;
                        setLoading(false);
                        setSelectedManagedHarnessKey(null);
                        setSourcePicked(false);
                        setConnectPhase("idle");
                        setError(null);
                      }}
                      onSubmit={() => {
                        if (Date.now() - lastStep4EnterAtRef.current > 250) {
                          captureOnboardingStepSubmitted({
                            step: "connect_model",
                            via: "button",
                            companyId: createdCompanyId,
                          });
                        }
                        void handleConnectManagedHarness(activeManagedHarness);
                      }}
                      onRetrySetup={() => {
                        setSetupError(false);
                        setError(null);
                        setSetupAttempt((n) => n + 1);
                      }}
                    />
                  )}

                  {sourceSelected && createdCompanyId && !activeManagedHarness && isOnboardingAdapterType(adapterType) && (
                    <ProviderAuthStep
                      key={createdCompanyId}
                      companyId={createdCompanyId}
                      adapterType={adapterType}
                      environmentId={candidateHostId}
                      canLogin={candidateSupportsPty}
                      requiresAgent={candidateRequiresAgent}
                      agentId={loginComputer.ownComputer ? loginAgentId ?? undefined : undefined}
                      loginHostPending={!loginComputer.ready}
                      loginComputerError={loginComputerError}
                      onRetryLoginComputer={() => void retryLoginComputer()}
                      retryingLoginComputer={retryingLoginComputer}
                      localEnvironment={resolvedLoginEnvironment?.driver === "local"}
                      preparingEnvironment={!setupPrepared && !createdAgentId && !setupError}
                      allowSavedCredentials={false}
                      setAsDefaultOnCreate
                      initialMethod={credentialMode}
                      showProviderHeader={false}
                      availableAdapterTypes={offeredSourceTypes}
                      onSwitchProvider={(target) => {
                        setAdapterType(target);
                        setRunner("auto");
                        setModel("");
                        setGatewayConnection(undefined);
                        connectedProviderRef.current = null;
                        setError(null);
                        setAdapterEnvResult(null);
                        setAdapterEnvError(null);
                      }}
                      openedClaudeSessionId={openedClaudeSessionId}
                      onOpenedClaudeSessionIdChange={setOpenedClaudeSessionId}
                      disabled={!runnerDiscoveryReady || (!setupPrepared && !createdAgentId && !setupError)}
                      externalBusy={loading || adapterEnvLoading}
                      externalProgressLabel={connectProgress}
                      externalError={visibleError}
                      externalApiKeyRejected={credentialMode === "api" && adapterEnvResult?.status === "fail"}
                      compactFooter={Boolean(showAdvancedSetup)}
                      onMethodChange={(from, to) => {
                        captureOnboardingCredentialModeSwitched({
                          fromMode: from === "api" ? "api_key" : "subscription",
                          toMode: to === "api" ? "api_key" : "subscription",
                          adapterType,
                          companyId: createdCompanyId,
                        });
                        setCredentialMode(to);
                        setGatewayConnection(undefined);
                        connectedProviderRef.current = null;
                        setError(null);
                        setAdapterEnvResult(null);
                        setAdapterEnvError(null);
                      }}
                      onActiveMethodSync={setCredentialMode}
                      onPhaseChange={setConnectPhase}
                      onOAuthEvent={(stage, phase) => {
                        captureOnboardingOAuthProgress({
                          stage,
                          provider: managedProvider ?? adapterType,
                          adapterType,
                          phase,
                          companyId: createdCompanyId,
                        });
                      }}
                      onApiKeySubmitted={({ usedSavedKey }) => {
                        captureOnboardingApiKeySubmitted({
                          provider: managedProvider ?? adapterType,
                          adapterType,
                          usedSavedKey,
                          companyId: createdCompanyId,
                        });
                      }}
                      onApiKeySaveFailed={() => {
                        captureOnboardingStepFailed({
                          step: "connect_model",
                          reason: "api_key_save_failed",
                          companyId: createdCompanyId,
                          provider: managedProvider ?? adapterType,
                          adapterType,
                          method: "api_key",
                        });
                      }}
                      onLoginFailed={() => {
                        captureOnboardingStepFailed({
                          step: "connect_model",
                          reason: "subscription_login_failed",
                          companyId: createdCompanyId,
                          provider: managedProvider ?? adapterType,
                          adapterType,
                          method: "subscription",
                        });
                      }}
                      onPrimarySubmitRef={step4PrimarySubmitRef}
                      apiCardInstructionOverride={
                        hasGatewaySelection || connectionModels
                          ? "Choose a model for your saved connection"
                          : undefined
                      }
                      apiCardOverride={
                        hasGatewaySelection || connectionModels ? (
                          <>
                            {hasGatewaySelection &&
                              (gatewayLookupFailed ? (
                                <>
                                  <p role="alert" className="text-sm text-destructive">
                                    Your saved gateway connection could not be loaded. Retry to choose a model and connect your agent.
                                  </p>
                                  <Button
                                    type="button"
                                    variant="outline"
                                    disabled={loading || adapterEnvLoading}
                                    onClick={() => {
                                      void connectionModelState.refresh();
                                    }}
                                  >
                                    Retry loading connection
                                  </Button>
                                </>
                              ) : (
                                <p role="status" className="text-sm text-muted-foreground">
                                  {connectionModelState.refreshing
                                    ? "Loading your saved gateway connection…"
                                    : "Gateway connection saved. Choose a model, then Connect to test it and finish setting up your agent."}
                                </p>
                              ))}
                            {connectionModels && (
                              <ModelDropdown
                                models={connectionModels.models}
                                value={model}
                                onChange={setModel}
                                open={modelOpen}
                                onOpenChange={setModelOpen}
                                allowDefault={false}
                                required
                                groupByProvider={false}
                                creatable
                                presentation="native"
                              />
                            )}
                            <Button
                              type="button"
                              variant="ghost"
                              disabled={loading || adapterEnvLoading}
                              onClick={() => {
                                setGatewayConnection(undefined);
                                setModel("");
                              }}
                            >
                              Use a different API key
                            </Button>
                          </>
                        ) : undefined
                      }
                      footerPrimaryOverride={
                        setupError
                          ? {
                              label: "Retry",
                              onClick: () => {
                                setSetupError(false);
                                setError(null);
                                setSetupAttempt((n) => n + 1);
                              },
                            }
                          : hasGatewaySelection
                            ? {
                                label: "Connect",
                                disabled: !connectionModelReady || loading || adapterEnvLoading,
                                onClick: () => {
                                  if (Date.now() - lastStep4EnterAtRef.current > 250) {
                                    captureOnboardingStepSubmitted({
                                      step: "connect_model",
                                      via: "button",
                                      companyId: createdCompanyId,
                                    });
                                  }
                                  setConnectAnalyticsOverride(null);
                                  void handleGiveHeartbeat({ env: {}, aiConnection: gatewayConnection?.binding });
                                },
                              }
                            : null
                      }
                      advancedSlot={
                        showAdvancedSetup ? (
                          <details
                            className="mt-2 space-y-3"
                            onToggle={(event) => {
                              captureOnboardingAdvancedToggled({
                                adapterType,
                                open: event.currentTarget.open,
                                companyId: createdCompanyId,
                              });
                            }}
                          >
                            <summary className="cursor-pointer text-sm text-muted-foreground">
                              Advanced
                            </summary>
                            <OnboardingGatewaySetup
                              companyId={createdCompanyId}
                              agentId={setupAgentId ?? undefined}
                              environmentId={resolvedLoginEnvironmentId ?? undefined}
                              adapterType={adapterType}
                              disabled={loading || adapterEnvLoading}
                              className="-ml-3"
                              onComplete={(binding) => {
                                setGatewayConnection({ companyId: createdCompanyId, adapterType, binding });
                                setModel("");
                                setError(null);
                              }}
                            />
                          </details>
                        ) : undefined
                      }
                      diagnosticsSlot={
                        !loading && (visibleAdapterEnvError || (adapterEnvResult && adapterEnvResult.status !== "pass")) ? (
                          <div className="space-y-2 rounded-md border border-border p-3">
                            {visibleAdapterEnvError && (
                              <div className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-(length:--text-micro) text-destructive">
                                {visibleAdapterEnvError}
                              </div>
                            )}

                            {runnerDiscoveryError && (
                              <Button
                                type="button"
                                variant="outline"
                                disabled={
                                  runnerDiscovery.isFetching ||
                                  loginEnvironmentsFetching ||
                                  loginSettingsFetching ||
                                  loginPolicyFetching
                                }
                                onClick={() => void retryRunnerAvailability()}
                              >
                                Retry setup
                              </Button>
                            )}

                            {adapterEnvResult && adapterEnvResult.status === "pass" ? (
                              <div className="space-y-2 animate-in fade-in slide-in-from-bottom-1 duration-300">
                                <div
                                  className="status-chip flex items-center gap-2 rounded-md border px-2.5 py-2 text-(length:--text-micro)"
                                  style={{ "--sc": "var(--status-task-done)" } as CSSProperties}
                                >
                                  <Check className="size-3.5 shrink-0" />
                                  <span className="font-medium">Passed</span>
                                </div>
                                <AdapterEnvironmentResult
                                  result={adapterEnvResult}
                                  showHints={localLoginHealth.isSuccess && !managedRuntime}
                                />
                              </div>
                            ) : adapterEnvResult ? (
                              <AdapterEnvironmentResult
                                result={adapterEnvResult}
                                showHints={localLoginHealth.isSuccess && !managedRuntime}
                              />
                            ) : null}

                            {shouldSuggestUnsetAnthropicApiKey && (
                              <div className={`rounded-md border ${uiStyle("border-amber-300/60 bg-amber-50/40", "border-warning/30 bg-warning-surface")} px-2.5 py-2 space-y-2`}>
                                <p className={`text-(length:--text-micro) ${uiStyle("text-amber-900/90", "text-warning")} leading-relaxed`}>
                                  Claude failed while{" "}
                                  <span className="font-mono">ANTHROPIC_API_KEY</span>{" "}
                                  is set. You can clear it in this adapter config and retry the probe.
                                </p>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="h-7 px-2.5 text-xs"
                                  disabled={adapterEnvLoading || unsetAnthropicLoading}
                                  onClick={() => void handleUnsetAnthropicApiKey()}
                                >
                                  {unsetAnthropicLoading ? "Retrying..." : "Unset ANTHROPIC_API_KEY"}
                                </Button>
                              </div>
                            )}

                            {adapterEnvResult &&
                              adapterEnvResult.status === "fail" &&
                              localLoginHealth.isSuccess &&
                              !managedRuntime &&
                              !isAntigravity && (
                                <div className="rounded-md border border-border/70 bg-muted/20 px-2.5 py-2 text-(length:--text-micro) space-y-1.5">
                                  <p className="font-medium">Manual debug</p>
                                  <p className="text-muted-foreground font-mono break-all">
                                    {adapterType === "codex_local"
                                      ? "codex exec --json -"
                                      : adapterType === "grok_local"
                                        ? 'grok --single "Respond with hello." --output-format streaming-json'
                                        : "claude --print - --output-format stream-json --verbose"}
                                  </p>
                                  <p className="text-muted-foreground">
                                    Prompt: <span className="font-mono">Respond with hello.</span>
                                  </p>
                                  <p className="text-muted-foreground">
                                    If authentication fails, connect your subscription in the browser above or use an API key.
                                  </p>
                                </div>
                              )}
                          </div>
                        ) : undefined
                      }
                      onDraftChanged={() => {
                        setAdapterEnvResult(null);
                        adapterEnvResultAppliedStoredLoginRef.current = false;
                        setAdapterEnvError(null);
                        setError(null);
                      }}
                      onSessionCancelled={(sessionId) => {
                        dismissedLoginResumesRef.current.add(sessionId);
                        queryClient.removeQueries({
                          queryKey: ["onboarding-active-login-session", createdCompanyId ?? "none"],
                        });
                      }}
                      onConnected={async (connection) => {
                        if (Date.now() - lastStep4EnterAtRef.current > 250) {
                          captureOnboardingStepSubmitted({
                            step: "connect_model",
                            via: "button",
                            companyId: createdCompanyId,
                          });
                        }
                        setConnectAnalyticsOverride(null);
                        await handleGiveHeartbeat(connection);
                      }}
                      onBack={() => {
                        connectAttemptRef.current++;
                        hiringAgentRef.current = null;
                        activeClaudeQualification.current = null;
                        setLoading(false);
                        setAdapterEnvLoading(false);
                        setSourcePicked(false);
                        setCredentialMode("subscription");
                        setConnectPhase("idle");
                        setGatewayConnection(undefined);
                        connectedProviderRef.current = null;
                        setModel("");
                        setError(null);
                        setAdapterEnvResult(null);
                        adapterEnvResultAppliedStoredLoginRef.current = false;
                        setAdapterEnvError(null);
                      }}
                    />
                  )}
                </motion.div>
              )}
              </AnimatePresence>

              {/* Step 5: Review — lead is online (shared capsule above) */}
              {/* Step 5: nothing. The heading names the agent and says it is
                  ready, and the pill above has just woken to show it — a
                  checklist restating those in three rows only asked the
                  customer to audit work they watched happen. */}

              {/* Error (Step 4 Stage 2 renders errors inside ProviderAuthStep) */}
              {visibleError && !(step === 4 && sourceSelected) && (
                <div className="mt-3">
                  <p className="text-xs text-destructive">{visibleError}</p>
                </div>
              )}

              {/* Step 1 shares the arc's footer so the pair keeps its shape and
                  position from the first screen onward. In Step 4 Stage 2,
                  ProviderAuthStep owns the footer directly. */}
              {(isAgentArcStep || step === 1) && !(step === 4 && sourceSelected) && (
                <FooterNav
                  onSkip={canContinueWithoutAgent({ step, createdCompanyId, createdAgentId, loading })
                    ? handleContinueWithoutAgent
                    : undefined}
                  onBack={
                    canGoBackFromOnboardingStep({ currentStep: step, entryStep })
                      ? () => navigateToStep(backStepFrom(step), "back_button")
                      : undefined
                  }
                  primaryLabel={
                    step === 1
                      ? "Continue"
                      : step === 5
                        ? "Get started"
                        : step === 4
                          ? "Next"
                          : isFreeInferenceOnboarding
                            ? "Start chatting"
                            : "Next"
                  }
                  loadingLabel={
                    step === 1
                      ? "Creating..."
                      : step === 3 && isFreeInferenceOnboarding
                        ? "Starting..."
                        : step === 3 && isManagedHarnessAutoOnboarding
                          ? "Creating..."
                          : "Launching..."
                  }
                  loading={
                    step === 4
                      ? false
                      : step === 3
                        ? (isFreeInferenceOnboarding ? (startingCloudTrial || cloudTrialStatusLoading) : (loading || step3DiscoveringManagedHarness))
                        : loading
                  }
                  primaryDisabled={
                    step === 1
                      ? !companyName.trim() || loading
                      : step === 3
                        ? !agentName.trim() || (isFreeInferenceOnboarding && (startingCloudTrial || cloudTrialStatusLoading)) || loading || step3DiscoveringManagedHarness
                        : step === 4
                          ? true
                          : loading || launchStateIncomplete
                  }
                  onPrimary={() => {
                    if (step === 1) {
                      captureOnboardingStepSubmitted({ step: "name_org", via: "button", companyId: createdCompanyId });
                      void handleCreateCompany();
                    } else if (step === 3) {
                      if (isFreeInferenceOnboarding && cloudTrialStatusLoading) return;
                      captureOnboardingStepSubmitted({ step: "create_agent", via: "button", companyId: createdCompanyId });
                      if (isFreeInferenceOnboarding) {
                        void handleStartWithCloudTrial({ launchToChat: true });
                      } else if (isManagedHarnessAutoOnboarding && autoAssignManagedHarness) {
                        void handleConnectManagedHarness(autoAssignManagedHarness, { skippedConnectStep: true });
                      } else if (createdCompanyId && isManagedAutoAssignLoading) {
                        const targetCompanyId = createdCompanyId;
                        void (async () => {
                          setStep3DiscoveringManagedHarness(true);
                          let resolvedHarness: ManagedAiHarnessOption | null = null;
                          let resolvedHasUserConnection = false;
                          let resolvedHasExistingAgents = otherCompaniesExist;
                          try {
                            const [discovered, companyAgents] = await Promise.all([
                              queryClient.fetchQuery(aiConnectionsQueryOptions(targetCompanyId)),
                              resolvedHasExistingAgents
                                ? Promise.resolve([])
                                : queryClient.fetchQuery(companyAgentsQuery(targetCompanyId)),
                            ]);
                            resolvedHasExistingAgents =
                              resolvedHasExistingAgents ||
                              companyAgents.some(
                                (agent) =>
                                  agent.id !== setupAgentId &&
                                  agent.status !== "terminated" &&
                                  agent.pauseReason !== "setup",
                              );
                            const allowed = new Set(availableManagedBaseHarnesses);
                            resolvedHarness = resolvedHasExistingAgents
                              ? null
                              : findOnboardingAutoAssignManagedHarness(
                                  discovered.pluginProviders,
                                  allowed,
                                );
                            resolvedHasUserConnection = (discovered.connections ?? []).some(
                              (connection) =>
                                connection.status === "connected" &&
                                !isManagedPluginConnection(connection, discovered.pluginProviders),
                            );
                          } catch {
                            // Discovery failed; fall back to manual Step 4 so onboarding stays unblocked.
                          } finally {
                            setStep3DiscoveringManagedHarness(false);
                          }
                          if (createdCompanyIdRef.current !== targetCompanyId) return;
                          if (resolvedHarness && !resolvedHasUserConnection && !resolvedHasExistingAgents) {
                            await handleConnectManagedHarness(resolvedHarness, { skippedConnectStep: true });
                          } else {
                            setStep(4);
                          }
                        })();
                      } else {
                        setStep(4);
                      }
                    } else if (step === 5) {
                      handleLaunchToChat();
                    }
                  }}
                />
              )}
            </div>
          </div>
        </div>
      </DialogPortal>
    </Dialog>
  );
}

function AdapterEnvironmentResult({
  result,
  showHints,
}: {
  result: AdapterEnvironmentTestResult;
  showHints: boolean;
}) {
  const statusLabel =
    result.status === "pass"
      ? "Passed"
      : result.status === "warn"
      ? "Warnings"
      : "Failed";
  const statusClass =
    result.status === "pass"
      ? uiStyle("text-green-700 dark:text-green-300 border-green-300 dark:border-green-500/40 bg-green-50 dark:bg-green-500/10", "text-success border-success/30 bg-success-surface")
      : result.status === "warn"
      ? uiStyle("text-amber-700 dark:text-amber-300 border-amber-300 dark:border-amber-500/40 bg-amber-50 dark:bg-amber-500/10", "text-warning border-warning/30 bg-warning-surface")
      : uiStyle("text-red-700 dark:text-red-300 border-red-300 dark:border-red-500/40 bg-red-50 dark:bg-red-500/10", "text-destructive border-destructive/30 bg-danger-surface");

  return (
    <div className={`rounded-md border px-2.5 py-2 text-(length:--text-micro) ${statusClass}`}>
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">{statusLabel}</span>
        <span className="opacity-80">
          {new Date(result.testedAt).toLocaleTimeString()}
        </span>
      </div>
      <div className="mt-1.5 space-y-1">
        {result.checks.map((check, idx) => (
          <div
            key={`${check.code}-${idx}`}
            className="leading-relaxed break-words"
          >
            <span className="font-medium uppercase tracking-wide opacity-80">
              {check.level}
            </span>
            <span className="mx-1 opacity-60">·</span>
            <span>{check.message}</span>
            {check.detail && (
              <span className="block opacity-75 break-all">
                ({check.detail})
              </span>
            )}
            {showHints && check.hint && (
              <span className="block opacity-90 break-words">
                Hint: {check.hint}
              </span>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
