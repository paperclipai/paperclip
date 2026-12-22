import { useMutation } from "@tanstack/react-query";
import {
  microsoftFoundryConnectionConfigSchema,
  type MicrosoftFoundryAuthMode,
  type MicrosoftFoundryConnectionConfig,
  type MicrosoftFoundryDiscoveredModel,
  type MicrosoftFoundryPreflightResult,
} from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { microsoftFoundryApi } from "@/api/microsoft-foundry";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";

export interface MicrosoftFoundryFormState {
  projectEndpoint: string;
  authMode: MicrosoftFoundryAuthMode;
  tenantId: string;
  clientId: string;
  acrLoginServer: string;
  blobAccountUrl: string;
  blobContainer: string;
  aksResourceId: string;
  defaultModel: string;
}

export function initialMicrosoftFoundryFormState(
  existing?: MicrosoftFoundryConnectionConfig,
): MicrosoftFoundryFormState {
  return {
    projectEndpoint: existing?.projectEndpoint ?? "",
    authMode: existing?.authMode ?? "entra_service_principal",
    tenantId: existing?.tenantId ?? "",
    clientId: existing?.clientId ?? "",
    acrLoginServer: existing?.acrLoginServer ?? "",
    blobAccountUrl: existing?.blobAccountUrl ?? "",
    blobContainer: existing?.blobContainer ?? "",
    aksResourceId: existing?.aksResourceId ?? "",
    defaultModel: existing?.defaultModel ?? "",
  };
}

export function buildMicrosoftFoundryConfig(
  state: MicrosoftFoundryFormState,
): MicrosoftFoundryConnectionConfig {
  const opt = (value: string) => {
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  };
  return microsoftFoundryConnectionConfigSchema.parse({
    projectEndpoint: state.projectEndpoint.trim(),
    authMode: state.authMode,
    ...(state.authMode === "entra_service_principal"
      ? {
          tenantId: opt(state.tenantId),
          clientId: opt(state.clientId),
        }
      : {}),
    ...(opt(state.acrLoginServer) ? { acrLoginServer: opt(state.acrLoginServer) } : {}),
    ...(opt(state.blobAccountUrl) ? { blobAccountUrl: opt(state.blobAccountUrl) } : {}),
    ...(opt(state.blobContainer) ? { blobContainer: opt(state.blobContainer) } : {}),
    ...(opt(state.aksResourceId) ? { aksResourceId: opt(state.aksResourceId) } : {}),
    ...(opt(state.defaultModel) ? { defaultModel: opt(state.defaultModel) } : {}),
  });
}

export function MicrosoftFoundryFields({
  companyId,
  state,
  credential,
  reconnect,
  disabled,
  onChange,
  onCredentialChange,
  onPreflightModels,
}: {
  companyId: string;
  state: MicrosoftFoundryFormState;
  credential: string;
  reconnect: boolean;
  disabled?: boolean;
  onChange: (next: MicrosoftFoundryFormState) => void;
  onCredentialChange: (value: string) => void;
  onPreflightModels?: (models: MicrosoftFoundryDiscoveredModel[]) => void;
}) {
  const preflight = useMutation<MicrosoftFoundryPreflightResult, Error>({
    mutationFn: () => {
      const config = buildMicrosoftFoundryConfig(state);
      return microsoftFoundryApi.preflight(companyId, {
        config,
        credential: credential.trim(),
      });
    },
    onSuccess: (result) => {
      if (result.models.length > 0) {
        onPreflightModels?.(result.models);
      }
    },
  });

  const canTest =
    Boolean(state.projectEndpoint.trim()) &&
    Boolean(credential.trim()) &&
    (state.authMode === "api_key" ||
      (Boolean(state.tenantId.trim()) && Boolean(state.clientId.trim())));

  const update = <K extends keyof MicrosoftFoundryFormState>(
    key: K,
    value: MicrosoftFoundryFormState[K],
  ) => {
    preflight.reset();
    onChange({ ...state, [key]: value });
  };

  return (
    <div className="space-y-4">
      <label className="block space-y-2 text-xs text-muted-foreground">
        Project Endpoint
        <Input
          aria-label="Project Endpoint"
          placeholder="https://<account>.services.ai.azure.com/api/projects/<project>"
          value={state.projectEndpoint}
          onChange={(e) => update("projectEndpoint", e.target.value)}
          disabled={reconnect || disabled}
        />
        <span className="block">
          One unified Foundry project connection powers Foundry model inference, hosted agent sandboxes, and agent discovery.
        </span>
      </label>

      <label className="block space-y-2 text-xs text-muted-foreground">
        Authentication
        <Select
          value={state.authMode}
          onValueChange={(value) =>
            update("authMode", value as MicrosoftFoundryAuthMode)
          }
          disabled={reconnect || disabled}
        >
          <SelectTrigger
            aria-label="Foundry authentication"
            className={cn("w-full", ANALYTICS_MASK_CLASS)}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent className={ANALYTICS_MASK_CLASS}>
            <SelectItem value="entra_service_principal">
              Entra Service Principal (recommended)
            </SelectItem>
            <SelectItem value="api_key">API Key</SelectItem>
          </SelectContent>
        </Select>
      </label>

      {state.authMode === "entra_service_principal" ? (
        <>
          <label className="block space-y-2 text-xs text-muted-foreground">
            Tenant ID
            <Input
              aria-label="Tenant ID"
              placeholder="00000000-0000-0000-0000-000000000000"
              value={state.tenantId}
              onChange={(e) => update("tenantId", e.target.value)}
              disabled={disabled}
            />
          </label>
          <label className="block space-y-2 text-xs text-muted-foreground">
            Client ID
            <Input
              aria-label="Client ID"
              placeholder="00000000-0000-0000-0000-000000000000"
              value={state.clientId}
              onChange={(e) => update("clientId", e.target.value)}
              disabled={disabled}
            />
          </label>
          <label className="block space-y-2 text-xs text-muted-foreground">
            Client Secret
            <Input
              aria-label="Client Secret"
              type="password"
              autoComplete="new-password"
              value={credential}
              onChange={(e) => {
                preflight.reset();
                onCredentialChange(e.target.value);
              }}
              disabled={disabled}
            />
          </label>
        </>
      ) : (
        <label className="block space-y-2 text-xs text-muted-foreground">
          API key
          <Input
            aria-label="API key"
            type="password"
            autoComplete="new-password"
            value={credential}
            onChange={(e) => {
              preflight.reset();
              onCredentialChange(e.target.value);
            }}
            disabled={disabled}
          />
        </label>
      )}

      <label className="block space-y-2 text-xs text-muted-foreground">
        Default Model Deployment (optional)
        <Input
          aria-label="Default Model Deployment"
          placeholder="gpt-4.1-mini"
          value={state.defaultModel}
          onChange={(e) => update("defaultModel", e.target.value)}
          disabled={disabled}
        />
        <span className="block">
          Azure Foundry deployment name used for agent inference (discovered automatically via Test connection).
        </span>
      </label>

      <details className="rounded-lg border border-border bg-muted/30 p-3">
        <summary className="cursor-pointer text-xs font-medium text-foreground">
          Compute &amp; Storage (Optional — for Hosted Agent Sandboxes &amp; BYO AKS)
        </summary>
        <div className="mt-3 space-y-3">
          <label className="block space-y-1.5 text-xs text-muted-foreground">
            ACR Login Server
            <Input
              aria-label="ACR Login Server"
              placeholder="myregistry.azurecr.io"
              value={state.acrLoginServer}
              onChange={(e) => update("acrLoginServer", e.target.value)}
              disabled={disabled}
            />
          </label>
          <label className="block space-y-1.5 text-xs text-muted-foreground">
            Blob Storage Account URL
            <Input
              aria-label="Blob Storage Account URL"
              placeholder="https://mystorage.blob.core.windows.net"
              value={state.blobAccountUrl}
              onChange={(e) => update("blobAccountUrl", e.target.value)}
              disabled={disabled}
            />
          </label>
          <label className="block space-y-1.5 text-xs text-muted-foreground">
            Blob Container
            <Input
              aria-label="Blob Container"
              placeholder="paperclip-sandboxes"
              value={state.blobContainer}
              onChange={(e) => update("blobContainer", e.target.value)}
              disabled={disabled}
            />
          </label>
          <label className="block space-y-1.5 text-xs text-muted-foreground">
            BYO AKS Resource ID
            <Input
              aria-label="BYO AKS Resource ID"
              placeholder="/subscriptions/.../resourceGroups/.../providers/Microsoft.ContainerService/managedClusters/..."
              value={state.aksResourceId}
              onChange={(e) => update("aksResourceId", e.target.value)}
              disabled={disabled}
            />
          </label>
        </div>
      </details>

      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!canTest || preflight.isPending || disabled}
          onClick={() => preflight.mutate()}
        >
          {preflight.isPending ? "Testing connection…" : "Test connection"}
        </Button>
        {preflight.isSuccess && (
          <p role="status" className="text-xs text-foreground">
            Connected to {preflight.data.projectName} ({preflight.data.models.length}{" "}
            {preflight.data.models.length === 1 ? "model" : "models"},{" "}
            {preflight.data.agents.length}{" "}
            {preflight.data.agents.length === 1 ? "agent" : "agents"} discovered)
          </p>
        )}
      </div>

      {preflight.isSuccess && preflight.data.warnings.length > 0 && (
        <ul className="space-y-1 text-xs text-muted-foreground">
          {preflight.data.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      )}

      {preflight.error && (
        <p role="alert" className="text-xs text-destructive">
          {preflight.error.name === "ZodError"
            ? "Check the Foundry Project Endpoint, Entra IDs, and optional compute fields."
            : describeError(preflight.error).body}
        </p>
      )}
    </div>
  );
}
