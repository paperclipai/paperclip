import { AlertCircle, ExternalLink, Loader2 } from "lucide-react";
import {
  safeGitHubAppInstallUrl,
  safeGitHubInstallationManagementUrl,
  type GitHubAppWizardState,
  type GitHubVerificationCheck,
} from "@paperclipai/shared";
import { Link } from "@/lib/router";

export type GitHubVerifyBotContext = {
  id: string;
  setup?: {
    webhookVerifiedAt?: string | null;
    github?: {
      installationUrl?: string | null;
      managementUrl?: string | null;
    } | null;
  } | null;
};

export type GitHubVerifyLink = {
  href: string;
  label: string;
  external: boolean;
  primary: boolean;
};

export type GitHubVerifyView =
  | {
      mode: "checking";
      statusText: string;
    }
  | {
      mode: "waiting";
      statusText: string;
      details: string[];
      settingsHref: string;
    }
  | {
      mode: "error";
      heading: string;
      checks: GitHubVerificationCheck[];
      links: GitHubVerifyLink[];
    };

function verifyIssueHeading(checks: GitHubVerificationCheck[]): string {
  if (checks.length !== 1) return "Action needed to finish GitHub setup";
  switch (checks[0]!.code) {
    case "no_installation_repositories":
      return "No repositories granted on GitHub";
    case "no_enabled_repositories":
      return "No repositories enabled in Paperclip";
    case "repositories_sync_failed":
      return "Could not load repositories from GitHub";
    case "installation_suspended":
      return "GitHub App installation is suspended";
    case "installation_missing":
      return "GitHub App installation is missing";
    case "permissions_missing":
    case "permissions_required":
      return "GitHub App permissions need approval";
    case "repositories_inaccessible":
      return "GitHub denied access to selected repositories";
    default:
      return checks[0]!.label;
  }
}

export function shouldPollGitHubVerify(
  data: GitHubAppWizardState | undefined,
): boolean {
  if (!data || data.state === "install") return true;
  if (data.state !== "verify") return false;
  const failed = data.verification?.checks.filter((check) => !check.ok) ?? [];
  return (
    failed.length === 0 ||
    failed.every(
      (check) => check.code === "webhook_pending" || check.key === "webhook",
    )
  );
}

export function deriveGitHubVerifyView(
  state: GitHubAppWizardState,
  bot: GitHubVerifyBotContext,
  isFetching: boolean,
  busy: boolean,
): GitHubVerifyView {
  const checks = state.verification?.checks ?? [];
  const deliveryVerifiedWhileChecking =
    !!bot.setup?.webhookVerifiedAt &&
    checks.some(
      (check) => !check.ok && ["webhook", "delivery"].includes(check.key),
    );
  const failedChecks = checks.filter(
    (check) =>
      !check.ok &&
      !(
        deliveryVerifiedWhileChecking &&
        ["webhook", "delivery"].includes(check.key)
      ),
  );
  const waitingForWebhook =
    deliveryVerifiedWhileChecking ||
    (failedChecks.length > 0 &&
      failedChecks.every(
        (check) => check.code === "webhook_pending" || check.key === "webhook",
      ));

  if (busy || (isFetching && !waitingForWebhook)) {
    return {
      mode: "checking",
      statusText: "Checking GitHub access…",
    };
  }

  if (!waitingForWebhook && failedChecks.length > 0) {
    const managementUrl =
      safeGitHubInstallationManagementUrl(state.managementUrl) ??
      safeGitHubInstallationManagementUrl(bot.setup?.github?.managementUrl);
    const installUrl =
      safeGitHubAppInstallUrl(state.installationUrl) ??
      safeGitHubAppInstallUrl(bot.setup?.github?.installationUrl);
    const installLink = installUrl
      ? { href: installUrl, label: "Install App on GitHub" }
      : null;
    const managementLink = managementUrl
      ? { href: managementUrl, label: "Manage GitHub App installation" }
      : null;
    const needsInstallationOnly = failedChecks.some(
      (check) => check.code === "installation_missing",
    );
    const githubLink = needsInstallationOnly
      ? (installLink ?? managementLink)
      : (managementLink ?? installLink);
    const hasRepositoryIssue = failedChecks.some(
      (check) => check.key === "repositories",
    );
    const hasPaperclipEnableIssue = failedChecks.some(
      (check) => check.code === "no_enabled_repositories",
    );

    const links: GitHubVerifyLink[] = [];
    if (hasPaperclipEnableIssue) {
      links.push({
        href: `/apps/chat/${bot.id}/access`,
        label: "Open Access settings",
        external: false,
        primary: true,
      });
      if (githubLink) {
        links.push({ ...githubLink, external: true, primary: false });
      }
    } else {
      if (githubLink) {
        links.push({ ...githubLink, external: true, primary: true });
      }
      if (hasRepositoryIssue) {
        links.push({
          href: `/apps/chat/${bot.id}/access`,
          label: "Access settings",
          external: false,
          primary: false,
        });
      }
    }
    links.push({
      href: `/apps/chat/${bot.id}/settings`,
      label: "Connection settings",
      external: false,
      primary: false,
    });

    return {
      mode: "error",
      heading: verifyIssueHeading(failedChecks),
      checks: failedChecks,
      links,
    };
  }

  return {
    mode: "waiting",
    statusText: deliveryVerifiedWhileChecking
      ? "GitHub delivery verified. Checking App and repository access…"
      : state.message ?? "Checking GitHub access…",
    details: failedChecks.map((check) => check.detail),
    settingsHref: `/apps/chat/${bot.id}/settings`,
  };
}

export function GitHubVerifyStatus({ view }: { view: GitHubVerifyView }) {
  if (view.mode === "checking") {
    return (
      <p
        role="status"
        className="flex items-center gap-2 text-sm text-muted-foreground"
      >
        <Loader2 className="size-4 shrink-0 animate-spin" />
        {view.statusText}
      </p>
    );
  }

  if (view.mode === "error") {
    return (
      <div
        role="alert"
        className="space-y-3 rounded-md border border-destructive/30 bg-destructive/5 p-4"
      >
        <div className="flex items-start gap-2.5">
          <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" />
          <div className="min-w-0 space-y-2">
            <p className="text-sm font-medium text-foreground">{view.heading}</p>
            <div className="space-y-2">
              {view.checks.map((check) => (
                <div key={check.key} className="space-y-0.5 text-sm">
                  {view.checks.length > 1 && (
                    <p className="font-medium text-foreground">{check.label}</p>
                  )}
                  <p className="text-muted-foreground">{check.detail}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pl-6">
          {view.links.map((link) => {
            const linkClassName = link.primary
              ? "text-sm font-medium underline underline-offset-4"
              : "text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground";
            return link.external ? (
              <a
                key={`${link.href}:${link.label}`}
                className={`inline-flex items-center gap-1 ${linkClassName}`}
                href={link.href}
                target="_blank"
                rel="noopener noreferrer"
              >
                {link.label}
                <ExternalLink className="size-3.5" />
              </a>
            ) : (
              <Link
                key={`${link.href}:${link.label}`}
                className={linkClassName}
                to={link.href}
              >
                {link.label}
              </Link>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <>
      <p
        role="status"
        className="flex items-center gap-2 text-sm text-muted-foreground"
      >
        <Loader2 className="size-4 shrink-0 animate-spin" />
        {view.statusText}
      </p>
      {view.details.map((detail, index) => (
        <p key={`${index}:${detail}`} className="text-sm text-muted-foreground">
          {detail}
        </p>
      ))}
      <Link
        className="text-sm underline underline-offset-4"
        to={view.settingsHref}
      >
        Connection settings
      </Link>
    </>
  );
}
