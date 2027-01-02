import { queryOptions } from "@tanstack/react-query";
import { documentAnnotationsApi, type DocumentAnnotationTarget } from "@/api/document-annotations";
import { queryKeys } from "@/lib/queryKeys";

export function documentAnnotationsQueryKey(target: DocumentAnnotationTarget) {
  switch (target.kind) {
    case "routine":
      return queryKeys.routines.documentAnnotations(target.routineId, target.documentKey, "all");
    case "record":
      return queryKeys.records.documentAnnotations(target.recordId, target.documentKey, "all");
    case "issue":
      return queryKeys.issues.documentAnnotations(target.issueId, target.documentKey, "all");
  }
}

export function documentAnnotationsQuery(target: DocumentAnnotationTarget) {
  return queryOptions({
    queryKey: documentAnnotationsQueryKey(target),
    queryFn: ({ signal }) =>
      documentAnnotationsApi.listForTarget(target, { status: "all", includeComments: true }, { signal }),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}
