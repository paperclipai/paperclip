import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  CompanyStorageAzureAuthMode,
  CompanyStorageBackendProbeResult,
  CompanyStorageBackendStatus,
  CompanyStorageBackendSummary,
  CompanyStorageProvider,
  UpsertCompanyStorageBackendInput,
} from "@paperclipai/shared";
import { experimentalSettingsQueryOptions } from "@/api/companies-query";
import { describeError, errorStatus } from "@/api/errors";
import { storageBackendsApi } from "@/api/storage-backends";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Field, ToggleField } from "./agent-config-primitives";

function isS3Config(
  backend: CompanyStorageBackendSummary | null,
): backend is CompanyStorageBackendSummary & {
  config: {
    bucket: string;
    region: string;
    endpoint: string | null;
    forcePathStyle: boolean;
    keyPrefix: string;
  };
} {
  return backend?.provider === "s3" && "bucket" in backend.config;
}

function isAzureConfig(
  backend: CompanyStorageBackendSummary | null,
): backend is CompanyStorageBackendSummary & {
  config: {
    authMode: CompanyStorageAzureAuthMode;
    containerUrl: string;
    accountName: string;
    containerName: string;
    tenantId: string | null;
    clientId: string | null;
    keyPrefix: string;
  };
} {
  return backend?.provider === "azure_blob" && "containerUrl" in backend.config;
}

export function CompanyByocStorageCard({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const experimentalQuery = useQuery(experimentalSettingsQueryOptions);
  const byocStorageEnabled = experimentalQuery.data?.enableByocStorage === true;

  const statusQuery = useQuery({
    queryKey: ["company-storage-backend", companyId],
    queryFn: ({ signal }) => storageBackendsApi.getStatus(companyId, { signal }),
    enabled: Boolean(companyId) && byocStorageEnabled,
    refetchOnWindowFocus: false,
  });

  const [provider, setProvider] = useState<CompanyStorageProvider>("s3");
  const [fallbackReadDefault, setFallbackReadDefault] = useState(true);
  // S3 fields
  const [s3Bucket, setS3Bucket] = useState("");
  const [s3Region, setS3Region] = useState("us-east-1");
  const [s3Endpoint, setS3Endpoint] = useState("");
  const [s3KeyPrefix, setS3KeyPrefix] = useState("");
  const [s3ForcePathStyle, setS3ForcePathStyle] = useState(false);
  const [s3AccessKeyId, setS3AccessKeyId] = useState("");
  const [s3SecretAccessKey, setS3SecretAccessKey] = useState("");
  const [s3SessionToken, setS3SessionToken] = useState("");
  // Azure Blob fields
  const [azureAuthMode, setAzureAuthMode] =
    useState<CompanyStorageAzureAuthMode>("shared_key");
  const [azureContainerUrl, setAzureContainerUrl] = useState("");
  const [azureTenantId, setAzureTenantId] = useState("");
  const [azureClientId, setAzureClientId] = useState("");
  const [azureKeyPrefix, setAzureKeyPrefix] = useState("");
  const [azureAccountKey, setAzureAccountKey] = useState("");
  const [azureClientSecret, setAzureClientSecret] = useState("");
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [confirmingLocationChange, setConfirmingLocationChange] =
    useState(false);
  const [pendingSaveStatus, setPendingSaveStatus] = useState<
    CompanyStorageBackendStatus | undefined
  >(undefined);
  const [verifiedProbeKey, setVerifiedProbeKey] = useState<string | null>(null);

  const savedBackend = statusQuery.data?.backend ?? null;
  const currentDraftProbeKey = JSON.stringify(
    provider === "s3"
      ? {
          provider: "s3",
          bucket: s3Bucket.trim(),
          region: s3Region.trim() || "us-east-1",
          endpoint: s3Endpoint.trim(),
          keyPrefix: s3KeyPrefix.trim(),
          forcePathStyle: s3ForcePathStyle,
          accessKeyId: s3AccessKeyId.trim(),
          secretAccessKey: s3SecretAccessKey.trim(),
          sessionToken: s3SessionToken.trim(),
        }
      : {
          provider: "azure_blob",
          authMode: azureAuthMode,
          containerUrl: azureContainerUrl.trim(),
          keyPrefix: azureKeyPrefix.trim(),
          tenantId:
            azureAuthMode === "entra_service_principal"
              ? azureTenantId.trim()
              : "",
          clientId:
            azureAuthMode === "entra_service_principal"
              ? azureClientId.trim()
              : "",
          secret:
            azureAuthMode === "shared_key"
              ? azureAccountKey.trim()
              : azureClientSecret.trim(),
        },
  );
  const hasAnyS3CredentialInput = Boolean(
    s3AccessKeyId.trim() || s3SecretAccessKey.trim() || s3SessionToken.trim(),
  );
  const hasFullS3CredentialInput = Boolean(
    s3AccessKeyId.trim() && s3SecretAccessKey.trim(),
  );
  const hasIncompleteS3Credentials =
    provider === "s3" && hasAnyS3CredentialInput && !hasFullS3CredentialInput;

  const hasLocationChangeFromSaved = (() => {
    if (!savedBackend) return false;
    if (provider !== savedBackend.provider) return true;
    if (provider === "s3" && isS3Config(savedBackend)) {
      return (
        s3Bucket.trim() !== savedBackend.config.bucket ||
        (s3Region.trim() || "us-east-1") !==
          (savedBackend.config.region || "us-east-1") ||
        s3Endpoint.trim() !== (savedBackend.config.endpoint ?? "") ||
        s3KeyPrefix.trim() !== (savedBackend.config.keyPrefix ?? "") ||
        s3ForcePathStyle !== savedBackend.config.forcePathStyle
      );
    }
    if (provider === "azure_blob" && isAzureConfig(savedBackend)) {
      return (
        azureContainerUrl.trim() !== savedBackend.config.containerUrl ||
        azureKeyPrefix.trim() !== (savedBackend.config.keyPrefix ?? "")
      );
    }
    return false;
  })();

  function resetDraftFields() {
    setConfirmingReset(false);
    setConfirmingLocationChange(false);
    setPendingSaveStatus(undefined);
    setVerifiedProbeKey(null);
    setProvider("s3");
    setFallbackReadDefault(true);
    setS3Bucket("");
    setS3Region("us-east-1");
    setS3Endpoint("");
    setS3KeyPrefix("");
    setS3ForcePathStyle(false);
    setS3AccessKeyId("");
    setS3SecretAccessKey("");
    setS3SessionToken("");
    setAzureAuthMode("shared_key");
    setAzureContainerUrl("");
    setAzureTenantId("");
    setAzureClientId("");
    setAzureKeyPrefix("");
    setAzureAccountKey("");
    setAzureClientSecret("");
  }

  function buildPayload(
    statusOverride?: CompanyStorageBackendStatus,
  ): UpsertCompanyStorageBackendInput {
    const effectiveStatus: CompanyStorageBackendStatus =
      statusOverride ?? (savedBackend ? savedBackend.status : "active");
    if (provider === "s3") {
      if (hasIncompleteS3Credentials) {
        throw new Error(
          "Enter both Access Key ID and Secret Access Key to replace saved S3 credentials, or leave all credential fields blank.",
        );
      }
      const hasInlineCreds = hasFullS3CredentialInput;
      return {
        provider: "s3",
        status: effectiveStatus,
        fallbackReadDefault,
        config: {
          bucket: s3Bucket.trim(),
          region: s3Region.trim() || "us-east-1",
          ...(s3Endpoint.trim() ? { endpoint: s3Endpoint.trim() } : {}),
          forcePathStyle: s3ForcePathStyle,
          keyPrefix: s3KeyPrefix.trim(),
        },
        ...(hasInlineCreds
          ? {
              credentials: {
                accessKeyId: s3AccessKeyId.trim(),
                secretAccessKey: s3SecretAccessKey.trim(),
                ...(s3SessionToken.trim()
                  ? { sessionToken: s3SessionToken.trim() }
                  : {}),
              },
            }
          : {}),
      };
    }

    const hasAzureCred =
      azureAuthMode === "shared_key"
        ? azureAccountKey.trim().length > 0
        : azureClientSecret.trim().length > 0;

    return {
      provider: "azure_blob",
      status: effectiveStatus,
      fallbackReadDefault,
      config: {
        authMode: azureAuthMode,
        containerUrl: azureContainerUrl.trim(),
        ...(azureAuthMode === "entra_service_principal"
          ? {
              tenantId: azureTenantId.trim(),
              clientId: azureClientId.trim(),
            }
          : {}),
        keyPrefix: azureKeyPrefix.trim(),
      },
      ...(hasAzureCred
        ? {
            credentials:
              azureAuthMode === "shared_key"
                ? { accountKey: azureAccountKey.trim() }
                : { clientSecret: azureClientSecret.trim() },
          }
        : {}),
    };
  }

  const probeMutation = useMutation<
    CompanyStorageBackendProbeResult,
    Error,
    string
  >({
    mutationFn: () => {
      if (hasIncompleteS3Credentials) {
        throw new Error(
          "Enter both Access Key ID and Secret Access Key to test updated S3 credentials, or leave all credential fields blank.",
        );
      }
      const hasDraft =
        provider === "s3"
          ? Boolean(s3Bucket.trim()) &&
            (Boolean(savedBackend && savedBackend.provider === "s3") ||
              hasFullS3CredentialInput)
          : Boolean(azureContainerUrl.trim()) &&
            (azureAuthMode === "shared_key"
              ? Boolean(savedBackend?.provider === "azure_blob") ||
                Boolean(azureAccountKey.trim())
              : Boolean(azureTenantId.trim()) &&
                Boolean(azureClientId.trim()) &&
                (Boolean(savedBackend?.provider === "azure_blob") ||
                  Boolean(azureClientSecret.trim())));
      if (!hasDraft) {
        throw new Error(
          "Enter bucket/container settings and credentials before probing.",
        );
      }
      return storageBackendsApi.probe(companyId, buildPayload());
    },
    onSuccess: (_data, testedKey) => {
      setVerifiedProbeKey(testedKey);
    },
    onError: () => {
      setVerifiedProbeKey(null);
    },
  });

  const saveMutation = useMutation<
    unknown,
    Error,
    CompanyStorageBackendStatus | undefined
  >({
    mutationFn: (statusOverride) =>
      storageBackendsApi.upsert(companyId, buildPayload(statusOverride)),
    onSuccess: () => {
      setConfirmingReset(false);
      setConfirmingLocationChange(false);
      setPendingSaveStatus(undefined);
      setS3AccessKeyId("");
      setS3SecretAccessKey("");
      setS3SessionToken("");
      setAzureAccountKey("");
      setAzureClientSecret("");
      void queryClient.invalidateQueries({
        queryKey: ["company-storage-backend", companyId],
      });
    },
  });

  const removeMutation = useMutation({
    mutationFn: () => storageBackendsApi.remove(companyId),
    onSuccess: () => {
      setConfirmingReset(false);
      setConfirmingLocationChange(false);
      setPendingSaveStatus(undefined);
      setVerifiedProbeKey(null);
      probeMutation.reset();
      void queryClient.invalidateQueries({
        queryKey: ["company-storage-backend", companyId],
      });
    },
  });

  useEffect(() => {
    resetDraftFields();
    probeMutation.reset();
    saveMutation.reset();
    removeMutation.reset();
  }, [companyId]);

  useEffect(() => {
    if (statusQuery.data === undefined) return;
    if (!savedBackend) {
      resetDraftFields();
      return;
    }
    setProvider(savedBackend.provider);
    setFallbackReadDefault(savedBackend.fallbackReadDefault);
    setS3AccessKeyId("");
    setS3SecretAccessKey("");
    setS3SessionToken("");
    setAzureAccountKey("");
    setAzureClientSecret("");
    if (isS3Config(savedBackend)) {
      setS3Bucket(savedBackend.config.bucket);
      setS3Region(savedBackend.config.region || "us-east-1");
      setS3Endpoint(savedBackend.config.endpoint ?? "");
      setS3KeyPrefix(savedBackend.config.keyPrefix ?? "");
      setS3ForcePathStyle(savedBackend.config.forcePathStyle);
    } else if (isAzureConfig(savedBackend)) {
      setAzureAuthMode(savedBackend.config.authMode);
      setAzureContainerUrl(savedBackend.config.containerUrl);
      setAzureTenantId(savedBackend.config.tenantId ?? "");
      setAzureClientId(savedBackend.config.clientId ?? "");
      setAzureKeyPrefix(savedBackend.config.keyPrefix ?? "");
    }
  }, [companyId, savedBackend, statusQuery.data]);

  // Hide entirely when flag is off or when non-instance-admin gets 401/403/422.
  const loadErrStatus = statusQuery.error ? errorStatus(statusQuery.error) : null;
  if (
    !byocStorageEnabled ||
    (statusQuery.data === undefined &&
      (loadErrStatus === 401 || loadErrStatus === 403 || loadErrStatus === 422))
  ) {
    return null;
  }

  if (statusQuery.data === undefined && statusQuery.error) {
    return (
      <Card
        className="max-w-2xl border-border"
        data-testid="company-byoc-storage-card"
      >
        <CardHeader className="px-5 pt-5 pb-3">
          <h2 className="text-sm font-semibold text-foreground">
            Company BYO Object Storage
          </h2>
        </CardHeader>
        <CardContent className="space-y-3 px-5 pb-5">
          <div
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {describeError(statusQuery.error).body}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void statusQuery.refetch()}
          >
            Retry
          </Button>
        </CardContent>
      </Card>
    );
  }

  const canSave =
    provider === "s3"
      ? !hasIncompleteS3Credentials &&
        Boolean(s3Bucket.trim()) &&
        Boolean(s3Region.trim()) &&
        (Boolean(savedBackend?.provider === "s3") || hasFullS3CredentialInput)
      : Boolean(azureContainerUrl.trim()) &&
        (azureAuthMode === "shared_key"
          ? Boolean(savedBackend?.provider === "azure_blob") ||
            Boolean(azureAccountKey.trim())
          : Boolean(azureTenantId.trim()) &&
            Boolean(azureClientId.trim()) &&
            (Boolean(savedBackend?.provider === "azure_blob") ||
              Boolean(azureClientSecret.trim())));

  const isFormLocked = saveMutation.isPending || removeMutation.isPending;

  function triggerSave(statusOverride?: CompanyStorageBackendStatus) {
    setConfirmingReset(false);
    if (hasLocationChangeFromSaved) {
      setPendingSaveStatus(statusOverride);
      setConfirmingLocationChange(true);
      return;
    }
    saveMutation.mutate(statusOverride);
  }

  return (
    <Card
      className="max-w-2xl border-border"
      data-testid="company-byoc-storage-card"
    >
      <CardHeader className="px-5 pt-5 pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-foreground">
                Company BYO Object Storage
              </h2>
              <Badge
                variant={
                  savedBackend?.status === "active" ? "secondary" : "outline"
                }
              >
                {savedBackend
                  ? `${savedBackend.provider === "s3" ? "AWS S3" : "Azure Blob"} ${
                      savedBackend.status === "disabled" ? "disabled" : "active"
                    }`
                  : "Default storage"}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              Route attachments, run logs, skill packages, and BYOC computer
              snapshots into your own AWS S3 bucket or Azure Blob container.
            </p>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-4 px-5 pb-5">
        <Field label="Storage provider">
          <Select
            value={provider}
            disabled={isFormLocked}
            onValueChange={(val) => {
              setConfirmingReset(false);
              setConfirmingLocationChange(false);
              setPendingSaveStatus(undefined);
              setVerifiedProbeKey(null);
              probeMutation.reset();
              saveMutation.reset();
              setProvider(val as CompanyStorageProvider);
            }}
          >
            <SelectTrigger aria-label="Storage provider" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="s3">AWS S3 / S3-compatible</SelectItem>
              <SelectItem value="azure_blob">Azure Blob Storage</SelectItem>
            </SelectContent>
          </Select>
        </Field>

        {provider === "s3" ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="S3 bucket">
              <Input
                aria-label="S3 bucket"
                placeholder="my-company-paperclip-storage"
                disabled={isFormLocked}
                value={s3Bucket}
                onChange={(e) => setS3Bucket(e.target.value)}
              />
            </Field>
            <Field label="AWS region">
              <Input
                aria-label="S3 AWS region"
                placeholder="us-east-1"
                disabled={isFormLocked}
                value={s3Region}
                onChange={(e) => setS3Region(e.target.value)}
              />
            </Field>
            <Field label="Key prefix (optional)">
              <Input
                aria-label="S3 key prefix"
                placeholder="paperclip"
                disabled={isFormLocked}
                value={s3KeyPrefix}
                onChange={(e) => setS3KeyPrefix(e.target.value)}
              />
            </Field>
            <Field label="Custom S3 endpoint (optional)">
              <Input
                aria-label="Custom S3 endpoint"
                placeholder="https://s3.us-east-1.amazonaws.com"
                disabled={isFormLocked}
                value={s3Endpoint}
                onChange={(e) => setS3Endpoint(e.target.value)}
              />
            </Field>
            <div className="sm:col-span-2">
              <ToggleField
                label="Use path-style S3 addressing"
                hint="Enable for S3-compatible endpoints (such as MinIO or Ceph) that require https://endpoint/bucket/key URLs instead of virtual-hosted bucket subdomains."
                checked={s3ForcePathStyle}
                disabled={isFormLocked}
                onChange={setS3ForcePathStyle}
              />
            </div>
            <Field
              label="Access Key ID"
              hint={
                savedBackend?.provider === "s3" &&
                savedBackend.configuredCredentials.hasAccessKeyId
                  ? "Stored in encrypted company secrets. Leave blank to keep existing key."
                  : undefined
              }
            >
              <Input
                aria-label="S3 Access Key ID"
                placeholder={
                  savedBackend?.provider === "s3" ? "Leave blank to keep saved" : "AKIA..."
                }
                disabled={isFormLocked}
                value={s3AccessKeyId}
                onChange={(e) => setS3AccessKeyId(e.target.value)}
              />
            </Field>
            <Field label="Secret Access Key">
              <Input
                aria-label="S3 Secret Access Key"
                type="password"
                autoComplete="new-password"
                placeholder={
                  savedBackend?.provider === "s3"
                    ? "Leave blank to keep saved"
                    : "Secret key"
                }
                disabled={isFormLocked}
                value={s3SecretAccessKey}
                onChange={(e) => setS3SecretAccessKey(e.target.value)}
              />
            </Field>
            <div className="sm:col-span-2">
              <Field label="Session Token (optional, for temporary STS credentials)">
                <Input
                  aria-label="S3 Session Token"
                  type="password"
                  autoComplete="new-password"
                  disabled={isFormLocked}
                  value={s3SessionToken}
                  onChange={(e) => setS3SessionToken(e.target.value)}
                />
              </Field>
              {hasIncompleteS3Credentials && (
                <p role="alert" className="mt-2 text-xs text-destructive">
                  Enter both Access Key ID and Secret Access Key to replace saved
                  credentials, or clear all credential fields to keep existing keys.
                </p>
              )}
            </div>
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <Field label="Container URL">
                <Input
                  aria-label="Azure Blob Container URL"
                  placeholder="https://<account>.blob.core.windows.net/<container>"
                  disabled={isFormLocked}
                  value={azureContainerUrl}
                  onChange={(e) => setAzureContainerUrl(e.target.value)}
                />
              </Field>
            </div>
            <Field label="Authentication">
              <Select
                value={azureAuthMode}
                disabled={isFormLocked}
                onValueChange={(val) =>
                  setAzureAuthMode(val as CompanyStorageAzureAuthMode)
                }
              >
                <SelectTrigger aria-label="Azure Blob Authentication" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="shared_key">Storage Account Key</SelectItem>
                  <SelectItem value="entra_service_principal">
                    Entra Service Principal
                  </SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <Field label="Key prefix (optional)">
              <Input
                aria-label="Azure key prefix"
                placeholder="paperclip"
                disabled={isFormLocked}
                value={azureKeyPrefix}
                onChange={(e) => setAzureKeyPrefix(e.target.value)}
              />
            </Field>
            {azureAuthMode === "entra_service_principal" ? (
              <>
                <Field label="Tenant ID">
                  <Input
                    aria-label="Azure Storage Tenant ID"
                    disabled={isFormLocked}
                    value={azureTenantId}
                    onChange={(e) => setAzureTenantId(e.target.value)}
                  />
                </Field>
                <Field label="Client ID">
                  <Input
                    aria-label="Azure Storage Client ID"
                    disabled={isFormLocked}
                    value={azureClientId}
                    onChange={(e) => setAzureClientId(e.target.value)}
                  />
                </Field>
                <div className="sm:col-span-2">
                  <Field label="Client Secret">
                    <Input
                      aria-label="Azure Storage Client Secret"
                      type="password"
                      autoComplete="new-password"
                      disabled={isFormLocked}
                      value={azureClientSecret}
                      onChange={(e) => setAzureClientSecret(e.target.value)}
                    />
                  </Field>
                </div>
              </>
            ) : (
              <div className="sm:col-span-2">
                <Field label="Storage Account Key">
                  <Input
                    aria-label="Azure Storage Account Key"
                    type="password"
                    autoComplete="new-password"
                    disabled={isFormLocked}
                    value={azureAccountKey}
                    onChange={(e) => setAzureAccountKey(e.target.value)}
                  />
                </Field>
              </div>
            )}
          </div>
        )}

        <ToggleField
          label="Read historical objects from default storage"
          hint="Allow reading older attachments and logs created before BYO object storage was enabled."
          checked={fallbackReadDefault}
          disabled={isFormLocked}
          onChange={setFallbackReadDefault}
        />

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={
              !canSave ||
              isFormLocked ||
              probeMutation.isPending ||
              (hasLocationChangeFromSaved && confirmingLocationChange)
            }
            onClick={() => triggerSave(undefined)}
          >
            {saveMutation.isPending ? "Saving storage…" : "Save storage"}
          </Button>
          {savedBackend?.status === "disabled" && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={
                !canSave ||
                isFormLocked ||
                probeMutation.isPending ||
                (hasLocationChangeFromSaved && confirmingLocationChange)
              }
              onClick={() => triggerSave("active")}
            >
              Enable storage
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={
              hasIncompleteS3Credentials ||
              (!canSave && !savedBackend) ||
              probeMutation.isPending ||
              isFormLocked
            }
            onClick={() => probeMutation.mutate(currentDraftProbeKey)}
          >
            {probeMutation.isPending ? "Testing storage…" : "Test storage"}
          </Button>
          {savedBackend && !confirmingReset && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={isFormLocked}
              onClick={() => {
                setConfirmingLocationChange(false);
                setPendingSaveStatus(undefined);
                setConfirmingReset(true);
              }}
            >
              Reset to default storage
            </Button>
          )}
        </div>

        {savedBackend && hasLocationChangeFromSaved && confirmingLocationChange && (
          <div
            role="alert"
            className="space-y-3 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-foreground"
          >
            <p className="font-medium text-destructive">
              Changing storage location does not move existing BYO files
            </p>
            <p className="text-muted-foreground">
              Replacing the saved storage provider, bucket/container, endpoint, or
              key prefix does not copy objects already stored in the previous BYO
              location. Historical reads only check the new location and default
              storage, so files in the previous BYO store will stop loading unless
              copied to the new location first.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={isFormLocked}
                onClick={() => saveMutation.mutate(pendingSaveStatus)}
              >
                {saveMutation.isPending
                  ? "Saving storage…"
                  : "Confirm storage location change"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isFormLocked}
                onClick={() => {
                  setConfirmingLocationChange(false);
                  setPendingSaveStatus(undefined);
                }}
              >
                Cancel
              </Button>
            </div>
          </div>
        )}

        {savedBackend && confirmingReset && (
          <div
            role="alert"
            className="space-y-3 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-foreground"
          >
            <p className="font-medium text-destructive">
              Existing files in BYO storage are not migrated automatically
            </p>
            <p className="text-muted-foreground">
              Removing this storage backend switches new and historical reads back
              to default storage without copying objects already written to your{" "}
              {savedBackend.provider === "s3" ? "S3 bucket" : "Azure Blob container"}.
              Attachments, run logs, skill packages, and computer snapshots stored
              there will stop loading unless migrated first.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={isFormLocked}
                onClick={() => removeMutation.mutate()}
              >
                {removeMutation.isPending
                  ? "Removing…"
                  : "Confirm reset to default storage"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isFormLocked}
                onClick={() => setConfirmingReset(false)}
              >
                Cancel
              </Button>
            </div>
          </div>
        )}

        {probeMutation.isSuccess &&
          verifiedProbeKey === currentDraftProbeKey && (
            <p role="status" className="text-xs text-foreground">
              Verified read/write round-trip ({probeMutation.data.latencyMs}ms · SHA-256{" "}
              {probeMutation.data.verifiedSha256.slice(0, 12)}…)
            </p>
          )}

        {(saveMutation.error || probeMutation.error || removeMutation.error) && (
          <p role="alert" className="text-xs text-destructive">
            {describeError(
              saveMutation.error ?? probeMutation.error ?? removeMutation.error,
            ).body}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
