import { useId } from "react";
import { Plus, UserRound } from "lucide-react";
import {
  aiConnectionCatalogSlug,
  type AiConnectionBinding,
  type AiProviderPluginSummary,
} from "@paperclipai/shared";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { AppLogo } from "@/pages/apps/AppLogo";
import { Button } from "@/components/ui/button";
import { aiConnectionDisplayLabel, aiConnectionProblem, aiConnectionRestrictedAudienceWarning, isAiConnectionCompatibleForSelection, personalAiDefault } from "./model";
import { isHiddenManagedPluginConnection } from "./managed-harness";
import type { AiConnectionPickerProps } from "./AiConnectionPicker";
import type { AiConnectionSummary } from "./model";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";

function ConnectionLabel({
  connection,
  pluginProvider,
  label,
  wrap = false,
}: {
  connection: AiConnectionSummary;
  pluginProvider?: AiProviderPluginSummary;
  label?: string;
  wrap?: boolean;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <AppLogo
        name={pluginProvider?.name ?? connection.name}
        brandKey={aiConnectionCatalogSlug(connection.provider, connection.routing)}
        logoUrl={pluginProvider?.logoUrl}
        darkLogoUrl={pluginProvider?.darkLogoUrl}
        size={20}
        compact
      />
      <span className={cn(wrap ? "min-w-0 break-words whitespace-normal" : "truncate", ANALYTICS_MASK_CLASS)}>{label ?? aiConnectionDisplayLabel(connection)}</span>
    </span>
  );
}

/** The same connection control on Create agent and Harness / Runtime. */
export function AiConnectionSelect({
  requirement,
  connections,
  pluginProviders,
  value,
  currentUserId,
  readOnly,
  loading,
  error,
  onRetry,
  onConnect,
  onReconnect,
  onChange,
  adapterType,
  model,
  allowYouCom = true,
  onUseHarnessAuth,
}: AiConnectionPickerProps & {
  adapterType: string;
  model?: string;
  pluginProviders?: AiProviderPluginSummary[];
  allowYouCom?: boolean;
  onUseHarnessAuth?: () => void;
}) {
  const selectId = useId();
  const pluginProviderFor = (connection: AiConnectionSummary) =>
    connection.routing?.kind === "plugin" && connection.routing.pluginKey
      ? pluginProviders?.find((p) => p.pluginKey === connection.routing?.pluginKey)
      : undefined;
  const personal = personalAiDefault(connections, requirement, currentUserId);
  const selected =
    value?.mode === "responsible_user"
      ? personal
      : connections.find(
          (c) => c.companyId === requirement.companyId && c.id === value?.connectionId && c.grantId === value?.grantId,
        );
  const compatible = connections
    .filter(
      (c) =>
        (allowYouCom || c.routing?.kind !== "youcom-inference") &&
        c.companyId === requirement.companyId &&
        (!isHiddenManagedPluginConnection(c, pluginProviders) || c.id === selected?.id) &&
        isAiConnectionCompatibleForSelection(
          c,
          adapterType,
          model,
        ),
    )
    .sort(
      (a, b) =>
        Number(b.id === selected?.id) - Number(a.id === selected?.id) ||
        Number(Boolean(a.routing)) - Number(Boolean(b.routing)) ||
        a.name.localeCompare(b.name),
    );
  const unavailable = Boolean(
    value &&
      value.mode !== "responsible_user" &&
      !selected &&
      !loading &&
      !error,
  );
  const canUseDefault = (allowYouCom || personal?.routing?.kind !== "youcom-inference") && isAiConnectionCompatibleForSelection(
    personal ?? {
      provider: requirement.provider,
      method: "api_key",
      mode: "responsible_user",
    },
    adapterType,
    model,
  );
  const listedIncompatible = selected && !compatible.some((c) => c.id === selected.id);
  const incompatible = Boolean(listedIncompatible)
    || Boolean(value && !unavailable && !loading && !error && !isAiConnectionCompatibleForSelection(selected ?? value, adapterType, model));
  const restrictedWarning = !loading && !error && !unavailable && !incompatible && !(selected && aiConnectionProblem(selected))
    ? aiConnectionRestrictedAudienceWarning(value, selected)
    : null;
  const change = (id: string) => {
    if (id === "connect") return onConnect();
    if (id === "harness_auth") return onUseHarnessAuth?.();
    if (id === "responsible_user" && canUseDefault)
      return onChange({
        provider: requirement.provider,
        method: personal?.method ?? "api_key",
        mode: "responsible_user",
      });
    const connection = compatible.find((c) => c.id === id);
    if (!connection || aiConnectionProblem(connection)) return;
    onChange({
      provider: connection.provider,
      method: connection.method,
      mode: connection.ownership === "shared" ? "shared" : "delegated",
      connectionId: connection.id,
      grantId: connection.grantId,
    } satisfies AiConnectionBinding);
  };
  return (
    <div className="space-y-2">
      <label className="text-xs text-muted-foreground" htmlFor={selectId}>
        Connection
      </label>
      <Select
        value={
          value?.mode === "responsible_user"
            ? "responsible_user"
            : (value?.connectionId ?? (onUseHarnessAuth ? "harness_auth" : ""))
        }
        onValueChange={change}
        disabled={readOnly || loading || Boolean(error)}
      >
        <SelectTrigger id={selectId} aria-label="Connection" title={selected ? aiConnectionDisplayLabel(selected) : undefined} className={cn("w-full", ANALYTICS_MASK_CLASS)}>
          <SelectValue
            placeholder={
              loading ? "Loading connections…" : "Choose a connection"
            }
          >
            {selected
              ? <ConnectionLabel connection={selected} pluginProvider={pluginProviderFor(selected)} label={value?.mode === "responsible_user" ? "Responsible user’s default" : undefined} />
              : value?.mode === "responsible_user"
                ? "Responsible user’s default"
                : value ? "Unavailable connection" : onUseHarnessAuth ? "Use harness sign-in" : undefined}
          </SelectValue>
        </SelectTrigger>
        <SelectContent className={ANALYTICS_MASK_CLASS}>
          {onUseHarnessAuth && <SelectItem value="harness_auth">Use harness sign-in</SelectItem>}
          {listedIncompatible && selected && (
            <SelectItem value={selected.id} disabled>
              <ConnectionLabel connection={selected} pluginProvider={pluginProviderFor(selected)} label={`${aiConnectionDisplayLabel(selected)} · Incompatible with this harness and model`} wrap />
            </SelectItem>
          )}
          {compatible.map((c) => (
            <SelectItem
              key={c.id}
              value={c.id}
              disabled={Boolean(aiConnectionProblem(c))}
            >
              <ConnectionLabel connection={c} pluginProvider={pluginProviderFor(c)} label={`${aiConnectionDisplayLabel(c)}${c.status !== "connected" ? " · Reconnect" : ""}`} wrap />
            </SelectItem>
          ))}
          {(canUseDefault || value?.mode === "responsible_user") && (
            <SelectItem value="responsible_user" disabled={!canUseDefault}>
              <span className="flex size-5 shrink-0 items-center justify-center"><UserRound className="size-4" /></span>
              Responsible user’s default
              {!canUseDefault && " · Incompatible with this harness and model"}
            </SelectItem>
          )}
          <SelectItem value="connect">
            <span className="flex size-5 shrink-0 items-center justify-center"><Plus className="size-4" /></span>
            Connect an account…
          </SelectItem>
        </SelectContent>
      </Select>
      {!readOnly && onReconnect && !loading && !error && (
        <Button type="button" variant="outline" onClick={onReconnect}>Reconnect account</Button>
      )}
      {error && (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
          <Button type="button" variant="outline" onClick={onRetry}>
            Retry connections
          </Button>
        </div>
      )}
      {value?.mode === "responsible_user" && !personal && !loading && !error ? (
        <p role="alert" className="text-sm text-destructive">
          You have no default account for this provider.{" "}
          {!readOnly && <Button type="button" variant="link" className="h-auto p-0 text-sm" onClick={onConnect}>Connect an account</Button>}
          {readOnly ? " Connect an account or choose another connection." : " or choose another connection."}
        </p>
      ) : unavailable ? (
        <p role="alert" className="text-sm text-destructive">
          This connection is unavailable. Choose another connection.
        </p>
      ) : incompatible ? (
        <p role="alert" className="text-sm text-destructive">
          This connection does not support the current harness and model.
          Choose a compatible connection.
        </p>
      ) : selected && aiConnectionProblem(selected) ? (
        <p role="alert" className="text-sm text-destructive">
          {aiConnectionProblem(selected)}
        </p>
      ) : restrictedWarning ? (
        <p role="note" data-testid="ai-connection-restricted-audience-warning" className="text-xs text-warning">
          {restrictedWarning}
        </p>
      ) : null}
    </div>
  );
}
