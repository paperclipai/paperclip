import { uiStyle } from "@/lib/ui-refresh";
import { brandChipBadge } from "../lib/status-colors";
import { AgentAvatar } from "./AgentAvatar";
import { deriveInitials } from "./Identity";
import { Avatar, AvatarFallback, AvatarImage } from "./ui/avatar";
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { Link, useInRouterContext, useLocation } from "@/lib/router";
import { X } from "lucide-react";
import { useOptionalCompany } from "../context/CompanyContext";
import { useOptionalOnboardingDialogState } from "../context/DialogContext";
import {
  useToastActions,
  useToastState,
  type ToastItem,
  type ToastTone,
} from "../context/ToastContext";
import { isOnboardingOverlayVisible } from "@/lib/onboarding-route";
import { cn } from "../lib/utils";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import Markdown, { type Components, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import { remarkSoftBreaks } from "../lib/remark-soft-breaks";
import { safeNavigableUrl } from "../lib/safe-url";

const TOAST_REMARK_PLUGINS: NonNullable<Options["remarkPlugins"]> = [
  remarkGfm,
  remarkSoftBreaks,
];

const ToastNavigateContext = createContext<(() => void) | undefined>(undefined);

function isExternalHttpUrl(href: string): boolean {
  try {
    const url = new URL(href);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return typeof window === "undefined" || url.origin !== window.location.origin;
  } catch {
    return false;
  }
}

function isAppPagePath(path: string): boolean {
  if (!path.startsWith("/") || path.startsWith("//")) return false;
  // Keep API and attachment file endpoints on native anchors so clicks fetch the resource.
  const pathname = path.split(/[?#]/, 1)[0] ?? path;
  if (pathname === "/api" || pathname.startsWith("/api/")) return false;
  return true;
}

function toInternalAppRoute(href: string): string | null {
  if (href.startsWith("/")) return isAppPagePath(href) ? href : null;
  try {
    const url = new URL(href);
    if (
      (url.protocol === "http:" || url.protocol === "https:") &&
      typeof window !== "undefined" &&
      url.origin === window.location.origin
    ) {
      const relative = `${url.pathname}${url.search}${url.hash}`;
      return isAppPagePath(relative) ? relative : null;
    }
  } catch {
    return null;
  }
  return null;
}

function ToastMarkdownLink({
  href,
  title,
  children,
}: {
  href?: string;
  title?: string;
  children?: ReactNode;
}) {
  const inRouter = useInRouterContext();
  const companyContext = useOptionalCompany();
  const onNavigate = useContext(ToastNavigateContext);
  const safeHref = safeNavigableUrl(href);
  if (!safeHref) return <span>{children}</span>;
  if (isExternalHttpUrl(safeHref)) {
    return (
      <a href={safeHref} title={title} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  }
  const internalTo = toInternalAppRoute(safeHref);
  if (internalTo && inRouter && companyContext) {
    return (
      <Link to={internalTo} title={title} disableIssueQuicklook onClick={onNavigate}>
        {children}
      </Link>
    );
  }
  return (
    <a href={safeHref} title={title} rel="noreferrer" onClick={internalTo ? onNavigate : undefined}>
      {children}
    </a>
  );
}

const TOAST_MARKDOWN_COMPONENTS: Components = {
  a: ({ node: _node, href, children: linkChildren, title }) => (
    <ToastMarkdownLink href={href} title={title}>
      {linkChildren}
    </ToastMarkdownLink>
  ),
  table: ({ node: _node, children: tableChildren, ...tableProps }) => (
    <div
      className="paperclip-markdown-table-scroll max-w-full overflow-x-auto"
      role="region"
      aria-label="Scrollable table"
      tabIndex={0}
    >
      <table {...tableProps}>{tableChildren}</table>
    </div>
  ),
  img: ({ src, alt, title }) => (
    <span data-markdown-image-reference title={title}>
      Image: {alt || "Untitled image"}
      {src ? ` (${src})` : ""}
    </span>
  ),
};

function ToastMarkdown({
  children,
  onNavigate,
}: {
  children: string;
  onNavigate?: () => void;
}) {
  return (
    <ToastNavigateContext.Provider value={onNavigate}>
      <div className="paperclip-toast-markdown min-w-0 max-w-full break-words overflow-hidden">
        <Markdown
          remarkPlugins={TOAST_REMARK_PLUGINS}
          components={TOAST_MARKDOWN_COMPONENTS}
          urlTransform={(url) => safeNavigableUrl(url) ?? ""}
        >
          {children}
        </Markdown>
      </div>
    </ToastNavigateContext.Provider>
  );
}

const toneClasses: Record<ToastTone, string> = {
  info: uiStyle("border-sky-300 bg-sky-50 text-sky-900 dark:border-sky-500/25 dark:bg-sky-950/60 dark:text-sky-100", brandChipBadge.blue),
  success: uiStyle("border-emerald-300 bg-emerald-50 text-emerald-900 dark:border-emerald-500/25 dark:bg-emerald-950/60 dark:text-emerald-100", brandChipBadge.green),
  warn: uiStyle("border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-500/25 dark:bg-amber-950/60 dark:text-amber-100", brandChipBadge.amber),
  error: uiStyle("border-red-300 bg-red-50 text-red-900 dark:border-red-500/30 dark:bg-red-950/60 dark:text-red-100", brandChipBadge.red),
};

const toneDotClasses: Record<ToastTone, string> = {
  info: uiStyle("bg-sky-500 dark:bg-sky-400", "bg-info"),
  success: uiStyle("bg-emerald-500 dark:bg-emerald-400", "bg-success"),
  warn: uiStyle("bg-amber-500 dark:bg-amber-400", "bg-warning"),
  error: uiStyle("bg-red-500 dark:bg-red-400", "bg-destructive"),
};

function AnimatedToast({
  toast,
  onDismiss,
}: {
  toast: ToastItem;
  onDismiss: (id: string) => void;
}) {
  const [visible, setVisible] = useState(false);

  const handleNavigate = useCallback(() => onDismiss(toast.id), [onDismiss, toast.id]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => setVisible(true));
    return () => cancelAnimationFrame(frame);
  }, []);

  const actorAvatar = toast.actor?.type === "agent" ? (
    <AgentAvatar
      agent={{ id: toast.actor.id, name: toast.actor.name, appearance: toast.actor.appearance }}
      size={24}
    />
  ) : toast.actor?.type === "user" ? (
    <Avatar size="sm" aria-hidden="true">
      {toast.actor.image && <AvatarImage src={toast.actor.image} alt="" />}
      <AvatarFallback>{deriveInitials(toast.actor.name)}</AvatarFallback>
    </Avatar>
  ) : null;
  const avatarInTopRight = Boolean(actorAvatar && toast.actorPosition === "top-right");

  return (
    <li
      className={cn(
        `pointer-events-auto ${uiStyle("rounded-sm border shadow-lg backdrop-blur-xl transition-(--tp-transform-opacity) duration-200 ease-out", "rounded-lg border shadow-(--shadow-menu) motion-safe:transition-(--tp-transform-opacity) duration-(--motion-duration-fast) ease-(--motion-ease-standard)")}`,
        visible
          ? "translate-y-0 opacity-100"
          : "translate-y-3 opacity-0",
        toneClasses[toast.tone],
      )}
    >
      <div className="flex items-start gap-3 px-3 py-2.5">
        {!avatarInTopRight && (
          actorAvatar ? (
            <span data-slot="toast-leading" className="flex w-6 shrink-0 items-center justify-center">
              {actorAvatar}
            </span>
          ) : (
            <span
              data-slot="toast-leading"
              aria-hidden="true"
              className="flex h-5 w-6 shrink-0 items-center justify-center"
            >
              <span className={cn("h-2 w-2 rounded-full", toneDotClasses[toast.tone])} />
            </span>
          )
        )}
        <div className={cn("min-w-0 flex-1 wrap-anywhere", ANALYTICS_MASK_CLASS)}>
          <p className="text-sm font-semibold leading-5">{toast.title}</p>
          {toast.body && (
            toast.bodyFormat === "markdown" ? (
              <div className={uiStyle("mt-1 text-xs leading-4 opacity-70", "mt-1 text-xs leading-4")}>
                <ToastMarkdown onNavigate={handleNavigate}>{toast.body}</ToastMarkdown>
              </div>
            ) : (
              <p className={uiStyle("mt-1 text-xs leading-4 opacity-70", "mt-1 text-xs leading-4")}>
                {toast.body}
              </p>
            )
          )}
          {toast.action &&
            (toast.action.onClick ? (
              <button
                type="button"
                onClick={() => {
                  toast.action?.onClick?.();
                  onDismiss(toast.id);
                }}
                className="mt-2 inline-flex text-xs font-medium underline underline-offset-4 hover:opacity-90"
              >
                {toast.action.label}
              </button>
            ) : toast.action.href ? (
              <Link
                to={toast.action.href}
                onClick={() => onDismiss(toast.id)}
                className="mt-2 inline-flex text-xs font-medium underline underline-offset-4 hover:opacity-90"
              >
                {toast.action.label}
              </Link>
            ) : null)}
        </div>
        {avatarInTopRight ? (
          <div className="flex shrink-0 items-center gap-1.5">
            {actorAvatar}
            <button
              type="button"
              aria-label="Dismiss notification"
              onClick={() => onDismiss(toast.id)}
              className={`shrink-0 rounded p-1 ${uiStyle("opacity-50 hover:bg-black/10 hover:opacity-100 dark:hover:bg-white/10", "hover:bg-current/10")}`}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : (
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={() => onDismiss(toast.id)}
            className={`mt-0.5 shrink-0 rounded p-1 ${uiStyle("opacity-50 hover:bg-black/10 hover:opacity-100 dark:hover:bg-white/10", "hover:bg-current/10")}`}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    </li>
  );
}

function ToastViewportList() {
  const toasts = useToastState();
  const { dismissToast } = useToastActions();

  if (toasts.length === 0) return null;

  return (
    <aside
      aria-live="polite"
      aria-atomic="false"
      className="pointer-events-none fixed inset-x-3 bottom-(--mobile-nav-overlay-bottom) z-(--z-120) max-w-sm px-1 sm:inset-x-auto sm:left-3 sm:w-full md:bottom-3"
    >
      <ol className="flex w-full flex-col-reverse gap-2">
        {toasts.map((toast) => (
          <AnimatedToast
            key={toast.id}
            toast={toast}
            onDismiss={dismissToast}
          />
        ))}
      </ol>
    </aside>
  );
}

function OnboardingAwareToastViewport() {
  const onboardingDialog = useOptionalOnboardingDialogState();
  const { pathname } = useLocation();

  if (
    onboardingDialog &&
    isOnboardingOverlayVisible({
      onboardingOpen: onboardingDialog.onboardingOpen,
      onboardingRouteDismissed: onboardingDialog.onboardingRouteDismissed,
      pathname,
    })
  ) {
    return null;
  }

  return <ToastViewportList />;
}

export function ToastViewport() {
  const inRouter = useInRouterContext();
  return inRouter ? <OnboardingAwareToastViewport /> : <ToastViewportList />;
}
