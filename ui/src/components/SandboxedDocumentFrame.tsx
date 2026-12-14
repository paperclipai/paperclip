import { forwardRef, useImperativeHandle, useLayoutEffect, useMemo, useRef, type IframeHTMLAttributes } from "react";
import {
  SANDBOXED_FRAME_DOCUMENT,
  SANDBOXED_FRAME_READY,
  SANDBOXED_FRAME_WRITTEN,
  sandboxedFrameUrl,
} from "@paperclipai/shared";
import { readCspNonce } from "@/lib/content-security-policy";

type FrameAttributes = Omit<IframeHTMLAttributes<HTMLIFrameElement>, "src" | "srcDoc" | "sandbox">;

export interface SandboxedDocumentFrameProps extends FrameAttributes {
  /** The complete document, including its own meta policy. */
  html: string;
  /** The document's Content-Security-Policy, sent as the frame host's header. */
  policy: string;
  /** Called once the document has been written and finished loading. */
  onDocumentWritten?: () => void;
  /**
   * Whether the document may run scripts. The frame host always runs its own
   * bootstrap; a document without scripts is held to that by its policy.
   */
  scripts?: boolean;
}

/** True when frames load the server's frame host rather than `srcdoc`. */
export function usesSandboxedFrameHost(): boolean {
  return Boolean(readCspNonce());
}

/** Messages that belong to the frame host, not to the document it renders. */
export function isSandboxedFrameMessage(data: unknown): boolean {
  const type = (data as { type?: unknown } | null)?.type;
  return type === SANDBOXED_FRAME_READY || type === SANDBOXED_FRAME_WRITTEN;
}

/**
 * Renders untrusted HTML in an opaque-origin frame (`sandbox="allow-scripts"`,
 * never `allow-same-origin`).
 *
 * When the board itself runs under a Content-Security-Policy, an `srcdoc`
 * frame would inherit it and lose its inline scripts and styles, so the frame
 * loads the server's frame host with the document's own policy and receives
 * the document by message. Without a board policy (Storybook, tests, or a
 * server with the policy turned off) `srcdoc` is equivalent and needs no
 * server.
 */
export const SandboxedDocumentFrame = forwardRef<HTMLIFrameElement, SandboxedDocumentFrameProps>(
  function SandboxedDocumentFrame({ html, policy, onDocumentWritten, scripts = true, ...props }, forwardedRef) {
    const iframeRef = useRef<HTMLIFrameElement>(null);
    useImperativeHandle(forwardedRef, () => iframeRef.current as HTMLIFrameElement);
    const useFrameHost = useMemo(usesSandboxedFrameHost, []);
    const src = useMemo(() => (useFrameHost ? sandboxedFrameUrl(policy) : undefined), [useFrameHost, policy]);
    // A new document needs a fresh host: the host accepts exactly one.
    const version = useRef({ html, policy, value: 0 });
    if (version.current.html !== html || version.current.policy !== policy) {
      version.current = { html, policy, value: version.current.value + 1 };
    }
    const frameKey = version.current.value;
    const latest = useRef({ html, onDocumentWritten });
    latest.current = { html, onDocumentWritten };

    useLayoutEffect(() => {
      if (!useFrameHost) return;
      const iframe = iframeRef.current;
      if (!iframe) return;
      let sent = false;
      const onMessage = (event: MessageEvent) => {
        if (event.source !== iframe.contentWindow) return;
        const type = (event.data as { type?: unknown } | null)?.type;
        if (type === SANDBOXED_FRAME_READY && !sent) {
          sent = true;
          // The host's origin is opaque, so the target is "*"; the message
          // only ever goes to this iframe's own window.
          iframe.contentWindow?.postMessage({ type: SANDBOXED_FRAME_DOCUMENT, html: latest.current.html }, "*");
        } else if (type === SANDBOXED_FRAME_WRITTEN && sent) {
          latest.current.onDocumentWritten?.();
        }
      };
      window.addEventListener("message", onMessage);
      return () => window.removeEventListener("message", onMessage);
    }, [useFrameHost, frameKey]);

    if (!useFrameHost) {
      return <iframe ref={iframeRef} {...props} srcDoc={html} sandbox={scripts ? "allow-scripts" : ""} />;
    }
    return <iframe key={frameKey} ref={iframeRef} {...props} src={src} sandbox="allow-scripts" />;
  },
);
