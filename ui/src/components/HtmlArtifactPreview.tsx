import { useMemo } from "react";
import { HTML_PREVIEW_CSP, htmlPreviewDocument } from "@/lib/html-preview";
import { SandboxedDocumentFrame } from "./SandboxedDocumentFrame";

export function HtmlArtifactPreview({ html, title }: { html: string; title: string }) {
  const document = useMemo(() => htmlPreviewDocument(html), [html]);
  return (
    // Never allow-same-origin: the opaque origin is the cookie/storage and
    // parent-DOM security boundary, including after frame navigation.
    <SandboxedDocumentFrame
      title={`${title} rendered HTML`}
      html={document}
      policy={HTML_PREVIEW_CSP}
      referrerPolicy="no-referrer"
      allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; fullscreen 'none'"
      className="block h-full min-h-0 w-full flex-1 border-0 bg-background"
    />
  );
}
