function connect(source: HTMLElement, destination: HTMLElement) {
  const viewport = source.closest<HTMLElement>(".task-chat-scroll-viewport");
  const title = source.querySelector<HTMLElement>('[data-slot="task-detail-title"]');
  const identity = source.querySelector<HTMLElement>('[data-slot="task-detail-identity"]');
  const compact = destination.querySelector<HTMLElement>('[data-slot="task-compact-heading"]');
  const meta = [...destination.querySelectorAll<HTMLElement>('[data-slot="task-compact-meta"]')];
  if (!viewport || !title || !identity || !compact || !meta.length) return;

  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  let paint: () => void;

  // Measure in scroll coordinates so the entrance animation cancels out.
  // Only the final line of a wrapped title drives the compact heading.
  const measure = () => {
    const origin = viewport.getBoundingClientRect().top - viewport.scrollTop;
    const heading = title.getBoundingClientRect();
    const line = parseFloat(getComputedStyle(title.querySelector("h2") ?? title).lineHeight) || heading.height;
    const bottom = heading.bottom - origin;
    const midpoint = bottom - line / 2;
    const identityTop = identity.getBoundingClientRect().top - origin;
    let previous = -1;

    paint = () => {
      const scroll = Math.max(0, Math.min(viewport.scrollTop, identityTop));
      if (previous === scroll) return;
      previous = scroll;
      const t = reduce?.matches || !line
        ? Number(scroll >= midpoint)
        : Math.min(1, Math.max(0, (scroll - midpoint) / (line * 0.65) + 0.5));
      const opacity = t * t * (3 - 2 * t);
      compact.style.visibility = t > 0 ? "visible" : "";
      compact.style.opacity = String(opacity);
      compact.style.transform = t > 0 && t < 1 ? `translateY(${50 * (1 - t) ** 2}%)` : "";
      // Expose only one heading and status picker to keyboard and screen reader users.
      compact.inert = t < 1;
      title.classList.toggle("invisible", t === 1);

      const showMeta = scroll >= identityTop;
      identity.style.visibility = showMeta ? "hidden" : "";
      for (const node of meta) node.style.visibility = showMeta ? "visible" : "";
    };
    paint();
  };

  measure();
  const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
  for (const node of [viewport, source, title, identity]) observer?.observe(node);
  const update = () => paint();
  viewport.addEventListener("scroll", update, { passive: true });
  reduce?.addEventListener?.("change", measure);
  return () => {
    observer?.disconnect();
    viewport.removeEventListener("scroll", update);
    reduce?.removeEventListener?.("change", measure);
    title.classList.remove("invisible");
    compact.inert = false;
    compact.style.opacity = compact.style.transform = "";
    compact.style.visibility = identity.style.visibility = "";
    for (const node of meta) node.style.visibility = "";
  };
}

export function createTaskHeaderMotion() {
  let source: HTMLElement | null = null;
  let destination: HTMLElement | null = null;
  let cleanup: (() => void) | undefined;
  function sync() {
    cleanup?.();
    cleanup = source && destination ? connect(source, destination) : undefined;
  }
  return {
    source(node: HTMLElement | null) { source = node; sync(); },
    destination(node: HTMLElement | null) { destination = node; sync(); },
  };
}
