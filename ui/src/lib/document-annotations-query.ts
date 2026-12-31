import { queryOptions } from "@tanstack/react-query";
import { documentAnnotationsApi, type DocumentAnnotationTarget } from "@/api/document-annotations";
import { queryKeys } from "@/lib/queryKeys";

export function documentAnnotationsQuery(target: DocumentAnnotationTarget) {
  return queryOptions({
    queryKey: target.kind === "routine"
      ? queryKeys.routines.documentAnnotations(target.routineId, target.documentKey, "all")
      : queryKeys.issues.documentAnnotations(target.issueId, target.documentKey, "all"),
    queryFn: ({ signal }) =>
      documentAnnotationsApi.listForTarget(target, { status: "all", includeComments: true }, { signal }),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}
