import { useCallback } from "react";
import { applyCompanyPrefix } from "@/lib/company-routes";
import { parseMentionChipHref } from "@/lib/mention-chips";
import { useActiveCompanyPrefix, useNavigate } from "@/lib/router";
import { safeNavigableUrl } from "@/lib/safe-url";

function mentionPath(href: string): string | null {
  const mention = parseMentionChipHref(href);
  if (!mention) return null;
  switch (mention.kind) {
    case "agent":
      return `/agents/${mention.agentId}`;
    case "project":
      return `/projects/${mention.projectId}`;
    case "issue":
      return `/issues/${mention.identifier}`;
    case "skill":
      return `/skills/${mention.skillId}`;
    case "routine":
      return `/routines/${mention.routineId}`;
    default:
      return "/company/settings/access";
  }
}

function appPath(href: string): string | null {
  return mentionPath(href) ?? (href.startsWith("/") && !href.startsWith("//") && !href.startsWith("/api/") ? href : null);
}

function externalUrl(href: string): string | null {
  return /^(?:mailto|tel):/i.test(href) ? href : safeNavigableUrl(href);
}

export function useDocumentLinks() {
  const navigate = useNavigate();
  const companyPrefix = useActiveCompanyPrefix();
  const openHref = useCallback((href: string) => {
    const path = appPath(href);
    if (path) {
      navigate(path);
      return;
    }
    const url = externalUrl(href);
    if (url) window.open(url, "_blank", "noopener,noreferrer");
  }, [navigate]);
  const resolveHref = useCallback((href: string) => {
    if (href.startsWith("#")) return href;
    const path = appPath(href);
    return path ? applyCompanyPrefix(path, companyPrefix) : externalUrl(href);
  }, [companyPrefix]);
  return { openHref, resolveHref };
}
