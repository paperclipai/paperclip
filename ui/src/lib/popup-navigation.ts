export interface NavigatePopupWindowOptions {
  preserveOpener?: boolean;
}

export function navigatePopupWindow(
  popup: Window | null | undefined,
  target: string,
  options?: NavigatePopupWindowOptions,
): Window | null {
  if (!popup || popup.closed) return null;
  try {
    popup.location.assign(target);
    return popup;
  } catch {
  }
  try {
    popup.location.href = target;
    return popup;
  } catch {
  }
  try {
    (popup as unknown as { location: string }).location = target;
    return popup;
  } catch {
    try {
      if (typeof window !== "undefined" && typeof window.open === "function") {
        let targetName = "";
        try {
          targetName = popup.name ?? "";
        } catch {
        }
        const opened = window.open(target, targetName);
        if (!opened) return null;
        if (!options?.preserveOpener) {
          try {
            opened.opener = null;
          } catch {
          }
        }
        if (opened !== popup) {
          try {
            popup.close();
          } catch {
          }
        }
        return opened;
      }
      return null;
    } catch {
      return null;
    }
  }
}

export function focusPopupWindow(popup: Window): void {
  try {
    popup.focus();
  } catch {
  }
}
