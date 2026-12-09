import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Pencil, RefreshCw } from "lucide-react";
import type { CompanySecret, OAuthSecretGrant, OAuthSecretStatus } from "@paperclipai/shared";
import { secretsApi } from "../../api/secrets";
import { describeError } from "@/api/errors";
import { QueryErrorState } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { CopyText } from "../../components/CopyText";
import { useToastActions } from "../../context/ToastContext";
import { queryKeys } from "../../lib/queryKeys";
import { formatDateTime } from "../../lib/utils";
import { allowlistedOAuthProviderError, oauthFailureMessage } from "../../features/connections/oauthFailureMessages";

export type OAuthSecretForm = {
  authorizationUrl: string;
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  clientSecretLocation: OAuthClientSecretLocation;
  scopes: string;
};

type OAuthClientSecretLocation = "client_secret_post" | "client_secret_basic";
type OAuthSecretTextField = Exclude<keyof OAuthSecretForm, "clientSecretLocation">;

export const EMPTY_OAUTH_SECRET_FORM: OAuthSecretForm = {
  authorizationUrl: "",
  tokenUrl: "",
  clientId: "",
  clientSecret: "",
  clientSecretLocation: "client_secret_post",
  scopes: "",
};

export function isOAuthSecret(secret: Pick<CompanySecret, "providerMetadata">): boolean {
  return secret.providerMetadata?.oauthSecret === true;
}

function isHttpUrl(value: string) {
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

export function oauthSecretFormError(form: OAuthSecretForm): string | null {
  if (!isHttpUrl(form.authorizationUrl)) return "Enter the provider's authorization URL.";
  if (!isHttpUrl(form.tokenUrl)) return "Enter the provider's token URL.";
  if (!form.clientId.trim()) return "Enter the client ID.";
  return null;
}

export function oauthSecretScopes(form: OAuthSecretForm): string[] {
  return form.scopes.split(/[\s,]+/).map((scope) => scope.trim()).filter(Boolean);
}

const ACCESS_TOKEN_SUFFIX = " OAuth access token";

export function oauthSecretName(service: string): string {
  return `${service.trim()}${ACCESS_TOKEN_SUFFIX}`;
}

export function oauthSecretServiceName(secretName: string): string {
  const name = secretName.trim();
  return name.toLowerCase().endsWith(ACCESS_TOKEN_SUFFIX.toLowerCase())
    ? name.slice(0, -ACCESS_TOKEN_SUFFIX.length).trim() || name
    : name;
}

export function oauthSecretEnvKey(service: string, envKeyFromName: (name: string) => string): string {
  const base = envKeyFromName(service.trim());
  if (!base) return "";
  return /_ACCESS_TOKEN$/.test(base) ? base : `${base}_ACCESS_TOKEN`;
}

export function oauthSecretKey(input: { enteredKey: string; keyEdited: boolean; envKey: string }): string {
  const entered = input.enteredKey.trim();
  return input.keyEdited && entered ? entered : input.envKey.toLowerCase();
}

export const oauthSecretsQueryKey = queryKeys.secrets.oauth;

export function oauthSecretTokenEndpointAuthMethod(form: OAuthSecretForm, savedClientSecretLocationEdited = false) {
  return form.clientSecret.trim() || savedClientSecretLocationEdited ? { tokenEndpointAuthMethod: form.clientSecretLocation } : {};
}

function ClientSecretLocation({
  id,
  value,
  disabled,
  onChange,
}: {
  id: string;
  value: OAuthClientSecretLocation;
  disabled?: boolean;
  onChange: (next: OAuthClientSecretLocation) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <label className="text-sm font-medium" htmlFor={id}>Send the client secret</label>
      <Select value={value} disabled={disabled} onValueChange={(next) => onChange(next as OAuthClientSecretLocation)}>
        <SelectTrigger id={id}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="client_secret_post">In the request body</SelectItem>
          <SelectItem value="client_secret_basic">In a Basic authorization header</SelectItem>
        </SelectContent>
      </Select>
      <p className="text-xs text-muted-foreground">Change this if the provider rejects the token request.</p>
    </div>
  );
}

function RedirectUri({ value }: { value: string }) {
  return <CopyText text={value} className="font-mono text-xs" ariaLabel="Copy redirect URI" />;
}

export function OAuthSecretFields({
  companyId,
  form,
  onChange,
  showErrors,
  disabled,
}: {
  companyId: string;
  form: OAuthSecretForm;
  onChange: (next: OAuthSecretForm) => void;
  showErrors: boolean;
  disabled?: boolean;
}) {
  const { data, error: loadError, refetch, isFetching } = useQuery({
    queryKey: oauthSecretsQueryKey(companyId),
    queryFn: () => secretsApi.listOAuth(companyId),
  });
  const error = showErrors ? oauthSecretFormError(form) : null;
  const field = (key: OAuthSecretTextField, label: string, placeholder: string, type = "text") => (
    <div className="flex flex-col gap-1.5">
      <label className="text-sm font-medium" htmlFor={`new-oauth-secret-${key}`}>{label}</label>
      <Input
        id={`new-oauth-secret-${key}`}
        type={type}
        value={form[key]}
        placeholder={placeholder}
        disabled={disabled}
        autoComplete="off"
        spellCheck={false}
        className="font-mono text-sm"
        onChange={(event) => onChange({ ...form, [key]: event.target.value })}
      />
    </div>
  );
  return (
    <div className="flex flex-col gap-3">
      {data?.redirectUri ? (
        <div className="flex flex-col gap-1.5">
          <p className="text-sm font-medium">Redirect URI</p>
          <RedirectUri value={data.redirectUri} />
          <p className="text-xs text-muted-foreground">Register this address in the provider's app settings.</p>
        </div>
      ) : loadError ? (
        <QueryErrorState error={loadError} action="load the redirect URI" onRetry={() => void refetch()} retrying={isFetching} />
      ) : null}
      {field("authorizationUrl", "Authorization URL", "https://provider.example/oauth/authorize")}
      {field("tokenUrl", "Token URL", "https://provider.example/oauth/token")}
      {field("clientId", "Client ID", "")}
      {field("clientSecret", "Client secret", "Leave empty for a public client", "password")}
      {form.clientSecret.trim() ? (
        <ClientSecretLocation
          id="new-oauth-secret-clientSecretLocation"
          value={form.clientSecretLocation}
          disabled={disabled}
          onChange={(clientSecretLocation) => onChange({ ...form, clientSecretLocation })}
        />
      ) : null}
      {field("scopes", "Scopes", "Separate with spaces")}
      <p className={error ? "text-xs text-destructive" : "text-xs text-muted-foreground"} role={error ? "alert" : undefined}>
        {error ?? "You sign in after you save. Paperclip then keeps the access token current for the agents you choose."}
      </p>
    </div>
  );
}

const STATUS_COPY: Record<OAuthSecretStatus, { label: string; detail: string }> = {
  pending: { label: "Not signed in", detail: "Sign in to let agents use this secret." },
  connected: { label: "Signed in", detail: "Paperclip refreshes the access token before it expires." },
  needs_reauthorization: { label: "Needs sign-in", detail: "Sign in again to let agents use this secret." },
};

const FAILURE_COPY: Record<string, string> = {
  oauth_authorization_denied: "The provider did not approve the sign-in.",
  oauth_state_expired: "The sign-in took too long. Start it again.",
  oauth_session_mismatch: "Finish the sign-in in the same browser session that started it.",
  oauth_token_exchange_failed: "The provider rejected the token request. Check the token URL, client ID and client secret.",
  oauth_refresh_outcome_unknown: "An earlier token refresh did not finish. Sign in again.",
  oauth_secret_inactive: "This secret is disabled. Enable it, then sign in.",
  oauth_code_missing: "The provider returned no authorization code. Start the sign-in again.",
  oauth_client_secret_missing: "The provider needs a client secret. Add it in the sign-in settings.",
  oauth_reauthorization_required: "The provider no longer accepts the saved sign-in. Sign in again.",
  oauth_sign_in_superseded: "The sign-in settings changed during the sign-in. Sign in again.",
  oauth_refresh_token_missing: "The provider issued no refresh token. Sign in again when the access token expires.",
};

export function oauthSecretFailureMessage(code: string | null | undefined, providerError?: string | null) {
  const safeProviderError = allowlistedOAuthProviderError(providerError);
  if (safeProviderError && safeProviderError !== "access_denied") return oauthFailureMessage(null, safeProviderError);
  return (code && Object.hasOwn(FAILURE_COPY, code) && FAILURE_COPY[code]) || "The sign-in did not finish. Try again.";
}

export function oauthSecretStatusDetail(
  grant: Pick<OAuthSecretGrant, "status" | "lastErrorCode" | "accessTokenExpiresAt">,
) {
  if (grant.status === "connected" && !grant.accessTokenExpiresAt) {
    return "The provider gave no expiry, so Paperclip does not refresh this token. Sign in again if it stops working.";
  }
  if (!grant.lastErrorCode) return STATUS_COPY[grant.status].detail;
  if (grant.status === "connected") {
    return "The last token refresh failed. Paperclip tries again the next time the secret is read.";
  }
  return oauthSecretFailureMessage(grant.lastErrorCode);
}

export function oauthSecretSettingsSavedMessage(status: OAuthSecretStatus) {
  if (status === "needs_reauthorization") return "The saved sign-in belongs to the old client. Sign in again.";
  if (status === "connected") return "Agents keep the current sign-in. Changes to scopes apply the next time you sign in.";
  return "Sign in to let agents use this secret.";
}

type OAuthSettingsForm = OAuthSecretForm & { usePkce: boolean };

function OAuthSecretSettingsForm({
  secret,
  grant,
  onDone,
}: {
  secret: CompanySecret;
  grant: OAuthSecretGrant;
  onDone: () => void;
}) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const [form, setForm] = useState<OAuthSettingsForm>({
    authorizationUrl: grant.authorizationUrl,
    tokenUrl: grant.tokenUrl,
    clientId: grant.clientId,
    clientSecret: "",
    clientSecretLocation: grant.tokenEndpointAuthMethod === "client_secret_basic" ? "client_secret_basic" : "client_secret_post",
    scopes: grant.scopes.join(" "),
    usePkce: grant.usePkce,
  });
  const [locationEdited, setLocationEdited] = useState(false);
  const error = oauthSecretFormError(form);
  const save = useMutation({
    mutationFn: () => secretsApi.updateOAuth(secret.id, {
      authorizationUrl: form.authorizationUrl.trim(),
      tokenUrl: form.tokenUrl.trim(),
      clientId: form.clientId.trim(),
      ...(form.clientSecret.trim() ? { clientSecret: form.clientSecret.trim() } : {}),
      ...oauthSecretTokenEndpointAuthMethod(form, grant.hasClientSecret && locationEdited),
      usePkce: form.usePkce,
      scopes: oauthSecretScopes(form),
    }),
    onSuccess: (updated) => {
      pushToast({ title: "Sign-in settings saved", body: oauthSecretSettingsSavedMessage(updated.status), tone: "success" });
      onDone();
    },
    onError: (saveError) => pushToast({ title: "Could not save the settings", body: (saveError as Error).message, tone: "error" }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: oauthSecretsQueryKey(secret.companyId) }),
  });
  const field = (key: OAuthSecretTextField, label: string, placeholder: string, type = "text") => (
    <div className="flex flex-col gap-1">
      <label className="text-xs font-medium" htmlFor={`edit-oauth-secret-${key}`}>{label}</label>
      <Input
        id={`edit-oauth-secret-${key}`}
        type={type}
        value={form[key]}
        placeholder={placeholder}
        disabled={save.isPending}
        autoComplete="off"
        spellCheck={false}
        className="font-mono text-xs"
        onChange={(event) => setForm({ ...form, [key]: event.target.value })}
      />
    </div>
  );
  return (
    <form
      className="flex flex-col gap-2.5 rounded-md border border-border p-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!error) save.mutate();
      }}
    >
      {field("authorizationUrl", "Authorization URL", "")}
      {field("tokenUrl", "Token URL", "")}
      {field("clientId", "Client ID", "")}
      {field("clientSecret", "Client secret", grant.hasClientSecret ? "Leave empty to keep the saved one" : "Leave empty for a public client", "password")}
      {form.clientSecret.trim() || grant.hasClientSecret ? (
        <ClientSecretLocation
          id="edit-oauth-secret-clientSecretLocation"
          value={form.clientSecretLocation}
          disabled={save.isPending}
          onChange={(clientSecretLocation) => {
            setForm({ ...form, clientSecretLocation });
            setLocationEdited(true);
          }}
        />
      ) : null}
      <div className="flex flex-col gap-1">
        <label className="text-xs font-medium" htmlFor="edit-oauth-secret-scopes">Scopes</label>
        <Textarea
          id="edit-oauth-secret-scopes"
          value={form.scopes}
          rows={4}
          disabled={save.isPending}
          spellCheck={false}
          placeholder="Separate with spaces"
          className="font-mono text-xs"
          onChange={(event) => setForm({ ...form, scopes: event.target.value })}
        />
      </div>
      <label className="flex items-center gap-2 text-xs">
        <Checkbox
          checked={form.usePkce}
          disabled={save.isPending}
          onCheckedChange={(checked) => setForm({ ...form, usePkce: checked === true })}
        />
        Use PKCE (turn off only if the provider rejects it)
      </label>
      {error ? <p className="text-xs text-destructive" role="alert">{error}</p> : null}
      <div className="flex items-center justify-between gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={save.isPending} onClick={onDone}>Cancel</Button>
        <Button type="submit" size="sm" disabled={save.isPending || Boolean(error)}>Save settings</Button>
      </div>
    </form>
  );
}

export function OAuthSecretPanel({ secret }: { secret: CompanySecret }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const [editing, setEditing] = useState(false);
  const { data, isLoading, error: loadError } = useQuery({
    queryKey: oauthSecretsQueryKey(secret.companyId),
    queryFn: () => secretsApi.listOAuth(secret.companyId),
  });
  const grant: OAuthSecretGrant | undefined = data?.grants.find((row) => row.secretId === secret.id);
  const signIn = useMutation({
    mutationFn: () => secretsApi.authorizeOAuth(secret.id),
    onSuccess: (started) => {
      window.location.assign(started.authorizationUrl);
    },
    onError: (error) => pushToast({ title: "Could not start the sign-in", body: (error as Error).message, tone: "error" }),
  });
  const refresh = useMutation({
    mutationFn: () => secretsApi.refreshOAuth(secret.id),
    onSuccess: () => {
      pushToast({ title: "Access token refreshed", body: secret.name, tone: "success" });
    },
    onError: (error) => pushToast({ title: "Refresh failed", body: (error as Error).message, tone: "error" }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.secrets.list(secret.companyId) }),
  });

  if (isLoading) return <p className="text-sm text-muted-foreground">Loading sign-in status…</p>;
  if (loadError) {
    return <p className="text-sm text-destructive" role="alert">Could not load the sign-in status: {describeError(loadError).body}</p>;
  }
  if (!grant) return <p className="text-sm text-muted-foreground">Sign-in settings are not available for this secret.</p>;
  const copy = STATUS_COPY[grant.status];
  const expires = grant.accessTokenExpiresAt ? formatDateTime(grant.accessTokenExpiresAt) : null;
  const requested = grant.scopes.join(" ");
  const granted = grant.status === "connected" && grant.grantedScopes ? grant.grantedScopes.join(" ") : null;
  return (
    <div className="flex flex-col gap-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium">{copy.label}</p>
          <p className="text-xs text-muted-foreground">
            {oauthSecretStatusDetail(grant)}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {grant.status === "connected" && grant.hasRefreshToken ? (
            <Button variant="ghost" size="sm" disabled={refresh.isPending || secret.status !== "active"} onClick={() => refresh.mutate()}>
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh now
            </Button>
          ) : null}
          <Button
            variant={grant.status === "connected" ? "outline" : "default"}
            size="sm"
            disabled={signIn.isPending || secret.status !== "active"}
            onClick={() => signIn.mutate()}
          >
            <KeyRound className="h-3.5 w-3.5" />
            {grant.status === "connected" ? "Sign in again" : "Sign in"}
          </Button>
        </div>
      </div>
      <dl className="grid grid-cols-3 gap-x-4 gap-y-1.5 text-xs">
        {grant.status === "connected" ? (
          <>
            <dt className="text-muted-foreground">Access token expires</dt>
            <dd className="col-span-2 min-w-0">{expires ?? "The provider gave no expiry"}</dd>
          </>
        ) : null}
        <dt className="text-muted-foreground">Scopes requested</dt>
        <dd className="col-span-2 min-w-0 break-words font-mono">{requested || "None"}</dd>
        {granted !== null && granted !== requested ? (
          <>
            <dt className="text-muted-foreground">Scopes granted</dt>
            <dd className="col-span-2 min-w-0 break-words font-mono">{granted || "None"}</dd>
          </>
        ) : null}
        <dt className="text-muted-foreground">Client ID</dt>
        <dd className="col-span-2 min-w-0 truncate font-mono">{grant.clientId}</dd>
        <dt className="text-muted-foreground">Token URL</dt>
        <dd className="col-span-2 min-w-0 truncate font-mono">{grant.tokenUrl}</dd>
      </dl>
      {editing ? (
        <OAuthSecretSettingsForm secret={secret} grant={grant} onDone={() => setEditing(false)} />
      ) : (
        <div>
          <Button variant="ghost" size="sm" onClick={() => setEditing(true)}>
            <Pencil className="h-3.5 w-3.5" />
            Edit sign-in settings
          </Button>
        </div>
      )}
      {data?.redirectUri ? (
        <div className="flex flex-col gap-1">
          <p className="text-xs text-muted-foreground">Redirect URI to register with the provider</p>
          <RedirectUri value={data.redirectUri} />
        </div>
      ) : null}
    </div>
  );
}
