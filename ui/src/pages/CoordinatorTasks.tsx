import type { ReactNode } from "react";
import { CanonicalTasksView } from "@/components/CanonicalTasksView";

/** Coordinator's existing IA and attention feed, rendered with the production
 * components reviewed in Design proposals / Pages / Tasks. */
export function CoordinatorTasks({ viewControl }: { viewControl?: ReactNode } = {}) {
  return <CanonicalTasksView viewControl={viewControl} />;
}
