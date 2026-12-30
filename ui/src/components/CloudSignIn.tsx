import { useEffect, useRef, useState } from "react";
import type { HealthAuthStatus } from "@/api/health";
import { buildExternalSignInUrl } from "@/lib/sign-in-redirect";
import { beginCloudSignIn, clearCloudSignInAttempt } from "@/lib/cloud-sign-in";
import { PaperclipLoading } from "@/components/AnimatedPaperclipIcon";
import { Button } from "@/components/ui/button";

export function CloudSignIn({ auth, returnTo }: { auth: HealthAuthStatus; returnTo: string }) {
  const entryUrl = buildExternalSignInUrl(auth.externalSignInUrl, returnTo);
  const providerLabel = auth.providerLabel?.trim() || null;
  const started = useRef(false);
  const [blocked, setBlocked] = useState(false);

  useEffect(() => {
    if (!entryUrl || started.current) return;
    started.current = true;
    setBlocked(!beginCloudSignIn(entryUrl));
  }, [entryUrl]);

  if (entryUrl && !blocked) return <PaperclipLoading />;

  return (
    <div className="mx-auto max-w-xl space-y-4 p-6">
      <h1 className="text-xl font-semibold">
        {providerLabel ? `Sign in to ${providerLabel}` : "Sign in to your workspace"}
      </h1>
      <p role="alert" className="text-sm text-muted-foreground">
        {entryUrl
          ? providerLabel
            ? `We couldn't restore your session. Continue to ${providerLabel} to try again.`
            : "We couldn't restore your session. Continue to try again."
          : providerLabel
            ? `${providerLabel} sign-in is unavailable for this workspace. Please contact your administrator.`
            : "External sign-in is unavailable for this workspace. Please contact your administrator."}
      </p>
      {entryUrl && (
        <Button asChild>
          <a href={entryUrl} onClick={clearCloudSignInAttempt}>
            {providerLabel ? `Continue to ${providerLabel}` : "Continue to sign in"}
          </a>
        </Button>
      )}
    </div>
  );
}
