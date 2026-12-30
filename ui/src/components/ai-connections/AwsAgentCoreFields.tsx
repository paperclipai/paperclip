import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  AWS_AGENTCORE_SUPPORTED_REGIONS,
  awsAgentCoreConnectionConfigSchema,
  type AwsAgentCoreAuthMode,
  type AwsAgentCoreConnectionConfig,
  type AwsAgentCoreDiscoveredModel,
  type AwsAgentCorePreflightResult,
  type AwsAgentCoreRoleSetupResult,
} from "@paperclipai/shared";
import { Check, Copy, Download, ExternalLink } from "lucide-react";
import { awsAgentCoreApi } from "@/api/aws-agentcore";
import { describeError } from "@/api/errors";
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
import { copyTextToClipboard } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import { createUuid } from "@/lib/uuid";

export interface AwsAgentCoreFormState {
  connectionId: string;
  region: string;
  authMode: AwsAgentCoreAuthMode;
  roleArn: string;
  accessKeyId: string;
  s3Bucket: string;
  s3Prefix: string;
  eksClusterArn: string;
  efsFileSystemId: string;
  defaultModel: string;
}

export function initialAwsAgentCoreFormState(
  existing?: AwsAgentCoreConnectionConfig,
  existingConnectionId?: string,
): AwsAgentCoreFormState {
  return {
    connectionId: existingConnectionId ?? createUuid(),
    region: existing?.region ?? "us-east-1",
    authMode: existing?.authMode ?? "iam_role_oidc",
    roleArn: existing?.roleArn ?? "",
    accessKeyId: existing?.accessKeyId ?? "",
    s3Bucket: existing?.s3Bucket ?? "",
    s3Prefix: existing?.s3Prefix ?? "",
    eksClusterArn: existing?.eksClusterArn ?? "",
    efsFileSystemId: existing?.efsFileSystemId ?? "",
    defaultModel: existing?.defaultModel ?? "",
  };
}

export function buildAwsAgentCoreConfig(
  state: AwsAgentCoreFormState,
): AwsAgentCoreConnectionConfig {
  const opt = (value: string) => {
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  };
  return awsAgentCoreConnectionConfigSchema.parse({
    region: state.region.trim() || "us-east-1",
    authMode: state.authMode,
    ...(state.authMode === "iam_role_oidc"
      ? {
          roleArn: opt(state.roleArn),
        }
      : {
          accessKeyId: opt(state.accessKeyId),
          ...(opt(state.roleArn) ? { roleArn: opt(state.roleArn) } : {}),
        }),
    ...(opt(state.s3Bucket) ? { s3Bucket: opt(state.s3Bucket) } : {}),
    ...(opt(state.s3Prefix) ? { s3Prefix: opt(state.s3Prefix) } : {}),
    ...(opt(state.eksClusterArn)
      ? { eksClusterArn: opt(state.eksClusterArn) }
      : {}),
    ...(opt(state.efsFileSystemId)
      ? { efsFileSystemId: opt(state.efsFileSystemId) }
      : {}),
    ...(opt(state.defaultModel)
      ? { defaultModel: opt(state.defaultModel) }
      : {}),
  });
}

function downloadCloudFormationTemplate(templateYaml: string, roleName: string) {
  const blob = new Blob([templateYaml], { type: "application/x-yaml" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${roleName || "paperclip-aws-agentcore-role"}.yaml`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export function AwsAgentCoreFields({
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
  state: AwsAgentCoreFormState;
  credential: string;
  reconnect: boolean;
  disabled?: boolean;
  onChange: (next: AwsAgentCoreFormState) => void;
  onCredentialChange: (value: string) => void;
  onPreflightModels?: (models: AwsAgentCoreDiscoveredModel[]) => void;
}) {
  const [copiedPrompt, setCopiedPrompt] = useState(false);

  const roleSetup = useMutation<AwsAgentCoreRoleSetupResult, Error>({
    mutationFn: () =>
      awsAgentCoreApi.getRoleSetup(companyId, {
        connectionId: state.connectionId,
        region: state.region.trim() || "us-east-1",
        ...(state.s3Bucket.trim() ? { s3Bucket: state.s3Bucket.trim() } : {}),
      }),
  });

  const preflight = useMutation<AwsAgentCorePreflightResult, Error>({
    mutationFn: () => {
      const config = buildAwsAgentCoreConfig(state);
      return awsAgentCoreApi.preflight(companyId, {
        config,
        connectionId: state.connectionId,
        ...(state.authMode === "iam_access_key"
          ? { credential: credential.trim() }
          : {}),
      });
    },
    onSuccess: (result) => {
      if (result.models.length > 0) {
        onPreflightModels?.(result.models);
      }
    },
  });

  const canTest =
    Boolean(state.region.trim()) &&
    (state.authMode === "iam_role_oidc"
      ? Boolean(state.roleArn.trim())
      : Boolean(state.accessKeyId.trim()) && Boolean(credential.trim()));

  const update = <K extends keyof AwsAgentCoreFormState>(
    key: K,
    value: AwsAgentCoreFormState[K],
  ) => {
    preflight.reset();
    onChange({ ...state, [key]: value });
  };

  async function copyAgentPrompt(promptText: string) {
    try {
      await copyTextToClipboard(promptText);
      setCopiedPrompt(true);
      window.setTimeout(() => setCopiedPrompt(false), 2000);
    } catch {
      setCopiedPrompt(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block space-y-2 text-xs text-muted-foreground">
          AWS Region
          <Select
            value={state.region}
            onValueChange={(value) => update("region", value)}
            disabled={reconnect || disabled}
          >
            <SelectTrigger
              aria-label="AWS Region"
              className={cn("w-full", ANALYTICS_MASK_CLASS)}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent className={ANALYTICS_MASK_CLASS}>
              {AWS_AGENTCORE_SUPPORTED_REGIONS.map((region) => (
                <SelectItem key={region.value} value={region.value}>
                  {region.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>

        <label className="block space-y-2 text-xs text-muted-foreground">
          Authentication
          <Select
            value={state.authMode}
            onValueChange={(value) =>
              update("authMode", value as AwsAgentCoreAuthMode)
            }
            disabled={reconnect || disabled}
          >
            <SelectTrigger
              aria-label="AWS authentication"
              className={cn("w-full", ANALYTICS_MASK_CLASS)}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent className={ANALYTICS_MASK_CLASS}>
              <SelectItem value="iam_role_oidc">
                IAM Role via Workload Identity OIDC (recommended)
              </SelectItem>
              <SelectItem value="iam_access_key">
                IAM Access Key
              </SelectItem>
            </SelectContent>
          </Select>
        </label>
      </div>

      {state.authMode === "iam_role_oidc" ? (
        <div className="space-y-3">
          <div className="rounded-lg border border-border bg-muted/30 p-3 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">
                No long-lived AWS keys stored. Generate a CloudFormation stack or agent setup prompt bound to this connection.
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={roleSetup.isPending || disabled}
                onClick={() => roleSetup.mutate()}
              >
                {roleSetup.isPending ? "Preparing IAM template…" : "Generate IAM role template"}
              </Button>
            </div>

            {roleSetup.data && (
              <div className="space-y-2 pt-1 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      downloadCloudFormationTemplate(
                        roleSetup.data.cloudFormationTemplate,
                        roleSetup.data.roleName,
                      )
                    }
                  >
                    <Download className="size-3.5" />
                    Download CloudFormation (.yaml)
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void copyAgentPrompt(roleSetup.data.agentSetupPrompt)}
                  >
                    {copiedPrompt ? (
                      <>
                        <Check className="size-3.5" />
                        Copied setup prompt
                      </>
                    ) : (
                      <>
                        <Copy className="size-3.5" />
                        Set it up with your agent
                      </>
                    )}
                  </Button>
                  <Button asChild variant="ghost" size="sm">
                    <a
                      href={roleSetup.data.cloudFormationConsoleUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="no-underline"
                    >
                      Open CloudFormation
                      <ExternalLink className="size-3.5" />
                    </a>
                  </Button>
                </div>
                <p className="font-mono text-muted-foreground break-all">
                  OIDC subject: {roleSetup.data.subject}
                </p>
              </div>
            )}

            {roleSetup.error && (
              <p role="alert" className="text-xs text-destructive">
                {describeError(roleSetup.error).body}
              </p>
            )}
          </div>

          <label className="block space-y-2 text-xs text-muted-foreground">
            IAM Role ARN
            <Input
              aria-label="IAM Role ARN"
              placeholder="arn:aws:iam::123456789012:role/paperclip-aws-agentcore"
              value={state.roleArn}
              onChange={(e) => update("roleArn", e.target.value)}
              disabled={disabled}
            />
          </label>
        </div>
      ) : (
        <div className="space-y-3">
          <label className="block space-y-2 text-xs text-muted-foreground">
            AWS Access Key ID
            <Input
              aria-label="AWS Access Key ID"
              placeholder="AKIA..."
              value={state.accessKeyId}
              onChange={(e) => update("accessKeyId", e.target.value)}
              disabled={disabled}
            />
          </label>
          <label className="block space-y-2 text-xs text-muted-foreground">
            AWS Secret Access Key
            <Input
              aria-label="AWS Secret Access Key"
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
          <label className="block space-y-2 text-xs text-muted-foreground">
            Assume Role ARN (optional)
            <Input
              aria-label="Assume Role ARN"
              placeholder="arn:aws:iam::123456789012:role/paperclip-aws-agentcore"
              value={state.roleArn}
              onChange={(e) => update("roleArn", e.target.value)}
              disabled={disabled}
            />
          </label>
        </div>
      )}

      <label className="block space-y-2 text-xs text-muted-foreground">
        Default Bedrock Model / Inference Profile (optional)
        <Input
          aria-label="Default Bedrock Model"
          placeholder="us.openai.gpt-6-luna"
          value={state.defaultModel}
          onChange={(e) => update("defaultModel", e.target.value)}
          disabled={disabled}
        />
        <span className="block">
          Callable Amazon Bedrock inference profile ID used for agent inference (discovered automatically via Test connection).
        </span>
      </label>

      <details className="rounded-lg border border-border bg-muted/30 p-3">
        <summary className="cursor-pointer text-xs font-medium text-foreground">
          Compute &amp; Storage (Optional — for AgentCore Sandboxes, BYO EKS &amp; S3)
        </summary>
        <div className="mt-3 space-y-3">
          <label className="block space-y-1.5 text-xs text-muted-foreground">
            S3 Bucket
            <Input
              aria-label="S3 Bucket"
              placeholder="my-company-paperclip-sandboxes"
              value={state.s3Bucket}
              onChange={(e) => update("s3Bucket", e.target.value)}
              disabled={disabled}
            />
          </label>
          <label className="block space-y-1.5 text-xs text-muted-foreground">
            S3 Key Prefix
            <Input
              aria-label="S3 Key Prefix"
              placeholder="paperclip-snapshots"
              value={state.s3Prefix}
              onChange={(e) => update("s3Prefix", e.target.value)}
              disabled={disabled}
            />
          </label>
          <label className="block space-y-1.5 text-xs text-muted-foreground">
            BYO EKS Cluster ARN
            <Input
              aria-label="BYO EKS Cluster ARN"
              placeholder="arn:aws:eks:us-east-1:123456789012:cluster/my-byo-eks"
              value={state.eksClusterArn}
              onChange={(e) => update("eksClusterArn", e.target.value)}
              disabled={disabled}
            />
          </label>
          <label className="block space-y-1.5 text-xs text-muted-foreground">
            Amazon EFS File System ID
            <Input
              aria-label="Amazon EFS File System ID"
              placeholder="fs-0123456789abcdef0"
              value={state.efsFileSystemId}
              onChange={(e) => update("efsFileSystemId", e.target.value)}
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
            Connected to AWS ({preflight.data.region}
            {preflight.data.accountId ? ` · ${preflight.data.accountId}` : ""} ·{" "}
            {preflight.data.models.length}{" "}
            {preflight.data.models.length === 1 ? "model" : "models"},{" "}
            {preflight.data.runtimes.length}{" "}
            {preflight.data.runtimes.length === 1 ? "runtime" : "runtimes"} discovered)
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
            ? "Check the AWS region, IAM Role ARN or Access Key ID, and optional compute fields."
            : describeError(preflight.error).body}
        </p>
      )}
    </div>
  );
}
