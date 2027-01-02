import { uiStyle } from "@/lib/ui-refresh";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { AlertCircle, KeyRound, Plus, RotateCcw, Save, UserRound } from "lucide-react";
import { SECRET_SHAPED_ENV_NAME_ERROR, type CompanySecret, type EnvBinding, type UserSecretDefinition } from "@paperclipai/shared";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useOptionalToastActions } from "@/context/ToastContext";
import { EnvironmentVariableRow } from "./Row";
import { parseDotenv } from "./parse-dotenv";
import { looksLikeCredentialToken } from "./sensitive";
import {
  computeDuplicateNames,
  computeRowHealth,
  computeUserSecretRowHealth,
  emptyRow,
  rowsFromValue,
  suggestEnvKeyForSecret,
  validateName,
  valueFromRows,
  type EnvRow,
} from "./model";
import type { EnvironmentVariableDirtyFields } from "./Row";

const DEFAULT_RESERVED_PREFIXES = ["PAPERCLIP_"];

const DEFAULT_HINT =
  "Set the KEY to the env var name the process expects, for example GH_TOKEN. Choose a secret to resolve a stored value at run start. PAPERCLIP_* variables are injected automatically.";

// Canonical entries for dirty comparison. Must mirror the emit semantics of
// valueFromRows (trimmed names, incomplete refs dropped, last-writer-wins on
// trimmed duplicates) — otherwise a saved value that round-trips lossily shows
// a phantom "Unsaved changes" banner the moment the form opens.
function normalizedEnvEntries(
  value: Record<string, EnvBinding> | null | undefined,
): Array<[string, Record<string, unknown>]> {
  if (!value || typeof value !== "object") return [];
  const byName = new Map<string, Record<string, unknown>>();
  for (const [rawName, binding] of Object.entries(value)) {
    const name = rawName.trim();
    if (!name) continue;
    if (typeof binding === "string") {
      byName.set(name, { type: "plain", value: binding });
    } else if (binding?.type === "secret_ref") {
      const secretId = typeof binding.secretId === "string" ? binding.secretId : "";
      if (!secretId) continue; // incomplete ref — never emitted by the editor
      byName.set(name, {
        type: "secret_ref",
        secretId,
        version: typeof binding.version === "number" ? binding.version : "latest",
      });
    } else if (binding?.type === "user_secret_ref") {
      const key = typeof binding.key === "string" ? binding.key.trim() : "";
      if (!key) continue; // incomplete ref — never emitted by the editor
      byName.set(name, {
        type: "user_secret_ref",
        key,
        version: typeof binding.version === "number" ? binding.version : "latest",
        required: binding.required !== false,
      });
    } else if (binding?.type === "plain") {
      byName.set(name, { type: "plain", value: typeof binding.value === "string" ? binding.value : "" });
    } else {
      byName.set(name, { type: "plain", value: "" });
    }
  }
  return [...byName.entries()].sort(([left], [right]) => left.localeCompare(right));
}

function normalizedEnvKey(value: Record<string, EnvBinding> | null | undefined): string {
  return JSON.stringify(normalizedEnvEntries(value));
}

const CHANGE_SUMMARY_MAX_NAMES = 3;

function formatChangedNames(names: readonly string[]): string {
  const safeNames = names.map((name) => (looksLikeCredentialToken(name) ? "[redacted]" : name));
  const shown = safeNames.slice(0, CHANGE_SUMMARY_MAX_NAMES).join(", ");
  return safeNames.length > CHANGE_SUMMARY_MAX_NAMES
    ? `${shown} +${safeNames.length - CHANGE_SUMMARY_MAX_NAMES} more`
    : shown;
}

function cloneRows(rows: readonly EnvRow[]): EnvRow[] {
  return rows.map((row) => ({ ...row }));
}

function rowDirtyFields(row: EnvRow, committedRow: EnvRow | undefined): EnvironmentVariableDirtyFields {
  if (!committedRow) {
    return {
      name: Boolean(row.name.trim()),
      value:
        row.source !== "text" ||
        Boolean(row.textValue) ||
        Boolean(row.secretId) ||
        row.version !== "latest",
    };
  }

  return {
    name: row.name.trim() !== committedRow.name.trim(),
    value:
      row.source !== committedRow.source ||
      row.textValue !== committedRow.textValue ||
      row.secretId !== committedRow.secretId ||
      row.userSecretKey !== committedRow.userSecretKey ||
      row.required !== committedRow.required ||
      row.version !== committedRow.version,
  };
}

export interface EnvironmentVariablesEditorProps {
  value: Record<string, EnvBinding>;
  onChange: (next: Record<string, EnvBinding> | undefined) => void;
  secrets: readonly CompanySecret[];
  /** True while company secrets are still loading; suppresses false missing-secret warnings. */
  secretsLoading?: boolean;
  /**
   * Optional company user-secret definitions. When present, the "User secret"
   * source becomes a picker; otherwise operators can type the definition key.
   */
  userSecretDefinitions?: readonly UserSecretDefinition[];
  onCreateSecret: (name: string, value: string) => Promise<CompanySecret>;
  onRotateSecret?: (secretId: string, value: string) => Promise<CompanySecret>;
  /** Optional "Recently used" picker group + quick-bind chips. */
  recentlyUsedSecrets?: readonly CompanySecret[];
  /** Read-only rendering. */
  disabled?: boolean;
  /** Prefixes flagged as reserved/auto-provided. Default `["PAPERCLIP_"]`. */
  reservedPrefixes?: readonly string[];
  /** Context-specific hint line. `null` hides the default copy; omit for default. */
  footerHint?: ReactNode | null;
  /** Reports editor-local draft changes that are not yet promoted to the parent value. */
  onDirtyChange?: (dirty: boolean) => void;
  /** Parent owns Save/Discard and flushes the editor through its ref. */
  hideDraftActions?: boolean;
  /** Open with one blank, focused row when there is nothing saved yet. */
  startWithEmptyRow?: boolean;
  /** Label for the add-row action. Defaults to "Add variable". */
  addLabel?: string;
  addButtonVariant?: "subtle" | "outline";
}

export type FlushPendingDraftResult =
  | { status: "clean" }
  | { status: "flushed"; value: Record<string, EnvBinding> }
  | { status: "blocked"; reason: string };

export interface EnvironmentVariablesEditorHandle {
  /**
   * Promote the editor-local draft into the controlled value before an outer
   * action reads parent state. Returns `{ status: "blocked" }` when a draft row
   * has a secret-shaped variable name so callers stop outer saves instead of
   * silently saving stale state.
   */
  flushPendingDraft: () => FlushPendingDraftResult;
}

export const EnvironmentVariablesEditor = forwardRef<EnvironmentVariablesEditorHandle, EnvironmentVariablesEditorProps>(function EnvironmentVariablesEditor({
  value,
  onChange,
  secrets,
  secretsLoading = false,
  userSecretDefinitions,
  onCreateSecret,
  onRotateSecret,
  recentlyUsedSecrets,
  disabled,
  reservedPrefixes = DEFAULT_RESERVED_PREFIXES,
  footerHint,
  onDirtyChange,
  hideDraftActions = false,
  startWithEmptyRow = false,
  addLabel = "Add variable",
  addButtonVariant = "subtle",
}: EnvironmentVariablesEditorProps, ref) {
  const toast = useOptionalToastActions();
  const editorRootRef = useRef<HTMLDivElement | null>(null);
  const [rows, setRows] = useState<EnvRow[]>(() => {
    const saved = rowsFromValue(value);
    return saved.length === 0 && startWithEmptyRow ? [emptyRow()] : saved;
  });
  const rowsRef = useRef(rows);
  const [committedRows, setCommittedRows] = useState<EnvRow[]>(() => cloneRows(rows));
  const initialValueKey = useMemo(() => normalizedEnvKey(value), []); // eslint-disable-line react-hooks/exhaustive-deps
  const committedValueKeyRef = useRef(initialValueKey);
  const lastPropValueKeyRef = useRef(initialValueKey);
  const pendingSaveValueKeyRef = useRef<string | null>(null);
  const [committedValueKey, setCommittedValueKey] = useState(initialValueKey);
  // Seeded (already-committed) names are "touched" so a saved reserved/invalid
  // var surfaces its message on load; freshly-typed rows wait for blur (§6.2).
  const [touchedNames, setTouchedNames] = useState<ReadonlySet<string>>(
    () => new Set(rowsFromValue(value).map((row) => row.name.trim()).filter(Boolean)),
  );
  const [pendingFocus, setPendingFocus] = useState<{ rowId: string; field: "name" | "value" } | null>(
    () => (startWithEmptyRow && rows.length === 1 && !rows[0]!.name ? { rowId: rows[0]!.id, field: "name" } : null),
  );

  useEffect(() => {
    rowsRef.current = rows;
  }, [rows]);

  function markCommitted(nextValueKey: string, nextRows: readonly EnvRow[] = rowsRef.current) {
    committedValueKeyRef.current = nextValueKey;
    setCommittedValueKey(nextValueKey);
    setCommittedRows(cloneRows(nextRows));
  }

  function touchCommittedNames(nextRows: EnvRow[]) {
    setTouchedNames((prev) => {
      const next = new Set(prev);
      for (const row of nextRows) {
        const name = row.name.trim();
        if (name) next.add(name);
      }
      return next;
    });
  }

  function adoptExternalValue(nextValue: Record<string, EnvBinding>): EnvRow[] {
    const nextRows = rowsFromValue(nextValue);
    setRows(nextRows);
    touchCommittedNames(nextRows);
    return nextRows;
  }

  // Controlled sync: clean external changes replace the editor rows, but dirty
  // local drafts are never clobbered by refetches. A save echo only advances the
  // committed baseline so the focused row keeps its local id.
  useEffect(() => {
    const incomingValueKey = normalizedEnvKey(value);
    if (incomingValueKey === lastPropValueKeyRef.current) {
      return;
    }
    lastPropValueKeyRef.current = incomingValueKey;

    const draftValueKey = normalizedEnvKey(valueFromRows(rowsRef.current));
    const draftIsDirty = draftValueKey !== committedValueKeyRef.current;
    const matchesPendingSave = pendingSaveValueKeyRef.current === incomingValueKey;
    if (matchesPendingSave) {
      pendingSaveValueKeyRef.current = null;
    }

    if (!draftIsDirty) {
      const nextRows = adoptExternalValue(value);
      markCommitted(incomingValueKey, nextRows);
      return;
    }

    if (matchesPendingSave || draftValueKey === incomingValueKey) {
      touchCommittedNames(rowsRef.current);
      markCommitted(incomingValueKey);
    }
  }, [value]);

  const draftValue = useMemo(() => valueFromRows(rows), [rows]);
  const draftValueKey = useMemo(() => normalizedEnvKey(draftValue), [draftValue]);
  const hasUnsavedChanges = draftValueKey !== committedValueKey;

  useEffect(() => {
    onDirtyChange?.(!disabled && hasUnsavedChanges);
  }, [disabled, hasUnsavedChanges, onDirtyChange]);

  // Which variables differ from the committed baseline, so the unsaved-changes
  // banner can say *what* is unsaved instead of a bare label. A rename shows
  // as one addition plus one removal.
  const changeSummary = useMemo(() => {
    const committed = new Map(
      normalizedEnvEntries(valueFromRows(committedRows)).map(([name, binding]) => [name, JSON.stringify(binding)]),
    );
    const draft = new Map(
      normalizedEnvEntries(draftValue).map(([name, binding]) => [name, JSON.stringify(binding)]),
    );
    const added: string[] = [];
    const changed: string[] = [];
    for (const [name, bindingKey] of draft) {
      if (!committed.has(name)) added.push(name);
      else if (committed.get(name) !== bindingKey) changed.push(name);
    }
    const removed = [...committed.keys()].filter((name) => !draft.has(name));
    return { added, changed, removed };
  }, [committedRows, draftValue]);

  const changeSummaryText = useMemo(() => {
    const parts: string[] = [];
    if (changeSummary.added.length > 0) parts.push(`New: ${formatChangedNames(changeSummary.added)}`);
    if (changeSummary.changed.length > 0) parts.push(`Edited: ${formatChangedNames(changeSummary.changed)}`);
    if (changeSummary.removed.length > 0) parts.push(`Removed: ${formatChangedNames(changeSummary.removed)}`);
    return parts.join(" · ");
  }, [changeSummary]);

  // Warn before the tab unloads with a dirty draft (same guard as the skill
  // file editor). In-app navigation is not intercepted here.
  useEffect(() => {
    if (disabled || !hasUnsavedChanges) return;
    function handleBeforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [disabled, hasUnsavedChanges]);

  const hasSecretShapedName = useMemo(
    () => rows.some((row) => looksLikeCredentialToken(row.name)),
    [rows],
  );

  const flushPendingDraft = useCallback((): FlushPendingDraftResult => {
    if (disabled) return { status: "clean" };
    if (hasSecretShapedName) {
      return { status: "blocked", reason: SECRET_SHAPED_ENV_NAME_ERROR };
    }
    if (!hasUnsavedChanges) return { status: "clean" };
    pendingSaveValueKeyRef.current = draftValueKey;
    flushSync(() => {
      onChange(draftValue);
    });
    return { status: "flushed", value: draftValue ?? {} };
  }, [disabled, draftValue, draftValueKey, hasSecretShapedName, hasUnsavedChanges, onChange]);

  useImperativeHandle(ref, () => ({ flushPendingDraft }), [flushPendingDraft]);

  useEffect(() => {
    const form = editorRootRef.current?.closest("form");
    if (!form) return;

    function handleSubmit(event: SubmitEvent) {
      if (flushPendingDraft().status === "blocked") {
        event.preventDefault();
        event.stopPropagation();
      }
    }

    form.addEventListener("submit", handleSubmit, true);
    return () => form.removeEventListener("submit", handleSubmit, true);
  }, [flushPendingDraft]);

  useEffect(() => {
    const root = editorRootRef.current;
    if (!root) return;
    const currentRoot = root;

    function handleDocumentClick(event: MouseEvent) {
      const target = event.target;
      if (!(target instanceof Element) || currentRoot.contains(target)) return;
      const button = target.closest("button");
      if (!button || button.disabled) return;
      const label = `${button.getAttribute("aria-label") ?? ""} ${button.textContent ?? ""}`;
      if (button.type === "submit" || /\b(save|create|update|test|import)\b/i.test(label)) {
        flushPendingDraft();
      }
    }

    document.addEventListener("click", handleDocumentClick, true);
    return () => document.removeEventListener("click", handleDocumentClick, true);
  }, [flushPendingDraft]);

  function updateDraft(nextRows: EnvRow[]) {
    setRows(nextRows);
  }

  function patchRow(id: string, patch: Partial<EnvRow>) {
    updateDraft(rows.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  }

  function removeRow(id: string) {
    updateDraft(rows.filter((row) => row.id !== id));
  }

  function addRow() {
    const row = emptyRow();
    setRows([...rows, row]);
    setPendingFocus({ rowId: row.id, field: "name" });
  }

  function markTouched(id: string) {
    const rowName = rows.find((row) => row.id === id)?.name.trim();
    if (!rowName) return;
    setTouchedNames((prev) => {
      if (prev.has(rowName)) return prev;
      const next = new Set(prev);
      next.add(rowName);
      return next;
    });
  }

  function bulkImport(text: string, targetRowId: string): boolean {
    const pairs = parseDotenv(text);
    if (pairs.length === 0) return false;
    // Drop the empty row that received the paste, then upsert each pair.
    const working = rows.filter((row) => row.id !== targetRowId).map((row) => ({ ...row }));
    for (const { key, value: pairValue } of pairs) {
      const existing = working.find((row) => row.name.trim() === key);
      if (existing) {
        existing.name = key;
        existing.source = "text";
        existing.textValue = pairValue;
        existing.secretId = "";
        existing.sensitiveDismissed = false;
        existing.userSecretKey = "";
        existing.required = true;
      } else {
        working.push({ ...emptyRow(), name: key, textValue: pairValue });
      }
    }
    updateDraft(working);
    toast?.pushToast({ title: `Imported ${pairs.length} variable${pairs.length === 1 ? "" : "s"}`, tone: "success" });
    return true;
  }

  const occupiedNames = useMemo(
    () => new Set(rows.map((row) => row.name.trim()).filter(Boolean)),
    [rows],
  );

  function bindRecentSecret(secret: CompanySecret) {
    const next = rows.map((row) => ({ ...row }));
    const trailing = next[next.length - 1];
    let target: EnvRow;
    if (trailing && !trailing.name.trim() && !trailing.textValue && !trailing.secretId && !trailing.userSecretKey) {
      target = trailing;
    } else {
      target = emptyRow();
      next.push(target);
    }
    target.source = "secret";
    target.secretId = secret.id;
    target.version = "latest";
    const suggested = suggestEnvKeyForSecret(target.name, secret.name, occupiedNames);
    if (suggested) {
      target.name = suggested;
    } else if (!target.name.trim()) {
      setPendingFocus({ rowId: target.id, field: "name" });
    }
    updateDraft(next);
  }

  function saveDraft() {
    if (!hasUnsavedChanges || hasSecretShapedName) return;
    pendingSaveValueKeyRef.current = draftValueKey;
    onChange(draftValue);
  }

  function revertDraft() {
    pendingSaveValueKeyRef.current = null;
    lastPropValueKeyRef.current = normalizedEnvKey(value);
    const nextRows = adoptExternalValue(value);
    markCommitted(lastPropValueKeyRef.current, nextRows);
  }

  const duplicateNames = useMemo(() => computeDuplicateNames(rows), [rows]);

  const attentionCount = useMemo(
    () =>
      rows.reduce(
        (count, row) =>
          (secretsLoading ? null : computeRowHealth(row, secrets)) || computeUserSecretRowHealth(row, userSecretDefinitions)
            ? count + 1
            : count,
        0,
      ),
    [rows, secrets, secretsLoading, userSecretDefinitions],
  );

  const quickBind = useMemo(() => {
    const boundIds = new Set(rows.filter((row) => row.source === "secret" && row.secretId).map((row) => row.secretId));
    return (recentlyUsedSecrets ?? [])
      .filter((secret) => secret.status === "active" && !boundIds.has(secret.id))
      .slice(0, 8);
  }, [recentlyUsedSecrets, rows]);

  const hasRows = rows.length > 0;
  const hint = footerHint === undefined ? DEFAULT_HINT : footerHint;
  const committedRowsById = useMemo(
    () => new Map(committedRows.map((row) => [row.id, row])),
    [committedRows],
  );

  return (
    <TooltipProvider>
      <div ref={editorRootRef} className="@container/env space-y-2">
      {attentionCount > 1 ? (
        <p className={`inline-flex items-center gap-1.5 text-(length:--text-micro) font-medium ${uiStyle("text-amber-700 dark:text-amber-400", "text-warning")}`}>
          <AlertCircle className="size-3.5" />
          {attentionCount} bindings need attention
        </p>
      ) : null}

      {hasRows ? (
        <>
          {/* Header (desktop only) */}
          <div className="hidden gap-x-1.5 @[40rem]/env:grid @[40rem]/env:grid-cols-(--gtc-14)">
            <span className="text-(length:--text-micro) font-medium uppercase tracking-wide text-muted-foreground">Name</span>
            <span className="text-(length:--text-micro) font-medium uppercase tracking-wide text-muted-foreground">Value</span>
            <span />
          </div>

          {rows.map((row, index) => {
            const issue = validateName(row.name, duplicateNames, reservedPrefixes);
            const trimmedName = row.name.trim();
            const showIssue = touchedNames.has(trimmedName) || looksLikeCredentialToken(trimmedName);
            return (
              <EnvironmentVariableRow
                key={row.id}
                row={row}
                isLast={index === rows.length - 1}
                secrets={secrets}
                secretsLoading={secretsLoading}
                userSecretDefinitions={userSecretDefinitions}
                recentlyUsedSecrets={recentlyUsedSecrets}
                disabled={disabled}
                occupiedNames={occupiedNames}
                nameIssue={issue}
                showNameIssue={showIssue}
                dirtyFields={rowDirtyFields(row, committedRowsById.get(row.id))}
                onPatch={(patch) => patchRow(row.id, patch)}
                onRemove={() => removeRow(row.id)}
                onNameBlur={() => markTouched(row.id)}
                onNamePaste={(text) => bulkImport(text, row.id)}
                onEnterInValueLast={addRow}
                onCreateSecret={onCreateSecret}
                onRotateSecret={onRotateSecret}
                onToast={(message) => toast?.pushToast({ title: message, tone: "success" })}
                focusRequest={pendingFocus?.rowId === row.id ? pendingFocus.field : null}
                onFocusConsumed={() => setPendingFocus(null)}
              />
            );
          })}
        </>
      ) : (
        <p className="text-sm text-muted-foreground">No environment variables</p>
      )}

      {/* Footer bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        {addButtonVariant === "outline" ? (
          <Button type="button" variant="outline" size="sm" onClick={addRow} disabled={disabled}>
            <Plus className="size-3.5" />
            {addLabel}
          </Button>
        ) : (
          <button
            type="button"
            onClick={addRow}
            disabled={disabled}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
          >
            <Plus className="size-3.5" />
            {addLabel}
          </button>
        )}

        {quickBind.length > 0 && !disabled ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className={`inline-flex items-center gap-1 text-(length:--text-micro) ${uiStyle("text-muted-foreground/70", "text-muted-foreground")}`}>
              <KeyRound className="size-3" />
              Recently used:
            </span>
            {quickBind.map((secret) => (
              <button
                key={secret.id}
                type="button"
                onClick={() => bindRecentSecret(secret)}
                className="inline-flex items-center gap-1 rounded-full border border-border px-2 py-0.5 font-mono text-(length:--text-micro) text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
                title={`Bind ${secret.name}`}
              >
                + {secret.name}
              </button>
            ))}
          </div>
        ) : null}

      </div>

      {hasUnsavedChanges && !disabled && !hideDraftActions ? (
        <div
          role="status"
          className={`mt-3 flex w-full flex-col gap-3 rounded-md border ${uiStyle("border-amber-500/30 bg-amber-500/10 px-3 py-3 text-amber-950 shadow-sm dark:bg-amber-500/15 dark:text-amber-100", "border-warning/30 bg-warning-surface px-3 py-3 text-warning shadow-sm")} @[34rem]/env:flex-row @[34rem]/env:items-center @[34rem]/env:justify-between`}
        >
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex items-center gap-2 text-sm font-medium">
              <span className={`size-2 rounded-full ${uiStyle("bg-amber-500", "bg-warning")} shadow-(--shadow-extract-13)`} />
              <span>Unsaved changes</span>
            </div>
            {changeSummaryText ? (
              <p className={`min-w-0 truncate pl-4 text-xs ${uiStyle("text-amber-950/80 dark:text-amber-100/80", "text-warning")}`} title={changeSummaryText}>
                {changeSummaryText}
              </p>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={revertDraft}
              className={`inline-flex h-9 items-center gap-1.5 rounded-md border ${uiStyle("border-amber-500/30 bg-background px-3 text-sm font-medium text-foreground transition-colors hover:bg-amber-500/10", "border-warning/30 bg-background px-3 text-sm font-medium text-foreground transition-colors hover:bg-warning/15")} dark:bg-background/80`}
            >
              <RotateCcw className="size-4" />
              Revert
            </button>
            <button
              type="button"
              onClick={saveDraft}
              disabled={hasSecretShapedName}
              className="inline-flex h-9 items-center gap-1.5 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50"
            >
              <Save className="size-4" />
              Save
            </button>
          </div>
        </div>
      ) : null}

      {hint ? <p className={uiStyle("text-(length:--text-micro) text-muted-foreground/70", "text-(length:--text-micro) text-muted-foreground")}>{hint}</p> : null}
      {rows.some((row) => row.source === "user_secret" && row.userSecretKey) ? (
        <p className={`inline-flex items-start gap-1 text-(length:--text-micro) ${uiStyle("text-muted-foreground/70", "text-muted-foreground")}`}>
          <UserRound className="mt-0.5 size-3 shrink-0" />
          <span>
            User secrets resolve from the user responsible for the run. Required bindings fail until that user
            sets their value under Secrets → My secrets.
          </span>
        </p>
      ) : null}
      </div>
    </TooltipProvider>
  );
});

export type { EnvRow } from "./model";
export { EnvironmentVariableRow } from "./Row";
export { SecretPicker } from "./SecretPicker";
export { CreateSecretPopover, ConvertToSecretPopover } from "./CreateSecretPopover";
export { parseDotenv, looksLikeDotenv } from "./parse-dotenv";
export { isSensitiveEnv } from "./sensitive";
