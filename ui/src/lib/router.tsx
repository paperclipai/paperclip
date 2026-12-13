import * as React from "react";
import * as RouterDom from "react-router-dom";
import type { NavigateOptions, To } from "react-router-dom";
import type { Issue } from "@paperclipai/shared";
import { useCompany } from "@/context/CompanyContext";
import { IssueLinkQuicklook } from "@/components/IssueLinkQuicklook";
import {
  applyCompanyPrefix,
  caseHref,
  extractCompanyPrefixFromPath,
  normalizeCompanyPrefix,
} from "@/lib/company-routes";
import { parseIssuePathIdFromPath } from "@/lib/issue-reference";
import { pathnameMatchesNavTarget, useRouteTransition } from "./route-transition";

function resolveTo(to: To, companyPrefix: string | null): To {
  if (typeof to === "string") {
    return applyCompanyPrefix(to, companyPrefix);
  }

  if (to.pathname && to.pathname.startsWith("/")) {
    const pathname = applyCompanyPrefix(to.pathname, companyPrefix);
    if (pathname !== to.pathname) {
      return { ...to, pathname };
    }
  }

  return to;
}

export function useActiveCompanyPrefix(): string | null {
  const { selectedCompany } = useCompany();
  const params = RouterDom.useParams<{ companyPrefix?: string }>();
  const location = RouterDom.useLocation();

  if (params.companyPrefix) {
    return normalizeCompanyPrefix(params.companyPrefix);
  }

  const pathPrefix = extractCompanyPrefixFromPath(location.pathname);
  if (pathPrefix) return pathPrefix;

  return selectedCompany ? normalizeCompanyPrefix(selectedCompany.issuePrefix) : null;
}

/**
 * Returns a builder for company-prefixed Cases hrefs bound to the active company
 * (e.g. `/PAP/cases/PAP-C5`). Use for all case-to-case links so they emit
 * prefixed paths directly instead of leaning on the PAP-13002 redirect.
 */
export function useCaseHref(): (...segments: string[]) => string {
  const companyPrefix = useActiveCompanyPrefix();
  return React.useCallback(
    (...segments: string[]) => caseHref(companyPrefix, ...segments),
    [companyPrefix],
  );
}

export * from "react-router-dom";
export { BrowserRouter, useRouteTransition } from "./route-transition";

type CompanyLinkProps = React.ComponentProps<typeof RouterDom.Link> & {
  disableIssueQuicklook?: boolean;
  issuePrefetch?: Issue | null;
  issueQuicklookSide?: React.ComponentProps<typeof IssueLinkQuicklook>["issueQuicklookSide"];
  issueQuicklookAlign?: React.ComponentProps<typeof IssueLinkQuicklook>["issueQuicklookAlign"];
};

export const Link = React.forwardRef<HTMLAnchorElement, CompanyLinkProps>(
  function CompanyLink({
    to,
    disableIssueQuicklook = false,
    issuePrefetch = null,
    issueQuicklookSide,
    issueQuicklookAlign,
    ...props
  }, ref) {
    const companyPrefix = useActiveCompanyPrefix();
    const resolvedTo = resolveTo(to, companyPrefix);
    const issuePathId = parseIssuePathIdFromPath(typeof resolvedTo === "string" ? resolvedTo : resolvedTo.pathname);

    if (issuePathId) {
      return (
        <IssueLinkQuicklook
          ref={ref}
          to={resolvedTo}
          issuePathId={issuePathId}
          disableIssueQuicklook={disableIssueQuicklook}
          issuePrefetch={issuePrefetch}
          issueQuicklookSide={issueQuicklookSide}
          issueQuicklookAlign={issueQuicklookAlign}
          {...props}
        />
      );
    }

    return <RouterDom.Link ref={ref} to={resolvedTo} {...props} />;
  },
);

type NavLinkProps = React.ComponentProps<typeof RouterDom.NavLink>;
type NavLinkRenderProps = Parameters<Extract<NavLinkProps["className"], (...args: never[]) => unknown>>[0];

export const NavLink = React.forwardRef<HTMLAnchorElement, NavLinkProps>(
  function CompanyNavLink({ to, className, style, children, end, caseSensitive, ...props }, ref) {
    const companyPrefix = useActiveCompanyPrefix();
    const resolvedTo = resolveTo(to, companyPrefix);
    const targetPathname = RouterDom.useResolvedPath(resolvedTo).pathname;
    const { pendingLocation } = useRouteTransition();
    const pendingActive = pendingLocation
      ? pathnameMatchesNavTarget(pendingLocation.pathname, targetPathname, { end, caseSensitive })
      : null;
    const withPending = (args: NavLinkRenderProps): NavLinkRenderProps =>
      pendingActive === null ? args : { ...args, isActive: pendingActive, isPending: args.isPending || pendingActive };
    return (
      <RouterDom.NavLink
        ref={ref}
        to={resolvedTo}
        end={end}
        caseSensitive={caseSensitive}
        className={typeof className === "function" ? (args) => className(withPending(args)) : className}
        style={typeof style === "function" ? (args) => style(withPending(args)) : style}
        {...props}
      >
        {typeof children === "function" ? (args) => children(withPending(args)) : children}
      </RouterDom.NavLink>
    );
  },
);

export function Navigate({ to, ...props }: React.ComponentProps<typeof RouterDom.Navigate>) {
  const companyPrefix = useActiveCompanyPrefix();
  return <RouterDom.Navigate to={resolveTo(to, companyPrefix)} {...props} />;
}

export function useNavigate(): ReturnType<typeof RouterDom.useNavigate> {
  const navigate = RouterDom.useNavigate();
  const companyPrefix = useActiveCompanyPrefix();

  return React.useCallback(
    ((to: To | number, options?: NavigateOptions) => {
      if (typeof to === "number") {
        navigate(to);
        return;
      }
      navigate(resolveTo(to, companyPrefix), options);
    }) as ReturnType<typeof RouterDom.useNavigate>,
    [navigate, companyPrefix],
  );
}
