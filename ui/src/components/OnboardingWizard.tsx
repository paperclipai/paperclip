import { ModelSourceMark } from "./onboarding/ModelSourceMark";
import { OnboardingSignInMark, OnboardingSignInRetry } from "./AdapterLoginChrome";
import { selectOnboardingModel } from "../lib/onboarding-model-selection";
import type { AiConnectionLoginIntent } from "@paperclipai/shared";
import { cancelAdapterLoginSession, cancelPendingAdapterLogin, matchesAdapterLoginTarget } from "./useAdapterLoginCancellation";
import { useQueryView } from "@/components/QueryView";
import type { AgentRunner, AgentRunnerChoice } from "@paperclipai/shared";
import { needsClaudeSetupQualification, qualifyClaudeSetup } from "../lib/qualify-claude-setup";
import { blocksAgentCreate, runOnboardingConnectionTest } from "../lib/onboarding-connection-test";
import { normalizeApiKeyInput } from "../lib/onboarding-login-helpers";
import { OnboardingApiKeyField } from "./onboarding/OnboardingApiKeyField";
import { agentComputerAwaitsHire, agentComputerHostsLogin, useAgentComputerLogin, useLoginAttemptHost } from "../lib/agent-computer-login";
import { agentHarnessType, agentRunner } from "@paperclipai/shared";
import { adaptersApi, type AdapterInfo } from "../api/adapters";
import { healthApi } from "@/api/health";
import { describeError } from "@/api/errors";
import {
  LocalProviderLoginInstructions,
  useLocalLoginPrimaryAction,
  type LocalLoginPrimaryAction,
} from "./AdapterLoginChrome";
import { useLocalAiLogin } from "./ai-connections/useLocalAiLogin";
import { aiConnectionsApi } from "@/api/ai-connections";
import { authApi } from "@/api/auth";
import { cloudInferenceApi } from "@/api/cloud-inference";
import {
  FREE_INFERENCE_ONBOARDING_VARIANT,
  getCloudTrialOnboardingVariant,
  shouldSkipEarlyOnboardingSetupDraft,
  type CloudTrialInferenceStatusCompat,
} from "@/lib/cloud-trial-gate";
import { aiProviderForAdapter } from "./ai-connections/AiConnectionField";
import { useConnectionModelsState } from "./ai-connections/useConnectionModels";
import type { AiConnectionBinding } from "@paperclipai/shared";
import { storeProviderApiKey } from "../lib/provider-credential";
import { SavedProviderKeySelect, useSavedProviderKeys } from "./onboarding/SavedProviderKeySelect";
import { OnboardingGatewaySetup } from "./onboarding/OnboardingGatewaySetup";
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
import { AGENT_ROLES, AGENT_ROLE_LABELS, ADAPTER_AUTH_MISSING_CHECK_CODE, preferredLoginEnvironmentId, environmentLoginRequiresAgent, environmentSupportsLoginPty, resolveCloudTrialModel } from "@paperclipai/shared";
import { AdapterLoginPanel, ModelDropdown } from "./AgentConfigForm";
import {
  CONNECT_SOURCE_NAMES,
  OnboardingCardField,
  OnboardingLoginCard,
} from "./AdapterLoginChrome";
import {
  beatDelay,
  CARD_ENTER,
  CARD_EXIT,
  CARD_EXIT_MS,
  CONNECTED_HOLD_MS,
  MAKE_ROOM,
  MAKE_ROOM_MS,
  SOURCE_COLLAPSE_MS,
  SOURCE_LINK_EXIT,
} from "./onboarding/onboarding-motion";

/**
 * Where the connect step's sign-in sequence is. Space and visibility land on
 * different beats, which is why there are more of these than there are things
 * on screen — see the derived state in the step itself.
 */
type ConnectPhase =
  | "idle"
  | "collapsing"
  | "loading"
  | "ready"
  | "waiting"
  | "connecting"
  | "unwindCard"
  | "unwindRoom"
  | "unwindRow";

function resolveOnboardingConnectCta(input: {
  passiveSubscriptionFooter: boolean;
  setupError: boolean;
  retryLogin: boolean;
  connectProgress: string | null;
  adapterEnvLoading: boolean;
  connectPhase: ConnectPhase;
  hasSubmitLoginCode: boolean;
  adapterType: string;
  connectStepNeedsLogin: boolean;
  connectSourceLabel: string;
  connectAuthUrl: string | null;
  localLoginAction: LocalLoginPrimaryAction;
  connectDisabled: boolean;
}): { label: string; icon: FooterPrimaryIcon; disabled: boolean } {
  if (input.setupError) return { label: "Retry", icon: "arrow", disabled: false };
  if (input.retryLogin) return { label: "Retry sign-in", icon: "arrow", disabled: false };
  if (input.localLoginAction?.kind === "connecting" || input.connectPhase === "connecting") {
    return { label: "Connecting…", icon: "spinner", disabled: true };
  }
  if (input.passiveSubscriptionFooter) return { label: "Next", icon: "arrow", disabled: true };
  if (input.connectProgress) {
    return { label: input.adapterEnvLoading ? "Testing…" : input.connectProgress, icon: "spinner", disabled: true };
  }
  if ((input.connectPhase === "ready" || input.connectPhase === "waiting") && input.hasSubmitLoginCode) {
    return { label: "Submit code", icon: "arrow", disabled: false };
  }
  if (input.connectPhase === "waiting") {
    return { label: input.adapterType === "codex_local" || input.adapterType === "grok_local" ? "Waiting for auth…" : "Waiting for code…", icon: "spinner", disabled: true };
  }
  if (input.connectPhase !== "ready") return { label: "Next", icon: "arrow", disabled: true };
  if (input.connectStepNeedsLogin) {
    return { label: `Sign in to ${input.connectSourceLabel}`, icon: "none", disabled: !input.connectAuthUrl };
  }
  if (input.localLoginAction) {
    return {
      label: input.localLoginAction.label,
      icon: input.localLoginAction.icon,
      disabled: input.localLoginAction.disabled,
    };
  }
  return { label: "Connect", icon: "arrow", disabled: input.connectDisabled };
}
import { secretsApi } from "../api/secrets";
import { Label } from "./ui/label";
import { Input } from "./ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { useLocation, useNavigate, useParams } from "@/lib/router";
import { useDialog } from "../context/DialogContext";
import { useCompany } from "../context/CompanyContext";
import { ApiError } from "../api/client";
import { companiesApi } from "../api/companies";
import { useCompanyListQuery } from "../api/companies-query";
import { goalsApi } from "../api/goals";
import { agentsApi } from "../api/agents";
import { approvalsApi } from "../api/approvals";
import { agentChatsApi } from "../api/agentChats";
import { environmentsApi } from "../api/environments";
import { instanceSettingsApi } from "../api/instanceSettings";
import {
  resolveAdapterTestEnvironmentId,
  resolveLocalDefaultEnvironmentId,
  resolveManagedSandboxEnvironmentId,
} from "../lib/adapter-test-environment";
import { queryKeys } from "../lib/queryKeys";
import { Dialog, DialogPortal } from "@/components/ui/dialog";
import {
  Popover,
  PopoverContent,
  PopoverTrigger
} from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { cn } from "../lib/utils";
import {
  extractModelName,
  extractProviderIdWithFallback
} from "../lib/model-utils";
import { getUIAdapter } from "../adapters";
import { listUIAdapters } from "../adapters";
import { isVisualAdapterChoice } from "../adapters/metadata";
import { useDisabledAdaptersSync, useAdapterRegistryLoaded } from "../adapters/use-disabled-adapters";
import { useAdapterCapabilities } from "../adapters/use-adapter-capabilities";
import { getAdapterDisplay } from "../adapters/adapter-display-registry";
import { buildFixedClaudeOAuthBinding, CLAUDE_OAUTH_TOKEN_ENV_KEY } from "./environment-variables-editor/model";
import { defaultCreateValues } from "./agent-config-defaults";
import { onboardingDraftStorage, restoreOnboardingState } from "../lib/onboarding-state";
import { selectDefaultCompanyGoalId } from "../lib/onboarding-launch";
import { buildNewAgentRuntimeConfig, buildOnboardingAgentRuntimeConfig } from "../lib/new-agent-runtime-config";
import { DEFAULT_CODEX_LOCAL_BYPASS_APPROVALS_AND_SANDBOX } from "@paperclipai/adapter-codex-local";
import { DEFAULT_CURSOR_LOCAL_MODEL } from "@paperclipai/adapter-cursor-local";
import { DEFAULT_GEMINI_LOCAL_MODEL } from "@paperclipai/adapter-gemini-local";
import { DEFAULT_AGY_LOCAL_MODEL } from "@paperclipai/adapter-agy-local";
import { DEFAULT_KIMI_LOCAL_MODEL } from "@paperclipai/adapter-kimi-local";
import { DEFAULT_OPENCODE_LOCAL_MODEL, isValidOpenCodeModelId } from "@paperclipai/adapter-opencode-local";
import {
  canGoBackFromOnboardingStep,
  canJumpToOnboardingStep,
  companyPrefixFromOnboardingPath,
  resolveRouteOnboardingOptions,
} from "../lib/onboarding-route";
import { useCloudInstance } from "../hooks/useCloudInstance";
import { PillGuy } from "./onboarding/PillGuy";
import { SleepingZs } from "./onboarding/SleepingZs";
import {
  AGENT_ARC_WIZARD_STEPS,
  ONBOARDING_STEP_LABELS,
  ONBOARDING_WIZARD_STEPS,
  Stepper,
  agentArcStepFor,
  onboardingStepPositionFor,
} from "./onboarding/Stepper";
import { AgentPreview } from "./onboarding/AgentPreview";
import { ModelSourceTiles, CredentialTag, type CredentialMode } from "./onboarding/ModelSourceTiles";
import { MobileDesktopNudge, useMobileOnboardingViewport } from "./onboarding/MobileDesktopNudge";
import { cloudDesktopOnboardingUrl } from "../lib/cloud-onboarding-handoff";
import { CredentialModeLink } from "./onboarding/CredentialModeLink";
import { FooterNav, type FooterPrimaryIcon } from "./onboarding/FooterNav";
import { OnboardingHeading } from "./onboarding/OnboardingPrimitives";
import { DEFAULT_AGENT_ROLE } from "../lib/onboarding-agent-role";
import { capsuleHeroMotion, capsuleRoomEnter, capsuleRoomExit, heroRoomArrival, heroRoomMotion, ledeMotion, stepContentMotion, titleSwapMotion } from "./onboarding/onboarding-motion";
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
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Loader2,
  ChevronDown,
  Sparkles,
} from "lucide-react";

type Step = 0 | 1 | 2 | 3 | 4 | 5;
// Plugin/external adapters use arbitrary type ids, so this mirrors the master
// wizard's registry-driven approach rather than a fixed union.
type AdapterType = string;

const ONBOARDING_ADAPTER_TYPES = new Set(["claude_local", "codex_local", "grok_local"]);

// Adapters offered in the onboarding harness grid. First onboarding leads with
// ONBOARDING_ADAPTER_TYPES (the recommended pair); the rest appear under "More
// harnesses". cursor_cloud is managed-remote-only and is never offered here, so
// it stays out of this set even though it is a visual choice. This must stay
// broader than ONBOARDING_ADAPTER_TYPES: gating the grid on that pair leaves
// moreAdapters permanently empty and the toggle dead.
const ONBOARDING_GRID_ADAPTER_TYPES = new Set([
  ...ONBOARDING_ADAPTER_TYPES,
  "gemini_local",
  "kimi_local",
  "opencode_local",
  "pi_local",
  "cursor",
  "agy_local",
  "grok_local",
  "hermes_local",
]);

// Adapters whose Connect step verifies the selected model against the
// discovered catalog. handleGiveHeartbeat checks an opencode_local model
// against adapterModels, so the query must run for opencode too — not just
// the recommended Claude/Codex pair (upstream #18309 limited it to that
// pair, which left OpenCode onboarding unable to finish: a missing catalog
// reads as an empty list, so Connect always reported "No OpenCode models
// discovered"). The other "More harnesses" adapters do not consult the
// catalog on Connect, so they stay out.
const ONBOARDING_MODEL_CATALOG_ADAPTER_TYPES = new Set([
  ...ONBOARDING_ADAPTER_TYPES,
  "opencode_local",
]);

function restoreOnboardingAdapterType(savedAdapterType: unknown, provider?: unknown, savedCopilot?: unknown): AdapterType {
  if (savedAdapterType === "paperclip_runner" && provider === "pi") return "pi_local";
  if (savedAdapterType === "paperclip_runner" && provider === "opencode") return "opencode_local";
  if (savedAdapterType === "paperclip_runner" && savedCopilot !== true && (provider === undefined || provider === "codex")) return "codex_local";
  return typeof savedAdapterType === "string" && savedAdapterType !== "paperclip_runner"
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
  gemini_local: "GEMINI_API_KEY",
  kimi_local: "KIMI_MODEL_API_KEY",
  cursor: "CURSOR_API_KEY",
  opencode_local: "OPENROUTER_API_KEY",
  pi_local: "ANTHROPIC_API_KEY",
  agy_local: "GEMINI_API_KEY",
  hermes_local: "OPENROUTER_API_KEY",
  paperclip_runner: "COPILOT_GITHUB_TOKEN",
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
  // Managed stacks create organizations on Cloud, so the route below never
  // resolves into the create wizard there — see resolveRouteOnboardingOptions.
  const cloudInstance = useCloudInstance();
  const mobileOnboardingViewport = useMobileOnboardingViewport();

  // Support opening the wizard from a route (e.g. /onboarding or an existing
  // company's "add agent" entry point) in addition to the dialog context.
  // The company the path names, resolved before the mission lookup below so it
  // has something to ask about. Same match the resolver makes.
  const routeMatchedCompanyId =
    companyPrefix && !companiesLoading
      ? companies.find(
          (company) => company.issuePrefix.toUpperCase() === companyPrefix.toUpperCase(),
        )?.id ?? null
      : null;
  // The mission lookup used to gate this: the step was applied once and not
  // revised, so opening before the answer arrived left the customer on the
  // wrong step. The step no longer depends on the answer, so the wait bought
  // nothing but a slower open. Companies still gate it — the resolver needs
  // them to match the prefix at all.
  const routeOnboardingOptions =
    companyPrefix && companiesLoading
      ? null
      : resolveRouteOnboardingOptions({
          pathname: location.pathname,
          companyPrefix,
          companies,
          cloudManaged: Boolean(cloudInstance),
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

  // A fresh run opens on step 1 — "Name your organization". The Build / Grow
  // front door and its own step 0 are gone: there is one path now, so the
  // wizard drops the customer straight onto the first real question.
  const initialStep = effectiveOnboardingOptions.initialStep ?? 1;
  const existingCompanyId = effectiveOnboardingOptions.companyId;

  const [step, setStep] = useState<Step>((saved?.step as Step) ?? initialStep);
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
  const [modelSearch, setModelSearch] = useState("");

  // Step 1
  const [companyName, setCompanyName] = useState((saved?.companyName as string) ?? "");

  // Step 2
  // The name is not defaulted: a pre-filled "Chief of staff" is a choice made
  // on the customer's behalf that they then have to notice and undo. It is the
  // step's only question, and its CTA gates on it.
  const [agentName, setAgentName] = useState((saved?.agentName as string) ?? "");
  const [agentAppearance, setAgentAppearance] = useState(() => agentAppearanceSchema.safeParse(saved?.agentAppearance).data ?? randomAgentAppearance());
  // Defaults to `general` rather than empty. The arc stopped asking for a role
  // — a customer naming their first agent is describing what it does, not
  // filing it — but the hire still needs one, and the guard below returns
  // silently when it is missing. An unset role there would mean Connect
  // appearing to work and hiring nobody.
  const [agentRole, setAgentRole] = useState<AgentRole>(
    // `||`, not `??`: the empty string was this field's default before the arc
    // stopped asking for a role, so every draft saved by an earlier build holds
    // `agentRole: ""`. `??` passes that straight through, and an empty role
    // reaches the silent return in the hire — the exact failure the default
    // exists to prevent, arriving through a restored draft instead of a fresh
    // one.
    (saved?.agentRole as AgentRole) || DEFAULT_AGENT_ROLE,
  );
  const savedCopilotDraft = saved?.adapterType === "paperclip_runner" && saved?.onboardingCopilot === true;
  const [adapterType, setAdapterType] = useState<AdapterType>(() =>
    restoreOnboardingAdapterType(saved?.adapterType, saved?.runnerProvider, saved?.onboardingCopilot),
  );
  const [runner, setRunner] = useState<AgentRunnerChoice>(() => savedCopilotDraft ? "auto" : saved?.runner === "legacy" || saved?.runner === "paperclip"
    ? saved.runner : saved?.adapterType === "paperclip_runner" && (saved?.runnerProvider === undefined || ["codex", "claude", "acpx", "opencode", "pi"].includes(String(saved?.runnerProvider))) ? "paperclip" : "auto");
  const [openedClaudeSessionId, setOpenedClaudeSessionId] = useState<string | null>(() =>
    saved?.step === 4 && saved.adapterType === "claude_local" && saved.credentialMode === "subscription"
      && typeof saved.createdCompanyId === "string" && (!existingCompanyId || existingCompanyId === saved.createdCompanyId)
      && typeof saved.openedClaudeSessionId === "string" ? saved.openedClaudeSessionId : null);
  const [sourcePicked, setSourcePicked] = useState(Boolean(openedClaudeSessionId));
  const [desktopNudgeDismissedFor, setDesktopNudgeDismissedFor] = useState<string | null>(null);
  const modelSourceContainer = useRef<HTMLDivElement>(null);
  const [setupNameConflict, setSetupNameConflict] = useState<string | null>(null);
  const [gatewayConnection, setGatewayConnection] = useState<{
    companyId: string; adapterType: string; binding: AiConnectionBinding;
  }>();
  const savedNativeRunnerDraft = saved?.adapterType === "paperclip_runner" && !savedCopilotDraft;
  const [cwd, setCwd] = useState((saved?.cwd as string) ?? "");
  const [model, setModel] = useState(
    savedCopilotDraft || (savedNativeRunnerDraft && saved?.runnerProvider !== undefined && !["codex", "claude", "acpx", "opencode", "pi"].includes(String(saved.runnerProvider))) ? "" : (saved?.model as string) ?? "",
  );
  const [command, setCommand] = useState(
    saved?.adapterType === "paperclip_runner" ? "" : (saved?.command as string) ?? "",
  );
  const [args, setArgs] = useState(
    saved?.adapterType === "paperclip_runner" ? "" : (saved?.args as string) ?? "",
  );
  const [url, setUrl] = useState(
    saved?.adapterType === "paperclip_runner" ? "" : (saved?.url as string) ?? "",
  );
  const [adapterEnvResult, setAdapterEnvResult] =
    useState<AdapterEnvironmentTestResult | null>(null);
  const [adapterEnvError, setAdapterEnvError] = useState<string | null>(null);
  const [adapterEnvLoading, setAdapterEnvLoading] = useState(false);
  const [forceUnsetAnthropicApiKey, setForceUnsetAnthropicApiKey] =
    useState(false);
  const [unsetAnthropicLoading, setUnsetAnthropicLoading] = useState(false);
  const [showMoreAdapters, setShowMoreAdapters] = useState(false);
  /**
   * Whether the connect step is asking for a subscription sign-in or an API key.
   *
   * Restored from the draft like everything else on this step: someone who
   * picked keys, left, and came back should not be handed a sign-in panel they
   * already said no to.
   */
  const [credentialModeChoice, setCredentialMode] = useState<CredentialMode | null>(
    (saved?.credentialModeChoice !== undefined
      ? saved.credentialModeChoice as CredentialMode | null
      : saved?.credentialMode as CredentialMode | undefined) ?? null,
  );
  /**
   * Where the connect step's sign-in sequence is.
   *
   * Picking a source starts it now, rather than a press of the footer button:
   * the row collapses, the card opens, and the button becomes the sign-in. The
   * beats are ordered rather than concurrent, and each waits for the animation
   * before it — see `onboarding-motion`, where the durations these timers use
   * live beside the transitions they mirror.
   *
   * Deliberately not in the draft. A login is a live server session with a
   * deadline on it, and restoring a wizard an hour later into "waiting for a
   * code" would describe a session that is long gone.
   */
  const [connectPhase, setConnectPhase] = useState<ConnectPhase>(openedClaudeSessionId ? "ready" : "idle");
  /**
   * The address the running login wants the customer to open.
   *
   * Reported up by the panel, because the step's own button is what opens it —
   * the card shows the same link inline for anyone finishing in another
   * browser. Its arrival is also what moves the step off its waiting beat.
   */
  const [connectAuthUrl, setConnectAuthUrl] = useState<string | null>(null);
  const [retryLogin, setRetryLogin] = useState<(() => void) | null>(null);
  const [submitLoginCode, setSubmitLoginCode] = useState<(() => void) | null>(null);
  /**
   * The key itself, held only for as long as the wizard is open. It is written
   * into the adapter config at hire time and never into the draft — a draft is
   * `localStorage`, and a provider key does not belong there.
   */
  const [apiKey, setApiKey] = useState("");
  const [apiKeyRejected, setApiKeyRejected] = useState(false);
  // The owner's stored Claude subscription login, read right before the hire
  // (see handleGiveHeartbeat). Onboarding applies it with no extra control,
  // so nothing else reads this state yet.
  const [claudeOAuthStatus, setClaudeOAuthStatus] =
    useState<ClaudeOAuthTokenStatusResponse | null>(null);

  // Created entity IDs — pre-populate from existing company when skipping step 1
  const [createdCompanyId, setCreatedCompanyId] = useState<string | null>(
    existingCompanyId ?? (saved?.createdCompanyId as string) ?? null
  );
  const savedKeys = useSavedProviderKeys(
    createdCompanyId,
    apiKeyEnvKeyFor(adapterType),
    effectiveOnboardingOpen && step === 4,
    // The provider whose accounts to list follows the adapter, not the
    // environment key: agy_local reads its key from GEMINI_API_KEY but its
    // accounts are provider "antigravity", and pi_local reads its key from
    // ANTHROPIC_API_KEY but its accounts are provider "openrouter".
    // aiProviderForAdapter returns the right provider for both, agrees
    // with the env-key derivation for every other adapter, and is
    // undefined where there is no managed provider (so the derivation
    // still applies there).
    aiProviderForAdapter(adapterType),
  );
  // Hermes cannot use managed OpenRouter accounts: isAiConnectionCompatible
  // rejects them (the openrouter api_key capability lists only
  // opencode_local and pi_local), while a typed key is carried as an env
  // user secret. Offer only stored secrets for it, never managed accounts —
  // the first saved account is auto-selected, so listing one would hand the
  // environment test a binding it rejects.
  const savedKeyOptions = adapterType === "hermes_local"
    ? savedKeys.options.filter((option) => !option.aiConnection)
    : savedKeys.options;
  // The chooser is absent in onboarding. Prefer the user's explicit default;
  // otherwise only reuse an unambiguous account, regardless of list ordering.
  const savedSubscription = savedKeys.subscriptions.find((option) => option.aiConnection?.mode === "responsible_user")
    ?? (savedKeys.subscriptions.length === 1 ? savedKeys.subscriptions[0] : undefined);
  const [selectedSavedKey, setSelectedSavedKey] = useState<{ companyId: string; envKey: string; id: string } | null>(null);
  const selectedApiKeyId = selectedSavedKey?.companyId === createdCompanyId && selectedSavedKey?.envKey === apiKeyEnvKeyFor(adapterType)
    ? selectedSavedKey.id
    : savedKeyOptions[0]?.id;
  const selectedApiKey = savedKeyOptions.find((option) => option.id === selectedApiKeyId);
  const credentialMode = credentialModeChoice ?? (
    (savedKeys.subscriptions.length > 0 || (adapterType === "claude_local" && savedKeys.storedLogin.data))
      ? "subscription" : savedKeyOptions.length || adapterType === "opencode_local" || adapterType === "hermes_local" ? "api" : "subscription"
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
    connectPhase,
    hadError: Boolean(error),
    stepViewMeta: {
      savedKeysCount: savedKeys.options.length,
      hasExistingSubscription: savedKeys.subscriptions.length > 0,
    },
  });
  const [createdCompanyPrefix, setCreatedCompanyPrefix] = useState<
    string | null
  >((saved?.createdCompanyPrefix as string) ?? null);
  const [createdAgentId, setCreatedAgentId] = useState<string | null>((saved?.createdAgentId as string) ?? null);
  const [setupAgentId, setSetupAgentId] = useState<string | null>((saved?.setupAgentId as string) ?? null);
  const [setupPrepared, setSetupPrepared] = useState(false);
  const [setupError, setSetupError] = useState(false);
  const [setupAttempt, setSetupAttempt] = useState(0);
  const preparingSetup = useRef(new Set<string>());
  const earlySetupTried = useRef(new Set<string>());
  const [restoredSetup, setRestoredSetup] = useState<Agent | null>(null);
  const setupSave = useRef<Promise<unknown>>(Promise.resolve());
  const [createdCompanyGoalId, setCreatedCompanyGoalId] = useState<string | null>(
    (saved?.createdCompanyGoalId as string) ?? null
  );

  // The company the *route* last supplied, so a navigation that stops naming
  // one can drop it without touching a company the wizard created itself.
  const routeCompanyIdRef = useRef<string | null>(null);
  // The current company, mirrored so the sync effect can read it without
  // taking it as a dependency. Depending on it would re-run the effect on
  // every company change, and the effect also calls setStep - it would drag
  // the user back to the route's initial step mid-flow.
  const createdCompanyIdRef = useRef<string | null>(null);
  // In flight, synchronously. `loading` cannot answer this: it is state, so a
  // second caller in the same tick — key repeat holding Enter down — reads the
  // value the first has not written yet. `createdCompanyId` cannot answer it
  // either, because it is not set until the request it guards has resolved. A
  // ref is written before the request goes out, so the second caller sees it.
  const creatingCompanyRef = useRef(false);
  // Same shape for the hire. Greptile (round-3 PR): with "Test now" gone the
  // Connect handler re-runs a cached failed probe — and two overlapping
  // submissions could then both pass the fresh probe and both hire. `loading`
  // cannot stop the second caller for the same reason as above.
  const hiringAgentRef = useRef<number | null>(null);
  const connectAttemptRef = useRef(0);
  const autoConnectStartedRef = useRef(false);
  // True when the last `adapterEnvResult` came from a config that carried
  // the fixed Claude login binding (see `hireAdapterConfig` in
  // `handleGiveHeartbeat`). A cached result from a config that did not carry
  // the binding cannot answer for a config that now does — see the reuse
  // check in `handleGiveHeartbeat`.
  const adapterEnvResultAppliedStoredLoginRef = useRef(false);
  /**
   * The secret a key typed on this step was stored as, remembered for the key it
   * holds. Connect can be pressed more than once — a hire that fails leaves the
   * customer on the step to try again — and without this each press would store
   * another copy of the same credential.
   */
  const apiKeySecretRef = useRef<{ key: string; companyId: string; envKey: string; grantId?: string; binding?: Awaited<ReturnType<typeof storeProviderApiKey>>["binding"]; aiConnection?: AiConnectionBinding } | null>(null);
  const managedSubscriptionRef = useRef<{ companyId: string; binding: AiConnectionBinding; grantId?: string; sessionId?: string } | null>(null);
  const defaultSelectionsRef = useRef(new Map<string, { pending: Promise<unknown>; queued: number; revision: number; grantId?: string | null }>());
  // Hermes is not a managed-connection onboarding provider: its typed key is
  // carried as an env user secret on the hired agent (see buildHermesConfig),
  // even though the config form maps it to OpenRouter AI connections.
  const managedProvider = adapterType === "hermes_local" ? undefined : aiProviderForAdapter(adapterType);
  const managedSubscriptionProvider = managedProvider === "anthropic" || managedProvider === "openai" || managedProvider === "xai" || managedProvider === "antigravity" || (managedProvider === "google" && adapterType === "antigravity_runtime") ? managedProvider : undefined;
  function managedBindingForStep(): AiConnectionBinding | undefined {
    if (credentialMode === "api" && gatewayConnection?.companyId === createdCompanyId && gatewayConnection.adapterType === adapterType) return gatewayConnection.binding;
    const restoredBinding = restoredSetup?.companyId === createdCompanyId
      && agentHarnessType(restoredSetup.adapterType, restoredSetup.adapterConfig) === agentHarnessType(adapterType, {})
      ? restoredSetup.runtimeConfig?.aiConnection as AiConnectionBinding | undefined : undefined;
    if (!selectedSavedKey && !apiKey.trim()) {
      if (restoredBinding?.method === (credentialMode === "api" ? "api_key" : "subscription")) return restoredBinding;
      const savedEnv = restoredSetup?.companyId === createdCompanyId
        && agentHarnessType(restoredSetup.adapterType, restoredSetup.adapterConfig) === agentHarnessType(adapterType, {})
        ? restoredSetup.adapterConfig.env as Record<string, unknown> | undefined : undefined;
      if (savedEnv?.[credentialMode === "api" ? apiKeyEnvKeyFor(adapterType) : "CODEX_HOME"]) return undefined;
    }
    if (credentialMode === "api") return selectedApiKey?.aiConnection ?? (
      !selectedApiKey && apiKeySecretRef.current?.companyId === createdCompanyId && apiKeySecretRef.current.envKey === apiKeyEnvKeyFor(adapterType)
        ? apiKeySecretRef.current.aiConnection : undefined);
    return savedSubscription?.aiConnection ?? (managedSubscriptionRef.current?.companyId === createdCompanyId && managedSubscriptionRef.current.binding.provider === managedProvider ? managedSubscriptionRef.current.binding : undefined);
  }
  const connectionModelState = useConnectionModelsState(
    effectiveOnboardingOpen && step === 4 && credentialMode === "api" ? createdCompanyId : null,
    managedBindingForStep(), adapterType,
  );
  const connectionModels = connectionModelState.connectionModels;
  const hasGatewaySelection = credentialMode === "api" && gatewayConnection?.companyId === createdCompanyId && gatewayConnection.adapterType === adapterType;
  const connectionSelection = JSON.stringify([createdCompanyId, adapterType, runner, model, command, args, url, credentialMode, apiKey, selectedSavedKey, gatewayConnection]);
  const connectedSelectionRef = useRef<{ agentId: string; selection: string; defaultRevision: number } | null>(null);
  function rememberConnectedSelection(agentId: string) {
    connectedSelectionRef.current = { agentId, selection: connectionSelection,
      defaultRevision: defaultSelectionsRef.current.get(JSON.stringify([createdCompanyId, managedProvider]))?.revision ?? 0 };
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
  initialStepRef.current = effectiveOnboardingOptions.initialStep;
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
    setGatewayConnection(undefined);
    setAgentAppearance(randomAgentAppearance());
    setCreatedCompanyPrefix(null);
    setCompanyName("");
    setCreatedCompanyGoalId(null);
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
        setCreatedCompanyId(routeCompanyId);
        clearCompanyScopedState();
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
      agentName, agentAppearance, agentRole, adapterType, runner, cwd, model, command, args, url,
      // The mode, never the key: this blob is localStorage.
      credentialMode, credentialModeChoice,
      openedClaudeSessionId,
      createdCompanyId, createdCompanyPrefix, createdAgentId, setupAgentId,
      createdCompanyGoalId,
    };
    onboardingDraftStorage.write(JSON.stringify(state));
  }, [
    effectiveOnboardingOpen, step, companyName,
    agentName, agentAppearance, agentRole, adapterType, runner, cwd, model, command, args, url,
    credentialMode, credentialModeChoice, openedClaudeSessionId,
    createdCompanyId, createdCompanyPrefix, createdAgentId, setupAgentId,
    createdCompanyGoalId,
  ]);

  const getCapabilities = useAdapterCapabilities();
  const adapterCaps = getCapabilities(adapterType);

  // Resolve the login environment at render time, so the wizard can decide
  // whether to show the login panel before any adapter test runs. This
  // mirrors the agent configuration form's own resolution, including the
  // managed-sandbox-only redirect (see AgentConfigForm.tsx:618-640). A render
  // must not throw, so a resolver error yields no login environment rather
  // than an error boundary.
  const { data: loginEnvironmentList = [], isSuccess: loginEnvironmentsReady, isFetching: loginEnvironmentsFetching, isError: loginEnvironmentsFailed, refetch: refetchLoginEnvironments } = useQuery({
    queryKey: createdCompanyId
      ? queryKeys.environments.list(createdCompanyId)
      : ["environments", "none"],
    queryFn: () => environmentsApi.list(createdCompanyId!),
    enabled: Boolean(createdCompanyId) && effectiveOnboardingOpen && step === 4,
  });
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
  const sessionOnboardingVariant =
    (onboardingSession as { onboardingVariant?: string; browserAnalytics?: { onboardingVariant?: string } } | null | undefined)?.onboardingVariant ??
    (onboardingSession as { browserAnalytics?: { onboardingVariant?: string } } | null | undefined)?.browserAnalytics?.onboardingVariant ??
    null;
  const cloudTrialInferenceEnabled = experimentalSettingsForLogin?.enableCloudTrialInference === true;
  const cloudTrialStatusQueryEnabled =
    effectiveOnboardingOpen &&
    step >= 3 &&
    Boolean(createdCompanyId) &&
    (cloudTrialInferenceEnabled ||
      Boolean(cloudInstance) ||
      sessionOnboardingVariant === FREE_INFERENCE_ONBOARDING_VARIANT);
  const { data: cloudTrialStatusRaw, isPending: cloudTrialStatusPending } = useQuery({
    queryKey: queryKeys.cloudInference.status(createdCompanyId ?? "__none__"),
    queryFn: () => cloudInferenceApi.getStatus(createdCompanyId!),
    enabled: cloudTrialStatusQueryEnabled,
  });
  const onboardingVariantPending =
    (effectiveOnboardingOpen && onboardingSessionPending) ||
    (cloudTrialStatusQueryEnabled && cloudTrialStatusPending);
  const cloudTrialStatus = cloudTrialStatusRaw as CloudTrialInferenceStatusCompat | undefined;
  const resolvedOnboardingVariant =
    cloudTrialStatus?.onboardingVariant
      ? getCloudTrialOnboardingVariant(cloudTrialStatus)
      : sessionOnboardingVariant ?? "baseline";
  const isFreeInferenceOnboarding =
    resolvedOnboardingVariant === FREE_INFERENCE_ONBOARDING_VARIANT &&
    (!cloudTrialStatus ||
      cloudTrialStatus.status === "not_issued" ||
      cloudTrialStatus.status === "active");
  const canUseCloudTrialStarter =
    cloudTrialInferenceEnabled &&
    Boolean(cloudTrialStatus) &&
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
  const loginEnvironmentResolution = useMemo(() => {
    try {
      return { environmentId: resolveAdapterTestEnvironmentId({
        agentDefaultEnvironmentId: restoredSetup?.companyId === createdCompanyId ? restoredSetup.defaultEnvironmentId : null,
        instanceDefaultEnvironmentId: instanceSettingsForLogin?.defaultEnvironmentId ?? null,
        localDefaultEnvironmentId: resolveLocalDefaultEnvironmentId(loginEnvironmentList),
        managedSandboxOnly: experimentalSettingsForLogin?.enableManagedSandboxOnly === true,
        managedSandboxEnvironmentId: resolveManagedSandboxEnvironmentId(loginEnvironmentList),
        visibleEnvironmentIds: loginEnvironmentList.map((environment) => environment.id),
      }), error: null };
    } catch (error) {
      return { environmentId: null, error: error instanceof Error ? error.message : "Could not resolve the execution environment." };
    }
  }, [
    restoredSetup, createdCompanyId,
    instanceSettingsForLogin?.defaultEnvironmentId,
    loginEnvironmentList,
    experimentalSettingsForLogin?.enableManagedSandboxOnly,
  ]);
  const resolvedLoginEnvironmentId = loginEnvironmentResolution.environmentId;
  const loginEnvironmentSettingsReady = loginEnvironmentsReady && loginSettingsReady && loginPolicyReady
    && !loginEnvironmentsFetching && !loginSettingsFetching && !loginPolicyFetching;
  const runnerDiscovery = useQuery({
    queryKey: queryKeys.adapters.availability(createdCompanyId, resolvedLoginEnvironmentId),
    queryFn: () => adaptersApi.list({ companyId: createdCompanyId!, environmentId: resolvedLoginEnvironmentId }),
    enabled: Boolean(createdCompanyId) && effectiveOnboardingOpen && step === 4
      && loginEnvironmentSettingsReady,
  });
  const runnerDiscoveryView = useQueryView(runnerDiscovery);
  const {
    data: adapterModels,
    error: adapterModelsError,
    isLoading: adapterModelsLoading,
    isFetching: adapterModelsFetching,
  } = useQuery({
    queryKey: createdCompanyId ? queryKeys.agents.adapterModels(createdCompanyId, adapterType, null) : ["agents", "none", "adapter-models", adapterType, null],
    queryFn: () => agentsApi.adapterModels(createdCompanyId!, adapterType, { environmentId: null }),
    enabled: Boolean(createdCompanyId) && effectiveOnboardingOpen && step === 4 && ONBOARDING_MODEL_CATALOG_ADAPTER_TYPES.has(adapterType),
    });
  // Automatic selection uses native Claude/Codex on qualified execution targets and
  // silently falls back to legacy on Windows, keeping the same onboarding UI.
  // When Windows native execution is qualified, enable it in
  // paperclipRunnerSupportsPlatform so Windows onboarding defaults to native too.
  const needsRunnerDiscovery = ["codex_local", "claude_local", "opencode_local", "pi_local"].includes(adapterType) && runner === "auto";
  const resolvedRunner = runner === "auto"
    ? runnerDiscovery.data?.find(item => item.type === adapterType)?.defaultRunner
    : runner;
  const runnerDiscoveryReady = !needsRunnerDiscovery
    || (loginEnvironmentSettingsReady
      && runnerDiscovery.isSuccess && !runnerDiscovery.isFetching && resolvedRunner !== undefined);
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
  const claudeSetupSelectionKey = JSON.stringify([createdCompanyId, adapterType, runner, resolvedRunner, model, command,
    args, url, credentialMode, apiKey, selectedSavedKey, selectedApiKey?.binding, savedSubscription?.binding,
    resolvedLoginEnvironmentId, resolvedLoginEnvironment?.config]);
  const claudeSetupSelectionRef = useRef(claudeSetupSelectionKey);
  claudeSetupSelectionRef.current = claudeSetupSelectionKey;
  const activeClaudeQualification = useRef<{ attempt: number; selection: string } | null>(null);
  useEffect(() => {
    const active = activeClaudeQualification.current;
    if (!active || active.selection === claudeSetupSelectionKey) return;
    activeClaudeQualification.current = null;
    connectAttemptRef.current++;
    hiringAgentRef.current = null;
    autoConnectStartedRef.current = true;
    setLoading(false);
    setAdapterEnvLoading(false);
    setError("Configuration changed during setup. Connect again to test the current settings.");
  }, [claudeSetupSelectionKey]);
  const adapterSetupSelectionRef = useRef("");
  const adapterEnvErrorSelectionRef = useRef<string | null>(null);
  adapterSetupSelectionRef.current = adapterType === "codex_local" && runner === "auto" && resolvedLoginEnvironment?.driver === "sandbox"
    ? JSON.stringify([createdCompanyId, adapterType, runner, model, command, args, url, credentialMode, apiKey,
      selectedSavedKey, selectedApiKey?.binding, savedSubscription?.binding, resolvedLoginEnvironmentId, resolvedLoginEnvironment.config]) : "";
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
  const candidateRequiresAgent = environmentLoginRequiresAgent(loginHost, loginEnvironmentCapabilities);
  const loginComputer = useAgentComputerLogin({
    required: candidateRequiresAgent && candidateHostId === resolvedLoginEnvironmentId,
    agent: loginAgent,
    environmentId: candidateHostId,
    instanceDefaultEnvironmentId: instanceSettingsForLogin?.defaultEnvironmentId ?? null,
    settled: loginAgentSettled,
    holdKey: JSON.stringify([adapterType, model.trim()]),
  });
  const inLoginStep = effectiveOnboardingOpen && step === 4 && credentialMode !== "api" && connectPhase !== "idle";
  const host = useLoginAttemptHost(
    JSON.stringify([createdCompanyId, adapterType, model, runner, resolvedLoginEnvironmentId]),
    inLoginStep,
    connectPhase !== "collapsing" && !connectPhase.startsWith("unwind"),
    {
      environmentId: candidateHostId,
      requiresAgent: candidateRequiresAgent,
      ready: loginComputer.ready,
      canLogin: candidateSupportsPty,
      agentId: loginComputer.ownComputer ? loginAgentId ?? undefined : undefined,
    },
  );
  const loginHostId = host.environmentId;
  const loginComputerReady = host.ready;
  const loginRequiresAgent = host.requiresAgent;
  const canShowAdapterLogin = Boolean(adapterCaps.login && createdCompanyId && loginHostId && host.canLogin);
  const loginComputerReadFailed = loginRequiresAgent && !loginComputerReady && loginAgentQuery.isError;
  const loginComputerError = !loginRequiresAgent || loginComputerReady ? null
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
  // The cheap signal, re-read whenever the adapter type or the resolved login
  // environment changes (both are part of the query key). It reports whether
  // the host already holds a usable credential, with no adapter environment
  // test. The route reads only host-local state, so a login baked into a
  // sandbox image rather than held on the host reads as `absent` even though
  // the owner could already sign in — the panel then shows for one extra step
  // it did not strictly need, never the reverse.
  const authSignalQuery = useQuery({
    queryKey: createdCompanyId
      ? queryKeys.agents.authSignal(createdCompanyId, adapterType, resolvedLoginEnvironmentId)
      : ["agents", "none", "auth-signal", adapterType, resolvedLoginEnvironmentId],
    queryFn: () =>
      agentsApi.getAdapterAuthSignal(
        createdCompanyId!,
        adapterType,
        resolvedLoginEnvironmentId ?? undefined,
      ),
    enabled:
      Boolean(createdCompanyId) && effectiveOnboardingOpen && step === 4 && (canShowAdapterLogin || adapterType === "agy_local"),
  });
  const authSignalStatus = authSignalQuery.data?.status ?? null;
  const showAdapterLoginPanel =
    canShowAdapterLogin && (authSignalStatus === "absent" || authSignalStatus === "unknown");
  // A host Antigravity OAuth login detected on this machine satisfies the
  // subscription by itself: local runs execute with the host HOME, so the
  // hire must not detour through the separate managed login home (whose
  // credential check would fail against an empty directory) and no sign-in
  // attempt needs to be prepared. Only an OAuth login counts: a host API key
  // also reports status "present", but it is metered usage, not a
  // subscription — treating it as a login would let a user who left
  // Subscription selected skip OAuth and silently connect through the key.
  const hostAgyLoginPresent =
    adapterType === "agy_local" &&
    authSignalStatus === "present" &&
    authSignalQuery.data?.authMode === "subscription";

  // The same capability gate the agent configuration form uses to show its
  // login panel (AgentConfigForm.tsx:1064), minus the form's fourth input — a
  // full adapter test result. The cheap auth signal below stands in for that
  // input here, so this gate alone only decides whether the login mechanism
  // could ever apply to the current adapter and environment.
  const localLoginHealth = useQuery({ queryKey: queryKeys.health, queryFn: healthApi.get });
  const localAiLoginSupported = Boolean(localLoginHealth.data?.localAiLoginSupported ?? localLoginHealth.data?.deploymentMode === "local_trusted");
  const hostedGoogleAiLoginSupported = Boolean(localLoginHealth.data?.hostedGoogleAiLoginSupported);
  const canUseLocalLogin = Boolean(managedSubscriptionProvider) && (
    managedSubscriptionProvider === "google"
      ? (hostedGoogleAiLoginSupported || (resolvedLoginEnvironment?.driver === "local" && localAiLoginSupported))
      : (resolvedLoginEnvironment?.driver === "local" && localAiLoginSupported)
  );
  const googleHostedRedirect: boolean | "optional" = managedSubscriptionProvider === "google" && hostedGoogleAiLoginSupported
    ? (localAiLoginSupported ? "optional" : true)
    : false;
  const localLogin = useLocalAiLogin(createdCompanyId, {
    provider: managedSubscriptionProvider ?? "anthropic", method: "subscription",
    name: `My ${CONNECT_SOURCE_NAMES[adapterType] ?? managedProvider} subscription`,
    ownership: "personal", agentIds: [], allAgents: true,
  }, sourcePicked && (setupPrepared || Boolean(createdAgentId)) && effectiveOnboardingOpen && step === 4 && canUseLocalLogin && credentialMode !== "api" &&
    Boolean(managedProvider) && !savedSubscription && !savedKeys.storedLogin.data && !managedBindingForStep() && !hostAgyLoginPresent,
    adapterType === "claude_local" ? openedClaudeSessionId : null,
  );
  useEffect(() => {
    autoConnectStartedRef.current = false;
    hiringAgentRef.current = null;
    if (step === 4) {
      setLoading(false);
      setAdapterEnvLoading(false);
    }
    return () => { connectAttemptRef.current++; };
  }, [effectiveOnboardingOpen, createdCompanyId, adapterType, credentialMode, step]);


  /**
   * Restores the connect sequence after a reload.
   *
   * The panel resumes an active session on its own mount, but this step only
   * mounts the panel once the sequence has moved off `idle` — and a reload
   * starts the sequence at `idle` again, deliberately: `connectPhase` is not
   * in the draft. Without this read, a reload during a login would leave the
   * panel unmounted and the resumed session unreachable from this step. A 404
   * means no active session for the caller.
   */
  const managedSubscriptionIntent: AiConnectionLoginIntent | undefined = managedSubscriptionProvider
    ? { provider: managedSubscriptionProvider, method: "subscription", name: `My ${CONNECT_SOURCE_NAMES[adapterType] ?? managedProvider} subscription`, ownership: "personal", agentIds: [], allAgents: true }
    : undefined;
  const loginTarget = { environmentId: loginHostId ?? "", aiConnection: managedSubscriptionIntent };
  const dismissedLoginResumes = useRef(new Set<string>());
  const loginResumeKey = JSON.stringify([createdCompanyId, adapterType]);
  const activeLoginSessionQuery = useQuery({
    queryKey: createdCompanyId
      ? queryKeys.agents.activeLoginSession(createdCompanyId, adapterType)
      : ["agents", "none", "active-login-session", adapterType],
    queryFn: async ({ signal }) => {
      try {
        const session = adapterCaps.login?.panelMode === "submitted_browser_code"
          ? await agentsApi.getActiveClaudeSetupTokenLoginSession(createdCompanyId!, { signal })
          : await agentsApi.getActiveAdapterAuthLoginSession(createdCompanyId!, adapterType, { signal });
        if (session && dismissedLoginResumes.current.has(loginResumeKey)) {
          if (matchesAdapterLoginTarget(session, loginTarget)) await cancelAdapterLoginSession(createdCompanyId!, adapterType,
            adapterCaps.login?.panelMode === "submitted_browser_code", session.sessionId);
          return null;
        }
        return session;
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
    enabled:
      Boolean(createdCompanyId) && effectiveOnboardingOpen && step === 4 && canShowAdapterLogin && !dismissedLoginResumes.current.has(loginResumeKey),
  });
  useEffect(() => {
    if (dismissedLoginResumes.current.has(loginResumeKey) || !activeLoginSessionQuery.data || credentialMode === "api" || savedSubscription || savedKeys.storedLogin.data) return;
    // Re-derive the row's answer along with the sequence: a resumed session
    // implies a source was already picked, and the row stays a question
    // otherwise (see `sourcePicked` above).
    setSourcePicked(true);
    // Skip straight past the collapsing beat — that animation is for a press
    // landing on a step already on screen, not for a reload that should show
    // the running login at once. The panel's own mount reports the resumed
    // prompt through `onPromptReady`, below, which is what moves this beat
    // from `loading` to `ready`, exactly as a fresh press would.
    setConnectPhase((phase) => (phase === "idle" ? "loading" : phase));
  }, [activeLoginSessionQuery.data, credentialMode, savedSubscription, savedKeys.storedLogin.data]);
  /**
   * The signal is being fetched and has not answered yet.
   *
   * Worth its own state rather than folding into "no panel to show". Until it
   * answers, `authSignalStatus` is null and every not-signed-in customer looks
   * momentarily identical to a signed-in one — so the card would assert that
   * they are already signed in, for exactly as long as the request takes, and
   * then replace it with a sign-in prompt. A reassurance that is wrong and then
   * withdrawn is worse than saying nothing for a beat.
   */
  const authSignalUndecided =
    (canShowAdapterLogin || adapterType === "agy_local") && authSignalStatus === null;

  const isLocalAdapterCaps =
    adapterCaps.supportsInstructionsBundle ||
    adapterCaps.supportsSkills ||
    adapterCaps.supportsLocalAgentJwt;
  const isLocalAdapter =
    isLocalAdapterCaps ||
    adapterType === "claude_local" ||
    adapterType === "codex_local" ||
    adapterType === "grok_local" ||
    adapterType === "gemini_local" ||
    adapterType === "kimi_local" ||
    adapterType === "opencode_local" ||
    adapterType === "pi_local" ||
    adapterType === "cursor" ||
    adapterType === "agy_local" ||
    adapterType === "grok_local" ||
    adapterType === "hermes_local";
  // Build adapter grids dynamically from the UI registry + display metadata.
  // External/plugin adapters automatically appear with generic defaults, and
  // server-disabled types are filtered out.
  const { recommendedAdapters, moreAdapters } = useMemo(() => {
    const all = listUIAdapters()
      .filter((a) =>
        ONBOARDING_GRID_ADAPTER_TYPES.has(a.type) &&
        !disabledTypes.has(a.type) &&
        isVisualAdapterChoice(a.type)
      )
      .map((a) => ({ ...getAdapterDisplay(a.type), type: a.type }));

    // The recommended row is the first-onboarding set, full stop — not
    // whatever the display metadata marks recommended. A deployment can mark
    // another harness recommended and first onboarding still offers only
    // Claude, Codex and Grok up front; the rest live under "More harnesses" — and a
    // harness the deployment marks recommended is not offered there either,
    // so a server-side recommendation cannot widen first onboarding past
    // the set.
    return {
      recommendedAdapters: all.filter((a) => ONBOARDING_ADAPTER_TYPES.has(a.type)),
      moreAdapters: all.filter((a) => !ONBOARDING_ADAPTER_TYPES.has(a.type) && !a.recommended),
    };
  }, [disabledTypes]);
  const offeredSourceTypes = useMemo(() => new Set(recommendedAdapters.map((a) => a.type)), [recommendedAdapters]);

  useEffect(() => {
    if (moreAdapters.some((a) => a.type === adapterType)) {
      setShowMoreAdapters(true);
    }
  }, [moreAdapters, adapterType]);

  /**
   * A source chosen from the visible rows. Read off the rows rather than off
   * `adapterType` alone, because a restored draft can name an adapter this step
   * no longer offers — a selection the customer cannot see. Both rows count:
   * the recommended row and "More harnesses" — a pick from More is a real
   * selection, and excluding it left `connectStepReady` false forever.
   */
  const sourceSelected =
    sourcePicked &&
    [...recommendedAdapters, ...moreAdapters].some((opt) => opt.type === adapterType);

  const hasSavedSubscription = Boolean(savedSubscription || savedKeys.storedLogin.data ||
    hostAgyLoginPresent ||
    (credentialMode !== "api" && managedBindingForStep()));
  /** Without browser login, show instructions for the selected execution environment. */
  const connectStepHasNoSandbox =
    credentialMode !== "api" && !canShowAdapterLogin && !authSignalUndecided;
  const browserSignInUnavailable = connectStepHasNoSandbox && !hasSavedSubscription &&
    localLogin.status !== "ready" && !(canUseLocalLogin && managedProvider);

  /**
   * Whether the connect step may advance.
   *
   * One predicate, because there are two ways to advance and they drifted. The
   * button's condition and Cmd+Enter's were written out separately, so when the
   * button gained `sourceSelected` and `adapterEnvLoading` the keyboard kept the
   * older, shorter list — and hired against a source the row had never shown.
   * The same defect the button was just fixed for, one path over.
   *
   * `loading` is deliberately not here. The keyboard handler returns on it
   * before reaching any step, for a reason particular to keystrokes: a second
   * Enter re-enters a handler whose guard is state the first has not written
   * yet. That check belongs at the top of the handler, not per-step.
   *
   * Anything that gates this step belongs in here, so the next one is added
   * once rather than twice.
   */
  const restoredApiCredential = restoredSetup?.companyId === createdCompanyId
    && agentHarnessType(restoredSetup.adapterType, restoredSetup.adapterConfig) === agentHarnessType(adapterType)
    && !selectedSavedKey && (restoredSetup.adapterConfig.env as Record<string, unknown> | undefined)?.[apiKeyEnvKeyFor(adapterType)];
  const connectStepReady = Boolean(setupPrepared || createdAgentId) && sourceSelected && !adapterEnvLoading && !savedKeys.loading && runnerDiscoveryReady && !browserSignInUnavailable && connectionModelReady && !(adapterType === "agy_local" && authSignalQuery.isLoading);

  const desktopOnboardingDestination = cloudInstance && mobileOnboardingViewport
    ? cloudDesktopOnboardingUrl(cloudInstance, window.location.origin)
    : null;
  const mobileDesktopHandoffAvailable = Boolean(desktopOnboardingDestination
    && createdCompanyId && !sourcePicked && !setupAgentId && !createdAgentId
    && desktopNudgeDismissedFor !== createdCompanyId);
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
      || setupError || mobileDesktopHandoffAvailable
      || shouldSkipEarlyOnboardingSetupDraft({ isFreeInferenceOnboarding, onboardingVariantPending })) return;
    const companyId = createdCompanyId;
    earlySetupTried.current.add(companyId);
    preparingSetup.current.add(companyId);
    const id = crypto.randomUUID();
    void (async () => {
      if ((await agentsApi.list(companyId)).some(agent => agent.status !== "terminated")) return null;
      const provisionalAdapter = disabledTypes.has("process") ? recommendedAdapters[0]?.type : "process";
      if (!provisionalAdapter || !stillTheSameCompany(companyId) || mobileDesktopHandoffAvailableRef.current) return null;
      setSetupAgentId(id);
      return agentsApi.create(companyId, {
        setupId: id, name: AGENT_ROLE_LABELS[agentRole], appearance: agentAppearance,
        role: agentRole, adapterType: provisionalAdapter, adapterConfig: {},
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
  }, [step, createdCompanyId, adapterRegistryLoaded, setupAgentId, createdAgentId, setupPrepared, setupError, mobileDesktopHandoffAvailable, isFreeInferenceOnboarding, onboardingVariantPending]);

  useEffect(() => {
    if (step !== 4 || !createdCompanyId || !agentName.trim() || !adapterRegistryLoaded
      || mobileDesktopHandoffAvailable
      || createdAgentId || setupPrepared || preparingSetup.current.has(createdCompanyId) || setupError
      || (!sourceSelected && setupNameConflict === JSON.stringify([createdCompanyId, agentName.trim().toLowerCase()]))) return;
    const companyId = createdCompanyId;
    preparingSetup.current.add(companyId);
    const id = setupAgentId ?? crypto.randomUUID();
    let restoring = Boolean(setupAgentId);
    void (async () => {
      if (!setupAgentId) {
        // Only a persisted setup ID identifies an unfinished record for reuse.
        const sameName = (await agentsApi.list(companyId)).filter(agent =>
          agent.status !== "terminated" && agent.pauseReason !== "setup"
          && agent.name.trim().toLowerCase() === agentName.trim().toLowerCase());
        const existing = sourceSelected ? sameName.find(agent => agentHarnessType(agent.adapterType, agent.adapterConfig)
          === agentHarnessType(adapterType)) : undefined;
        if (existing) { restoring = true; return existing; }
        // A same-name record may already be complete; choose its provider before adopting it.
        if (!sourceSelected && sameName.length) {
          setSetupNameConflict(JSON.stringify([companyId, agentName.trim().toLowerCase()]));
          return null;
        }
      }
      const provisionalAdapter = disabledTypes.has("process") ? recommendedAdapters[0]?.type : "process";
      if (!sourceSelected && !provisionalAdapter) throw new Error("No agent adapters are available on this instance.");
      const createAdapter = sourceSelected ? adapterType : provisionalAdapter!;
      if (!stillTheSameCompany(companyId) || mobileDesktopHandoffAvailableRef.current) return null;
      setSetupAgentId(id);
      return agentsApi.create(companyId, {
      setupId: id, name: agentName.trim() || AGENT_ROLE_LABELS[agentRole], appearance: agentAppearance,
      role: agentRole, adapterType: createAdapter,
      // The name-only record is held in setup and has no selected harness yet.
      // Apply the runner only once a real source is chosen; sending a native
      // runner with the provisional process adapter is an invalid combination.
      ...(sourceSelected ? { runner } : {}),
      adapterConfig: {},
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
            setCommand("");
            setArgs("");
            setUrl("");
          } else {
            setAdapterType(agentHarnessType(agent.adapterType, config));
            setModel(typeof config.model === "string" ? config.model : "");
            setCommand(typeof config.command === "string" ? config.command : "");
            setArgs(Array.isArray(config.args) ? config.args.join(" ") : "");
            setUrl(typeof config.url === "string" ? config.url : "");
            setRunner(ONBOARDING_ADAPTER_TYPES.has(agentHarnessType(agent.adapterType, config))
              ? agent.adapterType === "paperclip_runner" ? "paperclip" : "legacy" : "auto");
            const binding = agent.runtimeConfig?.aiConnection as AiConnectionBinding | undefined;
            if (binding) setCredentialMode(binding.method === "api_key" ? "api" : "subscription");
            else if ((config.env as Record<string, unknown> | undefined)?.[apiKeyEnvKeyFor(adapterType)]) setCredentialMode("api");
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

  /**
   * Whether this step has a sign-in to do before it can hire.
   *
   * The same four conditions the card itself renders on, named once so the
   * footer button and the card cannot disagree about whether a login is
   * happening. When it is false — an API key, a source already signed in on the
   * sandbox, or a local CLI account — Connect verifies credentials before the hire.
   */
  const connectStepNeedsLogin = Boolean(
    credentialMode !== "api" &&
      // Connection-list invalidation can arrive before the login's completion
      // poll. Keep its controller mounted until it reports success; otherwise
      // the saved account replaces the panel and "Connecting" never finishes.
      (connectAuthUrl || (
        showAdapterLoginPanel &&
        !savedSubscription &&
        !(adapterType === "claude_local" && savedKeys.storedLogin.data)
      )) &&
      !savedKeys.loading &&
      createdCompanyId &&
      resolvedLoginEnvironmentId,
  );

  /**
   * Whether the source's login ends by taking a code back from the customer.
   *
   * This is what splits the two waits, and it is a real difference rather than
   * a cosmetic one. The browser-code login finishes here, in the field on the
   * card, so the button is busy and says so. The displayed-code login finishes
   * somewhere else entirely — another tab, possibly another device — so the
   * button is not busy, it is waiting, and a spinner would be claiming work
   * this screen is not doing.
   */
  const loginSubmitsBrowserCode =
    adapterCaps.login?.panelMode === "submitted_browser_code";

  /*
    The sequence's derived state. Space and visibility are separate throughout:
    the credential link fades on the first beat but keeps its space until the
    second, and the card takes its space on the second but only appears on the
    third — so the column slides once, when there is a reason for it to.
  */
  const connectCollapsed =
    connectPhase !== "idle" && connectPhase !== "unwindRow" && sourceSelected;
  const loginComputerPreparing = connectStepNeedsLogin && !loginComputerReady && !loginComputerError;
  const connectProgress = sourceSelected && !setupPrepared && !createdAgentId && !setupError ? "Creating your agent…" : loginComputerPreparing ? "Preparing your agent's computer…" : adapterEnvLoading ? "Testing connection…" : loading ? "Connecting…" : null;
  const connectHasCard = credentialMode === "api" || connectStepNeedsLogin || connectStepHasNoSandbox || Boolean(connectProgress);
  const connectCardLive =
    connectHasCard &&
    (connectPhase === "loading" ||
    connectPhase === "ready" ||
      connectPhase === "waiting" ||
      connectPhase === "connecting");
  const connectCardSpace = connectCardLive || (connectHasCard && connectPhase === "unwindCard");
  /**
   * Whether the card's contents are rendered at all.
   *
   * A beat longer than its space, and that beat matters. The height animates
   * away over `unwindRoom`, and an element with nothing in it has no height to
   * animate *from* — unmounting the contents when the space starts closing
   * collapsed the column in a single frame instead, a 54px jump measured right
   * after the fade. They stay until the room has finished closing.
   *
   * It cannot simply be "always", either: the panel starts a server session on
   * mount, so rendering it at idle would open an OAuth session merely because
   * the step was visited.
   */
  const connectCardMounted = connectCardSpace || connectPhase === "unwindRoom";
  const connectLinkSpace =
    connectPhase === "idle" ||
    connectPhase === "collapsing" ||
    connectPhase === "unwindRoom" ||
    connectPhase === "unwindRow";
  const connectLinkVisible = connectPhase === "idle" || connectPhase === "unwindRow";

  /**
   * When "Connecting" started, and whether the login behind it has finished.
   *
   * Two facts because they now arrive at different times. The button says
   * "Connecting" the moment a code is pasted, but the credential only exists
   * once the server confirms it, a poll and a completion read later. The hire
   * waits for both: the stored login, and two seconds of "Connecting" counted
   * from the paste — so a fast server still shows the state, and a slow one
   * does not have the hold added on top of its own wait.
   */
  const connectingSinceRef = useRef<number | null>(null);
  const [connectCredentialStored, setConnectCredentialStored] = useState(false);
  /** What the button was offering before a paste, for when the paste is refused. */
  const phaseBeforeSubmitRef = useRef<ConnectPhase>("waiting");

  /** A sign-in is running and has not succeeded. */
  const connectStepLoggingIn =
    (connectStepNeedsLogin && connectPhase !== "idle" && connectPhase !== "connecting") ||
    (sourcePicked && canUseLocalLogin && credentialMode === "subscription" && !hasSavedSubscription &&
      !managedBindingForStep() && localLogin.status !== "ready");

  // Detecting a credential is enough to start verification once the user has
  // chosen Claude or Codex. A saved-list refresh during that work is not a new
  // attempt, and a failed attempt waits for an explicit Connect retry.
  useEffect(() => {
    if (!effectiveOnboardingOpen || step !== 4 || connectPhase !== "ready" ||
        !connectStepReady || connectStepNeedsLogin || connectCredentialStored ||
        credentialMode !== "subscription" ||
        (adapterType !== "claude_local" && adapterType !== "codex_local" && adapterType !== "agy_local") ||
        (!hasSavedSubscription && localLogin.status !== "ready" && authSignalStatus !== "present") ||
        loading || autoConnectStartedRef.current) return;
    autoConnectStartedRef.current = true;
    void handleGiveHeartbeat();
  }, [effectiveOnboardingOpen, step, connectPhase, connectStepReady, connectStepNeedsLogin,
    connectCredentialStored, credentialMode, adapterType, hasSavedSubscription, localLogin.status, authSignalStatus, loading]);

  /**
   * The beats, each waiting for the animation before it.
   *
   * `loading` is the exception: it ends when the server produces a prompt, not
   * on a timer, so the card waits exactly as long as the login actually takes.
   */
  useEffect(() => {
    if (step !== 4) return;
    if (connectPhase === "collapsing") {
      const t = setTimeout(
        // A key has nothing to fetch — the field exists the moment the source
        // is chosen — and a source already signed in has nothing to fetch
        // either. Only a live sign-in spends a beat waiting for its prompt;
        // sending the others through it would stall them on a card that never
        // opens.
        () =>
          setConnectPhase(
            credentialMode === "api" || !connectStepNeedsLogin ? "ready" : "loading",
          ),
        beatDelay(SOURCE_COLLAPSE_MS),
      );
      return () => clearTimeout(t);
    }
    if (connectPhase === "connecting") {
      // Not before the login is stored. "Connecting" starts at the paste now,
      // ahead of the server confirming anything, so a hire from here would go
      // out against a source with no credential to run on.
      if (!connectCredentialStored || !runnerDiscoveryReady) return;
      // No success state: the step advances. The hold is so "Connecting" is
      // legible as a state rather than a flicker on the way out — a step that
      // left the instant a paste landed would read as the paste having gone
      // wrong. Counted from when "Connecting" appeared, so the time the server
      // spent confirming counts toward it instead of being added to it.
      //
      // A beat rather than a bare timer because Back stays live through it. A
      // dropped handle hired two seconds after the customer had backed out,
      // landing them on Review having asked for the opposite; `handleGiveHeartbeat`
      // has no notion of the phase and could not refuse it. Leaving the phase —
      // Back, the step changing, unmount — now cancels the hire with it.
      const shownFor =
        connectingSinceRef.current === null ? 0 : Date.now() - connectingSinceRef.current;
      const t = setTimeout(
        () => void handleGiveHeartbeat(),
        Math.max(0, CONNECTED_HOLD_MS - shownFor),
      );
      return () => clearTimeout(t);
    }
    if (connectPhase === "unwindCard") {
      const t = setTimeout(() => setConnectPhase("unwindRoom"), beatDelay(CARD_EXIT_MS));
      return () => clearTimeout(t);
    }
    if (connectPhase === "unwindRoom") {
      const t = setTimeout(() => setConnectPhase("unwindRow"), beatDelay(MAKE_ROOM_MS));
      return () => clearTimeout(t);
    }
    if (connectPhase === "unwindRow") {
      // Let the selection go as the row starts back, not once it has arrived.
      // Held to the end, the tile changed colour with nothing else moving —
      // a cut rather than a release. Released here it fades across the travel
      // and settles into its default instead of snapping to it. The tiles take
      // the slower duration while `settling`, so the fade lasts the journey.
      setSourcePicked(false);
      const t = setTimeout(() => setConnectPhase("idle"), beatDelay(SOURCE_COLLAPSE_MS));
      return () => clearTimeout(t);
    }
    return;
  }, [step, connectPhase, credentialMode, connectStepNeedsLogin, connectCredentialStored, runnerDiscoveryReady]);

  /**
   * The button's four faces, and which of them can be pressed.
   *
   * It is only live where there is something for it to do: a sign-in to open, a
   * key to submit, or a hire to run. Through the waits it is the step reporting
   * rather than offering — see `FooterNav`, where the label cross-fades over an
   * easing width so those changes read as one control rather than four.
   */
  const showApiAccountNote = credentialMode === "api" && !selectedApiKey && !hasGatewaySelection && !connectionModels &&
    ONBOARDING_ADAPTER_TYPES.has(adapterType);
  const showAdvancedSetup = sourceSelected && connectCardMounted && !connectProgress && credentialMode === "api" && createdCompanyId && (adapterType === "codex_local" || adapterType === "claude_local");
  const connectSourceLabel = CONNECT_SOURCE_NAMES[adapterType] ?? adapterType;
  const subscriptionSignIn = credentialMode === "subscription" &&
    ONBOARDING_ADAPTER_TYPES.has(adapterType);
  function prepareLocalLoginRetry() {
    setOpenedClaudeSessionId(null);
    autoConnectStartedRef.current = false;
    setError(null);
  }
  const localLoginPrimary = useLocalLoginPrimaryAction({
    enabled:
      sourcePicked &&
      connectPhase === "ready" &&
      canUseLocalLogin &&
      Boolean(managedProvider) &&
      credentialMode === "subscription" &&
      !hasSavedSubscription &&
      !managedBindingForStep() &&
      connectStepHasNoSandbox &&
      !connectStepNeedsLogin,
    adapterType,
    login: localLogin,
    onBeforeRetry: prepareLocalLoginRetry,
  });
  const localLoginAction = localLoginPrimary.action;
  const connectCta = resolveOnboardingConnectCta({
    passiveSubscriptionFooter: subscriptionSignIn && (Boolean(retryLogin) || localLoginAction?.kind === "retry" || (!error && !visibleAdapterEnvError)),
    setupError,
    retryLogin: !subscriptionSignIn && Boolean(retryLogin),
    connectProgress,
    adapterEnvLoading,
    connectPhase,
    hasSubmitLoginCode: Boolean(submitLoginCode),
    adapterType,
    connectStepNeedsLogin,
    connectSourceLabel,
    connectAuthUrl,
    localLoginAction,
    connectDisabled:
      !connectStepReady ||
      connectStepLoggingIn ||
      (credentialMode === "api" && !apiKey.trim() && !selectedApiKey && !restoredApiCredential && !managedBindingForStep()),
  });


  function unwindConnectStep() {
    if (credentialMode !== "api" && connectPhase !== "idle" && connectPhase !== "unwindRow") {
      captureOnboardingOAuthProgress({
        stage: "abandoned",
        provider: managedProvider ?? adapterType,
        adapterType,
        phase: connectPhase,
        companyId: createdCompanyId,
      });
    }
    setOpenedClaudeSessionId(null);
    localLogin.cancel();
    localLoginPrimary.resetSubmitting();
    dismissedLoginResumes.current.add(loginResumeKey);
    if (createdCompanyId) {
      void queryClient.cancelQueries({ queryKey: queryKeys.agents.activeLoginSession(createdCompanyId, adapterType) });
      if (canShowAdapterLogin && credentialMode !== "api") void cancelPendingAdapterLogin(createdCompanyId, adapterType,
        adapterCaps.login?.panelMode === "submitted_browser_code", loginTarget);
    }
    connectAttemptRef.current++;
    hiringAgentRef.current = null;
    setLoading(false);
    setAdapterEnvLoading(false);
    setConnectAuthUrl(null);
    setSubmitLoginCode(null);
    setRetryLogin(null);
    connectingSinceRef.current = null;
    setConnectCredentialStored(false);
    // Where the reverse starts depends on how far the sequence got. Backing out
    // during the collapse has no card to close and no room to give back.
    // With no card open, the row is the whole of the unwind.
    setConnectPhase(connectCardLive ? "unwindCard" : "unwindRow");
  }

  /**
   * What the step's primary action does, for both the button and Cmd+Enter.
   *
   * One function rather than the condition written twice. The keyboard path
   * has drifted from the button here before — the comment on its `step === 4`
   * branch is about exactly that — and the gap it left was a hire that skipped
   * a check. This one would be worse: Cmd+Enter would hire before the sign-in
   * it is meant to start, against a source with no credential.
   */
  function openConnectAuthorization() {
    if ((connectPhase !== "ready" && connectPhase !== "waiting") || !connectAuthUrl || retryLogin) return;
    captureOnboardingOAuthProgress({
      stage: "auth_link_opened",
      provider: managedProvider ?? adapterType,
      adapterType,
      phase: connectPhase,
      companyId: createdCompanyId,
    });
    window.open(connectAuthUrl, "_blank", "noreferrer,noopener");
    setConnectPhase("waiting");
  }

  function handleConnectStepPrimary() {
    if (setupError) { setSetupError(false); setSetupAttempt(value => value + 1); setError(null); return; }
    if (browserSignInUnavailable) return;
    if (retryLogin) {
      captureOnboardingOAuthProgress({
        stage: "retried",
        provider: managedProvider ?? adapterType,
        adapterType,
        phase: connectPhase,
        companyId: createdCompanyId,
      });
      setConnectAuthUrl(null);
      setSubmitLoginCode(null);
      setRetryLogin(null);
      connectingSinceRef.current = null;
      setConnectCredentialStored(false);
      setConnectPhase("loading");
      retryLogin();
      return;
    }
    if ((connectPhase === "ready" || connectPhase === "waiting") && submitLoginCode) {
      submitLoginCode();
      return;
    }
    // Mid-sequence the button belongs to the sign-in, not to the step.
    if (connectPhase === "ready" && connectStepNeedsLogin) {
      openConnectAuthorization();
      return;
    }
    if (localLoginPrimary.runPrimary()) {
      const stage =
        localLoginAction?.kind === "retry"
          ? "retried"
          : localLoginAction?.kind === "open_sign_in"
            ? "auth_link_opened"
            : null;
      if (stage) {
        captureOnboardingOAuthProgress({
          stage,
          provider: managedProvider ?? adapterType,
          adapterType,
          phase: connectPhase,
          companyId: createdCompanyId,
        });
      }
      return;
    }
    // The hold owns the hire once "Connecting" is showing. That now starts at
    // the paste, before the credential exists, so Cmd+Enter here would hire
    // against a source with nothing to run on.
    if (connectPhase === "connecting") return;
    if (connectStepLoggingIn) return;
    if (credentialMode === "api") {
      captureOnboardingApiKeySubmitted({
        provider: managedProvider ?? adapterType,
        adapterType,
        usedSavedKey: Boolean(selectedApiKey),
        companyId: createdCompanyId,
      });
    }
    setConnectAnalyticsOverride(null);
    void handleGiveHeartbeat();
  }

  /**
   * When the input canvas is open: exactly when a source has been chosen.
   *
   * The card is the answer to the tile that was just pressed, so an untouched
   * row leaves nothing under it — a sign-in bar offered before the question was
   * answered says the step already knows which provider is meant, which it does
   * not.
   *
   * This used to open for a pending sign-in as well, `|| showAdapterLoginPanel`,
   * so that a restored draft naming an adapter this step no longer offers still
   * had something to press. That reasoning came from when the row arrived with a
   * selection already made and an invisible one was a dead end. It is not one
   * now: the row is a question, an unofferable saved adapter simply leaves it
   * unanswered, and the visible tiles are the thing to press. `showAdapterLoginPanel`
   * still decides what goes *inside* the canvas — only not whether it exists.
   */

  /**
   * Open once there is something in it: a key field, a sign-in that has been
   * started, or the news that no sign-in is possible.
   *
   * It no longer opens on selection alone. The card is the sign-in itself now,
   * and a sign-in starts when Connect is pressed — so between picking a tile
   * and pressing the button there is nothing to put here, and the step is the
   * question and the button, which is what the design draws.
   */
  const canvasOpen =
    sourceSelected &&
    (credentialMode === "api" || connectCardSpace || connectStepHasNoSandbox);

  // The default (or a saved) adapterType can name an adapter the server has
  // since disabled — e.g. a cloud sandbox registry without claude_local. The
  // grid hides it, so without this snap the wizard would silently keep an
  // invisible selection and create an agent that can never acquire a lease.
  useEffect(() => {
    // Not until the registry has loaded. External adapter types are only
    // registered once the adapters query resolves, so before that a saved
    // external adapter is indistinguishable from a disabled one - and snapping
    // would replace the customer's choice with a built-in and persist it.
    if (!adapterRegistryLoaded) return;
    // Both rows count: a pick from "More harnesses" is a real selection
    // (sourceSelected counts both rows), and the More section opens for a
    // More pick, so it is on screen. Only snap when neither row offers the
    // saved adapter — e.g. a registry that no longer carries it.
    const visible = [...recommendedAdapters, ...moreAdapters].filter(
      (a) => !a.comingSoon,
    );
    if (visible.length === 0) {
      if (!ONBOARDING_ADAPTER_TYPES.has(adapterType)) { setAdapterType("claude_local"); setModel(""); setSourcePicked(false); }
      return;
    }
    if (visible.some((a) => a.type === adapterType)) return;
    // The snap lands on the recommended row — the one on screen. When the
    // pair itself is unavailable, fall back to Claude, matching the
    // empty-grid branch above.
    const next = recommendedAdapters[0]?.type ?? "claude_local";
    setAdapterType(next);
    // The snap is not a choice. It replaces a name the customer can no longer
    // see with the first one they can, which is the right thing to hold — but
    // holding it *as chosen* would put a filled tile and an open sign-in panel
    // on a step nobody has answered, and re-create by the back door exactly the
    // preselection this step was changed to stop doing. The saved answer was
    // unofferable, so the question is open again.
    setSourcePicked(false);
    // The snap only ever lands on the pair now, and neither member carries a
    // default model — the saved model belonged to the unofferable draft.
    setModel("");
  }, [adapterRegistryLoaded, recommendedAdapters, moreAdapters, adapterType]);

  const COMMAND_PLACEHOLDERS: Record<string, string> = {
    claude_local: "claude",
    codex_local: "codex",
    gemini_local: "gemini",
    kimi_local: "kimi",
    pi_local: "pi",
    grok_local: "grok",
    cursor: "agent",
    opencode_local: "opencode",
    agy_local: "agy",
    hermes_local: "hermes",
  };
  const effectiveAdapterCommand =
    command.trim() ||
    (COMMAND_PLACEHOLDERS[adapterType] ?? adapterType.replace(/_local$/, ""));

  // Throw the cached probe away whenever the thing it probed changes. Every
  // input to `buildAdapterConfig` belongs in this list, `credentialMode` and
  // `apiKey` included: the Connect handler reuses a passing result instead of
  // re-probing, so a dependency missing here is a hire that skips the check.
  //
  // That is reachable rather than theoretical. The hire runs after the probe
  // inside one try/catch, so a hire that fails — a network error, a server
  // error — leaves the pass sitting in state. Switch to an API key, paste one,
  // press Connect again, and without these two the wizard would hire against a
  // key nothing ever tested.
  useEffect(() => {
    if (step !== 4) return;
    if (adapterEnvResult !== null) setAdapterEnvResult(null);
    adapterEnvResultAppliedStoredLoginRef.current = false;
    if (adapterEnvError !== null && adapterEnvErrorSelectionRef.current !== adapterSetupSelectionRef.current) setAdapterEnvError(null);
  }, [step, adapterType, runner, model, command, args, url, credentialMode, apiKey, selectedSavedKey, selectedApiKey?.id, savedSubscription?.id, createdCompanyId, gatewayConnection, resolvedLoginEnvironmentId, runner === "auto" ? runnerDiscovery.data?.find(item => item.type === adapterType)?.defaultRunner : undefined]);

  /**
   * Leaving the step puts the row back to a question.
   *
   * Deliberately keyed on the step and nothing else. It used to reset on
   * `adapterType` too, which made picking a source take two clicks: the first
   * set the phase *and* the adapter, this effect saw the adapter change and put
   * the phase straight back to idle, and only a second click — which changed no
   * adapter, so woke no effect — was allowed to stand.
   *
   * Nothing else needs to reset it. A source can only change by being picked,
   * and picking sets the phase itself; the credential mode can only change
   * before the sequence starts, because its control is inert once the row has
   * collapsed. Switching either no longer needs its own reset: the panel keeps
   * its server session reachable for a later resume instead of releasing it on
   * the remount, so there is nothing left here for that change to undo.
   */
  useEffect(() => {
    if (step === 4) return;
    setOpenedClaudeSessionId(null);
    setConnectPhase("idle");
    setConnectAuthUrl(null);
    setSourcePicked(false);
    connectingSinceRef.current = null;
    setConnectCredentialStored(false);
  }, [step]);

  const selectedModel = (adapterModels ?? []).find((m) => m.id === model);
  const hasAnthropicApiKeyOverrideCheck =
    adapterEnvResult?.checks.some(
      (check) =>
        check.code === "claude_anthropic_api_key_overrides_subscription"
    ) ?? false;
  const shouldSuggestUnsetAnthropicApiKey =
    adapterType === "claude_local" &&
    adapterEnvResult?.status === "fail" &&
    hasAnthropicApiKeyOverrideCheck;
  const filteredModels = useMemo(() => {
    const query = modelSearch.trim().toLowerCase();
    return (adapterModels ?? []).filter((entry) => {
      if (!query) return true;
      const provider = extractProviderIdWithFallback(entry.id, "");
      return (
        entry.id.toLowerCase().includes(query) ||
        entry.label.toLowerCase().includes(query) ||
        provider.toLowerCase().includes(query)
      );
    });
  }, [adapterModels, modelSearch]);
  const groupedModels = useMemo(() => {
    if (adapterType !== "opencode_local") {
      return [
        {
          provider: "models",
          entries: [...filteredModels].sort((a, b) => a.id.localeCompare(b.id))
        }
      ];
    }
    const groups = new Map<string, Array<{ id: string; label: string }>>();
    for (const entry of filteredModels) {
      const provider = extractProviderIdWithFallback(entry.id);
      const bucket = groups.get(provider) ?? [];
      bucket.push(entry);
      groups.set(provider, bucket);
    }
    return Array.from(groups.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([provider, entries]) => ({
        provider,
        entries: [...entries].sort((a, b) => a.id.localeCompare(b.id))
      }));
  }, [filteredModels, adapterType]);

  function reset() {
    onboardingDraftStorage.clear();
    // Back to the first step — "Name your organization". There is no front
    // door before it anymore, so a fresh run opens here.
    setStep(1);
    setLoading(false);
    setError(null);
    setCompanyName("");
    // Back to the mount defaults: an empty name (the step's only question, and
    // what its CTA gates on) and the neutral role every onboarding hire uses.
    setAgentName("");
    setAgentAppearance(randomAgentAppearance());
    setAgentRole(DEFAULT_AGENT_ROLE);
    setAdapterType("claude_local");
    setRunner("auto");
    setModel("");
    setCommand("");
    setArgs("");
    setUrl("");
    setAdapterEnvResult(null);
    adapterEnvResultAppliedStoredLoginRef.current = false;
    setAdapterEnvError(null);
    setAdapterEnvLoading(false);
    setForceUnsetAnthropicApiKey(false);
    setUnsetAnthropicLoading(false);
    setClaudeOAuthStatus(null);
    setCreatedCompanyId(null);
    setCreatedCompanyPrefix(null);
    setCreatedAgentId(null);
    setSetupAgentId(null);
    setSetupPrepared(false);
    setSetupError(false);
    setCreatedCompanyGoalId(null);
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

  /**
   * Store the typed key as the customer's own user secret, and report whether it
   * is in place.
   *
   * A user secret rather than a company one, to match the subscription half of
   * this very step: signing in stores the Claude token as a user secret and
   * binds a `user_secret_ref`. Two credential modes on one step that scoped
   * their secrets differently would be hard to justify and easy to get wrong
   * later. It also keeps the key to the person who typed it instead of exposing
   * it to everyone with company secret access, and agent runs still resolve it
   * through the company's responsible user.
   *
   * A user secret needs a definition to hang off. The Claude token's is fixed
   * and server-owned; there is no such definition for API keys, so onboarding
   * creates a distinct definition for each new key, preserving existing keys. That needs company owner or admin rights, which
   * whoever just created this company in onboarding has.
   *
   * Returns false on failure, having set the error. Callers must treat false as
   * a stop: there is deliberately no path that hands the raw key back, because
   * the only thing left to do with it would be to embed it.
   */
  async function storeApiKeyUserSecret(companyId: string, isCurrent = () => true): Promise<boolean> {
    const key = normalizeApiKeyInput(apiKey);
    const envKey = apiKeyEnvKeyFor(adapterType);
    const stored = apiKeySecretRef.current?.key === key && apiKeySecretRef.current.companyId === companyId && apiKeySecretRef.current.envKey === envKey
      ? apiKeySecretRef.current : null;
    if (stored?.binding) return true;
    setApiKeyRejected(false);
    try {
      if (managedProvider) {
        const grantId = stored?.grantId ?? (await aiConnectionsApi.create(companyId, { provider: managedProvider, method: "api_key", name: `My ${CONNECT_SOURCE_NAMES[adapterType] ?? managedProvider} API`, ownership: "personal", apiKey: key, agentIds: [], allAgents: true })).grantId;
        apiKeySecretRef.current = { key, companyId, envKey, grantId };
        if (!isCurrent()) return false;
        if (!await selectManagedDefault(companyId, managedProvider, grantId, isCurrent)) return false;
        apiKeySecretRef.current = { key, companyId, envKey, grantId, aiConnection: { provider: managedProvider, method: "api_key", mode: "responsible_user" } };
        return true;
      }
      const legacyStored = await storeProviderApiKey(companyId, envKey, key);
      apiKeySecretRef.current = { key, companyId, envKey, binding: legacyStored.binding };
      return true;
    } catch (err) {
      if (isCurrent()) {
        captureOnboardingStepFailed({
          step: "connect_model",
          reason: "api_key_save_failed",
          provider: managedProvider ?? adapterType,
          method: "api_key",
        });
        const errorBody = err instanceof Error ? describeError(err).body : "";
        const rejected =
          (err instanceof ApiError && err.code === "ai_connection_api_key_rejected") ||
          errorBody.toLowerCase().includes("rejected this api key");
        setApiKeyRejected(rejected);
        setError(
          err instanceof Error
            ? `Could not store the API key: ${errorBody}`
            : "Could not store the API key.",
        );
      }
      return false;
    }
  }

  function selectManagedDefault(companyId: string, provider: string, grantId: string, isCurrent: () => boolean, visibleDefault?: string) {
    const key = JSON.stringify([companyId, provider]);
    let selection = defaultSelectionsRef.current.get(key);
    if (!selection) {
      selection = { pending: Promise.resolve(), queued: 0, revision: 0 };
      defaultSelectionsRef.current.set(key, selection);
    }
    const state = selection;
    state.revision++;
    state.queued++;
    const request = state.pending.then(async () => {
      if (!isCurrent()) return false;
      if (visibleDefault === grantId && (state.grantId === undefined || state.grantId === grantId)) return true;
      state.grantId = null;
      try {
        await aiConnectionsApi.setDefault(companyId, grantId);
        state.grantId = grantId;
      } finally {
        void queryClient.invalidateQueries({ queryKey: ["ai-connections", companyId] });
      }
      return isCurrent();
    }).finally(() => { state.queued--; });
    state.pending = request.catch(() => {});
    return request;
  }

  async function selectManagedSubscription(companyId: string, isCurrent: () => boolean) {
    const binding = managedBindingForStep();
    if (binding?.mode !== "responsible_user") return;
    const cached = managedSubscriptionRef.current?.companyId === companyId
      && managedSubscriptionRef.current.binding.provider === binding.provider ? managedSubscriptionRef.current : null;
    let grantId = cached?.grantId;
    if (!grantId && cached?.sessionId) grantId = (await aiConnectionsApi.loginResult(companyId, cached.sessionId)).grantId;
    const visibleDefault = savedSubscription?.aiConnection?.mode === "responsible_user" && savedSubscription.id.startsWith("ai:")
      ? savedSubscription.id.slice(3) : undefined;
    grantId ??= visibleDefault;
    if (!grantId) {
      const accounts = await aiConnectionsApi.list(companyId);
      if (!isCurrent()) return;
      const subscriptions = accounts.connections.filter(account => account.provider === binding.provider && account.method === "subscription"
        && account.ownership === "personal" && account.ownerUserId === accounts.currentUserId && account.status === "connected");
      const selected = subscriptions.find(account => account.isDefault) ?? (subscriptions.length === 1 ? subscriptions[0] : undefined);
      grantId = selected?.grantId;
    }
    if (!isCurrent()) return;
    if (!grantId) throw new Error("Choose a subscription account in Connections, then retry setup.");
    managedSubscriptionRef.current = { companyId, binding, grantId };
    await selectManagedDefault(companyId, binding.provider, grantId, isCurrent, visibleDefault);
  }

  function buildAdapterConfig(bindApiKey = false, setupRunner?: AgentRunner, existingAgent?: Agent): Record<string, unknown> {
    const adapter = getUIAdapter(adapterType);
    const activeApiKeyBinding =
      !managedBindingForStep() && credentialMode === "api" && (bindApiKey || selectedApiKey)
        ? selectedApiKey?.binding ?? apiKeySecretRef.current?.binding
        : undefined;
    const envBindings = {
      ...(defaultCreateValues.envBindings ?? {}),
      ...(activeApiKeyBinding ? { [apiKeyEnvKeyFor(adapterType)]: activeApiKeyBinding } : {}),
      ...(adapterType === "kimi_local"
        ? { KIMI_MODEL_NAME: { type: "plain", value: model || DEFAULT_KIMI_LOCAL_MODEL } }
        : {}),
    };

    const savedAgent = existingAgent ?? restoredSetup;
    const savedConfig = savedAgent?.companyId === createdCompanyId
      && agentHarnessType(savedAgent.adapterType, savedAgent.adapterConfig) === agentHarnessType(adapterType)
      ? savedAgent.adapterConfig : {};
    const builtConfig = adapter.buildAdapterConfig({
      ...defaultCreateValues,
      adapterType,
      envBindings,
      runner,
      ...(adapterType === "pi_local" ? { adapterSchemaValues: savedConfig } : {}),
      resolvedRunner: setupRunner ?? resolvedRunner,
      model:
        adapterType === "agy_local"
          ? model || DEFAULT_AGY_LOCAL_MODEL
          : adapterType === "gemini_local"
            ? model || DEFAULT_GEMINI_LOCAL_MODEL
            : adapterType === "kimi_local"
              ? model || DEFAULT_KIMI_LOCAL_MODEL
            : adapterType === "cursor"
              ? model || DEFAULT_CURSOR_LOCAL_MODEL
              : adapterType === "opencode_local"
                ? model || DEFAULT_OPENCODE_LOCAL_MODEL
                : model,
      command,
      args,
      url,
      dangerouslySkipPermissions:
        adapterType === "claude_local" || adapterType === "opencode_local",
      dangerouslyBypassSandbox:
        adapterType === "codex_local"
          ? runner === "legacy" && DEFAULT_CODEX_LOCAL_BYPASS_APPROVALS_AND_SANDBOX
          : defaultCreateValues.dangerouslyBypassSandbox
    });
    const savedEnv = { ...((savedConfig.env as Record<string, unknown>) ?? {}) };
    if (adapterType === "codex_local" && (existingAgent || managedBindingForStep())) {
      if (credentialMode === "api" || managedBindingForStep()) delete savedEnv.CODEX_HOME;
      if (credentialMode === "subscription" || managedBindingForStep()) delete savedEnv.OPENAI_API_KEY;
    }
    if (adapterType === "claude_local") {
      if (credentialMode === "api" || managedBindingForStep()) delete savedEnv[CLAUDE_OAUTH_TOKEN_ENV_KEY];
      if (credentialMode === "subscription" || managedBindingForStep()) {
        delete savedEnv.ANTHROPIC_API_KEY;
        delete savedEnv.ANTHROPIC_AUTH_TOKEN;
      }
    }
    const config = { ...savedConfig, ...builtConfig,
      ...((savedConfig.env || builtConfig.env) ? { env: { ...savedEnv, ...((builtConfig.env as object) ?? {}) } } : {}) };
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
    // A key typed on this step is the credential the agent is being hired with,
    // so it has to reach the configuration the hire sends — and the same one the
    // environment test probes, or the test would pass on a config the hire does
    // not use. Only when the mode asks for it: leaving a stale reference in the
    // config after switching back to a subscription is what the server rejects
    // alongside the Claude OAuth binding.
    //
    // A reference, never the key itself. The adapter configuration is
    // persisted and revisioned, so a `{ type: "plain", value }` here would leave
    // a live credential at rest in every copy of it. This mirrors
    // `buildFixedClaudeOAuthBinding`, which holds a reference to the stored
    // Claude token for the same reason.
    //
    // Guarded on the caller having stored the secret, not on the key being
    // present. If storing failed this stays false, and the right outcome is a
    // configuration with no credential — which the hire then blocks on — rather
    // than one that quietly falls back to embedding the value.
    if (!managedBindingForStep() && credentialMode === "api" && (bindApiKey || selectedApiKey)
      && (!((savedConfig.env as Record<string, unknown> | undefined)?.[apiKeyEnvKeyFor(adapterType)])
        || selectedSavedKey || apiKey.trim())) {
      const env =
        typeof config.env === "object" && config.env !== null && !Array.isArray(config.env)
          ? { ...(config.env as Record<string, unknown>) }
          : {};
      env[apiKeyEnvKeyFor(adapterType)] = selectedApiKey?.binding ?? apiKeySecretRef.current?.binding;
      if (adapterType === "kimi_local" && !env.KIMI_MODEL_NAME) {
        env.KIMI_MODEL_NAME = {
          type: "plain",
          value: model || DEFAULT_KIMI_LOCAL_MODEL,
        };
      }
      config.env = env;
    }
    if (adapterType === "kimi_local") {
      const env =
        typeof config.env === "object" && config.env !== null && !Array.isArray(config.env)
          ? { ...(config.env as Record<string, unknown>) }
          : {};
      if (!env.KIMI_MODEL_NAME) {
        env.KIMI_MODEL_NAME = {
          type: "plain",
          value: model || DEFAULT_KIMI_LOCAL_MODEL,
        };
      }
      config.env = env;
    }
    if (credentialMode === "subscription" && savedSubscription?.binding && !(savedConfig.env as Record<string, unknown> | undefined)?.CODEX_HOME) {
      config.env = { ...((config.env as object) ?? {}), CODEX_HOME: savedSubscription.binding };
    }
    return config;
  }

  function buildSetupRuntimeConfig(existingAgent?: Agent) {
    const savedAgent = existingAgent ?? restoredSetup;
    const runtimeConfig = buildOnboardingAgentRuntimeConfig(
      savedAgent?.companyId === createdCompanyId ? savedAgent.runtimeConfig : {},
      { preserveExisting: Boolean(existingAgent) },
    );
    const binding = managedBindingForStep();
    return { ...runtimeConfig, ...(binding ? { aiConnection: binding } : {}) };
  }

  const setupSnapshot = (step === 3 || step === 4) && setupPrepared && setupAgentId && !createdAgentId && !loading
    ? JSON.stringify({ name: agentName.trim() || AGENT_ROLE_LABELS[agentRole], appearance: agentAppearance,
      ...(sourceSelected && runnerDiscoveryReady ? {
        adapterType, runner,
        adapterConfig: buildAdapterConfig(Boolean(apiKeySecretRef.current?.binding)),
        defaultEnvironmentId: resolvedLoginEnvironmentId, runtimeConfig: buildSetupRuntimeConfig(),
        metadata: { ...restoredSetup?.metadata, setupAdapterPending: false },
      } : {}),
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
    const testRunner = existingAgent && runner === "auto" && agentHarnessType(existingAgent.adapterType, existingAgent.adapterConfig) === adapterType
      ? agentRunner(existingAgent.adapterType) : runner;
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
            queryClient.ensureQueryData({
              queryKey: queryKeys.environments.list(createdCompanyId),
              queryFn: () => environmentsApi.list(createdCompanyId),
            }),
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
          testedConfig = buildAdapterConfig(true, qualified.runner);
          if (appliedStoredClaudeLoginBinding) testedConfig.env = {
            ...(isEnvRecord(testedConfig.env) ? testedConfig.env : {}), ...buildFixedClaudeOAuthBinding(),
          };
          onQualifiedConfig?.(testedConfig, qualified.adapters, environmentId);
        }
        const automaticSubscription = credentialMode === "subscription"
          && ONBOARDING_ADAPTER_TYPES.has(adapterType);
        const tested = await selectOnboardingModel({
          explicitModel: automaticSubscription && !createdAgentId ? undefined
            : typeof testedConfig.model === "string" ? testedConfig.model : undefined,
          candidates: automaticSubscription ? localLoginHealth.data?.onboardingModels?.[adapterType] : undefined,
          signal, isCurrent: testIsCurrent,
          probe: async selectedModel => {
            const config = selectedModel ? { ...testedConfig, model: selectedModel } : testedConfig;
            const result = await agentsApi.testEnvironment(createdCompanyId, adapterType, {
              adapterConfig: config,
              ...(savedAgent?.companyId === createdCompanyId ? { agentId: savedAgent.id } : {}),
              ...(["codex_local", "claude_local", "opencode_local", "pi_local"].includes(adapterType) && testRunner !== "auto" ? { runner: testRunner } : {}),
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


  // Step 4 → 5 ("Give it a heartbeat"): hire the lead agent + seed its
  // instructions, then advance to Review. Guarded so revisiting step 4
  // doesn't hire a second agent.
  async function handleGiveHeartbeat() {
    if (!createdCompanyId) return;
    if (!setupPrepared && !createdAgentId) return;
    if (!connectionModelReady) {
      setError("Choose a model for this gateway connection before connecting your agent.");
      return;
    }
    const defaultSelection = defaultSelectionsRef.current.get(JSON.stringify([createdCompanyId, managedProvider]));
    if (createdAgentId && connectedSelectionRef.current?.selection === connectionSelection
      && !defaultSelection?.queued && connectedSelectionRef.current.defaultRevision === (defaultSelection?.revision ?? 0)) {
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
    autoConnectStartedRef.current = true;
    setLoading(true);
    setError(null);
    let qualifiedDiscovery: { adapters: AdapterInfo[]; environmentId: string | null } | undefined;
    try {
      if (adapterType === "opencode_local") {
        const selectedModelId = model.trim();
        if (!isValidOpenCodeModelId(selectedModelId)) {
          setError(
            "OpenCode requires an explicit model in provider/model format."
          );
          return;
        }
        if (adapterModelsError) {
          setError(
            adapterModelsError instanceof Error
              ? adapterModelsError.message
              : "Failed to load OpenCode models."
          );
          return;
        }
        if (adapterModelsLoading || adapterModelsFetching) {
          setError(
            "OpenCode models are still loading. Please wait and try again."
          );
          return;
        }
        const discoveredModels = adapterModels ?? [];
        if (!discoveredModels.some((entry) => entry.id === selectedModelId)) {
          setError(
            discoveredModels.length === 0
              ? "No OpenCode models discovered. Run `opencode models` and authenticate providers."
              : `Configured OpenCode model is unavailable: ${selectedModelId}`
          );
          return;
        }
      }

      // Onboarding applies a stored Claude subscription login automatically,
      // with no extra control. A new user who signs in, leaves, and returns
      // should not sign in a second time — that is the board's direction.
      // The binding is a reference to the owner's stored value, never the
      // value itself (see buildFixedClaudeOAuthBinding). The server rejects
      // that binding together with a configured ANTHROPIC_API_KEY, so this
      // checks the built configuration first and asks the status route only
      // when there is no such conflict.
      //
      // Read the stored-login status before the environment test below, and
      // fold it into one adapter configuration. The test must probe the same
      // configuration the hire sends — a config without the binding can
      // report missing authentication for a user the binding would have
      // covered.
      // Store the key before anything is built from it, so both the probe and the
      // hire describe it the same way — as a reference. A failure here stops the
      // hire rather than falling through to a configuration with no credential.
      let apiKeyStored = false;
      if (credentialMode === "api" && !selectedApiKey && apiKey.trim()) {
        apiKeyStored = await storeApiKeyUserSecret(createdCompanyId, isCurrent);
        if (!apiKeyStored || !isCurrent()) return;
      }
      if (credentialMode === "api" && selectedApiKey?.aiConnection?.mode === "responsible_user") {
        const grantId = selectedApiKey.id.startsWith("ai:") ? selectedApiKey.id.slice(3) : undefined;
        if (!grantId) throw new Error("Choose a connected API account before continuing.");
        if (!await selectManagedDefault(createdCompanyId, selectedApiKey.aiConnection.provider, grantId, isCurrent, grantId)) return;
      }
      if (credentialMode !== "api" && canUseLocalLogin && managedProvider && !managedBindingForStep() && !savedSubscription && !savedKeys.storedLogin.data && !hostAgyLoginPresent) {
        const account = await localLogin.connect();
        if (!isCurrent()) return;
        managedSubscriptionRef.current = { companyId: createdCompanyId, binding: { provider: managedProvider, method: "subscription", mode: "responsible_user" }, grantId: account.grantId };
      }
      if (credentialMode === "subscription") await selectManagedSubscription(createdCompanyId, isCurrent);
      if (!isCurrent()) return;
      const managedBinding = managedBindingForStep();
      const existingAgent = createdAgentId ? await agentsApi.get(createdAgentId, createdCompanyId) : undefined;
      if (!isCurrent()) return;
      if (existingAgent?.runtimeConfig.aiConnection && credentialMode === "api" && selectedApiKey?.binding && !managedBinding) {
        throw new Error("Choose a connected API account or Enter a new API key to replace this agent’s connected account.");
      }
      const existingRunner = existingAgent && runner === "auto" && agentHarnessType(existingAgent.adapterType, existingAgent.adapterConfig) === adapterType
        ? agentRunner(existingAgent.adapterType) : undefined;
      const baseAdapterConfig = buildAdapterConfig(apiKeyStored, existingRunner, existingAgent);
      let storedClaudeLogin: ClaudeOAuthTokenStatusResponse | null = null;
      if (
        !managedBinding && adapterType === "claude_local" &&
        !adapterConfigHasAnthropicApiKey(baseAdapterConfig)
      ) {
        try {
          storedClaudeLogin = await agentsApi.getClaudeOAuthTokenStatus(createdCompanyId);
        } catch (err) {
          // A fixed 404 means the owner has no stored value. It is not a
          // failure.
          if (!(err instanceof ApiError) || err.status !== 404) throw err;
          storedClaudeLogin = null;
        }
        if (!isCurrent()) return;
        setClaudeOAuthStatus(storedClaudeLogin);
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

      if (isLocalAdapter) {
        // A cached result is reusable only when it tested the same
        // configuration the hire below sends, and only when it does not
        // block the hire — see blocksAgentCreate. With the "Test now" card
        // gone, this button is the only way to re-probe. Reusing a stale
        // blocking result, or a result from a config that did not carry the
        // stored login, would lock out a customer who has since fixed the
        // problem or signed in.
        const cachedUsable =
          credentialMode !== "subscription" && !needsClaudeSetupQualification({ adapterType, runner, savedAgentId: createdAgentId, environment: resolvedLoginEnvironment }) && adapterEnvResult &&
          adapterEnvResultAppliedStoredLoginRef.current === shouldApplyStoredClaudeLogin &&
          !blocksAgentCreate(adapterEnvResult)
            ? adapterEnvResult
            : null;
        const result =
          cachedUsable ??
          (await runAdapterEnvironmentTest(hireAdapterConfig, shouldApplyStoredClaudeLogin, isCurrent,
            (config, adapters, environmentId) => { hireAdapterConfig = config; qualifiedDiscovery = { adapters, environmentId }; }, existingAgent, config => { hireAdapterConfig = config; }));
        if (!result || !isCurrent()) return;
        // Block the hire on a failed environment test. Also block it on a
        // pass or a warn result that reports missing authentication — the
        // agent cannot run without one of those.
        if (blocksAgentCreate(result)) {
          const nativeConnectionError = ["codex_local", "claude_local"].includes(adapterType) && result.adapterType === "paperclip_runner"
            ? result.checks.find(check => check.level === "error")?.message : undefined;
          setError(
            nativeConnectionError || (result.status === "fail"
              ? cloudInstance
                ? "Paperclip couldn't finish connecting this agent. Try connecting again."
                : "The environment test failed. Fix the reported checks before you hire this agent."
              : "No working authentication was found. Fix the reported checks before you hire this agent."),
          );
          return;
        }
      }

      // `agentRole` always holds a value now (see its default), so this is a
      // type narrowing rather than a gate — but it stays, because a future
      // path that clears the role must not reach a hire that silently no-ops.
      if (!agentRole || !isCurrent()) return;

      const hireName = agentName.trim() || AGENT_ROLE_LABELS[agentRole];
      if (createdAgentId && existingAgent) {
        await setupSave.current.catch(() => {});
        if (!isCurrent()) return;
        await agentsApi.update(createdAgentId, {
          adapterType,
          adapterConfig: hireAdapterConfig,
          ...(["codex_local", "claude_local", "opencode_local", "pi_local"].includes(adapterType) && (runner !== "auto" || existingRunner) ? { runner: existingRunner ?? runner } : {}),
          runtimeConfig: buildSetupRuntimeConfig(existingAgent),
        }, createdCompanyId);
        if (!isCurrent()) return;
        rememberConnectedSelection(createdAgentId);
        void queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(createdCompanyId) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(createdAgentId) });
        setStep(5);
        return;
      }

      // The company may already hold this agent. A wizard that reopens on the
      // agent step after the hire — the dashboard's agentless offer on a stale
      // list, a restored run — has no `createdAgentId` to stop it, and the
      // server accepts a repeat name by numbering it, so the customer who
      // walks the step twice ends up with "Ada" and "Ada 2". An agent with the
      // same name on the same source is that agent: adopt it and move on to
      // Review, the way a run that remembers its hire does.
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

      // Invalidation prevents sending a hire for an abandoned verification.
      // Once submitted, this existing API has no rollback contract; navigation
      // can only suppress its completion, just as it does for a manual hire.
      await setupSave.current.catch(() => {});
      if (!isCurrent()) return;
      const hire = await agentsApi.hire(createdCompanyId, {
        ...(setupAgentId ? { setupAgentId } : {}),
        // The name is optional; an agent that reaches here without one is
        // named for the job it was hired to do rather than left blank.
        name: hireName,
        appearance: agentAppearance,
        role: agentRole,
        ...(restoredSetup?.companyId === createdCompanyId ? { reportsTo: restoredSetup.reportsTo } : {}),
        adapterType,
        adapterConfig: hireAdapterConfig,
        ...(["codex_local", "claude_local", "opencode_local", "pi_local"].includes(adapterType) && runner !== "auto" ? { runner } : {}),
        ...(shouldApplyStoredClaudeLogin ? { applyStoredClaudeLogin: true } : {}),
        // The server owns what the first agent is told now: this marker seeds
        // the chief-of-staff persona over the agent's entry instruction file.
        // The wizard no longer composes or overwrites it.
        onboardingFirstAgent: true,
        ...(restoredSetup?.companyId === createdCompanyId && restoredSetup.defaultEnvironmentId ? { defaultEnvironmentId: resolvedLoginEnvironmentId } : {}),
        runtimeConfig: buildSetupRuntimeConfig()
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
      // The agent's instruction file is seeded server-side from the
      // `onboardingFirstAgent` marker above (the chief-of-staff persona). The
      // wizard no longer composes or overwrites it.

      if (!isCurrent()) return;
      setCreatedAgentId(agent.id);
      rememberConnectedSelection(agent.id);
      // Advance to the Review step — the lead is now online. The user drives
      // strategy + hiring from the planning chat after "Get started".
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
      // Authentication is already saved. A failed probe or hire must offer a
      // retry with that account, rather than keep the completed login busy.
      if (connectCredentialStored && isCurrent()) {
        connectingSinceRef.current = null;
        setConnectAuthUrl(null);
        setConnectPhase((phase) => phase === "connecting" ? "ready" : phase);
      }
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
        captureOnboardingStepSubmitted({ step: "create_agent", via: "enter", companyId: createdCompanyId });
        if (isFreeInferenceOnboarding) {
          void handleStartWithCloudTrial({ launchToChat: true });
        } else {
          setStep(4);
        }
      }
      // `connectStepReady`, the same predicate the step's button uses. Spelling
      // the condition out here again is what let this path hire against a
      // source the tile row had never shown, after the button was gated and
      // this was not.
      // Also gated on `connectStepLoggingIn`, the way the button is: a sign-in
      // that is already running has nothing for this to do, and re-entering it
      // would start a second server session.
      else if (
        step === 4 &&
        !connectCta.disabled &&
        agentName.trim() &&
        connectStepReady &&
        (retryLogin || submitLoginCode || Boolean(localLoginAction && !localLoginAction.disabled) || !connectStepLoggingIn)
      ) {
        captureOnboardingStepSubmitted({ step: "connect_model", via: "enter", companyId: createdCompanyId });
        handleConnectStepPrimary();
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
                  step={isFreeInferenceOnboarding ? (step === 1 ? 1 : 2) : onboardingStepPositionFor(step)}
                  total={isFreeInferenceOnboarding ? 2 : ONBOARDING_WIZARD_STEPS.length}
                  labels={
                    isFreeInferenceOnboarding
                      ? (["Name your organization", "Create your first agent"] as const)
                      : ONBOARDING_STEP_LABELS
                  }
                  canJumpToStep={(target) => {
                    const targetSteps = isFreeInferenceOnboarding ? [1, 3] : ONBOARDING_WIZARD_STEPS;
                    return canJumpToOnboardingStep({
                      targetStep: targetSteps[target - 1]!,
                      currentStep: step,
                      entryStep,
                    });
                  }}
                  onJumpToStep={(target) => {
                    const targetSteps = isFreeInferenceOnboarding ? [1, 3] : ONBOARDING_WIZARD_STEPS;
                    navigateToStep(targetSteps[target - 1]! as Step, "step_indicator");
                  }}
                />
              )}

              {/* The agent arc's progress strip. Numbered 1–3 over the wizard's
                  steps 3–5, because company creation already happened in Cloud
                  and the mission step is skipped when it did. */}
              {showsAgentArcStepper && !isFreeInferenceOnboarding && (
                <Stepper
                  step={agentArcStepFor(step)!}
                  canJumpToStep={(target) =>
                    canJumpToOnboardingStep({
                      targetStep: AGENT_ARC_WIZARD_STEPS[target - 1]!,
                      currentStep: step,
                      entryStep,
                    })
                  }
                  onJumpToStep={(target) => navigateToStep(AGENT_ARC_WIZARD_STEPS[target - 1]! as Step, "step_indicator")}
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
                                ? "Connect a model"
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
                            void handleStartWithCloudTrial({ launchToChat: true });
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

              {/* Step 4: Connect a model — adapter + model + env check (capsule above) */}
              {step === 4 && (
                <motion.div key="step-4" {...stepContentMotion} exit={stepHandoff ? stepContentMotion.exit : undefined} className="space-y-8">
                  {canUseCloudTrialStarter && connectPhase === "idle" && (
                    <div className="rounded-xl border border-border bg-card p-4 shadow-xs space-y-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="space-y-1">
                          <div className="flex items-center gap-2">
                            <Sparkles className="size-4 text-primary" />
                            <span className="text-sm font-semibold text-foreground">
                              Start right away
                            </span>
                            <Badge variant="secondary" className="rounded-full text-xs">
                              {resolveCloudTrialModel(cloudTrialStatus?.defaultModel).split("/").pop() ?? "Starter"}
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
                  {mobileDesktopHandoffAvailable && createdCompanyId && desktopOnboardingDestination && (
                    <MobileDesktopNudge
                      key={createdCompanyId}
                      destination={desktopOnboardingDestination}
                      companyId={createdCompanyId}
                      onDismiss={() => {
                        setDesktopNudgeDismissedFor(createdCompanyId);
                        modelSourceContainer.current?.querySelector<HTMLElement>('[role="radio"]')?.focus();
                      }}
                    />
                  )}
                  <div ref={modelSourceContainer}>
                    <ModelSourceTiles
                      label="Model source"
                      sources={recommendedAdapters.map((opt) => ({
                        id: opt.type,
                        label: CONNECT_SOURCE_NAMES[opt.type] ?? opt.label,
                        icon: <ModelSourceMark type={opt.type} Fallback={opt.icon} />,
                      }))}
                      mode={credentialMode}
                      selectedId={
                        sourcePicked &&
                        recommendedAdapters.some((opt) => opt.type === adapterType)
                          ? adapterType
                          : null
                      }
                      collapsed={connectCollapsed}
                      settling={connectPhase === "unwindRow"}
                      onSelect={(id) => {
                        if (connectPhase !== "idle" && connectPhase !== "unwindRow") return;
                        captureOnboardingModelSourceSelected({
                          adapterType: id,
                          provider: aiProviderForAdapter(id) ?? id,
                          credentialMode: credentialMode === "api" ? "api_key" : "subscription",
                          companyId: createdCompanyId,
                        });
                        autoConnectStartedRef.current = false;
                        setSourcePicked(true);
                        setAdapterType(id);
                        setApiKeyRejected(false);
                        if (id !== adapterType) setRunner("auto");
                        // Older drafts may already pair OpenAI with the Claude
                        // model retained by a previous source switch.
                        if (id !== adapterType || (id === "codex_local" && credentialMode === "subscription" && model.startsWith("claude-"))) {
                          if (id === "opencode_local") setModel(DEFAULT_OPENCODE_LOCAL_MODEL);
                          else if (id === "agy_local") setModel(DEFAULT_AGY_LOCAL_MODEL);
                          else if (id === "gemini_local") setModel(DEFAULT_GEMINI_LOCAL_MODEL);
                          else if (id === "kimi_local") setModel(DEFAULT_KIMI_LOCAL_MODEL);
                          else if (id === "cursor") setModel(DEFAULT_CURSOR_LOCAL_MODEL);
                          else setModel("");
                        }
                        setConnectPhase("collapsing");
                      }}
                    />

                    {adapterRegistryLoaded && recommendedAdapters.length === 0 && (
                      <p role="status" className="text-sm text-muted-foreground">
                        Claude, Codex, and Grok are unavailable on this instance. Ask an administrator to enable one,
                        or exit setup and choose New Agent on the Agents page to use another provider.
                      </p>
                    )}

                    {/* Fades on the first beat but keeps its space until the
                        second, so pressing a tile moves nothing vertically.
                        Once a sign-in is running there is no switching to keys
                        without abandoning it, so it goes rather than sitting
                        there inviting a press that cannot be honoured. */}
                    <motion.div
                      className="overflow-hidden"
                      /*
                        Inert once it has faded. It is clipped to nothing rather
                        than unmounted, so without this it stays clickable and
                        focusable — a control that has stopped applying, still
                        answering to a keyboard and still able to change the
                        credential mode out from under a running sign-in.
                      */
                      inert={!connectLinkVisible}
                      initial={false}
                      animate={{
                        opacity: connectLinkVisible ? 1 : 0,
                        height: connectLinkSpace ? "auto" : 0,
                      }}
                      transition={{ opacity: SOURCE_LINK_EXIT, height: MAKE_ROOM }}
                    >
                      <div className="-ml-3 mt-1">
                        <CredentialModeLink
                          mode={credentialMode}
                          onChange={(nextMode) => {
                            if (nextMode !== credentialMode) {
                              captureOnboardingCredentialModeSwitched({
                                fromMode: credentialMode === "api" ? "api_key" : "subscription",
                                toMode: nextMode === "api" ? "api_key" : "subscription",
                                adapterType: sourcePicked ? adapterType : undefined,
                                companyId: createdCompanyId,
                              });
                            }
                            setCredentialMode(nextMode);
                          }}
                        />
                        {savedKeyOptions.length > 0 && <p className="px-3 text-sm text-muted-foreground">{savedKeyOptions.length} saved API {savedKeyOptions.length === 1 ? "key available" : "keys available"}.</p>}
                        {credentialMode === "subscription" && authSignalStatus === "present" && <p className="px-3 text-sm text-muted-foreground">An existing provider connection is available.</p>}
                      </div>

                      {moreAdapters.length > 0 && (
                        <div className="mt-3">
                          <button
                            type="button"
                            className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                            onClick={() => setShowMoreAdapters((v) => !v)}
                          >
                            <ChevronDown
                              className={cn(
                                "size-3.5 transition-transform",
                                showMoreAdapters ? "rotate-0" : "-rotate-90",
                              )}
                            />
                            More harnesses ({moreAdapters.length})
                          </button>

                          {showMoreAdapters && (
                            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 mt-2.5">
                              {moreAdapters.map((opt) => (
                                <button
                                  key={opt.type}
                                  type="button"
                                  role="radio"
                                  aria-checked={sourcePicked && adapterType === opt.type}
                                  disabled={Boolean(opt.comingSoon)}
                                  onClick={() => {
                                    if (connectPhase !== "idle") return;
                                    autoConnectStartedRef.current = false;
                                    setSourcePicked(true);
                                    setAdapterType(opt.type);
                                    if (opt.type === "opencode_local") setModel(DEFAULT_OPENCODE_LOCAL_MODEL);
                                    else if (opt.type === "agy_local") setModel(DEFAULT_AGY_LOCAL_MODEL);
                                    else if (opt.type === "gemini_local") setModel(DEFAULT_GEMINI_LOCAL_MODEL);
                                    else if (opt.type === "kimi_local") setModel(DEFAULT_KIMI_LOCAL_MODEL);
                                    else if (opt.type === "cursor") setModel(DEFAULT_CURSOR_LOCAL_MODEL);
                                    else if (opt.type !== "codex_local") setModel("");
                                    setConnectPhase("collapsing");
                                  }}
                                  className={cn(
                                    "flex min-w-0 cursor-pointer flex-col items-center gap-1.5 rounded-md border p-3",
                                    "transition-(--tp-border-color-background-color) ease-(--motion-ease-standard) duration-(--motion-duration-fast)",
                                    "outline-none focus-visible:ring-ring/50 focus-visible:ring-(length:--rad-3)",
                                    opt.comingSoon && "opacity-40 cursor-not-allowed",
                                    sourcePicked && adapterType === opt.type
                                      ? "border-foreground/40 bg-accent"
                                      : "border-border bg-card hover:bg-accent/40",
                                  )}
                                >
                                  <span className="flex size-(--sz-30px) shrink-0 items-center justify-center">
                                    <ModelSourceMark type={opt.type} Fallback={opt.icon} />
                                  </span>
                                  <span className="text-(length:--text-compact) font-medium text-foreground truncate max-w-full">
                                    {CONNECT_SOURCE_NAMES[opt.type] ?? opt.label}
                                  </span>
                                  <CredentialTag mode={credentialMode} />
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </motion.div>
                  </div>

                  {/*
                    Room first, card second. `height` opens the space — which the
                    link's collapse shares, so the column slides once — and the
                    opacity only starts once that has finished. Reversed on the
                    way out: fade, then give the room back.

                    Nothing mounts to make that happen. A mount changes layout in
                    one frame, and no easing can smooth a step that has already
                    happened. Which means the card is always in the DOM, so it is
                    `inert` while closed: a clipped element is still focusable and
                    still announced, and the authorization field must not be
                    reachable inside a card nobody can see.
                  */}
                  <motion.div
                    className="overflow-hidden"
                    inert={!connectCardLive}
                    initial={false}
                    animate={{
                      height: connectCardSpace ? "auto" : 0,
                      marginTop: connectCardSpace ? 20 : 0,
                      opacity: connectCardLive ? 1 : 0,
                    }}
                    transition={{
                      height: MAKE_ROOM,
                      marginTop: MAKE_ROOM,
                      opacity: connectCardLive
                        ? { ...CARD_ENTER, delay: MAKE_ROOM.duration }
                        : CARD_EXIT,
                    }}
                  >
                    {/*
                      The wrapper is always rendered — that is what lets its
                      height animate rather than jump — but its contents are
                      not, and they outlive the space by a beat. See
                      `connectCardMounted`.
                    */}
                    <OnboardingSignInMark.Provider value={subscriptionSignIn ? <ModelSourceMark type={adapterType} Fallback={Loader2} /> : null}>
                    <OnboardingSignInRetry.Provider value={subscriptionSignIn && retryLogin ? handleConnectStepPrimary : null}>
                    {!connectCardMounted ? null : connectProgress ? (
                      <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
                        <Loader2 className="size-4 animate-spin" />
                        {connectProgress}
                      </p>
                    ) : credentialMode === "api" ? (
                      <OnboardingLoginCard
                        revealTogether={showApiAccountNote}
                        instruction={<span className="grid gap-1">
                          <span>{hasGatewaySelection || connectionModels ? "Choose a model for your saved connection" : savedKeyOptions.length ? "Choose a saved API key or enter a new one" : `Provide your ${
                          CONNECT_SOURCE_NAMES[adapterType] ?? adapterType
                        } API key to connect.`}</span>
                          {showApiAccountNote && <span id="onboarding-api-account-note">This will be your default {connectSourceLabel} account.</span>}
                        </span>}
                      >
                        {!hasGatewaySelection && <SavedProviderKeySelect {...savedKeys} options={savedKeyOptions} disabled={loading || adapterEnvLoading} value={selectedApiKey?.id ?? ""} onChange={(id) => {
                          setGatewayConnection(undefined);
                          if (connectionModels) setModel("");
                          setSelectedSavedKey(createdCompanyId ? { companyId: createdCompanyId, envKey: apiKeyEnvKeyFor(adapterType), id } : null);
                          setApiKey("");
                        }} />}
                        {!selectedApiKey && !hasGatewaySelection && !connectionModels && (
                          <OnboardingApiKeyField
                            adapterType={adapterType}
                            value={apiKey}
                            describedBy={showApiAccountNote ? "onboarding-api-account-note" : undefined}
                            description={!showApiAccountNote && managedProvider ? `This will be your default ${CONNECT_SOURCE_NAMES[adapterType] ?? managedProvider} account.` : undefined}
                            rejected={apiKeyRejected}
                            onChange={(value) => {
                              setSelectedSavedKey(createdCompanyId ? { companyId: createdCompanyId, envKey: apiKeyEnvKeyFor(adapterType), id: "" } : null);
                              setApiKeyRejected(false);
                              setApiKey(value);
                            }}
                            onSubmit={() => handleConnectStepPrimary()}
                            availableAdapterTypes={offeredSourceTypes}
                            onSwitchProvider={(targetAdapterType) => {
                              setAdapterType(targetAdapterType);
                              setRunner("auto");
                              setModel("");
                              setSelectedSavedKey(
                                createdCompanyId
                                  ? { companyId: createdCompanyId, envKey: apiKeyEnvKeyFor(targetAdapterType), id: "" }
                                  : null,
                              );
                              setApiKeyRejected(false);
                              setError(null);
                            }}
                          />
                        )}
                        {hasGatewaySelection && (gatewayLookupFailed ? <>
                          <p role="alert" className="text-sm text-destructive">Your saved gateway connection could not be loaded. Retry to choose a model and connect your agent.</p>
                          <Button type="button" variant="outline" disabled={loading || adapterEnvLoading} onClick={() => { void connectionModelState.refresh(); }}>
                            Retry loading connection
                          </Button>
                        </> : <p role="status" className="text-sm text-muted-foreground">{connectionModelState.refreshing
                          ? "Loading your saved gateway connection…"
                          : "Gateway connection saved. Choose a model, then Connect to test it and finish setting up your agent."}</p>)}
                        {connectionModels && <ModelDropdown models={connectionModels.models} value={model}
                          onChange={setModel} open={modelOpen} onOpenChange={setModelOpen}
                          allowDefault={false} required groupByProvider={false}
                          creatable={connectionModels.models.length === 0} presentation="native" />}
                        {(hasGatewaySelection || connectionModels) && <Button type="button" variant="ghost" disabled={loading || adapterEnvLoading} onClick={() => {
                          setGatewayConnection(undefined);
                          setSelectedSavedKey({ companyId: createdCompanyId!, envKey: apiKeyEnvKeyFor(adapterType), id: "" });
                          setModel("");
                        }}>Use a different API key</Button>}
                      </OnboardingLoginCard>
                    ) : connectStepNeedsLogin && loginComputerError ? (
                      <div className="space-y-2">
                        <p role="alert" className="text-sm text-destructive">{loginComputerError}</p>
                        <Button type="button" variant="outline" disabled={retryingLoginComputer} onClick={() => void retryLoginComputer()}>
                          {loginComputerReadFailed ? "Retry" : "Retry preparation"}
                        </Button>
                      </div>
                    ) : connectStepNeedsLogin &&
                      loginComputerReady &&
                      createdCompanyId &&
                      loginHostId ? (
                      /* The same panel the agent configuration form shows after
                         a test — see AdapterLoginPanel in AgentConfigForm.tsx —
                         in the connect step's chrome. It owns the session; the
                         step owns the sequence around it.

                         No "Use saved login" control: the hire step already
                         applies a stored login on its own. */
                      <AdapterLoginPanel
                        key={`${adapterType}:${loginHostId}:${host.agentId ?? ""}`}
                        companyId={createdCompanyId}
                        adapterType={adapterType}
                        environmentId={loginHostId}
                        requiresAgent={loginRequiresAgent}
                        agentId={host.agentId}
                        chrome="onboarding"
                        aiConnection={managedSubscriptionIntent}
                        autoStart
                        active={connectCardLive}
                        onPromptReady={(url) => {
                          if (!connectCardLive) return;
                          if (url && url !== connectAuthUrl) {
                            captureOnboardingOAuthProgress({
                              stage: "started",
                              provider: managedProvider ?? adapterType,
                              adapterType,
                              phase: connectPhase,
                              companyId: createdCompanyId,
                            });
                          }
                          setConnectAuthUrl(url);
                          // The prompt arriving is what ends the waiting beat.
                          if (url) setConnectPhase((p) => (p === "loading" ? "ready" : p));
                        }}
                        onOpenAuthorization={openConnectAuthorization}
                        onRetryReady={retry => {
                          if (connectCardLive) setRetryLogin(() => retry);
                        }}
                        onSubmitReady={submit => setSubmitLoginCode(() => submit)}
                        onCodeSubmitted={() => {
                          captureOnboardingOAuthProgress({
                            stage: "code_submitted",
                            provider: managedProvider ?? adapterType,
                            adapterType,
                            phase: connectPhase,
                            companyId: createdCompanyId,
                          });
                          // The button reacts to the paste, not to the server.
                          // Waiting for the login to be stored left about a
                          // second of a button still reading "Waiting for code"
                          // after the code had already gone in.
                          phaseBeforeSubmitRef.current = connectPhase;
                          connectingSinceRef.current = Date.now();
                          setConnectCredentialStored(false);
                          setConnectPhase("connecting");
                        }}
                        onSubmitFailed={() => {
                          // Only while the button still says "Connecting". The
                          // panel stays mounted through Back's exit, so a failure
                          // that landed after Back restored the button and
                          // reopened the card the customer was leaving — without
                          // the address Back had cleared, so its sign-in could
                          // not even be pressed.
                          if (connectPhase !== "connecting") return;
                          // Refused, failed or timed out — the card says which.
                          // The button goes back to what it was offering rather
                          // than spinning on a login that is not coming.
                          connectingSinceRef.current = null;
                          setConnectCredentialStored(false);
                          setConnectPhase(
                            phaseBeforeSubmitRef.current === "ready" ? "ready" : "waiting",
                          );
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
                        onConnected={(sessionId) => {
                          captureOnboardingOAuthProgress({
                            stage: "connected",
                            provider: managedProvider ?? adapterType,
                            adapterType,
                            phase: connectPhase,
                            companyId: createdCompanyId,
                          });
                          if (managedSubscriptionProvider) managedSubscriptionRef.current = { companyId: createdCompanyId, binding: { provider: managedSubscriptionProvider, method: "subscription", mode: "responsible_user" }, sessionId };
                          setConnectAuthUrl(null);
                          // Not into a card the customer has left. The panel is
                          // still mounted through Back's exit, and a login that
                          // finished there pulled the step back into "Connecting"
                          // and on into a hire they had just backed away from.
                          // The login is stored either way; what this refuses is
                          // only the step moving forward after they chose to go.
                          if (
                            connectPhase !== "loading" &&
                            connectPhase !== "ready" &&
                            connectPhase !== "waiting" &&
                            connectPhase !== "connecting"
                          ) {
                            return;
                          }
                          // The hold before the step advances is the phase's own
                          // beat, above, so that backing out during it cancels
                          // the hire. It counts from the paste when there was
                          // one, and from here for a login that finished without
                          // one — a resumed session, or a code handed out rather
                          // than pasted back.
                          if (connectingSinceRef.current === null) {
                            connectingSinceRef.current = Date.now();
                          }
                          setConnectCredentialStored(true);
                          setConnectPhase("connecting");
                        }}
                        onStored={() => {
                          queryClient.invalidateQueries({
                            queryKey: queryKeys.agents.authSignal(
                              createdCompanyId,
                              adapterType,
                              resolvedLoginEnvironmentId,
                            ),
                          });
                        }}
                      />
                    ) : hasSavedSubscription || localLogin.status === "ready" ? null : connectStepHasNoSandbox ? (
                      canUseLocalLogin && managedProvider ? (
                        <LocalProviderLoginInstructions
                          adapterType={adapterType}
                          hostedRedirect={googleHostedRedirect}
                          {...localLoginPrimary.instructionsProps}
                          authorizationOpened={Boolean(openedClaudeSessionId && openedClaudeSessionId === localLogin.sessionId)}
                          onOpenAuthorization={adapterType === "claude_local" ? (address) => {
                            captureOnboardingOAuthProgress({
                              stage: "auth_link_opened",
                              provider: managedProvider ?? adapterType,
                              adapterType,
                              companyId: createdCompanyId,
                            });
                            setOpenedClaudeSessionId(localLogin.sessionId ?? null);
                            window.open(address, "_blank", "noopener,noreferrer");
                          } : undefined}
                          login={{
                            ...localLogin,
                            retry: () => {
                              captureOnboardingOAuthProgress({
                                stage: "retried",
                                provider: managedProvider ?? adapterType,
                                adapterType,
                                companyId: createdCompanyId,
                              });
                              prepareLocalLoginRetry();
                              localLogin.retry();
                            },
                          }}
                        />
                      ) : adapterType === "agy_local" ? (
                        <p className="text-xs text-muted-foreground">Antigravity is not signed in on this machine. Run agy in your terminal to sign in, or connect with an API key.</p>
                      ) : browserSignInUnavailable ? <p role="status" className="text-xs text-muted-foreground">This environment does not support browser sign-in. Go back to use an API key or choose another model.</p> : null
                    ) : null}
                    </OnboardingSignInRetry.Provider>
                    </OnboardingSignInMark.Provider>
                    {showAdvancedSetup && (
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
                        <summary className="cursor-pointer text-sm text-muted-foreground">Advanced</summary>
                        <OnboardingGatewaySetup
                          companyId={createdCompanyId} agentId={setupAgentId ?? undefined} environmentId={resolvedLoginEnvironmentId ?? undefined}
                          adapterType={adapterType} disabled={loading || adapterEnvLoading}
                          className="-ml-3"
                          onComplete={binding => {
                            setGatewayConnection({ companyId: createdCompanyId, adapterType, binding });
                            setApiKey("");
                            setModel("");
                            setError(null);
                          }} />
                      </details>
                    )}
                  </motion.div>

                  {/* Conditional adapter fields */}

                  {/* Progress is shown above; failed checks remain actionable here. */}
                  {/* Not while the hire is in flight. The probe's result lands
                      before the hire it gates has finished, so a warn that does
                      not block — the identity and target INFO checks, which
                      every run reports — rendered a block of diagnostics for the
                      moment between the probe returning and the step advancing.
                      It read as an error thrown up by a sign-in that had just
                      succeeded.

                      `loading` is the right gate rather than the connect phase:
                      it is false again by the time a blocking result has stopped
                      the hire, because `handleGiveHeartbeat` clears it in its
                      `finally` after the early return — so a genuine block still
                      shows its checks, which is the whole reason this is here. */}
                  {isLocalAdapter && !loading && (visibleAdapterEnvError || (adapterEnvResult && adapterEnvResult.status !== "pass")) && (
                    <div className="space-y-2 rounded-md border border-border p-3">
                      {visibleAdapterEnvError && (
                        <div className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-(length:--text-micro) text-destructive">
                          {visibleAdapterEnvError}
                        </div>
                      )}

                      {runnerDiscoveryError && (
                        <Button type="button" variant="outline" disabled={runnerDiscovery.isFetching || loginEnvironmentsFetching || loginSettingsFetching || loginPolicyFetching} onClick={() => void retryRunnerAvailability()}>
                          Retry setup
                        </Button>
                      )}

                      {adapterEnvResult &&
                      adapterEnvResult.status === "pass" ? (
                        <div className="space-y-2 animate-in fade-in slide-in-from-bottom-1 duration-300">
                          {/* Use the shared status-chip helper with the done
                              status hue, so the pass banner derives its fill,
                              text, and border from the design tokens in both
                              modes instead of raw color values. */}
                          <div
                            className="status-chip flex items-center gap-2 rounded-md border px-2.5 py-2 text-(length:--text-micro)"
                            style={{ "--sc": "var(--status-task-done)" } as CSSProperties}
                          >
                            <Check className="size-3.5 shrink-0" />
                            <span className="font-medium">Passed</span>
                          </div>
                          {/* Show the checks on a pass too, so the target and the
                              auth signals stay visible before the hire. */}
                          <AdapterEnvironmentResult result={adapterEnvResult} showHints={localLoginHealth.isSuccess && !cloudInstance} />
                        </div>
                      ) : adapterEnvResult ? (
                        <AdapterEnvironmentResult result={adapterEnvResult} showHints={localLoginHealth.isSuccess && !cloudInstance} />
                      ) : null}

                      {shouldSuggestUnsetAnthropicApiKey && (
                        <div className="rounded-md border border-amber-300/60 bg-amber-50/40 px-2.5 py-2 space-y-2">
                          <p className="text-(length:--text-micro) text-amber-900/90 leading-relaxed">
                            Claude failed while{" "}
                            <span className="font-mono">ANTHROPIC_API_KEY</span>{" "}
                            is set. You can clear it in this adapter config
                            and retry the probe.
                          </p>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 px-2.5 text-xs"
                            disabled={
                              adapterEnvLoading || unsetAnthropicLoading
                            }
                            onClick={() => void handleUnsetAnthropicApiKey()}
                          >
                            {unsetAnthropicLoading
                              ? "Retrying..."
                              : "Unset ANTHROPIC_API_KEY"}
                          </Button>
                        </div>
                      )}

                      {adapterEnvResult && adapterEnvResult.status === "fail" && localLoginHealth.isSuccess && !cloudInstance && (
                        <div className="rounded-md border border-border/70 bg-muted/20 px-2.5 py-2 text-(length:--text-micro) space-y-1.5">
                          <p className="font-medium">Manual debug</p>
                          <p className="text-muted-foreground font-mono break-all">
                            {adapterType === "cursor"
                              ? `${effectiveAdapterCommand} -p --mode ask --output-format json \"Respond with hello.\"`
                              : adapterType === "codex_local"
                              ? `${effectiveAdapterCommand} exec --json -`
                              : adapterType === "gemini_local"
                                ? `${effectiveAdapterCommand} --output-format json "Respond with hello."`
                              : adapterType === "kimi_local"
                                ? `${effectiveAdapterCommand} -p "Respond with hello." --output-format stream-json`
                              : adapterType === "opencode_local"
                                ? `${effectiveAdapterCommand} run --format json "Respond with hello."`
                              : adapterType === "agy_local"
                                ? `${effectiveAdapterCommand} -p "Respond with hello." --output-format stream-json`
                              : adapterType === "grok_local"
                                ? `${effectiveAdapterCommand} --single "Respond with hello." --output-format streaming-json`
                              : `${effectiveAdapterCommand} --print - --output-format stream-json --verbose`}
                          </p>
                          <p className="text-muted-foreground">
                            Prompt:{" "}
                            <span className="font-mono">Respond with hello.</span>
                          </p>
                          {ONBOARDING_ADAPTER_TYPES.has(adapterType) ? (
                            <p className="text-muted-foreground">
                              If authentication fails, connect your subscription in the browser above or use an API key.
                            </p>
                          ) : adapterType === "cursor" ||
                          adapterType === "gemini_local" ||
                          adapterType === "kimi_local" ||
                          adapterType === "opencode_local" ? (
                            <p className="text-muted-foreground">
                              If auth fails, set{" "}
                              <span className="font-mono">
                                {adapterType === "cursor"
                                  ? "CURSOR_API_KEY"
                                  : adapterType === "gemini_local"
                                    ? "GEMINI_API_KEY"
                                    : adapterType === "kimi_local"
                                      ? "KIMI_MODEL_NAME + KIMI_MODEL_API_KEY"
                                    : "OPENAI_API_KEY"}
                              </span>{" "}
                              in env or run{" "}
                              <span className="font-mono">
                                {adapterType === "cursor"
                                  ? "agent login"
                                  : adapterType === "gemini_local"
                                      ? "gemini auth"
                                      : adapterType === "kimi_local"
                                        ? "kimi login"
                                      : "opencode auth login"}
                              </span>
                              .
                            </p>
                          ) : (
                            <p className="text-muted-foreground">If login is required, connect the provider above and retry.</p>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {(adapterType === "http" ||
                    adapterType === "openclaw_gateway") && (
                    <div>
                      <label className="text-xs text-muted-foreground mb-1 block">
                        {adapterType === "openclaw_gateway"
                          ? "Gateway URL"
                          : "Webhook URL"}
                      </label>
                      <input
                        className="w-full rounded-md border border-border bg-transparent px-3 py-2 text-sm font-mono outline-none focus:ring-1 focus:ring-ring placeholder:text-muted-foreground/50"
                        placeholder={
                          adapterType === "openclaw_gateway"
                            ? "ws://127.0.0.1:18789"
                            : "https://..."
                        }
                        value={url}
                        onChange={(e) => setUrl(e.target.value)}
                      />
                    </div>
                  )}
                </motion.div>
              )}
              </AnimatePresence>

              {/* Step 5: Review — lead is online (shared capsule above) */}
              {/* Step 5: nothing. The heading names the agent and says it is
                  ready, and the pill above has just woken to show it — a
                  checklist restating those in three rows only asked the
                  customer to audit work they watched happen. */}

              {/* Error */}
              {visibleError && (
                <div className="mt-3">
                  <p className="text-xs text-destructive">{visibleError}</p>
                </div>
              )}

              {/* Step 1 shares the arc's footer so the pair keeps its shape and
                  position from the first screen onward. It has no Back: step 1
                  is the first screen now that the front door is gone, and
                  `canGoBackFromOnboardingStep` returns false for it. */}
              {(isAgentArcStep || step === 1) && (
                <FooterNav
                  compact={step === 4 && Boolean(showAdvancedSetup) && connectCardSpace}
                  onBack={
                    // On the connect step Back unwinds the sign-in first, and
                    // only means "the previous step" once nothing is running.
                    step === 4 && connectPhase !== "idle"
                      ? unwindConnectStep
                      : canGoBackFromOnboardingStep({ currentStep: step, entryStep })
                        ? () => navigateToStep(backStepFrom(step), "back_button")
                        : undefined
                  }
                  // The prototype's cloud flow hires on this step and calls the
                  // action "Create". Here the model step sits between, so this
                  // one advances — which is exactly the distinction the
                  // prototype's own local flow draws with "Next".
                  primaryLabel={
                    step === 1
                      ? "Continue"
                      : step === 5
                        ? "Get started"
                        : step === 4
                          ? connectCta.label
                          : isFreeInferenceOnboarding
                            ? "Start chatting"
                            : "Next"
                  }
                  primaryIcon={step === 4 ? connectCta.icon : undefined}
                  loadingLabel={
                    step === 1
                      ? "Creating..."
                      : step === 3 && isFreeInferenceOnboarding
                        ? "Starting..."
                        : step === 4
                          ? "Connecting"
                          : "Launching..."
                  }
                  // The browser-code login is finished on this screen, so the
                  // button is genuinely busy for its duration and shows it. The
                  // displayed-code login is not — see `loginSubmitsBrowserCode`
                  // — so it stays a still, disabled Next instead of spinning
                  // against work happening in another tab.
                  // Step 4 says what it is doing through `connectCta` instead:
                  // it has four faces and only two of them are the step working.
                  loading={step === 4 ? false : step === 3 ? (isFreeInferenceOnboarding && startingCloudTrial) : loading}
                  primaryDisabled={
                    step === 1
                      ? !companyName.trim() || loading
                      : step === 3
                        ? !agentName.trim() || (isFreeInferenceOnboarding && (startingCloudTrial || loading))
                        : step === 4
                          ? connectCta.disabled || loading
                          : loading || launchStateIncomplete
                  }
                  onPrimary={() => {
                    if (step === 1) {
                      captureOnboardingStepSubmitted({ step: "name_org", via: "button", companyId: createdCompanyId });
                      void handleCreateCompany();
                    } else if (step === 3) {
                      captureOnboardingStepSubmitted({ step: "create_agent", via: "button", companyId: createdCompanyId });
                      if (isFreeInferenceOnboarding) {
                        void handleStartWithCloudTrial({ launchToChat: true });
                      } else {
                        setStep(4);
                      }
                    }
                    // One button, two jobs — start the sign-in, or hire — and
                    // Cmd+Enter has to do the same thing. See
                    // `handleConnectStepPrimary`.
                    else if (step === 4) {
                      captureOnboardingStepSubmitted({ step: "connect_model", via: "button", companyId: createdCompanyId });
                      handleConnectStepPrimary();
                    } else handleLaunchToChat();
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
      ? "text-green-700 dark:text-green-300 border-green-300 dark:border-green-500/40 bg-green-50 dark:bg-green-500/10"
      : result.status === "warn"
      ? "text-amber-700 dark:text-amber-300 border-amber-300 dark:border-amber-500/40 bg-amber-50 dark:bg-amber-500/10"
      : "text-red-700 dark:text-red-300 border-red-300 dark:border-red-500/40 bg-red-50 dark:bg-red-500/10";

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
