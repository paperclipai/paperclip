import { useCompany } from "../context/CompanyContext";
import { useCompanyListRecovery } from "../hooks/useCompanyListRecovery";
import { QueryErrorState } from "./QueryView";

const LIST_REFUSED = new Error("Paperclip refused the request. It may be busy, so this page will keep trying.");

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
