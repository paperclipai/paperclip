import { OnboardingCardField } from "../AdapterLoginChrome";
import {
  detectMismatchedApiKeyProvider,
  normalizeApiKeyInput,
  providerApiKeysHelp,
} from "../../lib/onboarding-login-helpers";

export function OnboardingApiKeyField({
  adapterType,
  value,
  describedBy,
  description,
  rejected,
  onChange,
  onSubmit,
  onSwitchProvider,
  availableAdapterTypes,
}: {
  adapterType: string;
  value: string;
  describedBy?: string;
  description?: string;
  rejected: boolean;
  onChange: (normalizedValue: string) => void;
  onSubmit: () => void;
  onSwitchProvider: (targetAdapterType: "claude_local" | "codex_local" | "grok_local") => void;
  /** Sources this step offers. A detected provider outside it is named but not offered as a switch. */
  availableAdapterTypes?: ReadonlySet<string>;
}) {
  const mismatchedProvider = detectMismatchedApiKeyProvider(value, adapterType);
  const canSwitch = Boolean(mismatchedProvider) &&
    (!availableAdapterTypes || availableAdapterTypes.has(mismatchedProvider!.targetAdapterType));
  const apiKeysHelp = rejected ? providerApiKeysHelp(adapterType) : null;
  const article =
    mismatchedProvider?.detectedLabel === "Anthropic" || mismatchedProvider?.detectedLabel === "OpenAI" || mismatchedProvider?.detectedLabel === "xAI"
      ? "an"
      : "a";

  return (
    <div className="flex flex-col gap-2">
      <OnboardingCardField
        label="API key"
        describedBy={describedBy}
        description={description}
        placeholder="Enter API key here"
        masked
        autoFocus
        value={value}
        onChange={(next) => onChange(normalizeApiKeyInput(next))}
        onSubmit={onSubmit}
      />
      {mismatchedProvider && (
        <p role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 text-xs text-muted-foreground">
          <span>
            That looks like {article} {mismatchedProvider.detectedLabel} API key.
            {!canSwitch && ` ${mismatchedProvider.detectedLabel} is not available on this instance.`}
          </span>
          {canSwitch && <button
            type="button"
            className="font-medium text-foreground underline underline-offset-2"
            onClick={() => onSwitchProvider(mismatchedProvider.targetAdapterType)}
          >
            Switch to {mismatchedProvider.detectedLabel}
          </button>}
        </p>
      )}
      {apiKeysHelp && (
        <p role="status" className="px-2 text-xs text-muted-foreground">
          {apiKeysHelp.hint}{" "}
          <a
            href={apiKeysHelp.url}
            target="_blank"
            rel="noreferrer noopener"
            className="font-medium text-foreground underline underline-offset-2"
          >
            Open {apiKeysHelp.label}
          </a>
        </p>
      )}
    </div>
  );
}
