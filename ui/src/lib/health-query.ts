import { queryOptions } from "@tanstack/react-query";
import { healthApi } from "@/api/health";
import { queryKeys } from "@/lib/queryKeys";

export function healthQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.health,
    queryFn: () => healthApi.get(),
  });
}
