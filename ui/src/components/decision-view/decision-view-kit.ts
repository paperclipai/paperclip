/**
 * Pre-injected Paperclip Decision View CSS micro-kit (~3 KB).
 *
 * Automatically injected into every `request_decision_view` iframe before the
 * agent's HTML so views inherit Paperclip's live light/dark semantic tokens
 * and have crisp, low-chrome `.pv-*` primitives out of the box.
 */
export const DECISION_VIEW_KIT_CSS = `
:root{
  --pv-bg:var(--color-background-primary,#ffffff);
  --pv-card:var(--color-card,var(--color-background-primary,#ffffff));
  --pv-surface:var(--color-background-secondary,#f5f5f4);
  --pv-hover:var(--color-surface-hover,var(--color-background-secondary,#ededeb));
  --pv-selected:var(--color-selected,var(--color-background-secondary,#eaeae5));
  --pv-fg:var(--color-text-primary,#18181b);
  --pv-muted:var(--color-text-secondary,#71717a);
  --pv-border:var(--color-border-primary,rgba(0,0,0,0.1));
  --pv-accent:var(--color-accent,#18181b);
  --pv-accent-fg:var(--color-accent-foreground,#fafafa);
  --pv-interactive:var(--color-interactive,#2563eb);
  --pv-ok:var(--color-success,#16a34a);
  --pv-warn:var(--color-warning,#cc7a00);
  --pv-danger:var(--color-destructive,#dc2626);
  --pv-diff-add-fg:var(--color-diff-add-fg,#16a34a);
  --pv-diff-add-bg:var(--color-diff-add-bg,rgba(22,163,74,0.12));
  --pv-diff-del-fg:var(--color-diff-remove-fg,#dc2626);
  --pv-diff-del-bg:var(--color-diff-remove-bg,rgba(220,38,38,0.12));
  --pv-mono:var(--font-mono,"Paper Mono",ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace);
  --pv-radius:var(--border-radius-md,8px);
}
:root[data-theme="dark"]{
  --pv-bg:var(--color-background-primary,#141414);
  --pv-card:var(--color-card,#1b1b1b);
  --pv-surface:var(--color-background-secondary,#262626);
  --pv-hover:var(--color-surface-hover,#2e2e2e);
  --pv-selected:var(--color-selected,#333333);
  --pv-fg:var(--color-text-primary,#f4f4f5);
  --pv-muted:var(--color-text-secondary,#a1a1aa);
  --pv-border:var(--color-border-primary,rgba(255,255,255,0.1));
  --pv-accent:var(--color-accent,#ededed);
  --pv-accent-fg:var(--color-accent-foreground,#18181b);
  --pv-interactive:var(--color-interactive,#60a5fa);
  --pv-ok:var(--color-success,#4ade80);
  --pv-warn:var(--color-warning,#f59e0b);
  --pv-danger:var(--color-destructive,#f87171);
  --pv-diff-add-fg:var(--color-diff-add-fg,#4ade80);
  --pv-diff-add-bg:var(--color-diff-add-bg,rgba(74,222,128,0.12));
  --pv-diff-del-fg:var(--color-diff-remove-fg,#f87171);
  --pv-diff-del-bg:var(--color-diff-remove-bg,rgba(248,113,113,0.12));
}
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;padding:0;background:transparent;color:var(--pv-fg);font-family:var(--font-sans,Inter,ui-sans-serif,system-ui,-apple-system,sans-serif);font-size:13px;line-height:1.5;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
button,input,textarea,select{font:inherit;color:inherit}
:focus-visible{outline:2px solid var(--pv-interactive);outline-offset:1px}
::-webkit-scrollbar{width:6px;height:6px}
::-webkit-scrollbar-track{background:transparent}
::-webkit-scrollbar-thumb{background:var(--pv-border);border-radius:999px}

.pv-root{display:flex;flex-direction:column;gap:12px}
.pv-stack{display:flex;flex-direction:column;gap:8px}
.pv-inline{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.pv-between{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.pv-grid-2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.pv-grid-3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
@media(max-width:520px){.pv-grid-2,.pv-grid-3{grid-template-columns:1fr}}

.pv-title{font-size:13.5px;font-weight:600;color:var(--pv-fg);letter-spacing:-0.01em;margin:0}
.pv-label{font-size:12px;font-weight:500;color:var(--pv-muted)}
.pv-muted{color:var(--pv-muted)}
.pv-meta{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--pv-muted);flex-wrap:wrap}
.pv-mono{font-family:var(--pv-mono);font-variant-numeric:tabular-nums;font-size:12px}
.pv-divider{height:1px;background:var(--pv-border);border:0;margin:2px 0;width:100%}

.pv-tabs{display:flex;align-items:center;gap:2px;border-bottom:1px solid var(--pv-border);overflow-x:auto}
.pv-tab{position:relative;display:inline-flex;align-items:center;gap:6px;padding:6px 10px 8px;border:0;border-bottom:2px solid transparent;margin-bottom:-1px;background:transparent;color:var(--pv-muted);font-size:12.5px;font-weight:500;cursor:pointer;white-space:nowrap;transition:color 120ms,border-color 120ms}
.pv-tab:hover{color:var(--pv-fg)}
.pv-tab[aria-selected="true"]{color:var(--pv-fg);font-weight:550;border-bottom-color:var(--pv-fg)}

.pv-dot{width:6px;height:6px;border-radius:999px;display:inline-block;flex-shrink:0;background:var(--pv-muted)}
.pv-dot--ok{background:var(--pv-ok)}
.pv-dot--warn{background:var(--pv-warn)}
.pv-dot--danger{background:var(--pv-danger)}
.pv-dot--info{background:var(--pv-interactive)}
.pv-dot--muted{background:var(--pv-muted);opacity:.55}

.pv-seg{display:inline-flex;align-items:center;padding:2px;border-radius:7px;background:var(--pv-surface);border:1px solid var(--pv-border);gap:1px}
.pv-seg-btn{display:inline-flex;align-items:center;gap:4px;padding:3px 9px;border:0;border-radius:5px;background:transparent;color:var(--pv-muted);font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background 120ms,color 120ms}
.pv-seg-btn:hover{color:var(--pv-fg)}
.pv-seg-btn[aria-pressed="true"]{background:var(--pv-card);color:var(--pv-fg);box-shadow:0 1px 2px rgba(0,0,0,0.14)}
.pv-seg-btn[data-tone="ok"][aria-pressed="true"]{color:var(--pv-ok)}
.pv-seg-btn[data-tone="warn"][aria-pressed="true"]{color:var(--pv-warn)}
.pv-seg-btn[data-tone="danger"][aria-pressed="true"]{color:var(--pv-danger)}
.pv-seg-btn:disabled{opacity:.5;cursor:default}

.pv-prose{display:block;width:calc(100% + 16px);margin:0 -8px;padding:6px 8px;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--pv-fg);font-size:13.5px;line-height:1.58;resize:none;transition:background 120ms,border-color 120ms}
.pv-prose:hover:not(:disabled){background:color-mix(in srgb,var(--pv-surface) 55%,transparent)}
.pv-prose:focus{outline:none;background:color-mix(in srgb,var(--pv-surface) 75%,transparent);border-color:var(--pv-border);box-shadow:0 0 0 2px color-mix(in srgb,var(--pv-interactive) 20%,transparent)}
.pv-prose--framed{width:100%;margin:0;border-color:var(--pv-border);background:color-mix(in srgb,var(--pv-surface) 30%,transparent)}
.pv-prose:disabled{opacity:.75;cursor:default}

.pv-input{width:100%;height:32px;padding:0 10px;border-radius:6px;border:1px solid var(--pv-border);background:transparent;color:var(--pv-fg);font-size:12.5px;transition:border-color 120ms,background 120ms}
.pv-input::placeholder,.pv-prose::placeholder{color:var(--pv-muted);opacity:.75}
.pv-input:hover:not(:disabled){border-color:color-mix(in srgb,var(--pv-fg) 22%,transparent)}
.pv-input:focus{outline:none;border-color:var(--pv-interactive);box-shadow:0 0 0 2px color-mix(in srgb,var(--pv-interactive) 20%,transparent)}
.pv-input:disabled{opacity:.65;cursor:default}

.pv-list{display:flex;flex-direction:column}
.pv-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 0;border-bottom:1px solid var(--pv-border)}
.pv-row:last-child{border-bottom:0}
.pv-row--interactive{padding:8px;margin:0 -8px;border-radius:6px;border-bottom:0;cursor:pointer;transition:background 120ms}
.pv-row--interactive:hover{background:color-mix(in srgb,var(--pv-surface) 55%,transparent)}

.pv-card{border:1px solid var(--pv-border);border-radius:var(--pv-radius);background:color-mix(in srgb,var(--pv-surface) 32%,transparent);padding:12px;transition:border-color 120ms,box-shadow 120ms,background 120ms}
.pv-card--clickable{cursor:pointer;text-align:left;width:100%}
.pv-card--clickable:hover{border-color:color-mix(in srgb,var(--pv-fg) 26%,transparent)}
.pv-card--selected{border-color:var(--pv-interactive);box-shadow:0 0 0 1px var(--pv-interactive);background:color-mix(in srgb,var(--pv-interactive) 6%,transparent)}

.pv-chip{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:999px;border:1px solid var(--pv-border);background:transparent;color:var(--pv-muted);font-size:12px;font-weight:500;cursor:pointer;transition:background 120ms,border-color 120ms,color 120ms}
.pv-chip:hover:not(:disabled){color:var(--pv-fg);border-color:color-mix(in srgb,var(--pv-fg) 25%,transparent)}
.pv-chip[aria-pressed="true"]{background:var(--pv-selected);border-color:color-mix(in srgb,var(--pv-fg) 38%,transparent);color:var(--pv-fg)}
.pv-chip:disabled{opacity:.55;cursor:default}

.pv-badge{display:inline-flex;align-items:center;gap:4px;padding:1px 6px;border-radius:4px;background:var(--pv-surface);color:var(--pv-muted);font-size:11px;font-weight:500;white-space:nowrap}
.pv-badge--ok{background:color-mix(in srgb,var(--pv-ok) 14%,transparent);color:var(--pv-ok)}
.pv-badge--warn{background:color-mix(in srgb,var(--pv-warn) 14%,transparent);color:var(--pv-warn)}
.pv-badge--danger{background:color-mix(in srgb,var(--pv-danger) 14%,transparent);color:var(--pv-danger)}
.pv-badge--info{background:color-mix(in srgb,var(--pv-interactive) 14%,transparent);color:var(--pv-interactive)}

.pv-slider{-webkit-appearance:none;appearance:none;width:100%;height:4px;border-radius:999px;background:var(--pv-border);cursor:pointer;outline:none}
.pv-slider::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:14px;height:14px;border-radius:999px;background:var(--pv-fg);border:2px solid var(--pv-card);box-shadow:0 1px 3px rgba(0,0,0,0.3);cursor:pointer;transition:transform 100ms}
.pv-slider::-webkit-slider-thumb:hover{transform:scale(1.12)}
.pv-slider::-moz-range-thumb{width:14px;height:14px;border-radius:999px;background:var(--pv-fg);border:2px solid var(--pv-card);box-shadow:0 1px 3px rgba(0,0,0,0.3);cursor:pointer}
.pv-slider:focus-visible::-webkit-slider-thumb{box-shadow:0 0 0 3px color-mix(in srgb,var(--pv-interactive) 35%,transparent)}
.pv-slider:disabled{opacity:.5;cursor:default}

.pv-bar{width:100%;height:6px;border-radius:999px;background:var(--pv-surface);overflow:hidden}
.pv-bar-fill{height:100%;border-radius:999px;background:var(--pv-fg);transition:width 140ms ease,background 140ms ease}
.pv-bar-fill--ok{background:var(--pv-ok)}
.pv-bar-fill--warn{background:var(--pv-warn)}
.pv-bar-fill--danger{background:var(--pv-danger)}
.pv-bar-fill--info{background:var(--pv-interactive)}

.pv-diff{font-family:var(--pv-mono);font-size:12px;line-height:1.55;border:1px solid var(--pv-border);border-radius:6px;overflow:hidden}
.pv-diff-hunk{padding:4px 10px;background:var(--pv-surface);color:var(--pv-muted);font-size:11px;border-bottom:1px solid var(--pv-border);display:flex;align-items:center;justify-content:space-between;gap:8px}
.pv-diff-line{padding:2px 10px;white-space:pre-wrap;word-break:break-word}
.pv-diff-add{background:var(--pv-diff-add-bg);color:var(--pv-diff-add-fg)}
.pv-diff-del{background:var(--pv-diff-del-bg);color:var(--pv-diff-del-fg)}
`.trim();
