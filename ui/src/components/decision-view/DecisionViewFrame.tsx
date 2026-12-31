import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  REQUEST_DECISION_VIEW_MAX_HEIGHT,
  REQUEST_DECISION_VIEW_MIN_HEIGHT,
} from "@paperclipai/shared";
import { cn } from "@/lib/utils";
import { openSafeUrl } from "@/lib/safe-url";
import { boardHasContentSecurityPolicy } from "@/lib/content-security-policy";
import { isSandboxedFrameMessage, SandboxedDocumentFrame } from "../SandboxedDocumentFrame";
import type { McpAppContainerDimensions, McpAppDisplayMode } from "../mcp-app/mcp-app-host";
import {
  createDecisionViewHost,
  decisionViewCsp,
  decisionViewDocument,
  MCP_APP_HOST_DISPLAY_MODES,
  type DecisionViewDraft,
  type DecisionViewHostContext,
} from "./decision-view-host";

const DEFAULT_INLINE_HEIGHT = 280;
const FIT_CONTAINER_MAX_HEIGHT = 2400;

const STYLE_VARIABLES: Array<[string, string[]]> = [
  ["--color-background-primary", ["--background"]],
  ["--color-background-secondary", ["--muted"]],
  ["--color-card", ["--card"]],
  ["--color-elevated", ["--popover", "--card"]],
  ["--color-surface-hover", ["--muted-highlight", "--muted"]],
  ["--color-selected", ["--selected", "--muted-highlight", "--muted"]],
  ["--color-text-primary", ["--foreground"]],
  ["--color-text-secondary", ["--muted-foreground"]],
  ["--color-border-primary", ["--border"]],
  ["--color-border-strong", ["--input", "--border"]],
  ["--color-accent", ["--primary"]],
  ["--color-accent-foreground", ["--primary-foreground"]],
  ["--color-interactive", ["--interactive", "--status-task-icon-in_progress"]],
  ["--color-success", ["--success", "--status-task-icon-done"]],
  ["--color-warning", ["--warning", "--status-task-icon-todo"]],
  ["--color-review", ["--review", "--status-task-icon-in_review"]],
  ["--color-destructive", ["--destructive"]],
  ["--color-diff-add-fg", ["--diff-add-fg", "--status-task-icon-done"]],
  ["--color-diff-add-bg", ["--diff-add-bg"]],
  ["--color-diff-remove-fg", ["--diff-remove-fg", "--status-task-icon-blocked"]],
  ["--color-diff-remove-bg", ["--diff-remove-bg"]],
  ["--shadow-segment", ["--shadow-segment"]],
  ["--motion-duration-fast", ["--motion-duration-fast"]],
  ["--motion-ease-standard", ["--motion-ease-standard"]],
  ["--scrollbar-thumb", ["--scrollbar-thumb"]],
  ["--font-sans", ["--font-sans"]],
  ["--font-mono", ["--font-mono", "--font-paper-mono"]],
  ["--font-size-body", ["--text-sm"]],
  ["--line-height-body", ["--leading-normal"]],
  ["--border-radius-md", ["--radius"]],
  ["--border-radius-sm", ["--radius-sm"]],
];

function resolvedTheme(): "light" | "dark" {
  return typeof document !== "undefined" && document.documentElement.classList.contains("dark")
    ? "dark"
    : "light";
}

function hostStyleVariables(): Record<string, string> {
  if (typeof document === "undefined") return {};
  const computed = getComputedStyle(document.documentElement);
  const variables: Record<string, string> = {};
  for (const [specName, tokenCandidates] of STYLE_VARIABLES) {
    for (const tokenName of tokenCandidates) {
      const value = computed.getPropertyValue(tokenName).trim();
      if (value) {
        variables[specName] = value;
        break;
      }
    }
  }
  const bodyFont = document.body ? getComputedStyle(document.body).fontFamily.trim() : "";
  if (bodyFont) {
    variables["--font-sans"] = bodyFont;
  }
  return variables;
}

export interface DecisionViewFrameProps {
  title: string;
  html: string;
  data?: Record<string, unknown> | null;
  media?: Record<string, string> | null;
  readOnly: boolean;
  initialDraft?: DecisionViewDraft | null;
  resolvedValue?: unknown;
  defaultHeight?: number | null;
  displayMode?: McpAppDisplayMode;
  /** When true, flex-shrink inside a bounded parent (e.g. composer takeover) instead of clamping at 640px. */
  fitContainer?: boolean;
  onRequestDisplayMode?: (mode: McpAppDisplayMode) => void;
  onDraftChange?: (draft: DecisionViewDraft) => void;
  onDraftInvalid?: (reason: string) => void;
  className?: string;
}

function clampInlineHeight(value: number, fitContainer = false): number {
  const max = fitContainer ? FIT_CONTAINER_MAX_HEIGHT : REQUEST_DECISION_VIEW_MAX_HEIGHT;
  return Math.min(
    max,
    Math.max(REQUEST_DECISION_VIEW_MIN_HEIGHT, Math.ceil(value)),
  );
}

function containerDimensionsFor(
  iframe: HTMLIFrameElement,
  mode: McpAppDisplayMode,
  fitContainer = false,
): McpAppContainerDimensions {
  if (mode === "fullscreen") {
    return { height: iframe.clientHeight, width: iframe.clientWidth };
  }
  return {
    maxHeight:
      fitContainer && iframe.clientHeight > 0
        ? iframe.clientHeight
        : REQUEST_DECISION_VIEW_MAX_HEIGHT,
    ...(iframe.clientWidth ? { width: iframe.clientWidth } : {}),
  };
}

/**
 * Renders an agent-authored interactive decision view inside Paperclip's hardened
 * opaque-origin sandbox (`sandbox="allow-scripts"`, never `allow-same-origin`).
 */
export function DecisionViewFrame({
  title,
  html,
  data,
  media,
  readOnly,
  initialDraft = null,
  resolvedValue = null,
  defaultHeight = null,
  displayMode = "inline",
  fitContainer = false,
  onRequestDisplayMode,
  onDraftChange,
  onDraftInvalid,
  className,
}: DecisionViewFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const initialInlineHeight = clampInlineHeight(defaultHeight ?? DEFAULT_INLINE_HEIGHT, fitContainer);
  const [height, setHeight] = useState(initialInlineHeight);
  const [generation, setGeneration] = useState(0);

  // Capture initialDraft at document mount so updating draft inside the frame
  // does not rebuild srcDoc and wipe live DOM state!
  const mountDraftRef = useRef<DecisionViewDraft | null>(initialDraft);
  const prevMountInputsRef = useRef({ html, readOnly, resolvedValue, displayMode });
  if (
    prevMountInputsRef.current.html !== html ||
    prevMountInputsRef.current.readOnly !== readOnly ||
    prevMountInputsRef.current.resolvedValue !== resolvedValue ||
    prevMountInputsRef.current.displayMode !== displayMode
  ) {
    mountDraftRef.current = initialDraft;
    prevMountInputsRef.current = { html, readOnly, resolvedValue, displayMode };
  }

  const policy = useMemo(() => decisionViewCsp(), []);
  const srcDoc = useMemo(
    () =>
      decisionViewDocument(html, {
        data: data ?? {},
        media: media ?? {},
        readOnly,
        initialDraft: mountDraftRef.current,
        resolvedValue: readOnly ? resolvedValue : null,
        theme: resolvedTheme(),
        displayMode,
        styleVariables: hostStyleVariables(),
      }),
    [html, data, media, readOnly, resolvedValue, displayMode],
  );

  const latest = useRef({ displayMode, fitContainer, onRequestDisplayMode, onDraftChange, onDraftInvalid, readOnly });
  latest.current = { displayMode, fitContainer, onRequestDisplayMode, onDraftChange, onDraftInvalid, readOnly };

  const hostRef = useRef<ReturnType<typeof createDecisionViewHost> | null>(null);
  const canChangeDisplayMode = Boolean(onRequestDisplayMode);

  const documentVersion = useRef({ srcDoc, version: 0 });
  if (documentVersion.current.srcDoc !== srcDoc) {
    documentVersion.current = { srcDoc, version: documentVersion.current.version + 1 };
  }
  const frameKey = `${generation}:${documentVersion.current.version}:${canChangeDisplayMode ? "d" : ""}`;

  useLayoutEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;
    const hostContext = (): DecisionViewHostContext => ({
      theme: resolvedTheme(),
      displayMode: latest.current.displayMode,
      availableDisplayModes: canChangeDisplayMode ? [...MCP_APP_HOST_DISPLAY_MODES] : ["inline"],
      containerDimensions: containerDimensionsFor(iframe, latest.current.displayMode, latest.current.fitContainer),
      locale: navigator.language,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      platform: "web",
      userAgent: "Paperclip",
      styles: { variables: hostStyleVariables() },
    });

    const host = createDecisionViewHost({
      post: (message) => iframe.contentWindow?.postMessage(message, "*"),
      hostContext,
      readOnly: latest.current.readOnly,
      openLink: (url) => {
        openSafeUrl(url);
      },
      onDraftChange: (draft) => {
        latest.current.onDraftChange?.(draft);
      },
      onDraftInvalid: (reason) => {
        latest.current.onDraftInvalid?.(reason);
      },
      ...(canChangeDisplayMode
        ? { setDisplayMode: (mode: McpAppDisplayMode) => latest.current.onRequestDisplayMode?.(mode) }
        : {}),
      onEscape: () => {
        if (latest.current.displayMode === "fullscreen") {
          latest.current.onRequestDisplayMode?.("inline");
        }
      },
      onSizeChanged: ({ height: next }) => {
        if (typeof next === "number" && Number.isFinite(next) && next > 0) {
          setHeight(clampInlineHeight(next, latest.current.fitContainer));
        }
      },
    });
    hostRef.current = host;

    let loads = 0;
    let navigatedAway = false;
    const expectedLoads = boardHasContentSecurityPolicy() ? 2 : 1;
    const onLoad = () => {
      loads += 1;
      if (loads > expectedLoads && !navigatedAway) {
        navigatedAway = true;
        host.teardown("The decision view left its document");
        setGeneration((value) => value + 1);
      }
    };
    iframe.addEventListener("load", onLoad);

    const onMessage = (event: MessageEvent) => {
      if (navigatedAway || event.source !== iframe.contentWindow || isSandboxedFrameMessage(event.data)) {
        return;
      }
      host.receive(event.data);
    };
    window.addEventListener("message", onMessage);

    const themeObserver = new MutationObserver(() =>
      host.hostContextChanged({ theme: resolvedTheme(), styles: { variables: hostStyleVariables() } }),
    );
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });

    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            if (latest.current.displayMode === "fullscreen" || latest.current.fitContainer) {
              host.hostContextChanged({
                containerDimensions: containerDimensionsFor(
                  iframe,
                  latest.current.displayMode,
                  latest.current.fitContainer,
                ),
              });
            }
          });
    resizeObserver?.observe(iframe);

    return () => {
      resizeObserver?.disconnect();
      if (hostRef.current === host) hostRef.current = null;
      themeObserver.disconnect();
      iframe.removeEventListener("load", onLoad);
      host.teardown();
      window.removeEventListener("message", onMessage);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frameKey]);

  const lastDisplayMode = useRef(displayMode);
  useEffect(() => {
    if (lastDisplayMode.current === displayMode) return;
    lastDisplayMode.current = displayMode;
    const iframe = iframeRef.current;
    if (iframe) {
      hostRef.current?.hostContextChanged({
        displayMode,
        containerDimensions: containerDimensionsFor(iframe, displayMode, fitContainer),
      });
    }
  }, [displayMode, fitContainer]);

  return (
    <SandboxedDocumentFrame
      key={frameKey}
      ref={iframeRef}
      title={title}
      html={srcDoc}
      policy={policy}
      referrerPolicy="no-referrer"
      allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; fullscreen 'none'"
      data-testid="decision-view-frame"
      data-display-mode={displayMode}
      data-readonly={readOnly ? "true" : "false"}
      style={displayMode === "fullscreen" ? undefined : { height }}
      className={cn(
        "block w-full border-0 bg-transparent",
        displayMode === "fullscreen" && "h-full",
        fitContainer && displayMode !== "fullscreen" && "min-h-0 flex-initial",
        className,
      )}
    />
  );
}
