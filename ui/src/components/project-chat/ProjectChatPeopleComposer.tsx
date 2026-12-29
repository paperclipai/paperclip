import { useCallback, useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { projectsApi } from "@/api/projects";
import { TaskChatComposer } from "@/components/task-chat/TaskChatComposer";
import { useToastActions } from "@/context/ToastContext";
import { loadDraft, saveDraft } from "@/lib/composer-draft";
import { classifySendFailure } from "@/lib/pending-send";
import { queryKeys } from "@/lib/queryKeys";
import { createUuid } from "@/lib/uuid";
import { useProjectChatIdentity, useProjectChatRecipient } from "./project-chat-room";

interface Attempt {
  id: string;
  body: string;
}

function loadAttempt(key: string): Attempt | null {
  try {
    const value = JSON.parse(window.sessionStorage.getItem(key) ?? "null") as Attempt | null;
    return value && typeof value.id === "string" && typeof value.body === "string" ? value : null;
  } catch {
    return null;
  }
}

function saveAttempt(key: string, attempt: Attempt | null) {
  try {
    if (attempt) window.sessionStorage.setItem(key, JSON.stringify(attempt));
    else window.sessionStorage.removeItem(key);
  } catch {
    return;
  }
}

function ignoreRunSettings() {}

export function ProjectChatPeopleComposer({ mobile }: { mobile: boolean }) {
  const identity = useProjectChatIdentity();
  const draftKey = useProjectChatRecipient()?.draftKey ?? "";
  const attemptKey = `${draftKey}:attempt`;
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const [value, setValue] = useState(() => loadDraft(draftKey));
  const [attempt, setAttempt] = useState(() => loadAttempt(attemptKey));
  const keepAttempt = (next: Attempt | null) => {
    setAttempt(next);
    saveAttempt(attemptKey, next);
  };
  useEffect(() => saveDraft(draftKey, value), [draftKey, value]);

  const refuseFiles = useCallback(() => {
    pushToast({ title: "Files can't be sent to people only", body: "Send the file to an agent. Everyone in the project can open it from the chat.", tone: "error" });
  }, [pushToast]);

  if (!identity) return null;
  const { companyId, projectId } = identity;
  const send = async (submitted: string) => {
    const body = submitted.trim();
    const current = attempt?.body === body ? attempt : { id: createUuid(), body };
    keepAttempt(current);
    try {
      await projectsApi.postChatMessage(projectId, { body, clientRequestId: current.id });
    } catch (error) {
      if (classifySendFailure(error) === "rejected") keepAttempt(null);
      throw error;
    }
    keepAttempt(null);
    setValue((current) => (current.startsWith(submitted) ? current.slice(submitted.length).trimStart() : current));
    void queryClient.invalidateQueries({ queryKey: queryKeys.projectChat.timeline(companyId, projectId) });
  };
  return (
    <TaskChatComposer
      workMode="standard"
      mobile={mobile}
      placeholder="Message the people in this project"
      creation={{
        value,
        onChange: (next) => {
          setValue(next);
          if (!next.trim()) keepAttempt(null);
        },
        awaitingConfirmation: attempt !== null,
        onSubmit: send,
        submitLabel: "Send",
        errorAction: "send the message",
        onSelectFiles: refuseFiles,
        runSettings: null,
        onRunSettingsChange: ignoreRunSettings,
      }}
    />
  );
}
