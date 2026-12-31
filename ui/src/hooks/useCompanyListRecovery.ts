import { useCallback, useEffect, useState } from "react";
import { useCompany } from "../context/CompanyContext";

/** Wait before each automatic retry of a refused list; the last value repeats. */
const REFUSED_LIST_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 15_000];

/**
 * Retry a company list the server refused (401/403) until it is answered.
 *
 * The query layer never retries a refusal, but a busy local server can refuse
 * its own user for a moment. Only refusals are polled: outages are already
 * refetched by the connectivity store, and other failures wait for the user.
 *
 * Use it behind the access gate only. A signed-out page is refused by design.
 */
export function useCompanyListRecovery({ enabled = true }: { enabled?: boolean } = {}) {
  const { companyListUnavailable, error, retryCompanies } = useCompany();
  // A refusal arrives as data, so unlike a failed request it has no error.
  const refused = enabled && companyListUnavailable && !error;
  const [attempt, setAttempt] = useState(0);
  const [retrying, setRetrying] = useState(false);

  const retry = useCallback(async () => {
    setRetrying(true);
    await retryCompanies();
    setRetrying(false);
    setAttempt((count) => count + 1);
  }, [retryCompanies]);

  useEffect(() => {
    if (!refused) {
      setAttempt(0);
      return;
    }
    if (retrying) return;
    const delay = REFUSED_LIST_RETRY_DELAYS_MS[Math.min(attempt, REFUSED_LIST_RETRY_DELAYS_MS.length - 1)];
    const timer = window.setTimeout(() => void retry(), delay);
    return () => window.clearTimeout(timer);
  }, [attempt, refused, retry, retrying]);

  return { retry, retrying };
}
