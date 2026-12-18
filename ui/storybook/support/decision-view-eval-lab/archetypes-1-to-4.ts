import type { DecisionViewArchetype } from "./types";

function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.trim())}`;
}

const DIRECTION_MEDIA: Record<string, string> = {
  dir_editorial: svgDataUrl(`
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360">
      <defs>
        <linearGradient id="g1" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#f7f5ef"/>
          <stop offset="100%" stop-color="#e8e3d7"/>
        </linearGradient>
        <linearGradient id="cap1" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#1f4dd6"/>
          <stop offset="100%" stop-color="#3aa35c"/>
        </linearGradient>
      </defs>
      <rect width="640" height="360" fill="url(#g1)"/>
      <line x1="48" y1="64" x2="592" y2="64" stroke="#18181b" stroke-opacity="0.14"/>
      <text x="48" y="48" font-family="Inter,system-ui,sans-serif" font-size="14" font-weight="600" fill="#52525b">PAPERCLIP · RELEASE NOTE</text>
      <text x="48" y="148" font-family="Inter,system-ui,sans-serif" font-size="40" font-weight="700" letter-spacing="-1.2" fill="#18181b">Decision Views</text>
      <text x="48" y="186" font-family="Inter,system-ui,sans-serif" font-size="18" fill="#52525b">Edit copy, compare artwork, ship in one click.</text>
      <rect x="48" y="232" width="144" height="36" rx="8" fill="#18181b"/>
      <text x="72" y="255" font-family="Inter,system-ui,sans-serif" font-size="14" font-weight="600" fill="#fafaf9">Inspect live →</text>
      <rect x="444" y="96" width="124" height="196" rx="62" fill="url(#cap1)"/>
      <circle cx="486" cy="176" r="9" fill="#09090b"/>
      <circle cx="526" cy="176" r="9" fill="#09090b"/>
      <path d="M494 204 Q506 216 518 204" fill="none" stroke="#09090b" stroke-width="5" stroke-linecap="round"/>
    </svg>
  `),
  dir_obsidian: svgDataUrl(`
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360">
      <defs>
        <radialGradient id="spot" cx="72%" cy="46%" r="55%">
          <stop offset="0%" stop-color="#2563eb" stop-opacity="0.45"/>
          <stop offset="100%" stop-color="#0b0c10" stop-opacity="1"/>
        </radialGradient>
        <linearGradient id="cap2" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#f3b49e"/>
          <stop offset="100%" stop-color="#1f4ed4"/>
        </linearGradient>
      </defs>
      <rect width="640" height="360" fill="#0b0c10"/>
      <rect width="640" height="360" fill="url(#spot)"/>
      <rect x="44" y="64" width="290" height="224" rx="14" fill="#14161c" stroke="#ffffff" stroke-opacity="0.14"/>
      <circle cx="66" cy="88" r="5" fill="#4ade80"/>
      <text x="80" y="92" font-family="ui-monospace,monospace" font-size="12" fill="#a1a1aa">request_decision_view</text>
      <line x1="60" y1="108" x2="318" y2="108" stroke="#ffffff" stroke-opacity="0.09"/>
      <rect x="60" y="124" width="220" height="14" rx="4" fill="#27272a"/>
      <rect x="60" y="150" width="244" height="14" rx="4" fill="#27272a"/>
      <rect x="60" y="176" width="170" height="14" rx="4" fill="#27272a"/>
      <rect x="60" y="226" width="112" height="34" rx="8" fill="#f4f4f5"/>
      <text x="82" y="247" font-family="Inter,system-ui,sans-serif" font-size="13" font-weight="600" fill="#09090b">Submit</text>
      <rect x="436" y="88" width="132" height="202" rx="66" fill="url(#cap2)"/>
      <circle cx="482" cy="172" r="9" fill="#09090b"/>
      <circle cx="522" cy="172" r="9" fill="#09090b"/>
    </svg>
  `),
  dir_studio: svgDataUrl(`
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360">
      <defs>
        <pattern id="grid" width="32" height="32" patternUnits="userSpaceOnUse">
          <path d="M 32 0 L 0 0 0 32" fill="none" stroke="#18181b" stroke-opacity="0.08"/>
        </pattern>
        <linearGradient id="cap3" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#f2d95f"/>
          <stop offset="100%" stop-color="#4fbcba"/>
        </linearGradient>
      </defs>
      <rect width="640" height="360" fill="#fafafa"/>
      <rect width="640" height="360" fill="url(#grid)"/>
      <rect x="36" y="36" width="568" height="288" rx="18" fill="none" stroke="#18181b" stroke-opacity="0.16"/>
      <rect x="262" y="72" width="116" height="176" rx="58" fill="url(#cap3)"/>
      <circle cx="300" cy="144" r="8" fill="#09090b"/>
      <circle cx="340" cy="144" r="8" fill="#09090b"/>
      <text x="320" y="286" text-anchor="middle" font-family="Inter,system-ui,sans-serif" font-size="24" font-weight="700" letter-spacing="-0.6" fill="#18181b">One surface. Structured decisions.</text>
    </svg>
  `),
};

export const ARCHETYPES_1_TO_4: DecisionViewArchetype[] = [
  {
    id: "01-launch-copy-review",
    number: 1,
    slug: "launch-copy-review",
    name: "Multi-Channel Launch Copy Review",
    shortName: "01 · Launch Copy",
    category: "Content & Editorial",
    title: "Review Wave 1 launch copy",
    prompt: "Approve or tweak X Thread, Launch Blog, and Discord copy before publishing.",
    submitLabel: "Approve launch copy",
    defaultHeight: 410,
    whatMakesItGood:
      "Channel-native previews (real tweet cards with live /280 mono meter, borderless editorial blog prose, Discord #announcements message) with underline tabs and compact Approve/Tweak segmented control.",
    data: {
      activeTab: "x",
      channels: [
        {
          id: "x",
          label: "X Thread",
          handle: "@papercliping",
          status: "tweak",
          note: "Tighten tweet 1 hook.",
          tweets: [
            "Most agent approvals break down the moment you want to say yes to 5 items and tweak 2 lines in the sixth. Interactive Decision Views put a real review surface right inside your Paperclip thread.",
            "Every view runs in an opaque-origin sandbox with zero network access. Your inline edits stay local until you click Paperclip's trusted Submit button.",
          ],
        },
        {
          id: "blog",
          label: "Launch Blog",
          handle: "paperclip.ing/blog",
          status: "approve",
          note: "",
          headline: "Interactive Decision Views for real agent reviews",
          body: "Approving agent work is rarely binary. Today we are shipping Interactive Decision Views: sandboxed review surfaces that match the medium of the decision — edit tweet threads with live character counts, compare hero artwork side by side, or tune a canary rollout slider before waking the agent with structured JSON.",
        },
        {
          id: "discord",
          label: "Discord",
          handle: "#announcements",
          status: "approve",
          note: "",
          body: "New in Paperclip: Interactive Decision Views (request_decision_view). Agents can now attach calm, channel-native review surfaces directly to task decisions. Try it in today's release and tell us what archetypes you want next.",
        },
      ],
    },
    html: `<div class="pv-root" id="app"></div>
<style>
  .tw-card{display:flex;gap:10px;align-items:flex-start}
  .tw-rail{display:flex;flex-direction:column;align-items:center;gap:4px;flex-shrink:0}
  .tw-av{width:30px;height:30px;border-radius:999px;background:var(--pv-selected);color:var(--pv-fg);display:grid;place-items:center;font-weight:600;font-size:12px}
  .tw-line{width:2px;flex:1;min-height:18px;background:var(--pv-border);border-radius:999px}
  .tw-body{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}
  .dc-box{border-left:2px solid var(--pv-interactive);padding-left:12px;display:flex;flex-direction:column;gap:4px}
  .over{color:var(--pv-danger);font-weight:600}
</style>
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var init=(api.initialDraft&&api.initialDraft.value)||api.data;
  var state=JSON.parse(JSON.stringify(init));
  var app=document.getElementById("app");

  function autoGrow(el){el.style.height="auto";el.style.height=el.scrollHeight+"px";}

  function emit(){
    var approved=0,tweaks=0,overLimit=false;
    state.channels.forEach(function(c){
      if(c.status==="approve")approved++; else tweaks++;
      if(c.tweets)c.tweets.forEach(function(t){if(t.length>280)overLimit=true;});
    });
    var parts=[];
    if(approved)parts.push("Approve "+approved);
    if(tweaks)parts.push("Tweak "+tweaks);
    if(overLimit)parts.push("Tweet over 280 chars");
    api.setDraft({value:state,summary:parts.join(" · "),valid:!overLimit});
  }

  function render(){
    app.innerHTML="";
    var tabs=document.createElement("div");
    tabs.className="pv-tabs";
    state.channels.forEach(function(c){
      var b=document.createElement("button");
      b.type="button";
      b.className="pv-tab";
      b.setAttribute("aria-selected",String(state.activeTab===c.id));
      b.innerHTML='<span class="pv-dot '+(c.status==="approve"?"pv-dot--ok":"pv-dot--warn")+'"></span>'+c.label;
      b.onclick=function(){state.activeTab=c.id;render();};
      tabs.appendChild(b);
    });
    app.appendChild(tabs);

    var cur=state.channels.find(function(c){return c.id===state.activeTab;})||state.channels[0];
    var bar=document.createElement("div");
    bar.className="pv-between";
    bar.innerHTML='<span class="pv-meta"><span class="pv-mono">'+cur.handle+'</span></span>';
    var seg=document.createElement("div");
    seg.className="pv-seg";
    [["approve","Approve","ok"],["tweak","Tweak","warn"]].forEach(function(opt){
      var btn=document.createElement("button");
      btn.type="button";
      btn.className="pv-seg-btn";
      btn.dataset.tone=opt[2];
      btn.setAttribute("aria-pressed",String(cur.status===opt[0]));
      btn.disabled=ro;
      btn.textContent=opt[1];
      btn.onclick=function(){cur.status=opt[0];emit();render();};
      seg.appendChild(btn);
    });
    bar.appendChild(seg);
    app.appendChild(bar);

    if(cur.id==="x"){
      var stack=document.createElement("div");
      stack.className="pv-stack";
      cur.tweets.forEach(function(tw,idx){
        var card=document.createElement("div");
        card.className="pv-card";
        var inner=document.createElement("div");
        inner.className="tw-card";
        inner.innerHTML='<div class="tw-rail"><div class="tw-av">P</div>'+(idx<cur.tweets.length-1?'<div class="tw-line"></div>':"")+'</div>';
        var body=document.createElement("div");
        body.className="tw-body";
        var head=document.createElement("div");
        head.className="pv-between";
        var count=document.createElement("span");
        count.className="pv-mono "+(tw.length>280?"over":"pv-muted");
        count.textContent=tw.length+"/280";
        head.innerHTML='<span class="pv-inline" style="gap:6px"><strong>Paperclip</strong><span class="pv-muted">'+cur.handle+' · '+(idx+1)+'/'+cur.tweets.length+'</span></span>';
        head.appendChild(count);
        var ta=document.createElement("textarea");
        ta.className="pv-prose";
        ta.rows=2;
        ta.disabled=ro;
        ta.value=tw;
        ta.oninput=function(){
          cur.tweets[idx]=ta.value;
          count.textContent=ta.value.length+"/280";
          count.className="pv-mono "+(ta.value.length>280?"over":"pv-muted");
          autoGrow(ta);
          emit();
        };
        body.appendChild(head);
        body.appendChild(ta);
        inner.appendChild(body);
        card.appendChild(inner);
        stack.appendChild(card);
        requestAnimationFrame(function(){autoGrow(ta);});
      });
      app.appendChild(stack);
    } else if(cur.id==="blog"){
      var wrap=document.createElement("div");
      wrap.className="pv-stack";
      var hl=document.createElement("input");
      hl.className="pv-input";
      hl.style.fontWeight="600";
      hl.style.fontSize="14px";
      hl.disabled=ro;
      hl.value=cur.headline||"";
      hl.oninput=function(){cur.headline=hl.value;emit();};
      var ta=document.createElement("textarea");
      ta.className="pv-prose";
      ta.rows=4;
      ta.disabled=ro;
      ta.value=cur.body||"";
      ta.oninput=function(){cur.body=ta.value;autoGrow(ta);emit();};
      wrap.appendChild(hl);
      wrap.appendChild(ta);
      app.appendChild(wrap);
      requestAnimationFrame(function(){autoGrow(ta);});
    } else {
      var dc=document.createElement("div");
      dc.className="dc-box";
      dc.innerHTML='<div class="pv-meta"><strong>Paperclip Bot</strong><span class="pv-badge pv-badge--info">APP</span><span class="pv-mono">Today at 09:00</span></div>';
      var ta=document.createElement("textarea");
      ta.className="pv-prose";
      ta.rows=3;
      ta.disabled=ro;
      ta.value=cur.body||"";
      ta.oninput=function(){cur.body=ta.value;autoGrow(ta);emit();};
      dc.appendChild(ta);
      app.appendChild(dc);
      requestAnimationFrame(function(){autoGrow(ta);});
    }

    var note=document.createElement("input");
    note.className="pv-input";
    note.disabled=ro;
    note.placeholder="Optional tweak note for "+cur.label+"…";
    note.value=cur.note||"";
    note.oninput=function(){cur.note=note.value;emit();};
    app.appendChild(note);
  }

  emit();
  render();
})();
</script>`,
  },
  {
    id: "02-visual-direction-picker",
    number: 2,
    slug: "visual-direction-picker",
    name: "Visual / Creative Direction Picker",
    shortName: "02 · Visual Picker",
    category: "Creative & Brand",
    title: "Pick launch hero visual direction",
    prompt: "Select one artwork direction and toggle any final art-direction tweaks.",
    submitLabel: "Lock visual direction",
    defaultHeight: 340,
    whatMakesItGood:
      "3-up full-bleed 16:9 artwork gallery cards with crisp selection ring, zero form chrome, compact toggleable tweak chips, and a single art-direction note.",
    media: DIRECTION_MEDIA,
    data: {
      selected: "dir_editorial",
      directions: [
        { id: "dir_editorial", title: "Editorial Paper", ratio: "16:9", caption: "Warm paper grain + bold type" },
        { id: "dir_obsidian", title: "Obsidian Spotlight", ratio: "16:9", caption: "Dark UI card + radial glow" },
        { id: "dir_studio", title: "Studio Grid", ratio: "16:9", caption: "Centered capsule on drafting grid" },
      ],
      tweaks: ["Higher contrast", "Monochrome stage", "Partner badge", "Tighter crop"],
      activeTweaks: ["Higher contrast"],
      note: "",
    },
    html: `<div class="pv-root" id="app"></div>
<style>
  .art-thumb{width:100%;aspect-ratio:16/9;object-fit:cover;border-radius:5px;display:block;margin-bottom:8px;background:var(--pv-surface)}
</style>
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var state=JSON.parse(JSON.stringify((api.initialDraft&&api.initialDraft.value)||api.data));
  var app=document.getElementById("app");

  function emit(){
    var picked=state.directions.find(function(d){return d.id===state.selected;});
    var summary="Direction: "+(picked?picked.title:"None");
    if(state.activeTweaks.length)summary+=" · "+state.activeTweaks.join(", ");
    if(state.note&&state.note.trim())summary+=" · Note added";
    api.setDraft({value:{selected:state.selected,tweaks:state.activeTweaks,note:state.note},summary:summary,valid:Boolean(picked)});
  }

  function render(){
    app.innerHTML="";
    var grid=document.createElement("div");
    grid.className="pv-grid-3";
    state.directions.forEach(function(d){
      var isSel=state.selected===d.id;
      var card=document.createElement("button");
      card.type="button";
      card.disabled=ro;
      card.className="pv-card pv-card--clickable"+(isSel?" pv-card--selected":"");
      card.style.padding="8px";
      var img=document.createElement("img");
      img.className="art-thumb";
      img.alt=d.title;
      img.src=(api.media&&api.media[d.id])||"";
      var head=document.createElement("div");
      head.className="pv-between";
      head.innerHTML='<span style="font-weight:600;font-size:12.5px">'+d.title+'</span><span class="pv-mono pv-muted">'+d.ratio+'</span>';
      var cap=document.createElement("div");
      cap.className="pv-muted";
      cap.style.fontSize="11.5px";
      cap.style.marginTop="2px";
      cap.textContent=d.caption;
      card.appendChild(img);
      card.appendChild(head);
      card.appendChild(cap);
      card.onclick=function(){state.selected=d.id;emit();render();};
      grid.appendChild(card);
    });
    app.appendChild(grid);

    var tweaksRow=document.createElement("div");
    tweaksRow.className="pv-inline";
    var lbl=document.createElement("span");
    lbl.className="pv-label";
    lbl.textContent="Tweaks";
    tweaksRow.appendChild(lbl);
    state.tweaks.forEach(function(t){
      var active=state.activeTweaks.indexOf(t)>=0;
      var chip=document.createElement("button");
      chip.type="button";
      chip.className="pv-chip";
      chip.disabled=ro;
      chip.setAttribute("aria-pressed",String(active));
      chip.textContent=t;
      chip.onclick=function(){
        var i=state.activeTweaks.indexOf(t);
        if(i>=0)state.activeTweaks.splice(i,1); else state.activeTweaks.push(t);
        emit();render();
      };
      tweaksRow.appendChild(chip);
    });
    app.appendChild(tweaksRow);

    var note=document.createElement("input");
    note.className="pv-input";
    note.disabled=ro;
    note.placeholder="Optional art-direction note (e.g. nudge capsule 12px right)…";
    note.value=state.note||"";
    note.oninput=function(){state.note=note.value;emit();};
    app.appendChild(note);
  }

  emit();
  render();
})();
</script>`,
  },
  {
    id: "03-before-after-diff",
    number: 3,
    slug: "before-after-diff",
    name: "Code / Copy Before-After Diff",
    shortName: "03 · Before/After Diff",
    category: "Engineering & Copy",
    title: "Approve SQL index & query diff",
    prompt: "Accept or skip each hunk before the migration PR is updated.",
    submitLabel: "Apply accepted hunks",
    defaultHeight: 400,
    whatMakesItGood:
      "Hunk-level .pv-diff blocks with semantic add/del tinting, per-hunk Accept/Skip segmented toggles, and optional inline override note.",
    data: {
      file: "packages/db/migrations/0094_issues_inbox_idx.sql",
      hunks: [
        {
          id: "h1",
          header: "@@ -1,3 +1,5 @@ Partial index for pending inbox queries",
          decision: "accept",
          override: "",
          lines: [
            { t: "ctx", s: " -- Speeds up Mine inbox scan from 410ms to 14ms" },
            { t: "del", s: "-CREATE INDEX issues_company_status_idx ON issues (company_id, status);" },
            { t: "add", s: "+CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_inbox_pending_idx" },
            { t: "add", s: "+  ON issues (company_id, updated_at DESC) WHERE status IN ('todo', 'in_review');" },
          ],
        },
        {
          id: "h2",
          header: "@@ -18,4 +20,3 @@ Drop redundant ORDER BY fallback",
          decision: "accept",
          override: "",
          lines: [
            { t: "del", s: "-ORDER BY updated_at DESC, created_at DESC LIMIT 50;" },
            { t: "add", s: "+ORDER BY updated_at DESC LIMIT 50;" },
          ],
        },
        {
          id: "h3",
          header: "@@ -42,2 +43,3 @@ Cap lock wait during migration",
          decision: "skip",
          override: "Use 5s instead of 2s for staging.",
          lines: [
            { t: "add", s: "+SET lock_timeout = '2s';" },
          ],
        },
      ],
    },
    html: `<div class="pv-root" id="app"></div>
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var state=JSON.parse(JSON.stringify((api.initialDraft&&api.initialDraft.value)||api.data));
  var app=document.getElementById("app");

  function emit(){
    var acc=state.hunks.filter(function(h){return h.decision==="accept";}).length;
    var skip=state.hunks.length-acc;
    var notes=state.hunks.filter(function(h){return h.override&&h.override.trim();}).length;
    var summary="Accept "+acc+"/"+state.hunks.length+" hunks"+(skip?" · Skip "+skip:"")+(notes?" · "+notes+" note"+(notes>1?"s":""):"");
    api.setDraft({value:state,summary:summary,valid:true});
  }

  function render(){
    app.innerHTML="";
    var meta=document.createElement("div");
    meta.className="pv-between";
    meta.innerHTML='<span class="pv-mono pv-muted">'+state.file+'</span><span class="pv-mono pv-muted">'+state.hunks.length+' hunks</span>';
    app.appendChild(meta);

    state.hunks.forEach(function(h){
      var box=document.createElement("div");
      box.className="pv-diff";
      var head=document.createElement("div");
      head.className="pv-diff-hunk";
      var title=document.createElement("span");
      title.textContent=h.header;
      var seg=document.createElement("div");
      seg.className="pv-seg";
      [["accept","Accept","ok"],["skip","Skip","warn"]].forEach(function(opt){
        var b=document.createElement("button");
        b.type="button";
        b.className="pv-seg-btn";
        b.dataset.tone=opt[2];
        b.disabled=ro;
        b.setAttribute("aria-pressed",String(h.decision===opt[0]));
        b.textContent=opt[1];
        b.onclick=function(){h.decision=opt[0];emit();render();};
        seg.appendChild(b);
      });
      head.appendChild(title);
      head.appendChild(seg);
      box.appendChild(head);

      h.lines.forEach(function(ln){
        var row=document.createElement("div");
        row.className="pv-diff-line"+(ln.t==="add"?" pv-diff-add":ln.t==="del"?" pv-diff-del":"");
        row.textContent=ln.s;
        box.appendChild(row);
      });

      if(h.decision==="skip"||h.override){
        var ovWrap=document.createElement("div");
        ovWrap.style.padding="6px 8px";
        ovWrap.style.borderTop="1px solid var(--pv-border)";
        var inp=document.createElement("input");
        inp.className="pv-input";
        inp.disabled=ro;
        inp.placeholder="Optional override or reason for skipping…";
        inp.value=h.override||"";
        inp.oninput=function(){h.override=inp.value;emit();};
        ovWrap.appendChild(inp);
        box.appendChild(ovWrap);
      }
      app.appendChild(box);
    });
  }

  emit();
  render();
})();
</script>`,
  },
  {
    id: "04-release-scope-rollout",
    number: 4,
    slug: "release-scope-rollout",
    name: "Release Scope & Canary Rollout",
    shortName: "04 · Release Rollout",
    category: "Release & Ops",
    title: "Approve v2026.12.18 release scope & canary",
    prompt: "Toggle Ship/Hold per PR, dial the initial canary percentage, and edit release notes.",
    submitLabel: "Approve release plan",
    defaultHeight: 410,
    whatMakesItGood:
      "Dense hairline PR table with mono PR numbers, custom .pv-slider with clickable 10/25/50/100% step markers, and borderless inline-editable changelog.",
    data: {
      rolloutPct: 25,
      prs: [
        { id: "8142", title: "Decision View CSS micro-kit & theme sync", kind: "feat", ship: true },
        { id: "8139", title: "Fullscreen Escape guard for sandboxed iframes", kind: "fix", ship: true },
        { id: "8144", title: "Slack interactive review link fallback", kind: "feat", ship: true },
        { id: "8121", title: "Multi-region runner pooling (experimental)", kind: "exp", ship: false },
      ],
      changelog:
        "- Added pre-injected .pv-* micro-kit and live dark/light theme sync for Interactive Decision Views.\n- Improved fullscreen keyboard Escape handling inside sandboxed review frames.",
    },
    html: `<div class="pv-root" id="app"></div>
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var state=JSON.parse(JSON.stringify((api.initialDraft&&api.initialDraft.value)||api.data));
  var app=document.getElementById("app");

  function emit(){
    var ship=state.prs.filter(function(p){return p.ship;}).length;
    var hold=state.prs.length-ship;
    api.setDraft({
      value:state,
      summary:"Ship "+ship+" PRs"+(hold?" · Hold "+hold:"")+" · Canary "+state.rolloutPct+"%",
      valid:ship>0
    });
  }

  function render(){
    app.innerHTML="";
    var list=document.createElement("div");
    list.className="pv-list";
    state.prs.forEach(function(p){
      var row=document.createElement("div");
      row.className="pv-row";
      var left=document.createElement("div");
      left.style.minWidth="0";
      left.innerHTML='<div style="font-weight:500">'+p.title+'</div><div class="pv-meta"><span class="pv-mono">#'+p.id+'</span><span class="pv-badge">'+p.kind+'</span></div>';
      var seg=document.createElement("div");
      seg.className="pv-seg";
      [[true,"Ship","ok"],[false,"Hold","warn"]].forEach(function(opt){
        var b=document.createElement("button");
        b.type="button";
        b.className="pv-seg-btn";
        b.dataset.tone=opt[2];
        b.disabled=ro;
        b.setAttribute("aria-pressed",String(p.ship===opt[0]));
        b.textContent=opt[1];
        b.onclick=function(){p.ship=opt[0];emit();render();};
        seg.appendChild(b);
      });
      row.appendChild(left);
      row.appendChild(seg);
      list.appendChild(row);
    });
    app.appendChild(list);

    var sliderBlock=document.createElement("div");
    sliderBlock.className="pv-stack";
    var sHead=document.createElement("div");
    sHead.className="pv-between";
    var pctLabel=document.createElement("span");
    pctLabel.className="pv-mono";
    pctLabel.style.fontWeight="600";
    pctLabel.textContent=state.rolloutPct+"%";
    sHead.innerHTML='<span class="pv-label">Initial canary rollout</span>';
    sHead.appendChild(pctLabel);

    var slider=document.createElement("input");
    slider.type="range";
    slider.className="pv-slider";
    slider.min="5";
    slider.max="100";
    slider.step="5";
    slider.disabled=ro;
    slider.value=String(state.rolloutPct);
    slider.oninput=function(){
      state.rolloutPct=Number(slider.value);
      pctLabel.textContent=state.rolloutPct+"%";
      emit();
    };

    var steps=document.createElement("div");
    steps.className="pv-inline";
    [10,25,50,100].forEach(function(v){
      var c=document.createElement("button");
      c.type="button";
      c.className="pv-chip pv-mono";
      c.disabled=ro;
      c.setAttribute("aria-pressed",String(state.rolloutPct===v));
      c.textContent=v+"%";
      c.onclick=function(){state.rolloutPct=v;emit();render();};
      steps.appendChild(c);
    });
    sliderBlock.appendChild(sHead);
    sliderBlock.appendChild(slider);
    sliderBlock.appendChild(steps);
    app.appendChild(sliderBlock);

    var hr=document.createElement("hr");
    hr.className="pv-divider";
    app.appendChild(hr);

    var clLabel=document.createElement("div");
    clLabel.className="pv-label";
    clLabel.textContent="Release notes";
    var ta=document.createElement("textarea");
    ta.className="pv-prose";
    ta.rows=3;
    ta.disabled=ro;
    ta.value=state.changelog||"";
    ta.oninput=function(){state.changelog=ta.value;ta.style.height="auto";ta.style.height=ta.scrollHeight+"px";emit();};
    app.appendChild(clLabel);
    app.appendChild(ta);
    requestAnimationFrame(function(){ta.style.height="auto";ta.style.height=ta.scrollHeight+"px";});
  }

  emit();
  render();
})();
</script>`,
  },
];
