import { useQuery } from "@tanstack/react-query";
import { publicMcpApi } from "@/api/publicMcp";

export function usePublicMcpStatus() {
  return useQuery({ queryKey: ["public-mcp-status"], queryFn: publicMcpApi.status });
}
