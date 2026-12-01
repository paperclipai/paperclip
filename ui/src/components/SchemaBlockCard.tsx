import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Braces,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  FileCode2,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  Info,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import {
  SCHEMA_REF_REGEX,
  parseSchemaRef,
  type ParsedSchemaRef,
  type SchemaBlock,
} from "@paperclipai/shared";
import { Badge } from "@/components/ui/badge";
import { copyTextToClipboard } from "../lib/clipboard";
import { cn } from "../lib/utils";

export const EMPTY_SCHEMA_BLOCKS: readonly SchemaBlock[] = [];

const SCHEMA_META_TOKEN_RE = /(?:^|\s)schema=([a-z0-9][a-z0-9_-]{0,63}@[1-9][0-9]*)(?=\s|$)/i;
const FENCED_JSON_BLOCK_RE = /^(`{3,}|~{3,})[ \t]*json(?:[ \t]+([^\r\n]*))?\r?\n([\s\S]*?)\r?\n\1[ \t]*$/gim;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (isPlainRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalSchemaBlockKey(block: SchemaBlock): string {
  return `${block.schema.toLowerCase()}@${block.version}:${JSON.stringify(canonicalizeValue(block.data))}`;
}

export function parseSchemaFenceMeta(meta: string | null | undefined): ParsedSchemaRef | null {
  if (!meta) return null;
  const match = SCHEMA_META_TOKEN_RE.exec(meta);
  if (!match?.[1]) return null;
  try {
    return parseSchemaRef(match[1].toLowerCase());
  } catch {
    return null;
  }
}

export interface ParsedFencedSchemaBlock {
  block: SchemaBlock;
  rawJson: string;
}

/**
 * Parses a JSON code-fence payload into a `SchemaBlock` when valid.
 *
 * Supports:
 * 1. Explicit fence metadata (` ```json schema=<name>@<version> `) with raw `data` object
 *    (or `{ schema, data }` envelope).
 * 2. Envelope JSON (` ```json\n{ "schema": "<name>@<version>", "data": { ... } }\n``` `)
 *    emitted by `formatBlocksAsFencedJson`.
 *
 * Returns `null` when JSON is malformed or not a schema object so callers fall back
 * cleanly to standard code block rendering.
 */
export function parseJsonSchemaBlock(
  rawCode: string,
  explicitRef?: string | null,
): ParsedFencedSchemaBlock | null {
  const trimmed = rawCode.trim();
  if (!trimmed.startsWith("{")) return null;

  let parsedRef: ParsedSchemaRef | null = null;
  if (explicitRef) {
    try {
      parsedRef = parseSchemaRef(explicitRef.toLowerCase());
    } catch {
      return null;
    }
  } else if (!trimmed.includes('"schema"') || !trimmed.includes('"data"')) {
    return null;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!isPlainRecord(parsedJson)) return null;

  if (parsedRef) {
    const keys = Object.keys(parsedJson);
    const isWrappedEnvelope =
      keys.length === 2 &&
      typeof parsedJson.schema === "string" &&
      parsedJson.schema.trim().toLowerCase() === parsedRef.ref &&
      isPlainRecord(parsedJson.data);
    const data = isWrappedEnvelope ? (parsedJson.data as Record<string, unknown>) : parsedJson;
    return {
      block: {
        schema: parsedRef.name,
        version: parsedRef.version,
        data,
      },
      rawJson: JSON.stringify(data, null, 2),
    };
  }

  const keys = Object.keys(parsedJson);
  if (
    keys.length !== 2 ||
    typeof parsedJson.schema !== "string" ||
    !SCHEMA_REF_REGEX.test(parsedJson.schema.trim().toLowerCase()) ||
    !isPlainRecord(parsedJson.data)
  ) {
    return null;
  }

  try {
    const envelopeRef = parseSchemaRef(parsedJson.schema.trim().toLowerCase());
    return {
      block: {
        schema: envelopeRef.name,
        version: envelopeRef.version,
        data: parsedJson.data,
      },
      rawJson: JSON.stringify(parsedJson.data, null, 2),
    };
  } catch {
    return null;
  }
}

export function extractFencedSchemaBlocks(markdown: string | null | undefined): SchemaBlock[] {
  if (!markdown || !markdown.includes("```") && !markdown.includes("~~~")) {
    return EMPTY_SCHEMA_BLOCKS as SchemaBlock[];
  }
  const found: SchemaBlock[] = [];
  FENCED_JSON_BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FENCED_JSON_BLOCK_RE.exec(markdown)) !== null) {
    const meta = match[2] ?? null;
    const rawBody = match[3] ?? "";
    const metaRef = parseSchemaFenceMeta(meta);
    const parsed = parseJsonSchemaBlock(rawBody, metaRef?.ref ?? null);
    if (parsed) {
      found.push(parsed.block);
    }
  }
  return found;
}

export function getUnfencedSchemaBlocks(
  markdown: string | null | undefined,
  blocks: readonly SchemaBlock[] | null | undefined,
): readonly SchemaBlock[] {
  if (!blocks || blocks.length === 0) return EMPTY_SCHEMA_BLOCKS;
  if (!markdown || (!markdown.includes("```") && !markdown.includes("~~~"))) {
    return blocks;
  }
  const fenced = extractFencedSchemaBlocks(markdown);
  if (fenced.length === 0) return blocks;
  const fencedKeys = new Set(fenced.map(canonicalSchemaBlockKey));
  const remaining = blocks.filter((block) => !fencedKeys.has(canonicalSchemaBlockKey(block)));
  return remaining.length > 0 ? remaining : EMPTY_SCHEMA_BLOCKS;
}

export function hasMatchingSchemaBlock(
  schemaRef: string | null | undefined,
  sources: {
    schemaBlocks?: readonly SchemaBlock[] | null;
    markdownBodies?: ReadonlyArray<string | null | undefined>;
    commentSchemaBlocks?: ReadonlyArray<readonly SchemaBlock[] | null | undefined>;
  },
): boolean {
  if (!schemaRef) return false;
  let target: ParsedSchemaRef;
  try {
    target = parseSchemaRef(schemaRef.trim().toLowerCase());
  } catch {
    return false;
  }

  const matches = (block: SchemaBlock) =>
    block.schema.toLowerCase() === target.name && block.version === target.version;

  if (sources.schemaBlocks?.some(matches)) return true;
  if (sources.commentSchemaBlocks?.some((list) => list?.some(matches))) return true;
  if (sources.markdownBodies) {
    for (const body of sources.markdownBodies) {
      if (!body) continue;
      if (extractFencedSchemaBlocks(body).some(matches)) return true;
    }
  }
  return false;
}

export function safeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function formatDurationValue(data: Record<string, unknown>): string | null {
  const rawDuration = data.duration;
  if (typeof rawDuration === "string" && rawDuration.trim()) return rawDuration.trim();
  const durationMs = asFiniteNumber(data.durationMs) ?? asFiniteNumber(rawDuration);
  if (durationMs === null || durationMs < 0) return null;
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const seconds = durationMs / 1000;
  return seconds < 60 ? `${seconds.toFixed(seconds < 10 ? 2 : 1)}s` : `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}

function severityPresentation(rawSeverity: string | null) {
  const normalized = rawSeverity?.toLowerCase() ?? "info";
  switch (normalized) {
    case "critical":
      return {
        label: "critical",
        badgeClass: "border-destructive/40 bg-destructive/15 text-destructive",
        Icon: ShieldAlert,
      };
    case "high":
      return {
        label: "high",
        badgeClass: "border-orange-500/40 bg-orange-500/15 text-orange-700 dark:text-orange-300",
        Icon: AlertTriangle,
      };
    case "medium":
      return {
        label: "medium",
        badgeClass: "border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300",
        Icon: AlertTriangle,
      };
    case "low":
      return {
        label: "low",
        badgeClass: "border-sky-500/40 bg-sky-500/15 text-sky-700 dark:text-sky-300",
        Icon: Info,
      };
    default:
      return {
        label: normalized || "info",
        badgeClass: "border-border bg-muted text-muted-foreground",
        Icon: Info,
      };
  }
}

function FindingCardBody({ data }: { data: Record<string, unknown> }) {
  const severity = severityPresentation(asNonEmptyString(data.severity));
  const SeverityIcon = severity.Icon;
  const title = asNonEmptyString(data.title) ?? asNonEmptyString(data.summary) ?? "Untitled finding";
  const summary = asNonEmptyString(data.title) ? asNonEmptyString(data.summary) : null;
  const details = asNonEmptyString(data.details);
  const recommendation = asNonEmptyString(data.recommendation) ?? asNonEmptyString(data.remediation);
  const filePath = asNonEmptyString(data.path) ?? asNonEmptyString(data.file);
  const line = asFiniteNumber(data.line);
  const column = asFiniteNumber(data.column);
  const category = asNonEmptyString(data.category);
  const cve = asNonEmptyString(data.cve);
  const location = filePath
    ? `${filePath}${line !== null ? `:${line}${column !== null ? `:${column}` : ""}` : ""}`
    : null;

  return (
    <div className="space-y-2 p-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge
          variant="outline"
          className={cn("gap-1 font-mono text-xs uppercase", severity.badgeClass)}
        >
          <SeverityIcon className="h-3 w-3 shrink-0" aria-hidden="true" />
          {severity.label}
        </Badge>
        {category ? (
          <Badge variant="outline" className="font-mono text-xs text-muted-foreground">
            {category}
          </Badge>
        ) : null}
        {cve ? (
          <Badge variant="outline" className="font-mono text-xs text-foreground">
            {cve}
          </Badge>
        ) : null}
        {location ? (
          <span
            className="inline-flex min-w-0 items-center gap-1 rounded-sm border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-xs text-muted-foreground"
            title={location}
          >
            <FileCode2 className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span className="truncate">{location}</span>
          </span>
        ) : null}
      </div>

      <div className="text-sm font-medium text-foreground">{title}</div>

      {summary ? <p className="text-sm text-muted-foreground">{summary}</p> : null}
      {details ? <p className="text-xs text-muted-foreground">{details}</p> : null}

      {recommendation ? (
        <div className="rounded-sm border-l-2 border-border bg-muted/40 px-2.5 py-1.5 text-xs">
          <span className="font-medium text-foreground">Recommendation: </span>
          <span className="text-muted-foreground">{recommendation}</span>
        </div>
      ) : null}
    </div>
  );
}

function TestReportCardBody({ data }: { data: Record<string, unknown> }) {
  const failedCount = asFiniteNumber(data.failed);
  const skippedCount = asFiniteNumber(data.skipped);
  const totalCount = asFiniteNumber(data.total);
  const explicitPassedCount =
    typeof data.passed === "number" && Number.isFinite(data.passed)
      ? data.passed
      : asFiniteNumber(data.passedCount);

  const isPassed =
    typeof data.passed === "boolean"
      ? data.passed
      : typeof data.status === "string"
        ? data.status.toLowerCase() === "passed" || data.status.toLowerCase() === "pass"
        : (failedCount ?? 0) === 0;

  const passedCount =
    explicitPassedCount !== null
      ? explicitPassedCount
      : totalCount !== null
        ? Math.max(0, totalCount - (failedCount ?? 0) - (skippedCount ?? 0))
        : null;

  const computedTotal =
    totalCount !== null
      ? totalCount
      : passedCount !== null || failedCount !== null || skippedCount !== null
        ? (passedCount ?? 0) + (failedCount ?? 0) + (skippedCount ?? 0)
        : null;

  const duration = formatDurationValue(data);
  const command = asNonEmptyString(data.command);
  const summary = asNonEmptyString(data.summary);
  const rawFailures = Array.isArray(data.failures) ? data.failures : [];
  const failures = rawFailures
    .map((entry) => {
      if (typeof entry === "string" && entry.trim()) {
        return { name: entry.trim(), message: null as string | null };
      }
      if (isPlainRecord(entry)) {
        const name = asNonEmptyString(entry.name) ?? asNonEmptyString(entry.test);
        if (!name) return null;
        return { name, message: asNonEmptyString(entry.message) ?? asNonEmptyString(entry.error) };
      }
      return null;
    })
    .filter((item): item is { name: string; message: string | null } => Boolean(item));

  return (
    <div className="space-y-2.5 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge
            variant="outline"
            className={cn(
              "gap-1 font-mono text-xs",
              isPassed
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                : "border-destructive/40 bg-destructive/15 text-destructive",
            )}
          >
            {isPassed ? (
              <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
            ) : (
              <XCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
            )}
            {isPassed ? "Passed" : "Failed"}
          </Badge>
          {command ? (
            <span className="truncate rounded-sm border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
              {command}
            </span>
          ) : null}
        </div>
        {duration ? (
          <span className="inline-flex items-center gap-1 font-mono text-xs text-muted-foreground">
            <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
            {duration}
          </span>
        ) : null}
      </div>

      {passedCount !== null || failedCount !== null || skippedCount !== null || computedTotal !== null ? (
        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
          <div className="rounded-sm border border-border bg-muted/30 px-2.5 py-1.5">
            <div className="text-xs text-muted-foreground">Passed</div>
            <div className="font-mono text-sm font-semibold text-emerald-700 dark:text-emerald-300">
              {passedCount ?? 0}
            </div>
          </div>
          <div className="rounded-sm border border-border bg-muted/30 px-2.5 py-1.5">
            <div className="text-xs text-muted-foreground">Failed</div>
            <div
              className={cn(
                "font-mono text-sm font-semibold",
                (failedCount ?? 0) > 0 ? "text-destructive" : "text-foreground",
              )}
            >
              {failedCount ?? 0}
            </div>
          </div>
          <div className="rounded-sm border border-border bg-muted/30 px-2.5 py-1.5">
            <div className="text-xs text-muted-foreground">Skipped</div>
            <div className="font-mono text-sm font-semibold text-muted-foreground">
              {skippedCount ?? 0}
            </div>
          </div>
          <div className="rounded-sm border border-border bg-muted/30 px-2.5 py-1.5">
            <div className="text-xs text-muted-foreground">Total</div>
            <div className="font-mono text-sm font-semibold text-foreground">
              {computedTotal ?? 0}
            </div>
          </div>
        </div>
      ) : null}

      {summary ? <p className="text-xs text-muted-foreground">{summary}</p> : null}

      {failures.length > 0 ? (
        <div className="space-y-1.5 rounded-sm border border-destructive/30 bg-destructive/5 p-2">
          <div className="text-xs font-medium text-destructive">
            Failing tests ({failures.length})
          </div>
          <ul className="space-y-1">
            {failures.map((failure, idx) => (
              <li key={`${failure.name}:${idx}`} className="text-xs">
                <div className="font-mono font-medium text-foreground">{failure.name}</div>
                {failure.message ? (
                  <div className="font-mono text-muted-foreground">{failure.message}</div>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

function GitCommitCardBody({ data }: { data: Record<string, unknown> }) {
  const sha = asNonEmptyString(data.sha) ?? "unknown";
  const shortSha = sha.length > 8 ? sha.slice(0, 7) : sha;
  const branch = asNonEmptyString(data.branch);
  const repo = asNonEmptyString(data.repo);
  const rawMessage = asNonEmptyString(data.message) ?? asNonEmptyString(data.subject);
  const [subject, ...restLines] = rawMessage ? rawMessage.split(/\r?\n/) : [];
  const bodyText = restLines.join("\n").trim();
  const filesChanged = asFiniteNumber(data.filesChanged) ?? asFiniteNumber(data.files);
  const insertions = asFiniteNumber(data.insertions) ?? asFiniteNumber(data.additions);
  const deletions = asFiniteNumber(data.deletions);

  return (
    <div className="space-y-2 p-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <span
          className="inline-flex items-center gap-1 rounded-sm border border-border bg-muted/50 px-1.5 py-0.5 font-mono text-xs font-medium text-foreground"
          title={sha}
        >
          <GitCommitHorizontal className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          {shortSha}
        </span>
        {branch ? (
          <Badge variant="outline" className="gap-1 font-mono text-xs font-normal">
            <GitBranch className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
            {branch}
          </Badge>
        ) : null}
        {repo ? (
          <span className="font-mono text-xs text-muted-foreground">{repo}</span>
        ) : null}
      </div>

      {subject ? <div className="text-sm font-medium text-foreground">{subject}</div> : null}
      {bodyText ? (
        <pre className="whitespace-pre-wrap font-mono text-xs text-muted-foreground">{bodyText}</pre>
      ) : null}

      {filesChanged !== null || insertions !== null || deletions !== null ? (
        <div className="flex flex-wrap items-center gap-2 font-mono text-xs text-muted-foreground">
          {filesChanged !== null ? (
            <span>
              {filesChanged} {filesChanged === 1 ? "file" : "files"} changed
            </span>
          ) : null}
          {insertions !== null ? (
            <span className="text-emerald-700 dark:text-emerald-300">+{insertions}</span>
          ) : null}
          {deletions !== null ? (
            <span className="text-destructive">-{deletions}</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function pullRequestStateStyle(state: string) {
  switch (state) {
    case "merged":
      return {
        badgeClass: "border-violet-500/40 bg-violet-500/15 text-violet-700 dark:text-violet-300",
        Icon: GitMerge,
      };
    case "open":
      return {
        badgeClass: "border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
        Icon: GitPullRequest,
      };
    case "closed":
      return {
        badgeClass: "border-destructive/40 bg-destructive/15 text-destructive",
        Icon: GitPullRequest,
      };
    default:
      return {
        badgeClass: "border-border bg-muted text-muted-foreground",
        Icon: GitPullRequest,
      };
  }
}

function PullRequestCardBody({ data }: { data: Record<string, unknown> }) {
  const number = asFiniteNumber(data.number);
  const state = (asNonEmptyString(data.state) ?? "open").toLowerCase();
  const { badgeClass, Icon: StateIcon } = pullRequestStateStyle(state);
  const title = asNonEmptyString(data.title);
  const repo = asNonEmptyString(data.repo);
  const head = asNonEmptyString(data.head) ?? asNonEmptyString(data.branch);
  const base = asNonEmptyString(data.base) ?? asNonEmptyString(data.baseBranch);
  const safeUrl = safeHttpsUrl(data.url);
  const rawUrl = asNonEmptyString(data.url);

  return (
    <div className="space-y-2 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline" className={cn("gap-1 font-mono text-xs capitalize", badgeClass)}>
            <StateIcon className="h-3 w-3 shrink-0" aria-hidden="true" />
            {number !== null ? `#${number} · ${state}` : state}
          </Badge>
          {repo ? <span className="font-mono text-xs text-muted-foreground">{repo}</span> : null}
          {head ? (
            <span className="inline-flex items-center gap-1 rounded-sm border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
              <GitBranch className="h-3 w-3 shrink-0" aria-hidden="true" />
              {base ? `${head} -> ${base}` : head}
            </span>
          ) : null}
        </div>
        {safeUrl ? (
          <a
            href={safeUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 font-mono text-xs text-primary hover:underline"
          >
            Open PR
            <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
          </a>
        ) : null}
      </div>

      {title ? <div className="text-sm font-medium text-foreground">{title}</div> : null}

      {safeUrl ? (
        <a
          href={safeUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="block truncate font-mono text-xs text-muted-foreground hover:text-foreground hover:underline"
        >
          {safeUrl}
        </a>
      ) : rawUrl ? (
        <span className="block truncate font-mono text-xs text-muted-foreground">{rawUrl}</span>
      ) : null}
    </div>
  );
}

function CustomValueView({ value, depth = 0 }: { value: unknown; depth?: number }) {
  if (value === null || value === undefined) {
    return <span className="font-mono text-xs text-muted-foreground">null</span>;
  }
  if (typeof value === "boolean") {
    return (
      <Badge variant="outline" className="font-mono text-xs font-normal">
        {value ? "true" : "false"}
      </Badge>
    );
  }
  if (typeof value === "number") {
    return <span className="font-mono text-xs text-foreground">{String(value)}</span>;
  }
  if (typeof value === "string") {
    const safeUrl = safeHttpsUrl(value);
    if (safeUrl) {
      return (
        <a
          href={safeUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex max-w-full items-center gap-1 truncate font-mono text-xs text-primary hover:underline"
        >
          <span className="truncate">{safeUrl}</span>
          <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
        </a>
      );
    }
    const looksMachine =
      value.length <= 64 &&
      (/^[0-9a-f]{7,64}$/i.test(value) ||
        /^\d{4}-\d{2}-\d{2}T/.test(value) ||
        /^[a-z0-9_./:@-]+$/i.test(value));
    return (
      <span className={cn("break-words text-xs text-foreground", looksMachine && "font-mono")}>
        {value}
      </span>
    );
  }

  if (depth >= 3) {
    return (
      <code className="block overflow-x-auto rounded-sm bg-muted/40 px-1.5 py-1 font-mono text-xs text-muted-foreground">
        {JSON.stringify(value)}
      </code>
    );
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return <span className="font-mono text-xs text-muted-foreground">[]</span>;
    }
    const allPrimitives = value.every(
      (item) =>
        item === null ||
        typeof item === "string" ||
        typeof item === "number" ||
        typeof item === "boolean",
    );
    if (allPrimitives) {
      return (
        <div className="flex flex-wrap gap-1">
          {value.map((item, idx) => (
            <span
              key={idx}
              className="rounded-sm border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-xs text-foreground"
            >
              {String(item)}
            </span>
          ))}
        </div>
      );
    }
    return (
      <div className="space-y-1.5">
        {value.map((item, idx) => (
          <div key={idx} className="rounded-sm border border-border bg-muted/20 p-2">
            <CustomValueView value={item} depth={depth + 1} />
          </div>
        ))}
      </div>
    );
  }

  if (isPlainRecord(value)) {
    const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
    if (entries.length === 0) {
      return <span className="font-mono text-xs text-muted-foreground">{"{}"}</span>;
    }
    return (
      <dl className={cn("divide-y divide-border/60", depth > 0 && "rounded-sm border border-border/60 bg-muted/20 px-2.5 py-1")}>
        {entries.map(([key, entryValue]) => (
          <div
            key={key}
            className="grid grid-cols-1 gap-1 py-1.5 sm:grid-cols-3 sm:items-start sm:gap-3"
          >
            <dt className="truncate font-mono text-xs text-muted-foreground" title={key}>
              {key}
            </dt>
            <dd className="min-w-0 sm:col-span-2">
              <CustomValueView value={entryValue} depth={depth + 1} />
            </dd>
          </div>
        ))}
      </dl>
    );
  }

  return <span className="font-mono text-xs text-muted-foreground">{String(value)}</span>;
}

function renderSchemaBody(block: SchemaBlock) {
  const ref = `${block.schema.toLowerCase()}@${block.version}`;
  switch (ref) {
    case "finding@1":
      return <FindingCardBody data={block.data} />;
    case "test-report@1":
      return <TestReportCardBody data={block.data} />;
    case "git-commit@1":
      return <GitCommitCardBody data={block.data} />;
    case "pull-request@1":
      return <PullRequestCardBody data={block.data} />;
    default:
      return (
        <div className="px-3 py-2">
          <CustomValueView value={block.data} />
        </div>
      );
  }
}

export interface SchemaBlockCardProps {
  block: SchemaBlock;
  rawJson?: string;
  defaultView?: "structured" | "json";
  className?: string;
}

export const SchemaBlockCard = memo(function SchemaBlockCard({
  block,
  rawJson,
  defaultView = "structured",
  className,
}: SchemaBlockCardProps) {
  const [viewMode, setViewMode] = useState<"structured" | "json">(defaultView);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => () => clearTimeout(copyTimerRef.current), []);

  const schemaRefLabel = `${block.schema}@${block.version}`;
  const formattedJson = useMemo(
    () => rawJson ?? JSON.stringify(block.data, null, 2),
    [block.data, rawJson],
  );

  const handleCopyJson = useCallback(async () => {
    try {
      await copyTextToClipboard(formattedJson);
      setCopied(true);
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      // Ignore clipboard failures in restricted contexts.
    }
  }, [formattedJson]);

  return (
    <div
      data-testid="schema-block-card"
      data-schema-ref={schemaRefLabel}
      className={cn(
        "not-prose my-2 overflow-hidden rounded-md border border-border bg-card text-card-foreground",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <Braces className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate font-mono text-xs font-medium text-foreground">
            {schemaRefLabel}
          </span>
        </div>

        <div className="flex items-center gap-1">
          <div
            role="group"
            aria-label={`View mode for ${schemaRefLabel}`}
            className="inline-flex items-center rounded-sm border border-border bg-background p-0.5"
          >
            <button
              type="button"
              aria-pressed={viewMode === "structured"}
              onClick={() => setViewMode("structured")}
              className={cn(
                "rounded-sm px-2 py-0.5 text-xs font-medium transition-colors",
                viewMode === "structured"
                  ? "bg-accent text-accent-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              Structured
            </button>
            <button
              type="button"
              aria-pressed={viewMode === "json"}
              onClick={() => setViewMode("json")}
              className={cn(
                "rounded-sm px-2 py-0.5 font-mono text-xs transition-colors",
                viewMode === "json"
                  ? "bg-accent text-accent-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              JSON
            </button>
          </div>
          {viewMode === "json" ? (
            <button
              type="button"
              onClick={() => void handleCopyJson()}
              aria-label={`Copy ${schemaRefLabel} JSON`}
              title={copied ? "Copied" : "Copy JSON"}
              className="inline-flex items-center gap-1 rounded-sm border border-border bg-background px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
            >
              {copied ? (
                <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
              ) : (
                <Copy className="h-3 w-3 shrink-0" aria-hidden="true" />
              )}
            </button>
          ) : null}
        </div>
      </div>

      {viewMode === "json" ? (
        <pre className="max-h-80 overflow-auto bg-muted/20 p-3 font-mono text-xs text-foreground">
          <code>{formattedJson}</code>
        </pre>
      ) : (
        renderSchemaBody(block)
      )}
    </div>
  );
});

export const StandaloneSchemaBlockList = memo(function StandaloneSchemaBlockList({
  markdown,
  schemaBlocks,
  className,
}: {
  markdown?: string | null;
  schemaBlocks?: readonly SchemaBlock[] | null;
  className?: string;
}) {
  const unfenced = useMemo(
    () => getUnfencedSchemaBlocks(markdown, schemaBlocks),
    [markdown, schemaBlocks],
  );
  if (unfenced.length === 0) return null;

  return (
    <div className={cn("space-y-2", className)} data-testid="standalone-schema-blocks">
      {unfenced.map((block, idx) => (
        <SchemaBlockCard key={`${block.schema}@${block.version}:${idx}`} block={block} />
      ))}
    </div>
  );
});
