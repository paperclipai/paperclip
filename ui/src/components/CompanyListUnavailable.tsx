import { useCompany } from "../context/CompanyContext";
import { useCompanyListRecovery } from "../hooks/useCompanyListRecovery";
import { QueryErrorState } from "./QueryView";

// Not the server's 401/403: that copy says the user lacks permission and hides
// Retry, and a refused list is worth asking for again.
const LIST_REFUSED = new Error("Paperclip refused the request. It may be busy, so this page will keep trying.");

/**
 * Shown where a page needs a company and the list could not be read. It takes
 * the place of onboarding there: an unknown list is not an empty one, and
 * onboarding would let the user create a duplicate organization.
 */
export function CompanyListUnavailable() {
  const { error } = useCompany();
  const { retry, retrying } = useCompanyListRecovery();
  return (
    <QueryErrorState
      error={error ?? LIST_REFUSED}
      size="page"
      action="load your organizations"
      onRetry={() => void retry()}
      retrying={retrying}
    />
  );
}
