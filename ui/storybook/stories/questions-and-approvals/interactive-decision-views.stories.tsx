import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { RequestDecisionViewInteraction } from "@paperclipai/shared";
import { DecisionViewCard } from "@/components/decision-view/DecisionViewCard";

const BASE_INTERACTION = {
  companyId: "company-storybook-1",
  issueId: "issue-wave1-launch",
  kind: "request_decision_view" as const,
  status: "pending" as const,
  continuationPolicy: "wake_assignee" as const,
  resolverPolicy: "human_only" as const,
  requestedResolverPolicy: "human_only" as const,
  effectiveResolverPolicy: "human_only" as const,
  resolverPolicyProvenance: "explicit" as const,
  effectiveResolverPolicySource: "requested" as const,
  legacyResolverPolicyAliases: { requested: null, effective: null },
  createdByAgentId: "agent-marketing-lead",
  createdAt: "2026-12-16T14:30:00.000Z",
  updatedAt: "2026-12-16T14:30:00.000Z",
};

/* -------------------------------------------------------------------------- */
/* Story 1: Wave 1 Copy Review                                                */
/* -------------------------------------------------------------------------- */

const WAVE1_DATA = {
  campaign: "Interactive Decision Views Launch",
  deliverables: [
    {
      id: "launch-blog",
      tab: "Launch Blog",
      channel: "paperclip.ing/blog",
      status: "approve",
      comment: "",
      original:
        "Agents should not make you review eight launch drafts through radio buttons.\n\nToday we are shipping Interactive Decision Views: sandboxed review surfaces that agents attach directly to a task decision. Toggle approvals per item, edit copy inline, compare visual directions, and send structured tweaks back to the agent in one click.",
    },
    {
      id: "x-thread",
      tab: "X Thread",
      channel: "@paperclipai (3 tweets)",
      status: "revise",
      comment: "Tighten tweet 1 hook and drop the parenthetical.",
      tweets: [
        "Most agent approvals break down the moment you want to say 'yes to 6 of these, tweak 2 lines in the third'. Interactive Decision Views let agents attach real review UIs right inside a Paperclip thread.",
        "Every view runs in Paperclip's hardened opaque-origin sandbox (no cookies, no network, strict CSP). Your edits stay local until you click Paperclip's own Submit button.",
        "Compare hero artwork side-by-side, edit tweet copy with live character counts, or dial a canary rollout slider — structured JSON flows straight back to your agent.",
      ],
    },
    {
      id: "linkedin",
      tab: "LinkedIn Post",
      channel: "Paperclip Company Page",
      status: "approve",
      comment: "",
      original:
        "Approving agent work shouldn't be binary.\n\nReal reviews are messy: approve five deliverables, tweak two sentences on a sixth, and hold one for tomorrow. With Interactive Decision Views in Paperclip, agents attach bespoke, sandboxed HTML/JS review surfaces directly to a decision card — and your structured edits flow right back to wake the agent.",
    },
    {
      id: "discord",
      tab: "Discord",
      channel: "#announcements",
      status: "approve",
      comment: "",
      original:
        "New in Paperclip: **Interactive Decision Views** (`request_decision_view`). Agents can now attach sandboxed review UIs with tabs, inline editors, sliders, and side-by-side artwork pickers directly to task decisions. Check the docs to try it in your next workflow!",
    },
    {
      id: "setup-docs",
      tab: "Setup Docs",
      channel: "docs/interactions/decision-views",
      status: "approve",
      comment: "",
      original:
        "Call `POST /api/issues/:id/interactions` with `kind: \"request_decision_view\"`, passing `html` and optional `data`/`media`. Inside your view, read `window.paperclip.data` and call `window.paperclip.setDraft({ value, summary })` whenever the reviewer makes a change.",
    },
  ],
};

const WAVE1_HTML = `<!doctype html>
<html>
<head>
<style>
  :root {
    --bg: var(--color-background-primary, #0f1115);
    --surface: var(--color-background-secondary, #171a21);
    --border: var(--color-border-primary, #262b36);
    --text: var(--color-text-primary, #f3f4f6);
    --muted: var(--color-text-secondary, #9ca3af);
    --accent: #3b82f6;
    --green: #10b981;
    --amber: #f59e0b;
  }
  body { color: var(--text); font-size: 13px; }
  .wrap { display: flex; flex-direction: column; gap: 12px; }
  .tabs { display: flex; flex-wrap: wrap; gap: 6px; border-bottom: 1px solid var(--border); padding-bottom: 10px; }
  .tab {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 5px 10px; border-radius: 6px; border: 1px solid var(--border);
    background: transparent; color: var(--muted); cursor: pointer; font-size: 12px; font-weight: 500;
  }
  .tab:hover { color: var(--text); border-color: #3f4758; }
  .tab.active { background: var(--surface); color: var(--text); border-color: var(--accent); }
  .dot { width: 7px; height: 7px; border-radius: 999px; display: inline-block; }
  .dot.approve { background: var(--green); }
  .dot.revise { background: var(--amber); }
  .edited-badge {
    font-size: 10px; padding: 1px 5px; border-radius: 4px;
    background: rgba(59,130,246,0.18); color: #93c5fd; font-weight: 600;
  }
  .panel { display: flex; flex-direction: column; gap: 10px; }
  .meta-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .channel { font-size: 11px; color: var(--muted); font-family: ui-monospace, SFMono-Regular, monospace; }
  .verdict-group { display: inline-flex; gap: 6px; }
  .btn {
    padding: 4px 10px; border-radius: 6px; border: 1px solid var(--border);
    background: transparent; color: var(--muted); cursor: pointer; font-size: 12px; font-weight: 500;
  }
  .btn:disabled { opacity: 0.6; cursor: default; }
  .btn.approve.on { background: rgba(16,185,129,0.16); border-color: var(--green); color: #6ee7b7; }
  .btn.revise.on { background: rgba(245,158,11,0.16); border-color: var(--amber); color: #fcd34d; }
  .editor-wrap { display: flex; flex-direction: column; gap: 6px; }
  .editor-head { display: flex; justify-content: space-between; align-items: center; font-size: 11px; color: var(--muted); }
  textarea, input[type="text"] {
    width: 100%; border-radius: 6px; border: 1px solid var(--border);
    background: var(--surface); color: var(--text); padding: 9px 10px;
    font-size: 12.5px; line-height: 1.5; resize: vertical;
  }
  textarea:focus, input[type="text"]:focus { outline: none; border-color: var(--accent); }
  .tweet-card {
    border: 1px solid var(--border); border-radius: 8px; padding: 10px;
    background: rgba(255,255,255,0.02); display: flex; flex-direction: column; gap: 6px;
  }
  .tweet-head { display: flex; justify-content: space-between; font-size: 11px; color: var(--muted); }
  .counter.over { color: #f87171; font-weight: 600; }
  .reset-link { background: none; border: none; color: #93c5fd; cursor: pointer; font-size: 11px; padding: 0; }
  .comment-label { font-size: 11px; color: var(--muted); margin-bottom: 4px; display: block; }
</style>
</head>
<body>
<div class="wrap" id="app"></div>
<script>
(function() {
  var pc = window.paperclip;
  var ro = pc.readOnly;
  var source = (pc.data && pc.data.deliverables) || [];
  var saved = (ro && pc.resolvedValue && pc.resolvedValue.deliverables) ||
              (pc.initialDraft && pc.initialDraft.value && pc.initialDraft.value.deliverables) || null;

  var state = source.map(function(item) {
    var prior = saved && saved[item.id];
    return {
      id: item.id,
      tab: item.tab,
      channel: item.channel,
      status: prior ? prior.status : item.status,
      comment: prior ? (prior.comment || "") : (item.comment || ""),
      original: item.original || null,
      text: prior && typeof prior.text === "string" ? prior.text : (item.original || ""),
      originalTweets: item.tweets ? item.tweets.slice() : null,
      tweets: prior && Array.isArray(prior.tweets) ? prior.tweets.slice() : (item.tweets ? item.tweets.slice() : null),
    };
  });
  var activeId = state[0] ? state[0].id : null;

  function isEdited(item) {
    if (item.tweets && item.originalTweets) {
      return item.tweets.some(function(t, i) { return t !== item.originalTweets[i]; });
    }
    return item.original !== null && item.text !== item.original;
  }

  function emitDraft() {
    var approved = [];
    var revised = [];
    var editCount = 0;
    var map = {};
    state.forEach(function(item) {
      var edited = isEdited(item);
      if (edited) editCount += 1;
      if (item.status === "approve") approved.push(item.tab);
      else revised.push(item.tab);
      map[item.id] = {
        status: item.status,
        edited: edited,
        comment: item.comment.trim() || null,
        text: item.tweets ? undefined : item.text,
        tweets: item.tweets ? item.tweets : undefined,
      };
    });
    var parts = [];
    if (approved.length) parts.push("Approve " + approved.length + " (" + approved.join(", ") + ")");
    if (revised.length) parts.push("Revise " + revised.join(" & "));
    if (editCount) parts.push(editCount + " inline edit" + (editCount === 1 ? "" : "s"));
    pc.setDraft({
      value: { deliverables: map },
      summary: parts.join(" · "),
      valid: true,
    });
  }

  function render() {
    var root = document.getElementById("app");
    root.innerHTML = "";

    var tabs = document.createElement("div");
    tabs.className = "tabs";
    state.forEach(function(item) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tab" + (item.id === activeId ? " active" : "");
      var dot = document.createElement("span");
      dot.className = "dot " + item.status;
      btn.appendChild(dot);
      btn.appendChild(document.createTextNode(item.tab));
      if (isEdited(item)) {
        var b = document.createElement("span");
        b.className = "edited-badge";
        b.textContent = "Edited";
        btn.appendChild(b);
      }
      btn.onclick = function() { activeId = item.id; render(); };
      tabs.appendChild(btn);
    });
    root.appendChild(tabs);

    var current = state.find(function(x) { return x.id === activeId; });
    if (!current) return;

    var panel = document.createElement("div");
    panel.className = "panel";

    var meta = document.createElement("div");
    meta.className = "meta-row";
    var ch = document.createElement("span");
    ch.className = "channel";
    ch.textContent = current.channel;
    meta.appendChild(ch);

    var vg = document.createElement("div");
    vg.className = "verdict-group";
    [
      { key: "approve", label: "✓ Approve" },
      { key: "revise", label: "✎ Request tweaks" },
    ].forEach(function(opt) {
      var b = document.createElement("button");
      b.type = "button";
      b.disabled = ro;
      b.className = "btn " + opt.key + (current.status === opt.key ? " on" : "");
      b.textContent = opt.label;
      b.onclick = function() {
        if (ro) return;
        current.status = opt.key;
        emitDraft();
        render();
      };
      vg.appendChild(b);
    });
    meta.appendChild(vg);
    panel.appendChild(meta);

    if (current.tweets) {
      current.tweets.forEach(function(tweet, idx) {
        var card = document.createElement("div");
        card.className = "tweet-card";
        var head = document.createElement("div");
        head.className = "tweet-head";
        var label = document.createElement("span");
        label.textContent = "Tweet " + (idx + 1) + " of " + current.tweets.length;
        var counter = document.createElement("span");
        counter.className = "counter" + (tweet.length > 280 ? " over" : "");
        counter.textContent = tweet.length + " / 280";
        head.appendChild(label);
        head.appendChild(counter);
        card.appendChild(head);

        var ta = document.createElement("textarea");
        ta.rows = 3;
        ta.disabled = ro;
        ta.value = tweet;
        ta.oninput = function(e) {
          current.tweets[idx] = e.target.value;
          counter.textContent = e.target.value.length + " / 280";
          counter.className = "counter" + (e.target.value.length > 280 ? " over" : "");
          emitDraft();
        };
        card.appendChild(ta);
        panel.appendChild(card);
      });
    } else {
      var ew = document.createElement("div");
      ew.className = "editor-wrap";
      var eh = document.createElement("div");
      eh.className = "editor-head";
      eh.innerHTML = "<span>Inline copy (editable)</span>";
      if (!ro && isEdited(current)) {
        var reset = document.createElement("button");
        reset.type = "button";
        reset.className = "reset-link";
        reset.textContent = "Reset to draft";
        reset.onclick = function() { current.text = current.original; emitDraft(); render(); };
        eh.appendChild(reset);
      }
      ew.appendChild(eh);

      var ta = document.createElement("textarea");
      ta.rows = 5;
      ta.disabled = ro;
      ta.value = current.text;
      ta.oninput = function(e) {
        current.text = e.target.value;
        emitDraft();
      };
      ew.appendChild(ta);
      panel.appendChild(ew);
    }

    var cw = document.createElement("div");
    var cl = document.createElement("label");
    cl.className = "comment-label";
    cl.textContent = "Note for agent (optional)";
    cw.appendChild(cl);
    var ci = document.createElement("input");
    ci.type = "text";
    ci.disabled = ro;
    ci.placeholder = "Add specific revision notes for " + current.tab + "...";
    ci.value = current.comment;
    ci.oninput = function(e) {
      current.comment = e.target.value;
      emitDraft();
    };
    cw.appendChild(ci);
    panel.appendChild(cw);

    root.appendChild(panel);
  }

  emitDraft();
  render();
})();
</script>
</body>
</html>`;

/* -------------------------------------------------------------------------- */
/* Story 2: Visual Asset / Hero Direction Picker (offline SVG data URLs)      */
/* -------------------------------------------------------------------------- */

function svgDataUri(svg: string): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg.trim())}`;
}

const HERO_MEDIA = {
  direction_a: svgDataUri(`
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 200">
      <defs>
        <linearGradient id="g1" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#111318"/><stop offset="100%" stop-color="#1e2430"/>
        </linearGradient>
      </defs>
      <rect width="360" height="200" fill="url(#g1)"/>
      <circle cx="96" cy="108" r="44" fill="#2563eb" opacity="0.22"/>
      <rect x="66" y="72" width="60" height="72" rx="30" fill="#e5e7eb"/>
      <circle cx="86" cy="98" r="5" fill="#111318"/><circle cx="106" cy="98" r="5" fill="#111318"/>
      <path d="M88 114 Q96 121 104 114" stroke="#111318" stroke-width="3" fill="none" stroke-linecap="round"/>
      <rect x="150" y="64" width="166" height="14" rx="4" fill="#f3f4f6"/>
      <rect x="150" y="88" width="128" height="10" rx="3" fill="#6b7280"/>
      <rect x="150" y="112" width="84" height="24" rx="6" fill="#2563eb"/>
      <text x="164" y="128" fill="#ffffff" font-family="sans-serif" font-size="10" font-weight="600">APPROVE</text>
    </svg>
  `),
  direction_b: svgDataUri(`
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 200">
      <rect width="360" height="200" fill="#0b1220"/>
      <g stroke="#1e293b" stroke-width="1">
        <line x1="0" y1="40" x2="360" y2="40"/><line x1="0" y1="80" x2="360" y2="80"/>
        <line x1="0" y1="120" x2="360" y2="120"/><line x1="0" y1="160" x2="360" y2="160"/>
        <line x1="60" y1="0" x2="60" y2="200"/><line x1="120" y1="0" x2="120" y2="200"/>
        <line x1="180" y1="0" x2="180" y2="200"/><line x1="240" y1="0" x2="240" y2="200"/>
        <line x1="300" y1="0" x2="300" y2="200"/>
      </g>
      <rect x="34" y="42" width="292" height="116" rx="10" fill="#0f172a" stroke="#38bdf8" stroke-width="1.5"/>
      <rect x="52" y="60" width="96" height="80" rx="8" fill="#1e293b"/>
      <circle cx="100" cy="96" r="22" fill="#38bdf8"/>
      <circle cx="93" cy="92" r="3.5" fill="#0b1220"/><circle cx="107" cy="92" r="3.5" fill="#0b1220"/>
      <rect x="164" y="64" width="142" height="12" rx="3" fill="#e2e8f0"/>
      <rect x="164" y="86" width="110" height="8" rx="3" fill="#64748b"/>
      <rect x="164" y="112" width="62" height="20" rx="5" fill="#10b981"/>
      <rect x="234" y="112" width="62" height="20" rx="5" fill="#334155"/>
    </svg>
  `),
  direction_c: svgDataUri(`
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 200">
      <defs>
        <linearGradient id="g3" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#1f172a"/><stop offset="100%" stop-color="#311b3b"/>
        </linearGradient>
      </defs>
      <rect width="360" height="200" fill="url(#g3)"/>
      <circle cx="290" cy="40" r="64" fill="#f59e0b" opacity="0.18"/>
      <rect x="44" y="54" width="58" height="70" rx="29" fill="#fbbf24"/>
      <circle cx="64" cy="82" r="4.5" fill="#1f172a"/><circle cx="82" cy="82" r="4.5" fill="#1f172a"/>
      <path d="M66 96 Q73 103 80 96" stroke="#1f172a" stroke-width="3" fill="none" stroke-linecap="round"/>
      <rect x="122" y="58" width="194" height="84" rx="10" fill="rgba(255,255,255,0.08)" stroke="rgba(255,255,255,0.16)"/>
      <rect x="138" y="74" width="136" height="12" rx="4" fill="#fef3c7"/>
      <rect x="138" y="96" width="158" height="8" rx="3" fill="#d8b4fe"/>
      <rect x="138" y="114" width="96" height="16" rx="4" fill="#f59e0b"/>
    </svg>
  `),
};

const VISUAL_PICKER_HTML = `<!doctype html>
<html>
<head>
<style>
  :root {
    --surface: var(--color-background-secondary, #171a21);
    --border: var(--color-border-primary, #262b36);
    --text: var(--color-text-primary, #f3f4f6);
    --muted: var(--color-text-secondary, #9ca3af);
    --accent: #3b82f6;
  }
  body { color: var(--text); font-size: 13px; }
  .wrap { display: flex; flex-direction: column; gap: 12px; }
  .grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
  .card {
    border: 1.5px solid var(--border); border-radius: 8px; overflow: hidden;
    background: var(--surface); cursor: pointer; text-align: left; padding: 0;
    transition: border-color 120ms ease;
  }
  .card:hover { border-color: #4b5563; }
  .card.selected { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
  .card img { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: cover; }
  .card-body { padding: 8px 10px; }
  .card-title { font-size: 12px; font-weight: 600; color: var(--text); display: flex; justify-content: space-between; align-items: center; }
  .card-sub { font-size: 11px; color: var(--muted); margin-top: 2px; }
  .tag { font-size: 10px; padding: 1px 6px; border-radius: 999px; background: rgba(59,130,246,0.2); color: #93c5fd; }
  .tweaks { display: flex; flex-wrap: wrap; gap: 8px; }
  .check {
    display: inline-flex; align-items: center; gap: 6px; padding: 5px 9px;
    border-radius: 6px; border: 1px solid var(--border); background: var(--surface);
    font-size: 12px; cursor: pointer; user-select: none;
  }
  .check input { accent-color: var(--accent); margin: 0; }
  input[type="text"] {
    width: 100%; border-radius: 6px; border: 1px solid var(--border);
    background: var(--surface); color: var(--text); padding: 8px 10px; font-size: 12.5px;
  }
  input[type="text"]:focus { outline: none; border-color: var(--accent); }
</style>
</head>
<body>
<div class="wrap" id="app"></div>
<script>
(function() {
  var pc = window.paperclip;
  var ro = pc.readOnly;
  var directions = pc.data.directions || [];
  var tweakOptions = pc.data.tweaks || [];
  var saved = (ro && pc.resolvedValue) || (pc.initialDraft && pc.initialDraft.value) || null;
  var selectedId = (saved && saved.directionId) || "direction_a";
  var chosenTweaks = {};
  if (saved && Array.isArray(saved.tweaks)) {
    saved.tweaks.forEach(function(t) { chosenTweaks[t] = true; });
  } else {
    chosenTweaks = { "Higher contrast title": true, "Keep monochrome stage": true };
  }
  var artNote = (saved && typeof saved.artDirectionNote === "string") ? saved.artDirectionNote : "";

  function emit() {
    var dir = directions.find(function(d) { return d.id === selectedId; });
    var tweaks = tweakOptions.filter(function(t) { return chosenTweaks[t]; });
    var parts = [dir ? dir.label : selectedId];
    if (tweaks.length) parts.push("Tweaks: " + tweaks.join(", "));
    if (artNote.trim()) parts.push("Note: " + artNote.trim());
    pc.setDraft({
      value: { directionId: selectedId, tweaks: tweaks, artDirectionNote: artNote.trim() || null },
      summary: parts.join(" · "),
      valid: Boolean(selectedId),
    });
  }

  function render() {
    var root = document.getElementById("app");
    root.innerHTML = "";
    var grid = document.createElement("div");
    grid.className = "grid";
    directions.forEach(function(dir) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.disabled = ro;
      btn.className = "card" + (dir.id === selectedId ? " selected" : "");
      var img = document.createElement("img");
      img.src = pc.media[dir.mediaKey] || "";
      img.alt = dir.label;
      btn.appendChild(img);
      var body = document.createElement("div");
      body.className = "card-body";
      body.innerHTML =
        '<div class="card-title"><span>' + dir.label + '</span>' +
        (dir.id === selectedId ? '<span class="tag">Selected</span>' : '') +
        '</div><div class="card-sub">' + dir.subtitle + '</div>';
      btn.appendChild(body);
      btn.onclick = function() { selectedId = dir.id; emit(); render(); };
      grid.appendChild(btn);
    });
    root.appendChild(grid);

    var tw = document.createElement("div");
    tw.className = "tweaks";
    tweakOptions.forEach(function(label) {
      var lab = document.createElement("label");
      lab.className = "check";
      var cb = document.createElement("input");
      cb.type = "checkbox";
      cb.disabled = ro;
      cb.checked = Boolean(chosenTweaks[label]);
      cb.onchange = function(e) { chosenTweaks[label] = e.target.checked; emit(); };
      lab.appendChild(cb);
      lab.appendChild(document.createTextNode(label));
      tw.appendChild(lab);
    });
    root.appendChild(tw);

    var note = document.createElement("input");
    note.type = "text";
    note.disabled = ro;
    note.placeholder = "Art direction note (e.g. 'Keep Cliptoon character slightly left of center')...";
    note.value = artNote;
    note.oninput = function(e) { artNote = e.target.value; emit(); };
    root.appendChild(note);
  }

  emit();
  render();
})();
</script>
</body>
</html>`;

/* -------------------------------------------------------------------------- */
/* Story 3: Release Scope & Rollout Controls                                  */
/* -------------------------------------------------------------------------- */

const RELEASE_HTML = `<!doctype html>
<html>
<head>
<style>
  :root {
    --surface: var(--color-background-secondary, #171a21);
    --border: var(--color-border-primary, #262b36);
    --text: var(--color-text-primary, #f3f4f6);
    --muted: var(--color-text-secondary, #9ca3af);
    --accent: #3b82f6;
    --green: #10b981;
    --amber: #f59e0b;
  }
  body { color: var(--text); font-size: 13px; }
  .wrap { display: flex; flex-direction: column; gap: 12px; }
  .list { display: flex; flex-direction: column; gap: 6px; }
  .row {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    padding: 8px 10px; border-radius: 7px; border: 1px solid var(--border); background: var(--surface);
  }
  .row-left { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .row-title { font-size: 12.5px; font-weight: 500; color: var(--text); }
  .row-meta { font-size: 11px; color: var(--muted); font-family: ui-monospace, SFMono-Regular, monospace; }
  .pill {
    padding: 3px 9px; border-radius: 999px; border: 1px solid var(--border);
    cursor: pointer; font-size: 11px; font-weight: 600; background: transparent;
  }
  .pill.ship { background: rgba(16,185,129,0.16); border-color: var(--green); color: #6ee7b7; }
  .pill.hold { background: rgba(245,158,11,0.16); border-color: var(--amber); color: #fcd34d; }
  .slider-box {
    border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px;
    background: var(--surface); display: flex; flex-direction: column; gap: 6px;
  }
  .slider-head { display: flex; justify-content: space-between; font-size: 12px; font-weight: 500; }
  .slider-val { color: #93c5fd; font-family: ui-monospace, SFMono-Regular, monospace; }
  input[type="range"] { width: 100%; accent-color: var(--accent); }
  textarea {
    width: 100%; border-radius: 6px; border: 1px solid var(--border);
    background: var(--surface); color: var(--text); padding: 8px 10px;
    font-size: 12px; line-height: 1.5; resize: vertical;
  }
  .lbl { font-size: 11px; color: var(--muted); margin-bottom: 4px; display: block; }
</style>
</head>
<body>
<div class="wrap" id="app"></div>
<script>
(function() {
  var pc = window.paperclip;
  var ro = pc.readOnly;
  var saved = (ro && pc.resolvedValue) || (pc.initialDraft && pc.initialDraft.value) || null;
  var shipSet = saved && Array.isArray(saved.shipIds) ? new Set(saved.shipIds) : null;
  var items = (pc.data.items || []).map(function(i) {
    return { id: i.id, title: i.title, pr: i.pr, ship: shipSet ? shipSet.has(i.id) : i.ship };
  });
  var rolloutPct = (saved && typeof saved.rolloutPercent === "number")
    ? saved.rolloutPercent
    : (pc.data.defaultRolloutPct || 25);
  var changelog = (saved && typeof saved.changelogMarkdown === "string")
    ? saved.changelogMarkdown
    : (pc.data.changelog || "");

  function emit() {
    var shipping = items.filter(function(i) { return i.ship; });
    var held = items.filter(function(i) { return !i.ship; });
    var summary = "Ship " + shipping.length + " of " + items.length + " PRs at " + rolloutPct + "% canary" +
      (held.length ? " (holding " + held.map(function(h) { return h.pr; }).join(", ") + ")" : "");
    pc.setDraft({
      value: {
        shipIds: shipping.map(function(i) { return i.id; }),
        holdIds: held.map(function(i) { return i.id; }),
        rolloutPercent: rolloutPct,
        changelogMarkdown: changelog,
      },
      summary: summary,
      valid: shipping.length > 0,
    });
  }

  function render() {
    var root = document.getElementById("app");
    root.innerHTML = "";
    var list = document.createElement("div");
    list.className = "list";
    items.forEach(function(item) {
      var row = document.createElement("div");
      row.className = "row";
      row.innerHTML = '<div class="row-left"><span class="row-title">' + item.title + '</span><span class="row-meta">' + item.pr + '</span></div>';
      var pill = document.createElement("button");
      pill.type = "button";
      pill.disabled = ro;
      pill.className = "pill " + (item.ship ? "ship" : "hold");
      pill.textContent = item.ship ? "Ship" : "Hold";
      pill.onclick = function() { item.ship = !item.ship; emit(); render(); };
      row.appendChild(pill);
      list.appendChild(row);
    });
    root.appendChild(list);

    var sb = document.createElement("div");
    sb.className = "slider-box";
    var sh = document.createElement("div");
    sh.className = "slider-head";
    var sv = document.createElement("span");
    sv.className = "slider-val";
    sv.textContent = rolloutPct + "% of workspaces";
    sh.innerHTML = "<span>Initial canary rollout</span>";
    sh.appendChild(sv);
    sb.appendChild(sh);

    var range = document.createElement("input");
    range.type = "range";
    range.min = "5";
    range.max = "100";
    range.step = "5";
    range.disabled = ro;
    range.value = String(rolloutPct);
    range.oninput = function(e) {
      rolloutPct = Number(e.target.value);
      sv.textContent = rolloutPct + "% of workspaces";
      emit();
    };
    sb.appendChild(range);
    root.appendChild(sb);

    var cw = document.createElement("div");
    cw.innerHTML = '<label class="lbl">Editable changelog snippet</label>';
    var ta = document.createElement("textarea");
    ta.rows = 3;
    ta.disabled = ro;
    ta.value = changelog;
    ta.oninput = function(e) { changelog = e.target.value; emit(); };
    cw.appendChild(ta);
    root.appendChild(cw);
  }

  emit();
  render();
})();
</script>
</body>
</html>`;

/* -------------------------------------------------------------------------- */
/* Interactive Storybook Wrapper                                              */
/* -------------------------------------------------------------------------- */

function InteractiveDemoShell({
  initialInteraction,
  initialDisplayMode = "inline",
  defaultExpandedResolved = false,
}: {
  initialInteraction: RequestDecisionViewInteraction;
  initialDisplayMode?: "inline" | "fullscreen";
  defaultExpandedResolved?: boolean;
}) {
  const [interaction, setInteraction] =
    useState<RequestDecisionViewInteraction>(initialInteraction);
  const [lastPayload, setLastPayload] = useState<unknown>(
    initialInteraction.result?.value ?? null,
  );

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4 p-6">
      <DecisionViewCard
        interaction={interaction}
        initialDisplayMode={initialDisplayMode}
        defaultExpandedResolved={defaultExpandedResolved}
        onSubmitDecision={async (current, decision) => {
          setLastPayload(decision.value);
          setInteraction({
            ...current,
            status: "answered",
            resolvedByUserId: "user-dotta",
            resolvedAt: new Date().toISOString(),
            result: {
              version: 1,
              outcome: "submitted",
              value: decision.value,
              summary: decision.summary,
            },
          });
        }}
        onCancelDecision={async (current) => {
          setInteraction({
            ...current,
            status: "cancelled",
            resolvedByUserId: "user-dotta",
            resolvedAt: new Date().toISOString(),
            result: {
              version: 1,
              outcome: "cancelled",
              reason: "Cancelled by reviewer",
            },
          });
        }}
      />
      {interaction.status !== "pending" && lastPayload ? (
        <div className="rounded-lg border border-border bg-muted/20 p-3">
          <p className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            Structured JSON returned to agent
          </p>
          <pre className="max-h-48 overflow-auto text-xs text-foreground">
            {JSON.stringify(lastPayload, null, 2)}
          </pre>
        </div>
      ) : null}
    </div>
  );
}

const meta: Meta<typeof InteractiveDemoShell> = {
  id: "questions-and-approvals-interactive-decision-views",
  title: "Tasks and conversations/Questions and approvals/Interactive Decision Views",
  component: InteractiveDemoShell,
  parameters: {
    layout: "fullscreen",
    paperclip: {
      capabilities: [
        "questions-and-approvals/questions",
        "questions-and-approvals/confirmations",
      ],
      implementation: "production",
      boundary: "fixtures",
      notes:
        "Renders live sandboxed request_decision_view interactions inside opaque-origin iframes with trusted host commit footers, fullscreen expansion, and settled read-only states.",
    },
  },
};

export default meta;
type Story = StoryObj<typeof InteractiveDemoShell>;

const wave1PendingInteraction: RequestDecisionViewInteraction = {
  ...BASE_INTERACTION,
  id: "dv-wave1-copy-review",
  title: "Review Wave 1 launch copy (5 deliverables)",
  payload: {
    version: 1,
    prompt:
      "Approve deliverables as-is, switch any item to Request tweaks, or edit copy inline before submitting.",
    html: WAVE1_HTML,
    data: WAVE1_DATA,
    submitLabel: "Submit review",
    cancelLabel: "Cancel",
    requireDraft: true,
    defaultHeight: 410,
  },
};

export const Wave1CopyReview: Story = {
  render: () => <InteractiveDemoShell initialInteraction={wave1PendingInteraction} />,
};

export const VisualAssetDirectionPicker: Story = {
  render: () => (
    <InteractiveDemoShell
      initialInteraction={{
        ...BASE_INTERACTION,
        id: "dv-visual-direction",
        title: "Pick hero header direction & art tweaks",
        payload: {
          version: 1,
          prompt:
            "Compare 3 Cliptoon hero concepts side-by-side, toggle art tweaks, and leave a note for the designer.",
          html: VISUAL_PICKER_HTML,
          data: {
            directions: [
              {
                id: "direction_a",
                label: "Direction A · Editorial",
                subtitle: "Monochrome stage, crisp blue CTA",
                mediaKey: "direction_a",
              },
              {
                id: "direction_b",
                label: "Direction B · Blueprint",
                subtitle: "Technical grid, cyan accent",
                mediaKey: "direction_b",
              },
              {
                id: "direction_c",
                label: "Direction C · Studio",
                subtitle: "Warm amber glow, Cliptoon focus",
                mediaKey: "direction_c",
              },
            ],
            tweaks: [
              "Higher contrast title",
              "Keep monochrome stage",
              "Add partner badge",
              "Tighter 1200×630 OG crop",
            ],
          },
          media: HERO_MEDIA,
          submitLabel: "Lock direction",
          defaultHeight: 340,
        },
      }}
    />
  ),
};

export const ReleaseScopeAndRolloutControls: Story = {
  render: () => (
    <InteractiveDemoShell
      initialInteraction={{
        ...BASE_INTERACTION,
        id: "dv-release-scope",
        title: "Approve v2026.12.16 release scope & canary rollout",
        payload: {
          version: 1,
          prompt:
            "Toggle Ship/Hold per PR, dial the initial canary rollout percentage, and tweak the changelog.",
          html: RELEASE_HTML,
          data: {
            defaultRolloutPct: 25,
            items: [
              { id: "pr-1", title: "Interactive Sandboxed Decision Views", pr: "#8142 · feat", ship: true },
              { id: "pr-2", title: "MCP Apps fullscreen keyboard Escape guard", pr: "#8139 · fix", ship: true },
              { id: "pr-3", title: "Slack interactive review link fallback", pr: "#8144 · feat", ship: true },
              { id: "pr-4", title: "Experimental multi-region runner pooling", pr: "#8121 · exp", ship: false },
            ],
            changelog:
              "- Added Interactive Decision Views (`request_decision_view`) for rich in-thread agent reviews.\n- Improved fullscreen dialog keyboard handling for sandboxed views.",
          },
          submitLabel: "Approve release plan",
          defaultHeight: 430,
        },
      }}
    />
  ),
};

export const FullscreenMode: Story = {
  render: () => (
    <InteractiveDemoShell
      initialInteraction={wave1PendingInteraction}
      initialDisplayMode="fullscreen"
    />
  ),
};

export const ResolvedReadOnlyState: Story = {
  render: () => (
    <InteractiveDemoShell
      defaultExpandedResolved
      initialInteraction={{
        ...wave1PendingInteraction,
        id: "dv-wave1-resolved",
        status: "answered",
        resolvedByUserId: "user-dotta",
        resolvedAt: "2026-12-16T14:45:00.000Z",
        result: {
          version: 1,
          outcome: "submitted",
          summary:
            "Approve 4 (Launch Blog, LinkedIn Post, Discord, Setup Docs) · Revise X Thread · 1 inline edit",
          value: {
            deliverables: {
              "launch-blog": { status: "approve", edited: false, comment: null },
              "x-thread": {
                status: "revise",
                edited: true,
                comment: "Tighten tweet 1 hook and drop the parenthetical.",
                tweets: [
                  "Agent approvals shouldn't be binary. Interactive Decision Views let agents attach real review UIs right inside a Paperclip thread.",
                  WAVE1_DATA.deliverables[1].tweets![1],
                  WAVE1_DATA.deliverables[1].tweets![2],
                ],
              },
              linkedin: { status: "approve", edited: false, comment: null },
              discord: { status: "approve", edited: false, comment: null },
              "setup-docs": { status: "approve", edited: false, comment: null },
            },
          },
        },
      }}
    />
  ),
};
