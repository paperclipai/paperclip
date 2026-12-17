import type { SubscriptionCostReport, UpdateSubscriptionPrice } from "@paperclipai/shared";
import { api, type RequestOptions } from "./client";

export const subscriptionsApi = {
  report(companyId: string, from?: string, to?: string, options?: RequestOptions) {
    const query = new URLSearchParams();
    if (from) query.set("from", from);
    if (to) query.set("to", to);
    if (!from && !to) query.set("period", "all");
    return api.get<SubscriptionCostReport>(`/companies/${companyId}/costs/subscriptions?${query}`, options);
  },
  refresh: (companyId: string, options?: { manual?: boolean; force?: boolean }) =>
    api.post<{ status: "accepted" | "skipped" | string }>(
      `/companies/${companyId}/costs/subscriptions/refresh`,
      options?.manual || options?.force
        ? { ...(options.manual ? { manual: true } : {}), ...(options.force ? { force: true } : {}) }
        : {},
    ),
  update: (companyId: string, id: string, input: UpdateSubscriptionPrice) =>
    api.patch(`/companies/${companyId}/costs/subscriptions/${id}`, input),
  link: (companyId: string, id: string, targetId: string, expectedRevision: number, targetRevision: number) =>
    api.post(`/companies/${companyId}/costs/subscriptions/${id}/link`, { targetId, expectedRevision, targetRevision }),
};
