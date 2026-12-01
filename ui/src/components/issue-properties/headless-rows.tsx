import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  Braces,
  Check,
  CheckCircle2,
  Hash,
  Plus,
  Terminal,
  X,
} from "lucide-react";
import {
  isReservedKvLabelKey,
  isValidKvLabelKey,
  isValidKvLabelValue,
  type Issue,
  type IssueComment,
  type SchemaBlock,
} from "@paperclipai/shared";
import { Badge } from "@/components/ui/badge";
import { ApiError } from "../../api/client";
import { issuesApi } from "../../api/issues";
import { queryKeys } from "../../lib/queryKeys";
import { cn } from "../../lib/utils";
import { hasMatchingSchemaBlock } from "../SchemaBlockCard";
import { PropertyRow } from "./primitives";

export interface KvLabelMutationPayload {
  set?: Record<string, string>;
  delete?: string[];
  ifMatch?: Record<string, string | null>;
}

export function formatLeaseRemaining(remainingMs: number): string {
  const totalSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s left`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return seconds > 0 && minutes < 10
      ? `${minutes}m ${seconds}s left`
      : `${minutes}m left`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m left` : `${hours}h left`;
}

export function HeadlessChannelScopeRows({
  issue,
}: {
  issue: Pick<Issue, "channelPath" | "scope">;
}) {
  const channelPath = issue.channelPath?.trim().replace(/^#/, "") || null;
  const nonBoardScope =
    issue.scope && issue.scope !== "board" ? issue.scope : null;

  if (!channelPath && !nonBoardScope) {
    return null;
  }

  if (channelPath) {
    return (
      <PropertyRow label="Channel" wrap>
        <div
          className="flex flex-wrap items-center gap-1.5"
          data-testid="issue-channel-provenance"
        >
          <Badge
            variant="outline"
            className="max-w-full gap-0.5 font-mono text-xs font-normal text-foreground"
            title={`#${channelPath}`}
          >
            <Hash className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="truncate">{channelPath}</span>
          </Badge>
          {nonBoardScope ? (
            <Badge
              variant="secondary"
              className="px-1.5 py-0 font-mono text-(length:--text-nano) font-normal text-muted-foreground"
            >
              {nonBoardScope}
            </Badge>
          ) : null}
        </div>
      </PropertyRow>
    );
  }

  return (
    <PropertyRow label="Scope">
      <Badge
        variant="secondary"
        data-testid="issue-scope-pill"
        className="font-mono text-xs font-normal text-foreground"
      >
        {nonBoardScope}
      </Badge>
    </PropertyRow>
  );
}

export function IssueKvLabelsRow({
  issue,
  canEdit = true,
  onUpdateKvLabels,
}: {
  issue: Pick<Issue, "id" | "kvLabels">;
  canEdit?: boolean;
  onUpdateKvLabels?: (
    payload: KvLabelMutationPayload,
  ) =>
    | Promise<{ kvLabels?: Record<string, string> } | void>
    | { kvLabels?: Record<string, string> }
    | void;
}) {
  const queryClient = useQueryClient();
  const [labelsState, setLabelsState] = useState<Record<string, string>>(
    () => issue.kvLabels ?? {},
  );
  const [adding, setAdding] = useState(false);
  const [newKey, setNewKey] = useState("");
  const [newValue, setNewValue] = useState("");
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editingValue, setEditingValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    setLabelsState(issue.kvLabels ?? {});
  }, [issue.id, issue.kvLabels]);

  const entries = useMemo(
    () =>
      Object.entries(labelsState).filter(
        ([k, v]) => typeof k === "string" && k.length > 0 && typeof v === "string",
      ),
    [labelsState],
  );

  const applyMutation = async (
    payload: KvLabelMutationPayload,
    optimisticNext: Record<string, string>,
  ): Promise<boolean> => {
    setSaving(true);
    setErrorMessage(null);
    const previous = labelsState;
    setLabelsState(optimisticNext);

    try {
      if (onUpdateKvLabels) {
        const res = await onUpdateKvLabels(payload);
        if (res && typeof res === "object" && "kvLabels" in res && res.kvLabels) {
          setLabelsState(res.kvLabels);
        }
      } else {
        const res = await issuesApi.updateKvLabels(issue.id, payload);
        setLabelsState(res.kvLabels);
        queryClient.setQueryData<Issue | undefined>(
          queryKeys.issues.detail(issue.id),
          (cached) => (cached ? { ...cached, kvLabels: res.kvLabels } : cached),
        );
      }
      return true;
    } catch (err) {
      setLabelsState(previous);
      if (err instanceof ApiError && err.status === 409) {
        setErrorMessage("Label changed concurrently. Refresh and retry.");
      } else if (err instanceof Error && err.message) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage("Unable to update key-value labels.");
      }
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleKeyInputChange = (raw: string) => {
    const eqIndex = raw.indexOf("=");
    if (eqIndex !== -1) {
      setNewKey(raw.slice(0, eqIndex).trim());
      if (!newValue) {
        setNewValue(raw.slice(eqIndex + 1));
      }
      return;
    }
    setNewKey(raw);
  };

  const handleAddSubmit = async () => {
    const key = newKey.trim();
    const value = newValue.trim();
    if (!isValidKvLabelKey(key)) {
      setErrorMessage("Key must use lowercase letters, numbers, '.', '_', or '-'.");
      return;
    }
    if (isReservedKvLabelKey(key)) {
      setErrorMessage("Keys starting with 'paperclip.' are reserved.");
      return;
    }
    if (!isValidKvLabelValue(value)) {
      setErrorMessage("Value must be non-empty and at most 256 bytes.");
      return;
    }
    const existingValue = Object.prototype.hasOwnProperty.call(labelsState, key)
      ? labelsState[key]!
      : null;
    const next = { ...labelsState, [key]: value };
    const ok = await applyMutation(
      {
        set: { [key]: value },
        ifMatch: { [key]: existingValue },
      },
      next,
    );
    if (ok) {
      setNewKey("");
      setNewValue("");
      setAdding(false);
    }
  };

  const handleEditSave = async (key: string) => {
    const nextValue = editingValue.trim();
    const currentValue = labelsState[key];
    if (currentValue === undefined) {
      setEditingKey(null);
      return;
    }
    if (nextValue === currentValue) {
      setEditingKey(null);
      setErrorMessage(null);
      return;
    }
    if (!isValidKvLabelValue(nextValue)) {
      setErrorMessage("Value must be non-empty and at most 256 bytes.");
      return;
    }
    const next = { ...labelsState, [key]: nextValue };
    const ok = await applyMutation(
      {
        set: { [key]: nextValue },
        ifMatch: { [key]: currentValue },
      },
      next,
    );
    if (ok) {
      setEditingKey(null);
      setEditingValue("");
    }
  };

  const handleDelete = async (key: string) => {
    const currentValue = labelsState[key];
    if (currentValue === undefined) return;
    const next = { ...labelsState };
    delete next[key];
    if (editingKey === key) {
      setEditingKey(null);
      setEditingValue("");
    }
    await applyMutation(
      {
        delete: [key],
        ifMatch: { [key]: currentValue },
      },
      next,
    );
  };

  if (entries.length === 0 && !adding) {
    if (!canEdit) return null;
    return (
      <div className="flex items-center py-0.5">
        <button
          type="button"
          onClick={() => {
            setErrorMessage(null);
            setAdding(true);
          }}
          className="inline-flex items-center gap-1 rounded-sm px-1 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
        >
          <Plus className="h-3 w-3 shrink-0" aria-hidden="true" />
          Key-value label
        </button>
      </div>
    );
  }

  return (
    <PropertyRow label="Key-value labels" wrap>
      <div
        className="flex w-full min-w-0 flex-col items-start gap-1.5"
        data-testid="issue-kv-labels-row"
      >
        {entries.length > 0 ? (
          <div className="flex w-full flex-wrap items-center gap-1">
            {entries.map(([key, value]) => {
              const editable = canEdit && !isReservedKvLabelKey(key);
              const isEditingThis = editingKey === key;

              if (isEditingThis) {
                return (
                  <div
                    key={key}
                    className="inline-flex max-w-full items-center gap-1 rounded-sm border border-ring bg-background px-1.5 py-0.5 font-mono text-xs"
                  >
                    <span className="shrink-0 text-muted-foreground">{key}=</span>
                    <input
                      type="text"
                      aria-label={`Value for ${key}`}
                      value={editingValue}
                      onChange={(e) => setEditingValue(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void handleEditSave(key);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          setEditingKey(null);
                          setErrorMessage(null);
                        }
                      }}
                      autoFocus
                      disabled={saving}
                      className="w-20 min-w-0 bg-transparent font-mono text-xs text-foreground outline-none"
                    />
                    <button
                      type="button"
                      aria-label={`Save ${key}`}
                      disabled={saving}
                      onClick={() => void handleEditSave(key)}
                      className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                    >
                      <Check className="h-3 w-3" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label={`Cancel editing ${key}`}
                      onClick={() => {
                        setEditingKey(null);
                        setErrorMessage(null);
                      }}
                      className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      <X className="h-3 w-3" aria-hidden="true" />
                    </button>
                  </div>
                );
              }

              return (
                <span
                  key={key}
                  className="inline-flex max-w-full items-center gap-0.5 rounded-sm border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-xs"
                  title={`${key}=${value}`}
                >
                  {editable ? (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => {
                        setErrorMessage(null);
                        setEditingKey(key);
                        setEditingValue(value);
                      }}
                      className="inline-flex min-w-0 items-center gap-0.5 text-left hover:underline disabled:opacity-50"
                      aria-label={`Edit ${key} label`}
                    >
                      <span className="truncate text-muted-foreground">{key}</span>
                      <span className="text-muted-foreground/70">=</span>
                      <span className="truncate font-medium text-foreground">{value}</span>
                    </button>
                  ) : (
                    <>
                      <span className="truncate text-muted-foreground">{key}</span>
                      <span className="text-muted-foreground/70">=</span>
                      <span className="truncate font-medium text-foreground">{value}</span>
                    </>
                  )}
                  {editable ? (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void handleDelete(key)}
                      aria-label={`Remove ${key} label`}
                      className="ml-0.5 rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
                    >
                      <X className="h-2.5 w-2.5" aria-hidden="true" />
                    </button>
                  ) : null}
                </span>
              );
            })}
            {canEdit && !adding ? (
              <button
                type="button"
                onClick={() => {
                  setErrorMessage(null);
                  setAdding(true);
                }}
                aria-label="Add key-value label"
                className="inline-flex items-center gap-0.5 rounded-sm border border-dashed border-border px-1.5 py-0.5 font-mono text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
              >
                <Plus className="h-3 w-3 shrink-0" aria-hidden="true" />
                Add
              </button>
            ) : null}
          </div>
        ) : null}

        {canEdit && adding ? (
          <div className="flex w-full flex-col gap-1 rounded-sm border border-border bg-muted/20 p-1.5">
            <div className="flex items-center gap-1">
              <input
                type="text"
                aria-label="Label key"
                placeholder="key"
                value={newKey}
                onChange={(e) => handleKeyInputChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleAddSubmit();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setAdding(false);
                    setErrorMessage(null);
                  }
                }}
                autoFocus
                disabled={saving}
                className="w-20 min-w-0 rounded-sm border border-border bg-background px-1.5 py-0.5 font-mono text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
              <span className="font-mono text-xs text-muted-foreground">=</span>
              <input
                type="text"
                aria-label="Label value"
                placeholder="value"
                value={newValue}
                onChange={(e) => setNewValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleAddSubmit();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setAdding(false);
                    setErrorMessage(null);
                  }
                }}
                disabled={saving}
                className="min-w-0 flex-1 rounded-sm border border-border bg-background px-1.5 py-0.5 font-mono text-xs text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
              />
            </div>
            <div className="flex items-center justify-end gap-1">
              <button
                type="button"
                onClick={() => {
                  setAdding(false);
                  setNewKey("");
                  setNewValue("");
                  setErrorMessage(null);
                }}
                className="rounded-sm px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent/50 hover:text-foreground"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={saving || !newKey.trim() || !newValue.trim()}
                onClick={() => void handleAddSubmit()}
                className="rounded-sm border border-border bg-background px-2 py-0.5 text-xs font-medium text-foreground hover:bg-accent/50 disabled:opacity-50"
              >
                Save
              </button>
            </div>
          </div>
        ) : null}

        {errorMessage ? (
          <p role="alert" className="text-xs text-destructive">
            {errorMessage}
          </p>
        ) : null}
      </div>
    </PropertyRow>
  );
}

export function IssueClaimLeaseRow({
  issue,
  resolveAgentName,
  resolveUserName,
  nowMs,
}: {
  issue: Pick<
    Issue,
    | "status"
    | "claimEpoch"
    | "claimHolderProfile"
    | "claimHolderAgentId"
    | "claimHolderUserId"
    | "claimLeasedAt"
    | "claimLeaseExpiresAt"
    | "claimAttemptCount"
  >;
  resolveAgentName?: (agentId: string) => string | null | undefined;
  resolveUserName?: (userId: string) => string | null | undefined;
  nowMs?: number;
}) {
  const holder =
    issue.claimHolderProfile?.trim() ||
    (issue.claimHolderAgentId
      ? resolveAgentName?.(issue.claimHolderAgentId)?.trim() ||
        issue.claimHolderAgentId.slice(0, 8)
      : null) ||
    (issue.claimHolderUserId
      ? resolveUserName?.(issue.claimHolderUserId)?.trim() || issue.claimHolderUserId
      : null);

  const attemptCount = issue.claimAttemptCount ?? 0;
  const epoch = issue.claimEpoch ?? 0;
  const rawExpiresAt = issue.claimLeaseExpiresAt ?? null;
  const hasAnyLeaseSignal = Boolean(holder || rawExpiresAt || attemptCount > 0);
  if (!hasAnyLeaseSignal) {
    return null;
  }

  const effectiveNow = nowMs ?? Date.now();
  const expiresAtMs = rawExpiresAt ? new Date(rawExpiresAt).getTime() : null;
  const validExpiresAtMs =
    expiresAtMs !== null && Number.isFinite(expiresAtMs) ? expiresAtMs : null;
  const isTerminal = issue.status === "done" || issue.status === "cancelled";

  const isActiveLease =
    !isTerminal &&
    ((validExpiresAtMs !== null && validExpiresAtMs > effectiveNow) ||
      (Boolean(holder) && validExpiresAtMs === null));

  if (isActiveLease) {
    const remainingText =
      validExpiresAtMs !== null
        ? formatLeaseRemaining(validExpiresAtMs - effectiveNow)
        : null;
    const summaryParts = [
      holder ? `Claimed by ${holder}` : "Claimed",
      `epoch ${Math.max(1, epoch)}`,
      ...(remainingText ? [remainingText] : []),
    ];
    const summary = summaryParts.join(" · ");

    return (
      <PropertyRow label="Lease" wrap>
        <div
          data-testid="issue-claim-lease"
          data-lease-state="active"
          className="inline-flex max-w-full flex-wrap items-center gap-1.5 text-xs"
          title={summary}
        >
          <span
            className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-cyan-500"
            aria-hidden="true"
          />
          <span className="font-mono text-foreground">{summary}</span>
        </div>
      </PropertyRow>
    );
  }

  if (isTerminal) {
    if (!holder && epoch <= 0) return null;
    const terminalSummary = [
      holder ? `Released (${holder})` : "Released",
      ...(epoch > 0 ? [`epoch ${epoch}`] : []),
    ].join(" · ");
    return (
      <PropertyRow label="Lease">
        <span
          data-testid="issue-claim-lease"
          data-lease-state="released"
          className="truncate font-mono text-xs text-muted-foreground"
          title={terminalSummary}
        >
          {terminalSummary}
        </span>
      </PropertyRow>
    );
  }

  const displayAttempt = Math.max(1, attemptCount || epoch || 1);
  const expiredSummary = [
    "Expired",
    ...(holder ? [holder] : []),
    `attempt ${displayAttempt}`,
  ].join(" · ");

  return (
    <PropertyRow label="Lease" wrap>
      <div
        data-testid="issue-claim-lease"
        data-lease-state="expired"
        className="inline-flex max-w-full flex-wrap items-center gap-1.5 text-xs"
        title={expiredSummary}
      >
        <span
          className="h-2 w-2 shrink-0 rounded-full bg-amber-500"
          aria-hidden="true"
        />
        <span className="font-mono text-amber-800 dark:text-amber-300">
          {expiredSummary}
        </span>
      </div>
    </PropertyRow>
  );
}

export function IssueResultSchemaRow({
  issue,
  commentBodies,
  commentSchemaBlocks,
}: {
  issue: Pick<
    Issue,
    "id" | "status" | "resultSchemaRef" | "description" | "schemaBlocks"
  >;
  commentBodies?: ReadonlyArray<string | null | undefined>;
  commentSchemaBlocks?: ReadonlyArray<readonly SchemaBlock[] | null | undefined>;
}) {
  const queryClient = useQueryClient();
  const ref = issue.resultSchemaRef?.trim() || null;
  if (!ref) return null;

  const cachedComments = queryClient.getQueryData<IssueComment[]>(
    queryKeys.issues.comments(issue.id),
  );

  const matched = hasMatchingSchemaBlock(ref, {
    schemaBlocks: issue.schemaBlocks,
    markdownBodies: [
      issue.description,
      ...(commentBodies ?? cachedComments?.map((c) => c.body) ?? []),
    ],
    commentSchemaBlocks:
      commentSchemaBlocks ?? cachedComments?.map((c) => c.schemaBlocks),
  });

  return (
    <PropertyRow label="Result schema" wrap>
      <div
        data-testid="issue-result-schema"
        className="flex flex-wrap items-center gap-1.5"
      >
        <Badge
          variant="outline"
          className="gap-1 font-mono text-xs font-normal text-foreground"
        >
          <Braces className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
          {ref}
        </Badge>
        {matched ? (
          <Badge
            variant="outline"
            className="gap-1 border-emerald-500/40 bg-emerald-500/15 font-mono text-(length:--text-nano) font-normal text-emerald-700 dark:text-emerald-300"
          >
            <CheckCircle2 className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
            Matched
          </Badge>
        ) : issue.status === "done" ? (
          <Badge
            variant="outline"
            className="gap-1 border-amber-500/40 bg-amber-500/15 font-mono text-(length:--text-nano) font-normal text-amber-800 dark:text-amber-300"
          >
            <AlertCircle className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
            Missing block
          </Badge>
        ) : (
          <span className="text-xs text-muted-foreground">Awaiting result</span>
        )}
      </div>
    </PropertyRow>
  );
}

export function HeadlessCreatorAttributionRow({
  createdByProfile,
  createdByUserId,
  resolvedHumanLabel,
}: {
  createdByProfile?: string | null;
  createdByUserId?: string | null;
  resolvedHumanLabel?: string | null;
}) {
  const profile = createdByProfile?.trim();
  if (!profile) return null;

  const isHumanDelegated =
    Boolean(createdByUserId) && createdByUserId !== "local-board";
  const humanLabel = isHumanDelegated
    ? resolvedHumanLabel?.trim() ||
      (createdByUserId!.startsWith("user-")
        ? createdByUserId!.slice("user-".length)
        : createdByUserId!)
    : null;

  return (
    <PropertyRow label="Originating" wrap>
      <span
        data-testid="issue-created-by-profile"
        className="inline-flex min-w-0 flex-wrap items-center gap-1.5"
      >
        <span className="truncate font-mono text-xs font-medium text-foreground">
          {profile}
        </span>
        {humanLabel ? (
          <span className="truncate text-xs text-muted-foreground">
            via {humanLabel}
          </span>
        ) : (
          <Badge
            variant="outline"
            className="gap-1 px-1.5 py-0 font-mono text-(length:--text-nano) font-normal text-muted-foreground"
          >
            <Terminal className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
            (profile)
          </Badge>
        )}
      </span>
    </PropertyRow>
  );
}
