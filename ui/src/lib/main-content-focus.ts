function isInOpenLayerOf(mainElement: HTMLElement, activeElement: HTMLElement): boolean {
  const layer = activeElement.closest<HTMLElement>('[data-state="open"][id]');
  return Boolean(layer) && Array.from(mainElement.querySelectorAll("[aria-controls]"))
    .some((trigger) => trigger.getAttribute("aria-controls") === layer!.id);
}

export function shouldFocusMainContentAfterNavigation(
  mainElement: HTMLElement | null,
  activeElement: Element | null,
): boolean {
  if (!(mainElement instanceof HTMLElement)) return false;
  if (!(activeElement instanceof HTMLElement)) return true;
  if (!document.contains(activeElement)) return true;
  if (activeElement === document.body || activeElement === document.documentElement) return true;
  return !mainElement.contains(activeElement) && !isInOpenLayerOf(mainElement, activeElement);
}

export function scheduleMainContentFocus(mainElement: HTMLElement | null): () => void {
  if (!(mainElement instanceof HTMLElement)) return () => {};

  const frame = window.requestAnimationFrame(() => {
    if (!shouldFocusMainContentAfterNavigation(mainElement, document.activeElement)) return;
    mainElement.focus({ preventScroll: true });
  });

  return () => window.cancelAnimationFrame(frame);
}
