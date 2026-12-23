/**
 * Settles the window used for Paperclip Cloud connector enrollment once the
 * enrollment is active. A window that came back to this app (the usual
 * return) is closed. A window still on the provider's own page is left open,
 * so the provider can finish there, and the person closes it.
 *
 * The provider's page and this app are on different origins, so reading the
 * window's origin throws while it is on the provider. The window is watched
 * for a short while in case it is still on its way back to this app.
 *
 * Returns a function that stops watching.
 */
export function settleEnrollmentWindow(
  popup: Window | null | undefined,
  appOrigin: string,
  options: { intervalMs?: number; timeoutMs?: number } = {},
): () => void {
  if (!popup || popup.closed) return () => {};
  const intervalMs = options.intervalMs ?? 500;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const startedAt = Date.now();
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  };
  const check = () => {
    if (popup.closed) return stop();
    if (windowOrigin(popup) === appOrigin) {
      popup.close();
      return stop();
    }
    if (Date.now() - startedAt >= timeoutMs) stop();
  };
  check();
  if (!popup.closed && windowOrigin(popup) !== appOrigin && Date.now() - startedAt < timeoutMs) {
    timer = setInterval(check, intervalMs);
  }
  return stop;
}

/** The window's origin, or null while it shows another origin's page. */
function windowOrigin(popup: Window): string | null {
  try {
    return popup.location.origin;
  } catch {
    return null;
  }
}
