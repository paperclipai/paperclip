import { useEffect, useState } from "react";
import { ANNOUNCEMENT_ANIMATION_CSP, type Announcement } from "@paperclipai/shared";
import { usePrefersReducedMotion } from "./usePrefersReducedMotion";

export function useAnnouncementAnimation(announcement: Announcement, previewSrc?: string) {
  const reducedMotion = usePrefersReducedMotion();
  const src = previewSrc ?? `/api/announcements/${encodeURIComponent(announcement.id)}/animation`;
  const key = `${src}:${announcement.animation?.path ?? ""}`;
  const [loaded, setLoaded] = useState<{ key: string; document: string } | null>(null);
  const enabled = Boolean(announcement.animation) && !reducedMotion;

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    void (async () => {
      try {
        const html = await readAnimationHtml(src, controller.signal);
        if (html !== null && !controller.signal.aborted) {
          // The frame does not inherit the fetch response's CSP. Apply its
          // resource restrictions again; the frame also sends them as a header.
          setLoaded({ key, document: `<meta http-equiv="Content-Security-Policy" content="${ANNOUNCEMENT_ANIMATION_CSP}">${html}` });
        }
      } catch { /* The static image stays visible, with no error popup. */ }
      finally { clearTimeout(timeout); }
    })();
    return () => { controller.abort(); clearTimeout(timeout); };
  }, [enabled, key, src]);

  return enabled && loaded?.key === key ? loaded.document : null;
}

const DATA_HTML_PREFIX = "data:text/html;charset=utf-8,";

/**
 * The animation document, or null when it is unavailable. Design-guide
 * previews pass an inline `data:` document, read here without a request.
 */
async function readAnimationHtml(src: string, signal: AbortSignal): Promise<string | null> {
  if (src.startsWith(DATA_HTML_PREFIX)) return decodeURIComponent(src.slice(DATA_HTML_PREFIX.length));
  const response = await fetch(src, {
    credentials: "same-origin", cache: "no-store", redirect: "error",
    referrerPolicy: "no-referrer", signal,
  });
  if (!response.ok || response.headers.get("content-type")?.split(";")[0] !== "text/html") return null;
  return response.text();
}
