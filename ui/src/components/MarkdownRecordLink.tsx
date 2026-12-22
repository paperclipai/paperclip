import { useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useInRouterContext } from "react-router-dom";
import { PreviewCard } from "@base-ui/react/preview-card";
import { Database, Lock } from "lucide-react";
import type { CompanyRecordDetail } from "@paperclipai/shared";
import { recordsApi } from "@/api/records";
import { useOptionalCompany } from "@/context/CompanyContext";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { timeAgo } from "@/lib/timeAgo";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import {
  extractRecordPreviewProperties,
  extractRecordPreviewSnippet,
  extractRecordPreviewThumbnail,
  type ParsedRecordLink,
} from "@/lib/record-link";

export interface RecordLinkPreviewCardProps {
  record?: CompanyRecordDetail | null;
  loading?: boolean;
  unavailable?: boolean;
  databasePath?: string | null;
  href?: string;
}

export function RecordLinkPreviewCard({
  record,
  loading = false,
  unavailable = false,
  databasePath,
  href,
}: RecordLinkPreviewCardProps) {
  const displayDbPath = record?.databasePath ?? databasePath ?? "Records";
  const properties = useMemo(
    () => (record ? extractRecordPreviewProperties(record) : []),
    [record],
  );
  const statusChip = properties.find((chip) => chip.isStatus) ?? null;
  const secondaryChips = statusChip
    ? properties.filter((chip) => chip !== statusChip)
    : properties;
  const snippet = useMemo(
    () => (record ? extractRecordPreviewSnippet(record.body ?? record.document?.body) : null),
    [record],
  );
  const thumbnail = useMemo(
    () => (record ? extractRecordPreviewThumbnail(record) : null),
    [record],
  );
  const updated =
    record?.updatedAt && Number.isFinite(Date.parse(record.updatedAt))
      ? record.updatedAt
      : null;

  if (unavailable) {
    return (
      <div
        className={cn("flex min-w-0 flex-col gap-2", ANALYTICS_MASK_CLASS)}
        data-record-preview-state="unavailable"
      >
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Lock aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="font-medium text-foreground">Record unavailable</span>
        </div>
        <p className="m-0 text-xs leading-relaxed text-muted-foreground">
          This record does not exist or you do not have permission to view it.
        </p>
      </div>
    );
  }

  return (
    <div
      className={cn("flex min-w-0 flex-col gap-2.5", ANALYTICS_MASK_CLASS)}
      data-record-preview-state={record ? "loaded" : loading ? "loading" : "idle"}
    >
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <Database aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate font-mono">{displayDbPath}</span>
        {statusChip ? (
          <span
            className="ml-auto shrink-0 rounded-sm border border-border/70 bg-muted/50 px-1.5 py-0.5 text-(length:--text-micro) font-medium text-foreground"
            data-record-preview-status
          >
            {statusChip.value}
          </span>
        ) : null}
      </div>

      {record ? (
        <>
          <p className="m-0 text-sm font-medium leading-snug text-foreground">
            {record.title}
          </p>

          {secondaryChips.length > 0 || updated ? (
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              {secondaryChips.map((chip) => (
                <span
                  key={chip.key}
                  className="inline-flex items-center gap-1 rounded-sm border border-border/60 bg-muted/40 px-1.5 py-0.5 text-(length:--text-micro) text-muted-foreground"
                >
                  <span className="text-muted-foreground/80">{chip.label}:</span>
                  <span className="font-medium text-foreground/90">{chip.value}</span>
                </span>
              ))}
              {updated ? (
                <span className="text-(length:--text-micro) text-muted-foreground">
                  Updated{" "}
                  <time
                    className="font-mono"
                    dateTime={updated}
                    title={new Date(updated).toLocaleString()}
                  >
                    {timeAgo(updated)}
                  </time>
                </span>
              ) : null}
            </div>
          ) : null}

          {thumbnail ? (
            <div className="overflow-hidden rounded-sm border border-border/60 bg-muted/20">
              <img
                src={thumbnail.contentPath}
                alt={thumbnail.filename || record.title}
                className="max-h-32 w-full object-cover"
                data-record-preview-thumbnail="true"
              />
            </div>
          ) : null}

          {snippet ? (
            <p className="m-0 line-clamp-3 text-xs leading-relaxed text-muted-foreground">
              {snippet}
            </p>
          ) : null}
        </>
      ) : loading ? (
        <p className="m-0 text-xs text-muted-foreground" role="status">
          Loading record…
        </p>
      ) : href ? (
        <span className="break-all font-mono text-xs text-muted-foreground">{href}</span>
      ) : null}
    </div>
  );
}

function ConnectedMarkdownRecordLink({
  parsed,
  companyId,
  inRouter,
  hasCompanyContext,
  title,
  style,
  children,
}: {
  parsed: ParsedRecordLink;
  companyId: string;
  inRouter: boolean;
  hasCompanyContext: boolean;
  title?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const triggerRef = useRef<HTMLAnchorElement | null>(null);

  const anchor = useMemo(
    () => ({
      getBoundingClientRect: () =>
        triggerRef.current?.getClientRects()[0] ?? new DOMRect(),
      get contextElement() {
        return triggerRef.current ?? undefined;
      },
    }),
    [],
  );

  const query = useQuery<CompanyRecordDetail>({
    queryKey: queryKeys.records.detail(companyId, parsed.recordId),
    queryFn: () => recordsApi.getRecord(companyId, parsed.recordId),
    enabled: open && Boolean(companyId),
    staleTime: 60_000,
    retry: false, // query-error-ok: Fail closed on 403/404 without hammering the API on hover.
    refetchOnWindowFocus: false,
  });

  const unavailable = query.isError;
  const record = unavailable ? null : (query.data ?? null);
  const linkBody = (
    <>
      <Database
        aria-hidden="true"
        className="mr-1 inline h-3.5 w-3.5 align-(--va-0_125em)"
      />
      {children}
    </>
  );

  const linkElement =
    inRouter && hasCompanyContext ? (
      <Link
        to={parsed.href}
        disableIssueQuicklook
        data-record-link="true"
        data-record-id={parsed.recordId}
        aria-describedby={open ? id : undefined}
        title={open ? undefined : title}
        style={style}
        className="paperclip-markdown-record-ref"
      >
        {linkBody}
      </Link>
    ) : (
      <a
        href={parsed.href}
        data-record-link="true"
        data-record-id={parsed.recordId}
        aria-describedby={open ? id : undefined}
        title={open ? undefined : title}
        style={style}
        className="paperclip-markdown-record-ref"
      >
        {linkBody}
      </a>
    );

  return (
    <PreviewCard.Root open={open} onOpenChange={setOpen}>
      <PreviewCard.Trigger
        ref={triggerRef}
        delay={300}
        closeDelay={150}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        render={linkElement}
      />
      <PreviewCard.Portal>
        <PreviewCard.Positioner
          anchor={anchor}
          align="start"
          side="bottom"
          className="z-50"
        >
          <PreviewCard.Popup id={id} role="tooltip" className="link-preview-card">
            <RecordLinkPreviewCard
              record={record}
              loading={query.isPending && !unavailable}
              unavailable={unavailable}
              databasePath={parsed.databasePath}
              href={parsed.href}
            />
          </PreviewCard.Popup>
        </PreviewCard.Positioner>
      </PreviewCard.Portal>
    </PreviewCard.Root>
  );
}

export function MarkdownRecordLink({
  parsed,
  title,
  style,
  children,
}: {
  parsed: ParsedRecordLink;
  title?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  const company = useOptionalCompany();
  const inRouter = useInRouterContext();

  // Respect company scoping: if the link specifies a company prefix, resolve
  // that exact company when known rather than querying a different company.
  const targetCompanyId = useMemo(() => {
    if (!company) return null;
    if (parsed.companyPrefix && company.companies.length > 0) {
      const matched = company.companies.find(
        (candidate) => candidate.issuePrefix.toUpperCase() === parsed.companyPrefix,
      );
      return matched?.id ?? null;
    }
    return company.selectedCompanyId ?? null;
  }, [company, parsed.companyPrefix]);

  if (!targetCompanyId) {
    const linkBody = (
      <>
        <Database
          aria-hidden="true"
          className="mr-1 inline h-3.5 w-3.5 align-(--va-0_125em)"
        />
        {children}
      </>
    );
    return inRouter && company ? (
      <Link
        to={parsed.href}
        disableIssueQuicklook
        data-record-link="true"
        data-record-id={parsed.recordId}
        title={title}
        style={style}
        className="paperclip-markdown-record-ref"
      >
        {linkBody}
      </Link>
    ) : (
      <a
        href={parsed.href}
        data-record-link="true"
        data-record-id={parsed.recordId}
        title={title}
        style={style}
        className="paperclip-markdown-record-ref"
      >
        {linkBody}
      </a>
    );
  }

  return (
    <ConnectedMarkdownRecordLink
      key={`${targetCompanyId}:${parsed.recordId}`}
      parsed={parsed}
      companyId={targetCompanyId}
      inRouter={inRouter}
      hasCompanyContext={Boolean(company)}
      title={title}
      style={style}
    >
      {children}
    </ConnectedMarkdownRecordLink>
  );
}
