import { documentLiveTypedStampSchema, type DocumentLiveTypedStamp } from "@paperclipai/shared/document-live";

export type StoredDocumentTabDraft = {
  body: string;
  baseRevisionId: string | null;
  baseBody?: string;
  ownerId?: string;
  typed?: DocumentLiveTypedStamp;
};

export function loadStoredTabDraft(draftKey: string | null): StoredDocumentTabDraft | null {
  if (draftKey === null) return null;
  try {
    const raw = window.localStorage.getItem(draftKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredDocumentTabDraft>;
    if (typeof parsed.body !== "string") return null;
    return {
      body: parsed.body,
      baseRevisionId: typeof parsed.baseRevisionId === "string" ? parsed.baseRevisionId : null,
      baseBody: typeof parsed.baseBody === "string" ? parsed.baseBody : undefined,
      ownerId: typeof parsed.ownerId === "string" ? parsed.ownerId : undefined,
      typed: documentLiveTypedStampSchema.safeParse(parsed.typed).data,
    };
  } catch {
    return null;
  }
}

export function saveStoredTabDraft(draftKey: string | null, draft: StoredDocumentTabDraft): void {
  if (draftKey === null) return;
  try {
    window.localStorage.setItem(draftKey, JSON.stringify(draft));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function clearStoredTabDraft(draftKey: string): void {
  try {
    window.localStorage.removeItem(draftKey);
  } catch {
    // Ignore storage errors.
  }
}

export function isStoredDraftOwnedBy(stored: StoredDocumentTabDraft | null, ownerId: string): boolean {
  return !stored || !stored.ownerId || stored.ownerId === ownerId;
}

export function clearStoredTabDraftIfMatches(
  draftKey: string | null,
  options: { ownerId: string; expectedBody?: string },
): void {
  const stored = loadStoredTabDraft(draftKey);
  if (!stored || draftKey === null) return;
  if (stored.ownerId && stored.ownerId !== options.ownerId) return;
  if (options.expectedBody !== undefined && stored.body !== options.expectedBody) return;
  clearStoredTabDraft(draftKey);
}

export function moveOlderDraft(draftKey: string | null, olderKey: string): void {
  const older = loadStoredTabDraft(olderKey);
  if (draftKey === null || !older) return;
  if (!loadStoredTabDraft(draftKey)) saveStoredTabDraft(draftKey, older);
  if (loadStoredTabDraft(draftKey)) clearStoredTabDraft(olderKey);
}
