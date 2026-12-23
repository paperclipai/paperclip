function progress(value: number, from: number, to: number) {
  const t = Math.max(0, Math.min(1, (value - from) / (to - from)));
  return t * t * (3 - 2 * t);
}

function connect(source: HTMLElement, destination: HTMLElement) {
  const viewport = source.closest<HTMLElement>(".task-chat-scroll-viewport");
  const title = source.querySelector<HTMLElement>('[data-slot="task-detail-title"]');
  const status = source.querySelector<HTMLElement>('[data-slot="task-detail-status"]');
  const metadata = source.querySelector<HTMLElement>('[data-slot="task-detail-metadata"]');
  const bar = destination.closest<HTMLElement>("[data-task-header]");
  const separator = destination.querySelector<HTMLElement>('[data-slot="task-separator"]');
  const compactTitle = destination.querySelector<HTMLElement>('[data-slot="task-compact-title"]');
  const compactStatus = destination.querySelector<HTMLElement>('[data-slot="task-compact-status"]');
  const identifier = destination.querySelector<HTMLElement>('[data-slot="task-compact-meta"]');
  if (!viewport || !title || !status || !metadata || !bar ||
      !separator || !compactTitle || !compactStatus || !identifier) return;

  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  let paint: () => void;

  const main = source.closest("main");
  const measure = () => {
    const top = viewport.scrollTop;
    const viewportTop = viewport.getBoundingClientRect().top;
    const barBottom = bar.getBoundingClientRect().bottom;
    const mainTop = main?.getBoundingClientRect().top ?? barBottom;
    const entrance = mainTop - barBottom;
    const heading = title.getBoundingClientRect();
    const icon = status.getBoundingClientRect();
    const end = compactTitle.parentElement!.getBoundingClientRect();
    const iconEnd = compactStatus.parentElement!.getBoundingClientRect();
    const titleY = heading.top + top - entrance + heading.height / 2 - (end.top + end.height / 2);
    const iconY = icon.top + top - entrance + icon.height / 2 - (iconEnd.top + iconEnd.height / 2);
    const titleBottom = heading.bottom + top - viewportTop;
    const metaBottom = icon.bottom + top - viewportTop;
    const titleEdge = heading.top + top - viewportTop;
    const metaEdge = metadata.getBoundingClientRect().top + top - viewportTop;
    const headingText = title.querySelector("h2");
    const style = headingText && getComputedStyle(headingText);
    const scaleY = style ? parseFloat(style.fontSize) / parseFloat(getComputedStyle(compactTitle).fontSize) : 1;
    const textWidth = headingText && style
      ? headingText.offsetWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
      : 0;
    const scaleX = textWidth && compactTitle.offsetWidth ? textWidth / compactTitle.offsetWidth : scaleY;
    const line = style ? parseFloat(style.lineHeight) : heading.height;
    const fits = heading.height <= Math.ceil(line) && compactTitle.scrollWidth <= compactTitle.clientWidth;
    const canMove = !reduce?.matches && style && fits
      && viewportTop <= mainTop + 1;
    const travel = Math.max(metaBottom, iconY);
    let previous = -1;
    let distance = 0;

    paint = () => {
      const scroll = Math.max(0, Math.min(viewport.scrollTop, travel));
      if (scroll === previous) return;
      if (scroll > 0 && previous <= 0) {
        distance = Math.min(viewport.scrollHeight - viewport.clientHeight, travel);
      }
      previous = scroll;
      const moving = canMove && scroll > 0 && distance >= titleBottom;
      const amount = distance ? Math.min(1, scroll / distance) : 0;
      const titleProgress = moving ? progress(amount, 0, 0.82) : Number(scroll > 0 && scroll >= titleEdge);
      const statusProgress = moving ? progress(amount, 0.03, 1) : Number(scroll > 0 && scroll >= metaEdge);
      const metaProgress = moving ? progress(amount, 0.5, 0.76) : statusProgress;
      const showTitle = moving || titleProgress > 0;
      const showStatus = moving || statusProgress > 0;

      title.style.visibility = showTitle && headingText ? "hidden" : "";
      status.style.visibility = showStatus ? "hidden" : "";
      metadata.style.opacity = String(1 - metaProgress);
      metadata.style.visibility = metaProgress === 1 ? "hidden" : "";
      compactTitle.style.pointerEvents = moving && amount < 1 ? "none" : "";
      compactTitle.style.visibility = showTitle ? "visible" : "hidden";
      compactStatus.style.visibility = showStatus ? "visible" : "hidden";
      separator.style.opacity = String(moving ? progress(amount, 0.18, 0.63) : titleProgress);
      identifier.style.visibility = metaProgress ? "visible" : "hidden";
      identifier.style.opacity = String(metaProgress);
      identifier.style.transform = moving && metaProgress < 1 ? `translateY(${(1 - metaProgress) * 60}%)` : "";
      const rule = moving ? 1 - progress(amount, 0.13, 0.33) + progress(amount, 0.72, 0.97) : 1;
      bar.style.borderBottomColor = rule < 1 ? `color-mix(in srgb, var(--border) ${rule * 100}%, transparent)` : "";

      if (moving && amount < 1) {
        const remaining = 1 - titleProgress;
        const x = (heading.left - end.left) * remaining;
        const y = (titleY - (heading.height - line) / 2) * remaining;
        const iconProgress = progress(amount, 0, 0.7);
        compactStatus.style.transform = `translate(${(icon.left - iconEnd.left) * (1 - iconProgress)}px, ${iconY * (1 - statusProgress)}px)`;
        compactTitle.style.transform = `translate(${x}px, ${y}px) scale(${1 + (scaleX - 1) * remaining}, ${1 + (scaleY - 1) * remaining})`;
      } else {
        compactTitle.style.transform = "";
        compactStatus.style.transform = "";
      }
    };
    paint();
  };

  measure();
  const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
  for (const node of [viewport, source, title, status, destination, compactTitle, identifier]) {
    observer?.observe(node);
  }
  const update = () => paint();
  viewport.addEventListener("scroll", update, { passive: true });
  reduce?.addEventListener?.("change", measure);
  return () => {
    observer?.disconnect();
    viewport.removeEventListener("scroll", update);
    reduce?.removeEventListener?.("change", measure);
    title.style.visibility = status.style.visibility = metadata.style.visibility = "";
    compactTitle.style.pointerEvents = "";
    metadata.style.opacity = bar.style.borderBottomColor = "";
    for (const node of [compactTitle, compactStatus, separator, identifier]) {
      node.style.visibility = node.style.transform = node.style.opacity = "";
    }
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
