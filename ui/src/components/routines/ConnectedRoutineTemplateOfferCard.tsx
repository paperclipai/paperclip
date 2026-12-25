import { useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  AcceptRoutineTemplateOfferInput,
  DeclineRoutineTemplateOfferInput,
  RecommendRoutineTemplateInteraction,
} from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { describeError } from "@/api/errors";
import { issuesApi } from "@/api/issues";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { queryKeys } from "@/lib/queryKeys";
import { routineTemplateDetailQueryOptions } from "@/lib/routine-templates-query";
import { experimentalSettingsQueryOptions } from "@/pages/records/records-queries";
import {
  RoutineTemplateOfferCard,
  type RoutineTemplateOfferAcceptedSummary,
} from "./RoutineTemplateOfferCard";

export interface ConnectedRoutineTemplateOfferCardProps {
  interaction: RecommendRoutineTemplateInteraction;
  /** Optional parent-provided handlers (e.g. from IssueDetail) — falls back to built-in mutations when omitted. */
  onAcceptRoutineTemplateOffer?: (
    interaction: RecommendRoutineTemplateInteraction,
    body: AcceptRoutineTemplateOfferInput,
  ) => Promise<RoutineTemplateOfferAcceptedSummary | void> | void;
  onDeclineRoutineTemplateOffer?: (
    interaction: RecommendRoutineTemplateInteraction,
    body?: DeclineRoutineTemplateOfferInput,
  ) => Promise<void> | void;
  onUndoDeclineRoutineTemplateOffer?: (
    interaction: RecommendRoutineTemplateInteraction,
  ) => Promise<void> | void;
}

/**
 * Live task/chat thread wrapper for `recommend_routine_template` interactions.
 * Hydrates live connection readiness, duplicate-install awareness, agents, and
 * projects for the company, and wires accept/decline/undo-decline mutations.
 */
export function ConnectedRoutineTemplateOfferCard({
  interaction,
  onAcceptRoutineTemplateOffer,
  onDeclineRoutineTemplateOffer,
  onUndoDeclineRoutineTemplateOffer,
}: ConnectedRoutineTemplateOfferCardProps) {
  const queryClient = useQueryClient();
  const isPending = interaction.status === "pending";
  const recommendingAgentId =
    interaction.createdByAgentId ?? interaction.payload.assigneeAgentId ?? null;

  const experimentalQuery = useQuery(experimentalSettingsQueryOptions());
  const enableInstallableRoutines =
    experimentalQuery.data?.enableInstallableRoutines === true;

  const recommendingAgentQuery = useQuery({
    queryKey: [...queryKeys.agents.detail(recommendingAgentId ?? ""), interaction.companyId],
    queryFn: () => agentsApi.get(recommendingAgentId!, interaction.companyId),
    enabled: enableInstallableRoutines && isPending && Boolean(recommendingAgentId),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const agentsQuery = useQuery({
    ...companyAgentsQuery(interaction.companyId),
    enabled: enableInstallableRoutines && isPending && Boolean(interaction.companyId),
  });

  const projectsQuery = useQuery({
    ...companyProjectsQuery(interaction.companyId),
    enabled: enableInstallableRoutines && isPending && Boolean(interaction.companyId),
  });

  // Fetches live connection readiness and duplicate-install awareness when Installable Routines is active.
  const templateDetailQuery = useQuery(
    routineTemplateDetailQueryOptions(
      interaction.companyId,
      interaction.payload.templateSlug,
      {
        enabled: enableInstallableRoutines && isPending,
      },
    ),
  );

  const settle = async (updated: RecommendRoutineTemplateInteraction) => {
    queryClient.setQueriesData<RecommendRoutineTemplateInteraction[]>(
      { queryKey: ["issues", "interactions"] },
      (current) =>
        current?.map((candidate) => (candidate.id === updated.id ? updated : candidate)),
    );
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["issues", "interactions"] }),
      queryClient.invalidateQueries({ queryKey: queryKeys.routines.list(interaction.companyId) }),
      queryClient.invalidateQueries({
        queryKey: queryKeys.routineTemplates.company(interaction.companyId),
      }),
    ]);
  };

  const acceptMutation = useMutation({
    mutationFn: async (
      input: AcceptRoutineTemplateOfferInput,
    ): Promise<RoutineTemplateOfferAcceptedSummary | void> => {
      if (onAcceptRoutineTemplateOffer) {
        return await onAcceptRoutineTemplateOffer(interaction, input);
      }
      const response = await issuesApi.acceptRoutineTemplateOffer(
        interaction.issueId,
        interaction.id,
        input,
      );
      await settle(response.interaction);
      const installed = response.installed;
      const routine = installed?.routine ?? response.routine;
      const routineId = routine?.id ?? response.interaction.result?.routineId;
      if (!routineId) return undefined;
      const isPaused =
        installed?.startPaused ??
        response.startPaused ??
        response.interaction.result?.startPaused ??
        routine?.status === "paused";
      return {
        routineId,
        routineTitle:
          routine?.title ??
          response.interaction.result?.routineTitle ??
          input.title ??
          interaction.payload.recommendedTitle,
        cadenceLabel:
          installed?.cadenceLabel ??
          response.cadenceLabel ??
          response.interaction.result?.cadenceLabel ??
          interaction.payload.cadenceLabel,
        status: isPaused ? "paused" : "active",
      };
    },
  });

  const declineMutation = useMutation({
    mutationFn: async () => {
      if (onDeclineRoutineTemplateOffer) {
        await onDeclineRoutineTemplateOffer(interaction);
        return;
      }
      const updated = await issuesApi.declineRoutineTemplateOffer(
        interaction.issueId,
        interaction.id,
      );
      await settle(updated);
    },
  });

  const undoDeclineMutation = useMutation({
    mutationFn: async () => {
      if (onUndoDeclineRoutineTemplateOffer) {
        await onUndoDeclineRoutineTemplateOffer(interaction);
        return;
      }
      const updated = await issuesApi.undoDeclineRoutineTemplateOffer(
        interaction.issueId,
        interaction.id,
      );
      await settle(updated);
    },
  });

  const agentOptions = useMemo(
    () =>
      (agentsQuery.data ?? [])
        .filter((agent) => agent.status !== "terminated")
        .map((agent) => ({
          id: agent.id,
          name: agent.name,
          role: agent.role,
          title: agent.title,
          icon: agent.icon,
          avatarUrl: agent.avatarUrl,
        })),
    [agentsQuery.data],
  );

  const projectOptions = useMemo(
    () =>
      (projectsQuery.data ?? []).map((project) => ({
        id: project.id,
        name: project.name,
      })),
    [projectsQuery.data],
  );

  const recommendingAgent = useMemo(() => {
    const data = recommendingAgentQuery.data;
    if (!data) return null;
    return {
      id: data.id,
      name: data.name,
      role: data.role,
      title: data.title,
      icon: data.icon,
      avatarUrl: data.avatarUrl,
    };
  }, [recommendingAgentQuery.data]);

  if (!enableInstallableRoutines) {
    return null;
  }

  return (
    <RoutineTemplateOfferCard
      interaction={interaction}
      recommendingAgent={recommendingAgent}
      agents={agentOptions}
      projects={projectOptions}
      connections={templateDetailQuery.data?.connections}
      connectionsLoading={isPending && templateDetailQuery.isLoading}
      connectionsError={isPending && templateDetailQuery.isError}
      detailInstructions={templateDetailQuery.data?.instructions ?? null}
      installedRoutines={templateDetailQuery.data?.installedRoutines}
      onAccept={async (input) => {
        try {
          return await acceptMutation.mutateAsync(input);
        } catch (error) {
          throw new Error(
            describeError(error, { action: "install this routine" }).body,
          );
        }
      }}
      onDecline={async () => {
        try {
          await declineMutation.mutateAsync();
        } catch (error) {
          throw new Error(
            describeError(error, { action: "decline this recommendation" }).body,
          );
        }
      }}
      onUndoDecline={async () => {
        try {
          await undoDeclineMutation.mutateAsync();
        } catch (error) {
          throw new Error(
            describeError(error, { action: "restore this recommendation" }).body,
          );
        }
      }}
    />
  );
}
