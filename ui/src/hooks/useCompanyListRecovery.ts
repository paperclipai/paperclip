import { useCallback, useEffect, useState } from "react";
import { useCompany } from "../context/CompanyContext";

const REFUSED_LIST_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 15_000];

export function useCompanyListRecovery({ enabled = true }: { enabled?: boolean } = {}) {
  const { companyListUnavailable, error, retryCompanies } = useCompany();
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
