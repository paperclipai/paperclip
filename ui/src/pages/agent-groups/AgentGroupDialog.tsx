import { type FormEvent, useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import {
  AGENT_GROUP_DESCRIPTION_MAX_LENGTH,
  AGENT_GROUP_MEMBER_LIMIT,
  AGENT_GROUP_NAME_MAX_LENGTH,
  type AgentGroup,
} from "@paperclipai/shared";
import { agentGroupsApi } from "@/api/agentGroups";
import { describeError } from "@/api/errors";
import { AgentMultiSelect, type AgentMultiSelectOption } from "@/components/AgentMultiSelect";
import { InlineBanner } from "@/components/InlineBanner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useToast } from "@/context/ToastContext";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { agentCountLabel } from "./agent-group-identity";
import { useAgentGroupMutations } from "./useAgentGroupMutations";

function sameAgents(left: Set<string>, right: string[]) {
  return left.size === right.length && right.every((agentId) => left.has(agentId));
}

export function AgentGroupDialog({
  companyId,
  group,
  agents,
  open,
  onOpenChange,
}: {
  companyId: string;
  group: AgentGroup | null;
  agents: AgentMultiSelectOption[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { pushToast } = useToast();
  const { refresh, connectionIdsOf } = useAgentGroupMutations(companyId);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [selectedAgentIds, setSelectedAgentIds] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName(group?.name ?? "");
    setDescription(group?.description ?? "");
    setSelectedAgentIds(new Set(group?.agentIds ?? []));
    setError(null);
  }, [group, open]);

  const saveMutation = useMutation({
    mutationFn: async () => {
      const trimmedName = name.trim();
      const trimmedDescription = description.trim() || null;
      const agentIds = [...selectedAgentIds];
      if (!group) {
        return agentGroupsApi.create(companyId, { name: trimmedName, description: trimmedDescription, agentIds });
      }
      let saved = group;
      if (trimmedName !== group.name || trimmedDescription !== group.description) {
        saved = await agentGroupsApi.update(group.id, { name: trimmedName, description: trimmedDescription });
      }
      if (!sameAgents(selectedAgentIds, group.agentIds)) {
        saved = await agentGroupsApi.replaceMembers(group.id, agentIds);
      }
      return saved;
    },
    onMutate: () => setError(null),
    onSuccess: (saved) => {
      refresh(connectionIdsOf(saved));
      pushToast({ title: group ? "Group saved" : "Group created", body: saved.name, tone: "success" });
      onOpenChange(false);
    },
    onError: (cause) => {
      setError(describeError(cause).body);
      if (group) refresh(connectionIdsOf(group));
    },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim()) return;
    saveMutation.mutate();
  }

  const tooManyAgents = selectedAgentIds.size > AGENT_GROUP_MEMBER_LIMIT;
  const pending = saveMutation.isPending;

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!pending) onOpenChange(next); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{group ? "Edit group" : "New group"}</DialogTitle>
          <DialogDescription>
            Agents in a group get every connection you assign to the group.
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={submit}>
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Name</span>
            <Input
              className={ANALYTICS_MASK_CLASS}
              value={name}
              maxLength={AGENT_GROUP_NAME_MAX_LENGTH}
              onChange={(event) => setName(event.target.value)}
              placeholder="Release agents"
              required
              autoFocus
            />
          </label>
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Description (optional)</span>
            <textarea
              className={`min-h-16 w-full rounded-md border border-input bg-background px-3 py-2 text-base md:text-sm ${ANALYTICS_MASK_CLASS}`}
              value={description}
              maxLength={AGENT_GROUP_DESCRIPTION_MAX_LENGTH}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="What these agents do together."
            />
          </label>
          <div className="space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Agents</span>
            <AgentMultiSelect
              agents={agents}
              selectedAgentIds={selectedAgentIds}
              disabled={pending}
              triggerLabel={selectedAgentIds.size === 0 ? "Choose agents" : `${agentCountLabel(selectedAgentIds.size)} selected`}
              emptyMessage="No agents yet."
              onChange={setSelectedAgentIds}
            />
            {group && group.connections.length > 0 ? (
              <p className="text-xs text-muted-foreground">
                Agents you add get this group's connections. Agents you remove lose the access this group gave them.
              </p>
            ) : null}
          </div>
          {tooManyAgents ? (
            <InlineBanner tone="warning" compact>
              {`A group can have ${AGENT_GROUP_MEMBER_LIMIT} agents or fewer.`}
            </InlineBanner>
          ) : null}
          {error ? (
            <InlineBanner tone="warning" compact>
              {error}
            </InlineBanner>
          ) : null}
          <DialogFooter className="flex-row items-center justify-between sm:justify-between">
            <Button type="button" variant="ghost" disabled={pending} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending || !name.trim() || tooManyAgents}>
              {pending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              {group ? "Save group" : "Create group"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
