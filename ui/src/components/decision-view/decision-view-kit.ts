/**
 * Pre-injected Paperclip Decision View CSS micro-kit.
 *
 * Automatically injected into every `request_decision_view` iframe before the
 * agent's HTML so views inherit Paperclip's live light/dark semantic tokens
 * and have crisp, low-chrome, tactile `.pv-*` primitives out of the box.
 */
export const DECISION_VIEW_KIT_CSS = `
:root{
  --pv-bg:var(--color-background-primary,#ffffff);
  --pv-card:var(--color-card,var(--color-background-primary,#ffffff));
  --pv-surface:var(--color-background-secondary,#f5f5f4);
  --pv-elevated:#ffffff;
  --pv-hover:var(--color-surface-hover,#eeeeec);
  --pv-selected:var(--color-selected,#eaeae5);
  --pv-fg:var(--color-text-primary,#18181b);
  --pv-muted:var(--color-text-secondary,#6e6e77);
  --pv-subtle:color-mix(in srgb,var(--pv-muted) 72%,transparent);
  --pv-border:var(--color-border-primary,rgba(0,0,0,0.09));
  --pv-border-strong:color-mix(in srgb,var(--pv-fg) 18%,transparent);
  --pv-accent:var(--color-accent,#18181b);
  --pv-accent-fg:var(--color-accent-foreground,#fafafa);
  --pv-interactive:var(--color-interactive,#2563eb);
  --pv-ok:var(--color-success,#16a34a);
  --pv-warn:var(--color-warning,#c27803);
  --pv-danger:var(--color-destructive,#dc2626);
  --pv-violet:#7c3aed;
  --pv-diff-add-fg:var(--color-diff-add-fg,#15803d);
  --pv-diff-add-bg:var(--color-diff-add-bg,rgba(22,163,74,0.10));
  --pv-diff-del-fg:var(--color-diff-remove-fg,#b91c1c);
  --pv-diff-del-bg:var(--color-diff-remove-bg,rgba(220,38,38,0.09));
  --pv-shadow-xs:0 1px 2px rgba(0,0,0,0.07),0 0 0 1px rgba(0,0,0,0.04);
  --pv-mono:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace);
  --pv-radius:var(--border-radius-md,8px);
  --pv-ease:150ms cubic-bezier(0.2,0,0,1);
}
:root[data-theme="dark"]{
  --pv-bg:var(--color-background-primary,#141414);
  --pv-card:var(--color-card,#1b1b1b);
  --pv-surface:var(--color-background-secondary,#242424);
  --pv-elevated:#2c2c2e;
  --pv-hover:var(--color-surface-hover,#2a2a2c);
  --pv-selected:var(--color-selected,#323235);
  --pv-fg:var(--color-text-primary,#f4f4f5);
  --pv-muted:var(--color-text-secondary,#9b9ba3);
  --pv-subtle:color-mix(in srgb,var(--pv-muted) 68%,transparent);
  --pv-border:var(--color-border-primary,rgba(255,255,255,0.09));
  --pv-border-strong:color-mix(in srgb,var(--pv-fg) 22%,transparent);
  --pv-accent:var(--color-accent,#ededed);
  --pv-accent-fg:var(--color-accent-foreground,#18181b);
  --pv-interactive:var(--color-interactive,#60a5fa);
  --pv-ok:var(--color-success,#4ade80);
  --pv-warn:var(--color-warning,#f5b942);
  --pv-danger:var(--color-destructive,#f87171);
  --pv-violet:#a78bfa;
  --pv-diff-add-fg:var(--color-diff-add-fg,#6ee7a8);
  --pv-diff-add-bg:var(--color-diff-add-bg,rgba(74,222,128,0.10));
  --pv-diff-del-fg:var(--color-diff-remove-fg,#fca5a5);
  --pv-diff-del-bg:var(--color-diff-remove-bg,rgba(248,113,113,0.11));
  --pv-shadow-xs:0 1px 2px rgba(0,0,0,0.45),0 0 0 1px rgba(255,255,255,0.07);
}
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;padding:0;width:100%;max-width:100%;overflow-x:hidden;background:transparent;color:var(--pv-fg);font-family:var(--font-sans,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif);font-size:13px;line-height:1.52;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
body{padding:16px 20px}
:root[data-display-mode="inline"]:not([data-overflow="true"]),:root[data-display-mode="inline"]:not([data-overflow="true"]) body{overflow-y:hidden}
button,input,textarea,select{font:inherit;color:inherit}
:focus-visible{outline:2px solid var(--pv-interactive);outline-offset:1px}
::-webkit-scrollbar{width:6px;height:6px}
::-webkit-scrollbar-track{background:transparent}
::-webkit-scrollbar-thumb{background:var(--pv-border);border-radius:999px}

.pv-root{display:flex;flex-direction:column;gap:14px;width:100%;max-width:100%;min-width:0}
.pv-stack{display:flex;flex-direction:column;gap:8px;min-width:0;max-width:100%}
.pv-inline{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.pv-between{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;min-width:0}
.pv-grid-2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;width:100%;min-width:0}
.pv-grid-3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;width:100%;min-width:0}
@media(max-width:520px){.pv-grid-2,.pv-grid-3{grid-template-columns:1fr}}

.pv-title{font-size:14px;font-weight:600;color:var(--pv-fg);letter-spacing:-0.015em;line-height:1.35;margin:0}
.pv-label{font-size:12px;font-weight:500;color:var(--pv-muted)}
.pv-muted{color:var(--pv-muted)}
.pv-meta{display:flex;align-items:center;gap:7px;font-size:12px;color:var(--pv-muted);flex-wrap:wrap;min-width:0}
.pv-mono{font-family:var(--pv-mono);font-variant-numeric:tabular-nums;font-size:12px}
.pv-divider{height:1px;background:var(--pv-border);border:0;margin:2px 0;width:100%}
.pv-strike{text-decoration:line-through;color:var(--pv-muted)}

.pv-tabs{display:flex;align-items:center;gap:4px;flex-wrap:wrap;box-shadow:inset 0 -1px 0 var(--pv-border);overflow:visible}
.pv-tab{position:relative;display:inline-flex;align-items:center;gap:6px;padding:4px 10px 8px;border:0;border-bottom:2px solid transparent;margin-bottom:0;background:transparent;color:var(--pv-muted);font-size:12.5px;font-weight:500;cursor:pointer;white-space:nowrap;transition:color var(--pv-ease),border-color var(--pv-ease)}
.pv-tab:hover{color:var(--pv-fg)}
.pv-tab[aria-selected="true"]{color:var(--pv-fg);font-weight:580;border-bottom-color:var(--pv-fg)}

.pv-dot{width:6px;height:6px;border-radius:999px;display:inline-block;flex-shrink:0;background:var(--pv-muted)}
.pv-dot--ok{background:var(--pv-ok)}
.pv-dot--warn{background:var(--pv-warn)}
.pv-dot--danger{background:var(--pv-danger)}
.pv-dot--info{background:var(--pv-interactive)}
.pv-dot--violet{background:var(--pv-violet)}
.pv-dot--muted{background:var(--pv-muted);opacity:.5}

.pv-seg{display:inline-flex;align-items:center;padding:2px;border-radius:7px;background:color-mix(in srgb,var(--pv-surface) 80%,transparent);border:1px solid var(--pv-border);gap:1px;flex-shrink:0}
.pv-seg-btn{display:inline-flex;align-items:center;gap:4px;padding:3px 9px;border:0;border-radius:5px;background:transparent;color:var(--pv-muted);font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background var(--pv-ease),color var(--pv-ease),box-shadow var(--pv-ease)}
.pv-seg-btn:hover:not(:disabled){color:var(--pv-fg)}
.pv-seg-btn[aria-pressed="true"]{background:var(--pv-elevated);color:var(--pv-fg);box-shadow:var(--pv-shadow-xs)}
.pv-seg-btn[data-tone="ok"][aria-pressed="true"]{color:var(--pv-ok)}
.pv-seg-btn[data-tone="warn"][aria-pressed="true"]{color:var(--pv-warn)}
.pv-seg-btn[data-tone="danger"][aria-pressed="true"]{color:var(--pv-danger)}
.pv-seg-btn:disabled{opacity:.5;cursor:default}

.pv-prose{display:block;width:100%;max-width:100%;margin:0;padding:5px 6px;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--pv-fg);font-size:13.5px;line-height:1.58;resize:none;overflow:hidden;transition:background var(--pv-ease),border-color var(--pv-ease),box-shadow var(--pv-ease)}
.pv-prose:hover:not(:disabled){background:color-mix(in srgb,var(--pv-surface) 45%,transparent)}
.pv-prose:focus{outline:none;background:color-mix(in srgb,var(--pv-surface) 70%,transparent);border-color:var(--pv-border-strong);box-shadow:0 0 0 2px color-mix(in srgb,var(--pv-interactive) 18%,transparent)}
.pv-prose--framed{border-color:var(--pv-border);background:color-mix(in srgb,var(--pv-surface) 28%,transparent)}
.pv-prose:disabled{opacity:.75;cursor:default}

.pv-input{width:100%;max-width:100%;height:32px;padding:0 10px;border-radius:6px;border:1px solid var(--pv-border);background:color-mix(in srgb,var(--pv-surface) 24%,transparent);color:var(--pv-fg);font-size:12.5px;transition:border-color var(--pv-ease),background var(--pv-ease),box-shadow var(--pv-ease)}
.pv-input::placeholder,.pv-prose::placeholder{color:var(--pv-muted);opacity:.7}
.pv-input:hover:not(:disabled){border-color:var(--pv-border-strong)}
.pv-input:focus{outline:none;background:transparent;border-color:var(--pv-interactive);box-shadow:0 0 0 2px color-mix(in srgb,var(--pv-interactive) 18%,transparent)}
.pv-input:disabled{opacity:.65;cursor:default}

.pv-ghost-btn{display:inline-flex;align-items:center;gap:5px;padding:4px 8px;margin:0;border:0;border-radius:6px;background:transparent;color:var(--pv-muted);font-size:12px;font-weight:500;cursor:pointer;transition:background var(--pv-ease),color var(--pv-ease)}
.pv-ghost-btn:hover:not(:disabled){background:color-mix(in srgb,var(--pv-surface) 65%,transparent);color:var(--pv-fg)}
.pv-ghost-btn:disabled{opacity:.5;cursor:default}

.pv-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--pv-muted);cursor:pointer;flex-shrink:0;transition:background var(--pv-ease),color var(--pv-ease),border-color var(--pv-ease)}
.pv-icon-btn:hover:not(:disabled){background:color-mix(in srgb,var(--pv-surface) 80%,transparent);color:var(--pv-fg)}
.pv-icon-btn[aria-pressed="true"]{background:var(--pv-selected);border-color:var(--pv-border-strong);color:var(--pv-fg)}
.pv-icon-btn[data-tone="ok"][aria-pressed="true"]{background:color-mix(in srgb,var(--pv-ok) 14%,transparent);border-color:color-mix(in srgb,var(--pv-ok) 32%,transparent);color:var(--pv-ok)}
.pv-icon-btn[data-tone="warn"][aria-pressed="true"]{background:color-mix(in srgb,var(--pv-warn) 14%,transparent);border-color:color-mix(in srgb,var(--pv-warn) 32%,transparent);color:var(--pv-warn)}
.pv-icon-btn:disabled{opacity:.5;cursor:default}

.pv-list{display:flex;flex-direction:column;width:100%;min-width:0}
.pv-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:9px 0;border-bottom:1px solid var(--pv-border);min-width:0;transition:opacity var(--pv-ease),background var(--pv-ease)}
.pv-row:last-child{border-bottom:0}
.pv-row--dimmed{opacity:.46}
.pv-row--interactive{padding:8px 8px;margin:0;border-radius:7px;border-bottom:0;cursor:pointer}
.pv-row--interactive:hover{background:color-mix(in srgb,var(--pv-surface) 55%,transparent)}

.pv-card{position:relative;border:1px solid var(--pv-border);border-radius:var(--pv-radius);background:color-mix(in srgb,var(--pv-surface) 26%,transparent);padding:12px;min-width:0;transition:border-color var(--pv-ease),box-shadow var(--pv-ease),background var(--pv-ease),transform var(--pv-ease)}
.pv-card--clickable{cursor:pointer;text-align:left;width:100%}
.pv-card--clickable:hover{border-color:var(--pv-border-strong);transform:translateY(-1px)}
.pv-card--selected{border-color:var(--pv-interactive);box-shadow:0 0 0 1px var(--pv-interactive);background:color-mix(in srgb,var(--pv-interactive) 5%,transparent)}

.pv-chip{display:inline-flex;align-items:center;gap:5px;padding:3px 10px;border-radius:999px;border:1px solid var(--pv-border);background:transparent;color:var(--pv-muted);font-size:12px;font-weight:500;cursor:pointer;transition:background var(--pv-ease),border-color var(--pv-ease),color var(--pv-ease)}
.pv-chip:hover:not(:disabled){color:var(--pv-fg);border-color:var(--pv-border-strong)}
.pv-chip[aria-pressed="true"]{background:var(--pv-selected);border-color:var(--pv-border-strong);color:var(--pv-fg)}
.pv-chip:disabled{opacity:.55;cursor:default}

.pv-badge{display:inline-flex;align-items:center;gap:4px;padding:1.5px 6px;border-radius:4px;background:color-mix(in srgb,var(--pv-surface) 85%,transparent);color:var(--pv-muted);font-size:11px;font-weight:500;white-space:nowrap}
.pv-badge--ok{background:color-mix(in srgb,var(--pv-ok) 13%,transparent);color:var(--pv-ok)}
.pv-badge--warn{background:color-mix(in srgb,var(--pv-warn) 14%,transparent);color:var(--pv-warn)}
.pv-badge--danger{background:color-mix(in srgb,var(--pv-danger) 14%,transparent);color:var(--pv-danger)}
.pv-badge--info{background:color-mix(in srgb,var(--pv-interactive) 14%,transparent);color:var(--pv-interactive)}

.pv-check{width:16px;height:16px;border-radius:4px;border:1.5px solid var(--pv-border-strong);background:transparent;display:inline-grid;place-items:center;flex-shrink:0;cursor:pointer;padding:0;transition:background var(--pv-ease),border-color var(--pv-ease)}
.pv-check[aria-checked="true"]{background:var(--pv-fg);border-color:var(--pv-fg);color:var(--pv-card)}
.pv-check:disabled{opacity:.5;cursor:default}

.pv-switch{position:relative;width:32px;height:18px;border-radius:999px;border:0;background:var(--pv-border-strong);cursor:pointer;padding:0;flex-shrink:0;transition:background var(--pv-ease)}
.pv-switch::after{content:"";position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:999px;background:var(--pv-card);box-shadow:0 1px 2px rgba(0,0,0,0.3);transition:transform var(--pv-ease)}
.pv-switch[aria-checked="true"]{background:var(--pv-ok)}
.pv-switch[aria-checked="true"]::after{transform:translateX(14px)}
.pv-switch:disabled{opacity:.5;cursor:default}

.pv-slider{-webkit-appearance:none;appearance:none;width:100%;height:5px;border-radius:999px;background:linear-gradient(to right,var(--pv-slider-color,var(--pv-fg)) 0%,var(--pv-slider-color,var(--pv-fg)) var(--pv-pct,0%),var(--pv-border) var(--pv-pct,0%),var(--pv-border) 100%);cursor:pointer;outline:none;transition:opacity var(--pv-ease)}
.pv-slider::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:14px;height:14px;border-radius:999px;background:var(--pv-fg);border:2px solid var(--pv-card);box-shadow:0 1px 3px rgba(0,0,0,0.35);cursor:pointer;transition:transform var(--pv-ease),box-shadow var(--pv-ease)}
.pv-slider::-webkit-slider-thumb:hover{transform:scale(1.15)}
.pv-slider::-moz-range-thumb{width:14px;height:14px;border-radius:999px;background:var(--pv-fg);border:2px solid var(--pv-card);box-shadow:0 1px 3px rgba(0,0,0,0.35);cursor:pointer}
.pv-slider:focus-visible::-webkit-slider-thumb{box-shadow:0 0 0 3px color-mix(in srgb,var(--pv-interactive) 35%,transparent)}
.pv-slider:disabled{opacity:.42;cursor:default}

.pv-bar{width:100%;height:6px;border-radius:999px;background:var(--pv-surface);overflow:hidden}
.pv-bar-fill{height:100%;border-radius:999px;background:var(--pv-fg);transition:width var(--pv-ease),background var(--pv-ease)}
.pv-bar-fill--ok{background:var(--pv-ok)}
.pv-bar-fill--warn{background:var(--pv-warn)}
.pv-bar-fill--danger{background:var(--pv-danger)}
.pv-bar-fill--info{background:var(--pv-interactive)}

.pv-stacked-bar{display:flex;width:100%;height:8px;border-radius:999px;background:var(--pv-surface);overflow:hidden;gap:2px}
.pv-stacked-seg{height:100%;transition:width var(--pv-ease)}

.pv-avatar{width:28px;height:28px;border-radius:999px;display:inline-grid;place-items:center;font-size:11.5px;font-weight:650;flex-shrink:0;background:var(--pv-selected);color:var(--pv-fg)}

.pv-thread{display:flex;flex-direction:column;width:100%;min-width:0}
.pv-thread-item{display:flex;gap:12px;align-items:stretch;min-width:0}
.pv-thread-rail{display:flex;flex-direction:column;align-items:center;width:28px;flex-shrink:0}
.pv-thread-line{width:2px;flex:1;min-height:14px;margin:4px 0;border-radius:999px;background:var(--pv-border)}
.pv-thread-body{flex:1;min-width:0;padding-bottom:12px}
.pv-thread-item:last-child .pv-thread-body{padding-bottom:2px}

.pv-timeline{display:flex;flex-direction:column;width:100%;min-width:0}
.pv-tl-item{display:flex;gap:12px;align-items:stretch;min-width:0;transition:opacity var(--pv-ease)}
.pv-tl-rail{display:flex;flex-direction:column;align-items:center;width:14px;flex-shrink:0;padding-top:6px}
.pv-tl-node{width:8px;height:8px;border-radius:999px;border:2px solid var(--pv-fg);background:var(--pv-card);flex-shrink:0}
.pv-tl-node--warn{border-color:var(--pv-warn)}
.pv-tl-node--muted{border-color:var(--pv-muted)}
.pv-tl-line{width:1.5px;flex:1;min-height:18px;margin-top:4px;background:var(--pv-border)}
.pv-tl-body{flex:1;min-width:0;display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding-bottom:14px}
.pv-tl-item:last-child .pv-tl-body{padding-bottom:2px}

.pv-callout{border-left:2px solid var(--pv-warn);padding:4px 0 4px 12px;margin-top:4px;min-width:0}
.pv-stat{display:flex;align-items:baseline;justify-content:space-between;gap:8px;padding:4px 0;font-size:12px}

.pv-diff{font-family:var(--pv-mono);font-size:12px;line-height:1.55;width:100%;min-width:0}
.pv-diff-hunk{padding:6px 0;color:var(--pv-muted);font-family:var(--font-sans,ui-sans-serif,system-ui,sans-serif);font-size:12px;display:flex;align-items:center;justify-content:space-between;gap:8px}
.pv-diff-line{display:grid;grid-template-columns:28px minmax(0,1fr);gap:8px;padding:2px 8px 2px 4px;border-radius:3px;white-space:pre-wrap;word-break:break-word}
.pv-diff-ln{text-align:right;color:var(--pv-subtle);user-select:none;font-size:11px}
.pv-diff-add{background:var(--pv-diff-add-bg);color:var(--pv-diff-add-fg)}
.pv-diff-del{background:var(--pv-diff-del-bg);color:var(--pv-diff-del-fg)}
`.trim();
