import type { ReactNode } from "react";
import { getCatalogConnectableAppDefinition } from "@paperclipai/shared";
import { Navigate, useParams } from "@/lib/router";
import { appGalleryPluginKey, appPluginHref } from "./app-plugin-routes";

export function resolveKnownAppSlugHref(candidate: string | undefined): string | null {
  const normalized = candidate?.trim().toLowerCase();
  if (!normalized) return null;
  const definition = getCatalogConnectableAppDefinition(normalized);
  if (!definition) return null;
  return appPluginHref(appGalleryPluginKey(definition.slug));
}

export function AppConnectionOrSlugRoute({ fallback }: { fallback: ReactNode }) {
  const { connectionId } = useParams<{ connectionId: string }>();
  const galleryHref = resolveKnownAppSlugHref(connectionId);
  if (galleryHref) {
    return <Navigate to={galleryHref} replace />;
  }
  return <>{fallback}</>;
}
