export function touchSuggestionDismissalKey(scope: {
  viewerId: string;
  companyId: string;
  issueId: string;
  generation: number | null;
  nativeLocalFallback?: boolean;
}) {
  return `paperclip:touch-reply-dismissal:${JSON.stringify([
    scope.viewerId, scope.companyId, scope.issueId, scope.generation, scope.nativeLocalFallback === true,
  ])}`;
}

export function isTouchSuggestionDismissed(key: string, sourceId: string) {
  try {
    return window.sessionStorage.getItem(key) === sourceId;
  } catch {
    return false;
  }
}

export function dismissTouchSuggestion(key: string, sourceId: string) {
  try {
    window.sessionStorage.setItem(key, sourceId);
  } catch {
    // The existing in-memory dismissal still applies when storage is unavailable.
  }
}
