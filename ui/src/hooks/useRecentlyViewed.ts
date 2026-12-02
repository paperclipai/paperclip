import { useEffect } from "react";
import { useAccountIdentity } from "@/api/companies-query";
import { useCompany } from "@/context/CompanyContext";
import { useLocation, useParams } from "@/lib/router";
import { addRecentlyViewed, RECENTLY_VIEWED_LIMIT, type ViewedEntity } from "@/lib/recently-viewed";

export function useRecentlyViewedKey() {
  const { current, userId } = useAccountIdentity();
  const { selectedCompany } = useCompany();
  const { companyPrefix } = useParams();
  if (!current || !selectedCompany || selectedCompany.issuePrefix.toUpperCase() !== companyPrefix?.toUpperCase()) return null;
  return `paperclip.recently-viewed.v1:${encodeURIComponent(userId ?? "local-board")}:${selectedCompany.id}`;
}

const entityKinds = new Set<ViewedEntity["kind"]>(["Issue", "Project", "Agent", "Chat", "Session", "Routine", "File"]);

function isViewedEntity(value: unknown): value is ViewedEntity {
  if (!value || typeof value !== "object") return false;
  const entry = value as ViewedEntity;
  return entityKinds.has(entry.kind) && typeof entry.id === "string" && typeof entry.title === "string"
    && typeof entry.to === "string" && /^\/(?:issues|projects|agents|chats|sessions|routines|artifacts)(?:\/|\?)/.test(entry.to)
    && (entry.label === undefined || typeof entry.label === "string");
}

export function readRecentlyViewed(key: string | null): ViewedEntity[] {
  if (!key) return [];
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(value) ? value.filter(isViewedEntity).slice(0, RECENTLY_VIEWED_LIMIT) : [];
  } catch {
    return [];
  }
}

export function useRecordRecentlyViewed(entry: ViewedEntity | null, companyId?: string) {
  const key = useRecentlyViewedKey();
  const { selectedCompanyId } = useCompany();
  const { pathname } = useLocation();
  const { kind, id, title, to, label } = entry ?? {};
  useEffect(() => {
    if (!key || !kind || !id || !title || !to || (companyId && companyId !== selectedCompanyId)) return;
    try {
      localStorage.setItem(key, JSON.stringify(addRecentlyViewed(readRecentlyViewed(key), { kind, id, title, to, label })));
    } catch {
      // A browser that disables local storage can still open the entity.
    }
  }, [key, pathname, kind, id, title, to, label, companyId, selectedCompanyId]);
}
