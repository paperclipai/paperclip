import { useQuery } from "@tanstack/react-query";
import { publicMcpApi } from "@/api/publicMcp";

export function usePublicMcpEnabled(): boolean | undefined {
  return useQuery({ queryKey: ["public-mcp-status"], queryFn: publicMcpApi.status }).data?.enabled;
}
