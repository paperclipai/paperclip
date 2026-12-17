import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "@/lib/router";
import { authApi } from "../api/auth";
import { healthApi } from "../api/health";
import { describeError } from "../api/errors";
import { CloudSignIn } from "@/components/CloudSignIn";
import { TwoFactorChallenge, signInCompletionErrorMessage } from "@/components/auth/TwoFactorChallenge";
import { isPasskeyOriginCurrent, passkeyErrorMessage } from "@/lib/passkeys";
import { clearCloudSignInAttempt } from "@/lib/cloud-sign-in";
import { tenantSignInReturnPath } from "@/lib/cloudLinks";
import { queryKeys } from "../lib/queryKeys";
import { getRememberedInvitePath } from "../lib/invite-memory";
import { Button } from "@/components/ui/button";
import { KeyRound } from "lucide-react";
import { AsciiArtAnimation } from "@/components/AsciiArtAnimation";
import { PaperclipLoading } from "@/components/AnimatedPaperclipIcon";
import { ThemeToggle } from "@/components/ThemeToggle";
import { PaperclipLockup } from "../components/PaperclipLockup";
import { QueryErrorState, useQueryView } from "../components/QueryView";

type AuthMode = "sign_in" | "sign_up";

export function AuthPage() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [mode, setMode] = useState<AuthMode>("sign_in");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [twoFactorPending, setTwoFactorPending] = useState(false);
  const errorId = "auth-error";

  const nextPath = useMemo(
    () => tenantSignInReturnPath(searchParams.get("next") || getRememberedInvitePath() || "/"),
    [searchParams],
  );
  const healthQuery = useQuery({
    queryKey: queryKeys.health,
    queryFn: () => healthApi.get(),
  });
  const sessionQuery = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
  });
  const { data: session, isLoading: isSessionLoading, error: sessionError } = sessionQuery;
  // One boot-time answer for the sign-in page: an outage stays on the loading
  // screen,and a no-data failure gets readable copy with Retry instead of a
  // raw error line so a transient blip cannot be mistaken for self-hosted mode.

  const bootError = healthQuery.error ?? sessionError;

  const bootRefetching = healthQuery.isFetching || sessionQuery.isFetching;
  const signInOptionsQuery = useQuery({
    queryKey: queryKeys.auth.signInOptions,
    queryFn: () => authApi.getSignInOptions(),
    enabled: healthQuery.isSuccess && !healthQuery.data.cloud,
  });
  const signInOptionsView = useQueryView(signInOptionsQuery);

  useEffect(() => {
    if (session) {
      clearCloudSignInAttempt();
      navigate(nextPath, { replace: true });
    }
  }, [session, navigate, nextPath]);

  async function completeSignIn() {
    setError(null);
    await queryClient.invalidateQueries({ queryKey: queryKeys.auth.session });
    await queryClient.invalidateQueries({ queryKey: queryKeys.health });
    // Reset rather than invalidate: the `["companies"]` entry is shared app-wide and
    // is not account-scoped, so invalidating leaves the previous account's list
    // readable (and any fetch for that session in flight) until the refetch lands.
    // Sign-in can change accounts, so drop the list outright.
    await queryClient.resetQueries({ queryKey: queryKeys.companies.all });
    navigate(nextPath, { replace: true });
  }

  // Kept apart from the sign-in mutations: by now the session exists, so a failure
  // here is not a sign-in failure and retrying the credentials would not help.
  const completion = useMutation({
    mutationFn: completeSignIn,
    onError: (err) => {
      setError(`${signInCompletionErrorMessage(err)}. Refresh the page to continue.`);
    },
  });

  const mutation = useMutation({
    mutationFn: async () => {
      if (mode === "sign_in") {
        return authApi.signInEmail({ email: email.trim(), password });
      }
      await authApi.signUpEmail({
        name: name.trim(),
        email: email.trim(),
        password,
      });
      return { twoFactorRequired: false };
    },
    onSuccess: (result) => {
      if (result.twoFactorRequired) {
        setError(null);
        setPassword("");
        setTwoFactorPending(true);
        return;
      }
      completion.mutate();
    },
    onError: (err) => {
      setError(describeError(err).body);
    },
  });

  const passkeyMutation = useMutation({
    mutationFn: () => authApi.signInPasskey(),
    onSuccess: () => completion.mutate(),
    onError: (err) => {
      setError(passkeyErrorMessage(err, "Passkey sign-in failed"));
    },
  });

  const signInBusy = mutation.isPending || passkeyMutation.isPending || completion.isPending;
  const canSubmit =
    email.trim().length > 0 &&
    password.trim().length > 0 &&
    (mode === "sign_in" || (name.trim().length > 0 && password.trim().length >= 8));

  if (healthQuery.isLoading || isSessionLoading || session) {
    return (
      <div className="fixed inset-0 flex items-center justify-center">
        <PaperclipLoading className="min-h-0" />
      </div>
    );
  }
// A health/session failure must not be mistaken for a self-hosted instance.
  if (bootError) {
    return (
      <QueryErrorState
        size="panel"
        className="p-6"
        error={bootError}
        action="check sign-in"
        onRetry={() => {
          void healthQuery.refetch();
          void sessionQuery.refetch();
        }}
        retrying={bootRefetching}
      />
    );
  }

  if (healthQuery.data?.cloud) {
    return <CloudSignIn cloud={healthQuery.data.cloud} returnTo={nextPath} />;
  }

  return (
    <div className="fixed inset-0 flex bg-background">
      <div className="absolute top-4 right-4 z-10">
        <ThemeToggle />
      </div>
      {/* Left half — form */}
      <div className="w-full md:w-1/2 flex flex-col overflow-y-auto">
        <div className="w-full max-w-md mx-auto my-auto px-8 py-12">
          <div className="mb-8">
            <PaperclipLockup className="h-5 w-auto" />
          </div>

          {twoFactorPending ? (
            <>
                <h1 className="text-xl font-semibold">Two-factor authentication</h1>
                <p className="mt-1 text-sm text-muted-foreground">
                  Enter the code from your authenticator app, or use one of your backup codes.
                </p>
                <TwoFactorChallenge
                  onVerified={completeSignIn}
                  onCancel={() => {
                    setError(null);
                    setTwoFactorPending(false);
                  }}
                  onExpired={(message) => {
                    setTwoFactorPending(false);
                    setError(message);
                  }}
                />
            </>
          ) : (
            <>
            <h1 className="text-xl font-semibold">
              {mode === "sign_in" ? "Sign in to Paperclip" : "Create your Paperclip account"}
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {mode === "sign_in"
                ? "Use your email and password to access this instance."
                : "Create an account for this instance. Email confirmation is not required in v1."}
            </p>

            <form
              className="mt-6 space-y-4"
              method="post"
              action={mode === "sign_up" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email"}
              onSubmit={(event) => {
                event.preventDefault();
                if (signInBusy) return;
                if (!canSubmit) {
                  setError("Please fill in all required fields.");
                  return;
                }
                mutation.mutate();
              }}
            >
              {mode === "sign_up" && (
                <div>
                  <label htmlFor="name" className="text-xs text-muted-foreground mb-1 block">Name</label>
                  <input
                    id="name"
                    name="name"
                    className="w-full rounded-md border border-border bg-transparent px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring placeholder:text-muted-foreground/50"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    autoComplete="name"
                    required
                    aria-required="true"
                    aria-invalid={error ? true : undefined}
                    aria-describedby={error ? errorId : undefined}
                    autoFocus
                  />
                </div>
              )}
              <div>
                <label htmlFor="email" className="text-xs text-muted-foreground mb-1 block">Email</label>
                <input
                  id="email"
                  name="email"
                  className="w-full rounded-md border border-border bg-transparent px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring placeholder:text-muted-foreground/50"
                  type="email"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  autoComplete="username"
                  required
                  aria-required="true"
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? errorId : undefined}
                  autoFocus={mode === "sign_in"}
                />
              </div>
              <div>
                <label htmlFor="password" className="text-xs text-muted-foreground mb-1 block">Password</label>
                <input
                  id="password"
                  name="password"
                  className="w-full rounded-md border border-border bg-transparent px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring placeholder:text-muted-foreground/50"
                  type="password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  autoComplete={mode === "sign_in" ? "current-password" : "new-password"}
                  required
                  aria-required="true"
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? errorId : undefined}
                />
              </div>
              {error && (
                <p id={errorId} role="alert" className="text-xs text-destructive">
                  {error}
                </p>
              )}
              <Button
                type="submit"
                disabled={signInBusy}
                aria-disabled={!canSubmit || signInBusy}
                className={`w-full ${!canSubmit && !signInBusy ? "opacity-50" : ""}`}
              >
                {mutation.isPending || completion.isPending
                  ? "Working…"
                  : mode === "sign_in"
                    ? "Sign In"
                    : "Create Account"}
              </Button>
              {mode === "sign_in" && isPasskeyOriginCurrent(signInOptionsQuery.data?.passkeyOrigin) ? (
                <Button
                  type="button"
                  variant="outline"
                  className="w-full"
                  disabled={signInBusy}
                  onClick={() => {
                    setError(null);
                    passkeyMutation.mutate();
                  }}
                >
                  <KeyRound className="size-4" />
                  {passkeyMutation.isPending ? "Waiting for passkey…" : "Sign in with a passkey"}
                </Button>
              ) : mode === "sign_in" && signInOptionsView.kind === "error" ? (
                <QueryErrorState
                  size="inline"
                  error={signInOptionsQuery.error}
                  action="check passkey sign-in availability"
                  onRetry={signInOptionsView.retry}
                  retrying={signInOptionsView.isFetching}
                />
              ) : null}
            </form>

            <div className="mt-5 text-sm text-muted-foreground">
              {mode === "sign_in" ? "Need an account?" : "Already have an account?"}{" "}
              <button
                type="button"
                className="font-medium text-foreground underline underline-offset-2"
                onClick={() => {
                  setError(null);
                  setMode(mode === "sign_in" ? "sign_up" : "sign_in");
                }}
              >
                {mode === "sign_in" ? "Create one" : "Sign in"}
              </button>
            </div>
            </>
          )}
        </div>
      </div>

      {/* Right half — ASCII art animation (hidden on mobile) */}
      <div className="hidden md:block w-1/2 overflow-hidden">
        <AsciiArtAnimation />
      </div>
    </div>
  );
}
