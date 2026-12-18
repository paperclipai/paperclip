export function appGalleryPluginKey(slug: string): string {
  return `gallery:${slug}`;
}

export function appPluginHref(pluginKey: string): string {
  return `/apps/plugin/${encodeURIComponent(pluginKey)}`;
}
