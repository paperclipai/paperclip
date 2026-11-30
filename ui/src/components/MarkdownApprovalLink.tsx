import { QueryClientContext, useQuery } from "@tanstack/react-query";
import { useContext, type ReactNode } from "react";
import { Link } from "@/lib/router";
import type { Approval } from "@paperclipai/shared";
import { approvalsApi } from "../api/approvals";
import { useOptionalCompany } from "../context/CompanyContext";
import { queryKeys } from "../lib/queryKeys";
import { approvalSubject } from "./ApprovalPayload";
import { ApprovalCard } from "./ApprovalCard";
import { Button } from "./ui/button";

type ApprovalReferenceProps = {
  id: string;
  href: string;
  companyPrefix: string | null;
  children: ReactNode;
};

const SHORT_ID_LENGTH = 8;
const shortIdIndexes = new WeakMap<object, Map<string, Approval[]>>();

/** Build the short-ID index once per approvals list; every reference then does an O(1) lookup. */
function shortIdIndex(list: Approval[]): Map<string, Approval[]> {
  let index = shortIdIndexes.get(list);
  if (!index) {
    index = new Map();
    for (const approval of list) {
      const key = approval.id.slice(0, SHORT_ID_LENGTH).toLowerCase();
      const bucket = index.get(key);
      if (bucket) bucket.push(approval);
      else index.set(key, [approval]);
    }
    shortIdIndexes.set(list, index);
  }
  return index;
}

export function findApprovalsByShortId(list: Approval[] | undefined, id: string): Approval[] | undefined {
  return list ? shortIdIndex(list).get(id.toLowerCase()) ?? [] : undefined;
}

function useApprovalReference({ id, href, companyPrefix }: Omit<ApprovalReferenceProps, "children">) {
  const company = useOptionalCompany();
  const selectedId = company?.selectedCompanyId;
  const activePrefix = company?.companies.find((c) => c.id === selectedId)?.issuePrefix;
  const belongsToActiveRoute = !companyPrefix || companyPrefix.toUpperCase() === activePrefix?.toUpperCase();
  const short = /^[a-f0-9]{8}$/i.test(id);
  const list = useQuery({
    queryKey: queryKeys.approvals.list(selectedId ?? "__none__"),
    queryFn: () => approvalsApi.list(selectedId!),
    enabled: Boolean(short && selectedId && belongsToActiveRoute),
    staleTime: 60_000,
    retry: false,
  });
  const matches = short
    ? findApprovalsByShortId(list.data, id)?.filter((approval) => approval.companyId === selectedId)
    : undefined;
  const resolved = belongsToActiveRoute && matches?.length === 1 ? matches[0] : undefined;
  const detail = useQuery({
    queryKey: queryKeys.approvals.detail(id),
    queryFn: () => approvalsApi.get(id),
    enabled: Boolean(!short && selectedId),
    staleTime: 60_000,
    retry: false,
  });
  const data = short ? resolved : detail.data;
  const approval = data && data.companyId === selectedId ? data : undefined;
  const subject = approval ? approvalSubject(approval.payload) : null;
  let destination = short && resolved ? href.replace(/(\/approvals\/)[a-f0-9]{8}(?=[/?#]|$)/i, `$1${resolved.id}`) : href;
  if (!short && approval && activePrefix) {
    destination = destination.replace(/^\/(?:[^/]+\/)?approvals\//i, `/${activePrefix}/approvals/`);
  }
  const query = short ? list : detail;
  return {
    approval, subject, destination,
    unresolvedShort: short && !resolved,
    loading: Boolean(selectedId && (!short || belongsToActiveRoute) && query.isPending),
    error: query.error,
    retry: () => { void query.refetch(); },
  };
}

function ResolvedMarkdownApprovalLink(props: ApprovalReferenceProps) {
  const { id, href, children } = props;
  const { subject, destination, unresolvedShort } = useApprovalReference(props);
  const label = typeof children === "string" ? children.trim() : null;
  const identifierLabel = label?.replace(/^(?:board\s+)?approval(?:\s+request)?\s+/i, "").toLowerCase();
  const opaqueLabel = identifierLabel === id || identifierLabel === id.slice(0, 8) || label === href;
  if (unresolvedShort) return <>{children}</>;
  return (
    <Link to={destination} title={subject ?? undefined} data-mention-kind="approval">
      {opaqueLabel && subject ? subject : children}
    </Link>
  );
}

function ResolvedMarkdownApprovalEmbed(props: ApprovalReferenceProps) {
  const { approval, destination, subject, loading, error, retry } = useApprovalReference(props);
  if (approval) {
    return (
      <div className="not-prose my-3 text-foreground" data-approval-embed={approval.id} role="region" aria-label={`Approval: ${subject ?? "Board decision"}`}>
        <ApprovalCard approval={approval} requesterAgent={null} detailLink={destination} />
      </div>
    );
  }
  return (
    <div className="my-2 space-y-1">
      <p><MarkdownApprovalLink {...props} /></p>
      {loading ? <span role="status" className="text-xs text-muted-foreground">Loading approval...</span> : null}
      {error ? <div role="alert" className="flex items-center gap-2 text-xs text-muted-foreground">
        Approval could not be loaded.
        <Button variant="ghost" size="sm" onClick={retry}>Retry approval</Button>
      </div> : null}
    </div>
  );
}

export function MarkdownApprovalLink(props: ApprovalReferenceProps) {
  const client = useContext(QueryClientContext);
  const company = useOptionalCompany();
  if (!client || !company?.selectedCompanyId) return <a href={props.href}>{props.children}</a>;
  return <ResolvedMarkdownApprovalLink {...props} />;
}

export function MarkdownApprovalEmbed(props: ApprovalReferenceProps) {
  const client = useContext(QueryClientContext);
  const company = useOptionalCompany();
  if (!client || !company?.selectedCompanyId) return <p><a href={props.href}>{props.children}</a></p>;
  return <ResolvedMarkdownApprovalEmbed {...props} />;
}
