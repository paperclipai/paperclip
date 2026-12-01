import { useEffect, useId, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Camera, LoaderCircle, Save, Trash2 } from "lucide-react";
import type { AuthSession, CurrentUserProfile, UpdateCurrentUserProfile } from "@paperclipai/shared";
import { authApi } from "@/api/auth";
import { useAccountBoundMutation } from "@/hooks/useAccountBoundMutation";
import { assetsApi } from "@/api/assets";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { queryKeys } from "../lib/queryKeys";
import { InboxAgentPolicyControl } from "@/components/InboxAgentPolicyControl";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { SettingsGroup, SettingsPage, SettingsPageHeader, SettingsRow } from "@/components/settings/SettingsGroup";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { describeError } from "@/api/errors";

function deriveInitials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0]?.[0] ?? ""}${parts[parts.length - 1]?.[0] ?? ""}`.toUpperCase();
  return name.slice(0, 2).toUpperCase();
}

export function ProfileSettings() {
  const { setBreadcrumbs } = useBreadcrumbs();
  const { selectedCompanyId, selectedCompany } = useCompany();
  const queryClient = useQueryClient();
  const avatarInputId = useId();
  const avatarInputRef = useRef<HTMLInputElement | null>(null);
  // Unedited fields show the session's saved values from the first frame; a
  // restored session must not render an empty name until an effect fills it.
  const [nameDraft, setName] = useState<string | null>(null);
  const [imageDraft, setImage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const sessionQuery = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
  });
  const sessionView = useQueryView(sessionQuery);
  const name = nameDraft ?? sessionQuery.data?.user.name ?? "";
  const image = imageDraft ?? sessionQuery.data?.user.image ?? "";

  useEffect(() => {
    setBreadcrumbs([
      { label: "Settings", href: "/company/settings" },
      { label: "Profile" },
    ]);
  }, [setBreadcrumbs]);

  useEffect(() => {
    setName(null);
    setImage(null);
  }, [sessionQuery.data]);

  function syncSessionProfile(profile: CurrentUserProfile) {
    queryClient.setQueryData<AuthSession | null>(queryKeys.auth.session, (current) => {
      if (!current) return current;
      return {
        ...current,
        user: {
          ...current.user,
          ...profile,
        },
      };
    });
  }

  // A restored session can show one account while the cookie belongs to
  // another, and the server saves for the cookie's user. Account-bound
  // mutations wait for a verified session and abort if the user changed.
  async function persistProfile(input: UpdateCurrentUserProfile, assertCurrentAccount: () => void) {
    assertCurrentAccount();
    const profile = await authApi.updateProfile(input);
    assertCurrentAccount();
    syncSessionProfile(profile);
    return profile;
  }

  function resolveProfileName() {
    return name.trim() || sessionQuery.data?.user.name || "Board";
  }

  const updateMutation = useAccountBoundMutation({
    mutationFn: (input: UpdateCurrentUserProfile, { assertCurrentAccount }) => persistProfile(input, assertCurrentAccount),
    onSuccess: (profile) => {
      setActionError(null);
      setName(profile.name ?? "");
      setImage(profile.image ?? "");
    },
    onError: (error) => {
      setActionError(describeError(error).body);
    },
  });

  const uploadAvatarMutation = useAccountBoundMutation({
    mutationFn: async (file: File, { assertCurrentAccount }) => {
      if (!selectedCompanyId) {
        throw new Error("Select an organization before uploading a profile avatar.");
      }

      const asset = await assetsApi.uploadImage(
        selectedCompanyId,
        file,
        `profiles/${sessionQuery.data?.user.id ?? "board-user"}`,
      );
      return persistProfile({ name: resolveProfileName(), image: asset.contentPath }, assertCurrentAccount);
    },
    onSuccess: (profile) => {
      setActionError(null);
      setName(profile.name ?? "");
      setImage(profile.image ?? "");
    },
    onError: (error) => {
      setActionError(describeError(error).body);
    },
  });

  const removeAvatarMutation = useAccountBoundMutation({
    mutationFn: (_input, { assertCurrentAccount }) => persistProfile({ name: resolveProfileName(), image: null }, assertCurrentAccount),
    onSuccess: (profile) => {
      setActionError(null);
      setName(profile.name ?? "");
      setImage(profile.image ?? "");
    },
    onError: (error) => {
      setActionError(describeError(error).body);
    },
  });

  if (sessionQuery.isLoading || sessionView.kind === "reconnecting") {
    return <div className="text-sm text-muted-foreground">Loading profile...</div>;
  }

  if (sessionView.kind === "error") {
    return (
      <QueryErrorState
        size="page"
        error={sessionQuery.error}
        action="load your profile"
        onRetry={sessionView.retry}
        retrying={sessionView.isFetching}
      />
    );
  }

  if (!sessionQuery.data) {
    return <div className="text-sm text-destructive">Failed to load profile.</div>;
  }

  const currentName = name.trim() || sessionQuery.data.user.name || "Board";
  const currentImage = image.trim() || null;
  const initials = deriveInitials(currentName);
  const isSavingProfile = updateMutation.isPending || uploadAvatarMutation.isPending || removeAvatarMutation.isPending;
  const uploadHint = selectedCompany
    ? `Stored in Paperclip file storage for ${selectedCompany.name}.`
    : "Select an organization to upload an avatar into Paperclip storage.";

  return (
    <SettingsPage className="min-w-0">
      <SettingsPageHeader
        title="Profile"
        description="How your account appears in the sidebar and other board surfaces."
      />

      {actionError ? (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          {actionError}
        </div>
      ) : null}

      <SettingsGroup title="Photo">
        <div data-slot="settings-row" className="flex flex-wrap items-center gap-5 px-5 py-4">
          <label
            htmlFor={avatarInputId}
            className="group relative inline-block w-fit shrink-0 cursor-pointer rounded-full focus-within:outline-none focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2 focus-within:ring-offset-background"
          >
            <input
              ref={avatarInputRef}
              id={avatarInputId}
              type="file"
              accept="image/*"
              className="sr-only"
              disabled={!selectedCompanyId || isSavingProfile}
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (!file) return;
                uploadAvatarMutation.mutate(file);
                event.target.value = "";
              }}
            />
            <span className="absolute inset-0 z-10 rounded-full bg-black/0 transition-colors group-hover:bg-black/14 group-focus-within:bg-black/14" />
            <Avatar size="lg" className="data-[size=lg]:size-16">
              {currentImage ? <AvatarImage src={currentImage} alt={currentName} /> : null}
              <AvatarFallback>{initials}</AvatarFallback>
            </Avatar>
          </label>
          <div className="flex min-w-0 flex-1 basis-60 flex-col gap-1">
            <span className="truncate text-sm text-foreground">{currentName}</span>
            <span className="truncate text-(length:--text-compact) text-muted-foreground">
              {sessionQuery.data.user.email ?? "No email"}
            </span>
            <span className="text-(length:--text-compact) leading-normal text-muted-foreground">
              Click the photo to upload a new one. {uploadHint}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => avatarInputRef.current?.click()}
              disabled={!selectedCompanyId || isSavingProfile}
            >
              {uploadAvatarMutation.isPending ? <LoaderCircle className="size-4 animate-spin" /> : <Camera className="size-4" />}
              {currentImage ? "Change photo" : "Upload photo"}
            </Button>
            {currentImage ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => removeAvatarMutation.mutate()}
                disabled={isSavingProfile}
              >
                {removeAvatarMutation.isPending ? <LoaderCircle className="size-4 animate-spin" /> : <Trash2 className="size-4" />}
                Remove
              </Button>
            ) : null}
          </div>
        </div>
      </SettingsGroup>

      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          updateMutation.mutate({ name: resolveProfileName(), image: image.trim() || null });
        }}
      >
        <SettingsGroup title="Account">
          <SettingsRow
            label="Display name"
            htmlFor="profile-name"
            description="Shown in the sidebar account footer and comment author surfaces."
            stacked
          >
            <Input
              id="profile-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={120}
              placeholder="Board"
            />
          </SettingsRow>
          <SettingsRow
            label="Email"
            htmlFor="profile-email"
            description="Email is managed by your auth session and is read-only here."
            stacked
          >
            <Input
              id="profile-email"
              value={sessionQuery.data.user.email ?? ""}
              readOnly
              disabled
            />
          </SettingsRow>
        </SettingsGroup>
        <div className="flex justify-end">
          <Button type="submit" disabled={isSavingProfile || !name.trim()}>
            {updateMutation.isPending ? <LoaderCircle className="size-4 animate-spin" /> : <Save className="size-4" />}
            {updateMutation.isPending ? "Saving..." : "Save profile"}
          </Button>
        </div>
      </form>

      <InboxAgentPolicyControl companyId={selectedCompanyId} />
    </SettingsPage>
  );
}
