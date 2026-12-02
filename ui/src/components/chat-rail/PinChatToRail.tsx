import { Pin } from "lucide-react";
import { useAccountIdentity } from "@/api/companies-query";
import { Button } from "@/components/ui/button";
import { useToastActions } from "@/context/ToastContext";
import { useChatRailPins } from "./useChatRailPins";

export function PinChatToRail({ companyId, issueId }: { companyId: string; issueId: string }) {
  const { current, userId } = useAccountIdentity();
  return current ? <PinButton key={userId} companyId={companyId} issueId={issueId} userId={userId} /> : null;
}

function PinButton({ companyId, issueId, userId }: { companyId: string; issueId: string; userId: string | null }) {
  const { preferences, pin } = useChatRailPins(companyId, userId);
  const { pushToast } = useToastActions();
  const pinned = preferences.data?.pinnedIds.includes(issueId) ?? false;
  return (
    <Button type="button" size="sm" variant="ghost" disabled={pinned || pin.isPending} onClick={() => pin.mutate({
      issueId, pinned: true,
    }, {
      onError: error => pushToast({ title: "Couldn’t pin chat", body: error.message, tone: "error" }),
    })}>
      <Pin aria-hidden />
      {pinned ? "Pinned to rail" : "Pin to rail"}
    </Button>
  );
}
