import { useEffect, useRef, useState } from "react";
import type { AiConnectionLoginIntent, LocalAiLoginAttempt, LocalAiLoginStatus } from "@paperclipai/shared";
import { aiConnectionsApi } from "@/api/ai-connections";
import { describeError } from "@/api/errors";

type LoginAttempt = Pick<LocalAiLoginAttempt, "sessionId">;

/** Every authentication host uses the same local credential check and login lifecycle. */
export function useLocalAiLogin(companyId: string | null, intent: AiConnectionLoginIntent, enabled: boolean, resumeSessionId?: string | null) {
  const isolated = true;
  const active = Boolean(companyId && enabled);
  const [attempt, setAttempt] = useState<LoginAttempt | null>(null);
  const [status, setStatus] = useState<LocalAiLoginStatus["status"] | null>(null);
  const [authorizationUrl, setAuthorizationUrl] = useState<string | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [accountLabel, setAccountLabel] = useState<string | null>(null);
  const [canUseExistingLogin, setCanUseExistingLogin] = useState(false);
  const [usingExistingLogin, setUsingExistingLogin] = useState(false);
  const existingLoginResult = useRef<{ connectionId: string; grantId: string } | null>(null);
  const existingLoginSeq = useRef(0);
  const [generation, setGeneration] = useState(0);
  const latestIntent = useRef(intent);
  const restartRequested = useRef(false);
  const checkRef = useRef<(() => Promise<void>) | null>(null);
  const fastPollRemaining = useRef(0);
  const pending = useRef<Promise<unknown>>(Promise.resolve());
  const current = useRef<{ key: string; companyId: string; request: Promise<LoginAttempt> } | null>(null);
  function cancelCurrent() {
    const previous = current.current;
    current.current = null;
    if (previous) pending.current = previous.request
      .then((result) => aiConnectionsApi.cancelLocalLogin(previous.companyId, result.sessionId)).catch(() => {});
  }
  latestIntent.current = intent;
  const resumeId = useRef(resumeSessionId);
  resumeId.current = resumeSessionId;
  // Renaming the account does not restart sign-in; access/target changes do.
  const target = JSON.stringify({ ...intent, name: undefined });
  useEffect(() => {
    setAttempt(null);
    setError(null);
    existingLoginSeq.current += 1;
    setAccountLabel(null);
    setCanUseExistingLogin(false);
    setUsingExistingLogin(false);
    existingLoginResult.current = null;
    setStatus(null);
    setAuthorizationUrl(null);
    setCode(null);
    if (!active || !companyId) return;
    let cancelled = false;
    let checking = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const key = JSON.stringify([companyId, target, generation]);
    if (isolated && current.current?.key !== key) {
      cancelCurrent();
      const input = { ...latestIntent.current, ...(restartRequested.current ? { restart: true } : {}) };
      restartRequested.current = false;
      const sessionId = resumeId.current;
      const request = sessionId && !input.restart
        ? Promise.resolve({ sessionId })
        : pending.current.then(() => aiConnectionsApi.startLocalLogin(companyId, input));
      current.current = { key, companyId, request };
      pending.current = request.catch(() => {});
    }
    const request = isolated ? current.current!.request : Promise.resolve(null);
    async function check() {
      if (checking || cancelled || (isolated && current.current?.request !== request)) return;
      checking = true;
      clearTimeout(timer);
      try {
        const result = await request;
        if (cancelled || (isolated && current.current?.request !== request)) return;
        setAttempt(result);
        const next = await aiConnectionsApi.checkLocalLogin(companyId!, {
          ...latestIntent.current, ...(result ? { localSessionId: result.sessionId } : {}),
        });
        if (cancelled || (isolated && current.current?.request !== request)) return;
        setStatus(next.status);
        setAuthorizationUrl(next.authorizationUrl ?? null);
        setCode(next.code ?? null);
        setAccountLabel(next.accountLabel ?? null);
        setCanUseExistingLogin(Boolean(next.canUseExistingLogin));
        setError(next.error ?? (next.status === "expired" ? "This sign-in attempt expired. Start sign-in again." : null));
        // Stop polling a verified account. Focus rechecks after the provider
        // browser visit; sign-in never requires repeated Connect clicks.
        if (next.status === "sign_in_required" && !next.error) {
          const delayMs = fastPollRemaining.current > 0 ? 1000 : 5000;
          if (fastPollRemaining.current > 0) fastPollRemaining.current -= 1;
          timer = setTimeout(() => void check(), delayMs);
        } else {
          fastPollRemaining.current = 0;
        }
      } catch (cause) {
        if (!cancelled && (!isolated || current.current?.request === request)) setError(describeError(cause).body);
      } finally { checking = false; }
    }
    checkRef.current = check;
    const onFocus = () => { if (!document.hidden) void check(); };
    void check();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      existingLoginSeq.current += 1;
      cancelled = true;
      checkRef.current = null;
      fastPollRemaining.current = 0;
      clearTimeout(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
      // Navigation is not cancellation. The server resumes this bounded attempt
      // when the user returns and reaps abandoned attempts after expiry.
    };
  }, [companyId, active, isolated, target, generation]);
  return {
    isolated,
    sessionId: attempt?.sessionId,
    authorizationUrl,
    code,
    accountLabel,
    status,
    preparing: active && !status && !error,
    error,
    cancel: () => {
      existingLoginSeq.current += 1;
      existingLoginResult.current = null;
      setUsingExistingLogin(false);
      cancelCurrent();
      setAttempt(null);
      setStatus(null);
      setAuthorizationUrl(null);
      setCode(null);
      setError(null);
    },
    retry: () => { existingLoginSeq.current += 1; existingLoginResult.current = null; setUsingExistingLogin(false); restartRequested.current = true; cancelCurrent(); setGeneration((value) => value + 1); },
    submitCode: async (browserCode: string) => {
      if (!companyId || !attempt) throw new Error("Start sign-in before submitting a code.");
      try {
        await aiConnectionsApi.submitLocalLoginCode(companyId, attempt.sessionId, browserCode);
        setError(null);
        fastPollRemaining.current = 10;
        void checkRef.current?.();
      } catch (cause) {
        if (latestIntent.current.provider === "google") {
          void checkRef.current?.();
        } else {
          setError("Could not submit the authorization code. Start sign-in again.");
        }
        throw cause;
      }
    },
    canUseExistingLogin,
    usingExistingLogin,
    useExistingLogin: async () => {
      if (!companyId) throw new Error("Choose a company before connecting.");
      const requestId = ++existingLoginSeq.current;
      setUsingExistingLogin(true);
      setError(null);
      try {
        const saved = await aiConnectionsApi.useExistingLocalLogin(companyId, latestIntent.current);
        if (existingLoginSeq.current !== requestId) return;
        existingLoginResult.current = saved;
        cancelCurrent();
        setStatus("ready");
        setAccountLabel("Existing Claude Code login");
      } catch (cause) {
        if (existingLoginSeq.current !== requestId) return;
        setError(describeError(cause).body);
      } finally {
        if (existingLoginSeq.current === requestId) setUsingExistingLogin(false);
      }
    },
    connect: (input = intent) => {
      if (existingLoginResult.current) return Promise.resolve(existingLoginResult.current);
      if (!companyId) throw new Error("Choose a company before connecting.");
      if (isolated && !attempt) throw new Error("Prepare local sign-in before connecting.");
      return aiConnectionsApi.connectLocal(companyId, { ...input, ...(attempt ? { localSessionId: attempt.sessionId } : {}) });
    },
  };
}
