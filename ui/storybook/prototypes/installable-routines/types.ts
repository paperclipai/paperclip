export type {
  InstallRoutineTemplateInput,
  InstallRoutineTemplateResult,
  RecommendRoutineTemplateInteraction,
  RecommendRoutineTemplatePayload,
  RecommendRoutineTemplateResult,
  RoutineTemplateCategory,
  RoutineTemplateConnectionStatus,
  RoutineTemplateDetail,
  RoutineTemplateIcon,
  RoutineTemplateInstalledCopy,
  RoutineTemplateSchedule,
  RoutineTemplateSetupField,
  RoutineTemplateSetupFieldOption,
  RoutineTemplateSummary,
} from "@paperclipai/shared";
export type {
  RoutineTemplateAgentOption,
  RoutineTemplateProjectOption,
} from "@/components/routines/routine-template-helpers";

export interface InstalledCompanyRoutine {
  id: string;
  title: string;
  cadenceLabel: string;
  agentId: string;
  projectName: string | null;
  status: "active" | "paused";
  lastRunLabel: string;
  templateKey?: string | null;
}
