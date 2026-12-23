import type { DecisionViewArchetype } from "./types";

function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.trim())}`;
}

const DIRECTION_MEDIA: Record<string, string> = {
  dir_editorial: svgDataUrl(`
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360">
      <defs>
        <linearGradient id="g1" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#f8f6f0"/>
          <stop offset="100%" stop-color="#eae4d6"/>
        </linearGradient>
        <linearGradient id="cap1" x1="0" y1="0" x2="0.2" y2="1">
          <stop offset="0%" stop-color="#2563eb"/>
          <stop offset="100%" stop-color="#16a34a"/>
        </linearGradient>
      </defs>
      <rect width="640" height="360" fill="url(#g1)"/>
      <rect x="36" y="32" width="568" height="296" rx="14" fill="#ffffff" fill-opacity="0.65" stroke="#18181b" stroke-opacity="0.08"/>
      <line x1="60" y1="74" x2="580" y2="74" stroke="#18181b" stroke-opacity="0.1"/>
      <circle cx="72" cy="54" r="5" fill="#18181b"/>
      <text x="86" y="58" font-family="Inter,system-ui,sans-serif" font-size="12" font-weight="600" letter-spacing="0.4" fill="#52525b">PAPERCLIP · ISSUE 04</text>
      <text x="60" y="148" font-family="Inter,system-ui,sans-serif" font-size="38" font-weight="700" letter-spacing="-1.4" fill="#18181b">Decision Views</text>
      <text x="60" y="182" font-family="Inter,system-ui,sans-serif" font-size="16" fill="#52525b">Calm, structured reviews inside your thread.</text>
      <rect x="60" y="218" width="132" height="34" rx="8" fill="#18181b"/>
      <text x="82" y="239" font-family="Inter,system-ui,sans-serif" font-size="13" font-weight="600" fill="#fafaf9">Read post →</text>
      <rect x="448" y="102" width="108" height="172" rx="54" fill="url(#cap1)"/>
      <circle cx="486" cy="170" r="7.5" fill="#09090b"/>
      <circle cx="520" cy="170" r="7.5" fill="#09090b"/>
      <path d="M493 194 Q503 204 513 194" fill="none" stroke="#09090b" stroke-width="4.5" stroke-linecap="round"/>
    </svg>
  `),
  dir_obsidian: svgDataUrl(`
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360">
      <defs>
        <radialGradient id="spot" cx="74%" cy="44%" r="58%">
          <stop offset="0%" stop-color="#3b82f6" stop-opacity="0.38"/>
          <stop offset="55%" stop-color="#1e1b4b" stop-opacity="0.22"/>
          <stop offset="100%" stop-color="#090a0d" stop-opacity="1"/>
        </radialGradient>
        <linearGradient id="cap2" x1="0" y1="0" x2="0.1" y2="1">
          <stop offset="0%" stop-color="#f3b49e"/>
          <stop offset="100%" stop-color="#2563eb"/>
        </linearGradient>
      </defs>
      <rect width="640" height="360" fill="#090a0d"/>
      <rect width="640" height="360" fill="url(#spot)"/>
      <rect x="44" y="54" width="318" height="252" rx="14" fill="#12141a" stroke="#ffffff" stroke-opacity="0.12"/>
      <circle cx="68" cy="80" r="4.5" fill="#4ade80"/>
      <text x="82" y="84" font-family="ui-monospace,monospace" font-size="12" fill="#a1a1aa">request_decision_view</text>
      <line x1="60" y1="102" x2="346" y2="102" stroke="#ffffff" stroke-opacity="0.08"/>
      <rect x="60" y="120" width="212" height="12" rx="4" fill="#27272a"/>
      <rect x="60" y="144" width="256" height="12" rx="4" fill="#27272a"/>
      <rect x="60" y="168" width="168" height="12" rx="4" fill="#27272a"/>
      <rect x="60" y="206" width="286" height="24" rx="6" fill="#1c1f28" stroke="#ffffff" stroke-opacity="0.08"/>
      <rect x="60" y="252" width="116" height="32" rx="7" fill="#f4f4f5"/>
      <text x="82" y="272" font-family="Inter,system-ui,sans-serif" font-size="12.5" font-weight="600" fill="#09090b">Approve plan</text>
      <rect x="438" y="88" width="124" height="190" rx="62" fill="url(#cap2)"/>
      <circle cx="480" cy="166" r="8" fill="#09090b"/>
      <circle cx="520" cy="166" r="8" fill="#09090b"/>
    </svg>
  `),
  dir_blueprint: svgDataUrl(`
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360">
      <defs>
        <pattern id="grid" width="24" height="24" patternUnits="userSpaceOnUse">
          <path d="M 24 0 L 0 0 0 24" fill="none" stroke="#2563eb" stroke-opacity="0.1"/>
        </pattern>
        <linearGradient id="cap3" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#f2d95f"/>
          <stop offset="100%" stop-color="#4fbcba"/>
        </linearGradient>
      </defs>
      <rect width="640" height="360" fill="#f7f9fc"/>
      <rect width="640" height="360" fill="url(#grid)"/>
      <rect x="34" y="34" width="572" height="292" rx="14" fill="none" stroke="#2563eb" stroke-opacity="0.22" stroke-dasharray="4 4"/>
      <line x1="320" y1="34" x2="320" y2="326" stroke="#2563eb" stroke-opacity="0.12"/>
      <rect x="266" y="72" width="108" height="162" rx="54" fill="url(#cap3)"/>
      <circle cx="302" cy="138" r="7.5" fill="#09090b"/>
      <circle cx="338" cy="138" r="7.5" fill="#09090b"/>
      <text x="320" y="278" text-anchor="middle" font-family="Inter,system-ui,sans-serif" font-size="22" font-weight="700" letter-spacing="-0.6" fill="#0f172a">One surface. Structured decisions.</text>
      <text x="320" y="302" text-anchor="middle" font-family="ui-monospace,monospace" font-size="11.5" fill="#475569">16:9 · PRECISION BLUEPRINT · V2</text>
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
    defaultHeight: 360,
    whatMakesItGood:
      "Connected X thread with continuous vertical rail and live /280 mono meter, borderless editorial Blog preview, authentic Discord #announcements block, and progressive-disclosure revision note.",
    data: {
      activeTab: "x",
      channels: [
        {
          id: "x",
          label: "X Thread",
          handle: "@papercliping",
          status: "tweak",
          note: "Tighten tweet 1 hook before publishing.",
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
          lead: "Approving agent work is rarely binary. Today we are shipping sandboxed review surfaces that match the medium of the decision.",
          body: "Edit tweet threads with live character counts, compare hero artwork side by side, or tune a canary rollout rail before waking the agent with structured JSON. Every view runs in an opaque-origin iframe with strict CSP and commits only through Paperclip's trusted footer.",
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
  .tw-av{background:linear-gradient(160deg,var(--pv-interactive),var(--pv-ok));color:var(--pv-card)}
  .dc-msg{display:flex;gap:11px;align-items:flex-start}
  .dc-accent{border-left:2px solid var(--pv-interactive);padding-left:12px}
  .blog-hl{width:100%;border:0;background:transparent;font-size:17px;font-weight:650;letter-spacing:-0.02em;line-height:1.3;color:var(--pv-fg);padding:2px 0;outline:none}
  .cnt-warn{color:var(--pv-warn);font-weight:600}
  .cnt-over{color:var(--pv-danger);font-weight:600}
</style>
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var state=JSON.parse(JSON.stringify(api.data));
  var saved=api.readOnly&&api.resolvedValue?api.resolvedValue:(api.initialDraft&&api.initialDraft.value);
  if(saved&&Array.isArray(saved.channels)){state.channels=saved.channels;if(saved.activeTab)state.activeTab=saved.activeTab;}
  var noteOpen={};
  var app=document.getElementById("app");

  function autoGrow(el){el.style.height="auto";el.style.height=(el.scrollHeight+2)+"px";}
  function cntClass(n){return n>280?"cnt-over":n>=255?"cnt-warn":"pv-muted";}

  function emit(){
    var approved=0,tweaks=0,overLimit=false;
    state.channels.forEach(function(c){
      if(c.status==="approve")approved++; else tweaks++;
      if(c.tweets)c.tweets.forEach(function(t){if(t.length>280)overLimit=true;});
    });
    var parts=[];
    if(approved)parts.push("Approve "+approved);
    if(tweaks)parts.push("Tweak "+tweaks);
    if(overLimit)parts.push("Over 280 chars");
    api.setDraft({value:state,summary:parts.join(" · "),valid:!overLimit});
  }

  function render(){
    app.innerHTML="";
    var top=document.createElement("div");
    top.className="pv-between";
    top.style.borderBottom="1px solid var(--pv-border)";

    var tabs=document.createElement("div");
    tabs.className="pv-tabs";
    tabs.style.borderBottom="0";
    state.channels.forEach(function(c){
      var b=document.createElement("button");
      b.type="button";
      b.className="pv-tab";
      b.setAttribute("aria-selected",String(state.activeTab===c.id));
      b.innerHTML='<span class="pv-dot '+(c.status==="approve"?"pv-dot--ok":"pv-dot--warn")+'"></span>'+c.label;
      b.onclick=function(){state.activeTab=c.id;render();};
      tabs.appendChild(b);
    });

    var cur=state.channels.find(function(c){return c.id===state.activeTab;})||state.channels[0];
    var seg=document.createElement("div");
    seg.className="pv-seg";
    seg.style.marginBottom="6px";
    [["approve","Approve","ok"],["tweak","Tweak","warn"]].forEach(function(opt){
      var btn=document.createElement("button");
      btn.type="button";
      btn.className="pv-seg-btn";
      btn.dataset.tone=opt[2];
      btn.setAttribute("aria-pressed",String(cur.status===opt[0]));
      btn.disabled=ro;
      btn.textContent=opt[1];
      btn.onclick=function(){
        cur.status=opt[0];
        if(opt[0]==="tweak")noteOpen[cur.id]=true;
        emit();render();
      };
      seg.appendChild(btn);
    });

    top.appendChild(tabs);
    top.appendChild(seg);
    app.appendChild(top);

    if(cur.id==="x"){
      var thread=document.createElement("div");
      thread.className="pv-thread";
      cur.tweets.forEach(function(tw,idx){
        var item=document.createElement("div");
        item.className="pv-thread-item";
        var rail=document.createElement("div");
        rail.className="pv-thread-rail";
        rail.innerHTML='<div class="pv-avatar tw-av">P</div>'+(idx<cur.tweets.length-1?'<div class="pv-thread-line"></div>':"");
        var body=document.createElement("div");
        body.className="pv-thread-body";
        var head=document.createElement("div");
        head.className="pv-between";
        head.innerHTML='<span class="pv-inline" style="gap:6px"><strong style="font-weight:600">Paperclip</strong><span class="pv-muted">'+cur.handle+' · '+(idx+1)+'/'+cur.tweets.length+'</span></span>';
        var count=document.createElement("span");
        count.className="pv-mono "+cntClass(tw.length);
        count.textContent=tw.length+"/280";
        head.appendChild(count);

        var ta=document.createElement("textarea");
        ta.className="pv-prose";
        ta.rows=2;
        ta.disabled=ro;
        ta.value=tw;
        ta.oninput=function(){
          cur.tweets[idx]=ta.value;
          count.textContent=ta.value.length+"/280";
          count.className="pv-mono "+cntClass(ta.value.length);
          autoGrow(ta);
          emit();
        };
        body.appendChild(head);
        body.appendChild(ta);
        item.appendChild(rail);
        item.appendChild(body);
        thread.appendChild(item);
        requestAnimationFrame(function(){autoGrow(ta);});
      });
      app.appendChild(thread);
    } else if(cur.id==="blog"){
      var art=document.createElement("div");
      art.className="pv-stack";
      art.style.gap="6px";
      var slug=document.createElement("div");
      slug.className="pv-mono pv-muted";
      slug.textContent=cur.handle;
      var hl=document.createElement("input");
      hl.className="blog-hl";
      hl.disabled=ro;
      hl.value=cur.headline||"";
      hl.oninput=function(){cur.headline=hl.value;emit();};
      var lead=document.createElement("textarea");
      lead.className="pv-prose";
      lead.style.color="var(--pv-muted)";
      lead.rows=2;
      lead.disabled=ro;
      lead.value=cur.lead||"";
      lead.oninput=function(){cur.lead=lead.value;autoGrow(lead);emit();};
      var body=document.createElement("textarea");
      body.className="pv-prose";
      body.rows=3;
      body.disabled=ro;
      body.value=cur.body||"";
      body.oninput=function(){cur.body=body.value;autoGrow(body);emit();};
      art.appendChild(slug);
      art.appendChild(hl);
      art.appendChild(lead);
      art.appendChild(body);
      app.appendChild(art);
      requestAnimationFrame(function(){autoGrow(lead);autoGrow(body);});
    } else {
      var dc=document.createElement("div");
      dc.className="dc-msg";
      dc.innerHTML='<div class="pv-avatar tw-av">P</div>';
      var right=document.createElement("div");
      right.className="dc-accent";
      right.style.flex="1";
      right.innerHTML='<div class="pv-meta"><strong style="color:var(--pv-fg)">Paperclip</strong><span class="pv-badge pv-badge--info">APP</span><span class="pv-mono">'+cur.handle+' · Today 09:00</span></div>';
      var ta=document.createElement("textarea");
      ta.className="pv-prose";
      ta.rows=3;
      ta.disabled=ro;
      ta.value=cur.body||"";
      ta.oninput=function(){cur.body=ta.value;autoGrow(ta);emit();};
      right.appendChild(ta);
      dc.appendChild(right);
      app.appendChild(dc);
      requestAnimationFrame(function(){autoGrow(ta);});
    }

    var showNote=Boolean(noteOpen[cur.id]||(cur.note&&cur.note.trim()));
    if(showNote){
      var callout=document.createElement("div");
      callout.className="pv-callout";
      var note=document.createElement("input");
      note.className="pv-input";
      note.disabled=ro;
      note.placeholder="Revision note for "+cur.label+"…";
      note.value=cur.note||"";
      note.oninput=function(){cur.note=note.value;emit();};
      callout.appendChild(note);
      app.appendChild(callout);
    } else if(!ro){
      var addBtn=document.createElement("button");
      addBtn.type="button";
      addBtn.className="pv-ghost-btn";
      addBtn.textContent="+ Add revision note";
      addBtn.onclick=function(){noteOpen[cur.id]=true;render();};
      app.appendChild(addBtn);
    }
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
    prompt: "Choose one visual direction and toggle any final art-direction tweaks.",
    submitLabel: "Lock visual direction",
    defaultHeight: 300,
    whatMakesItGood:
      "3 full-bleed 16:9 SVG artboards with tactile hover lift, top-right checkmark badge on selection, checkmark tweak chips, and progressive-disclosure art note.",
    media: DIRECTION_MEDIA,
    data: {
      selected: "dir_editorial",
      directions: [
        { id: "dir_editorial", title: "Warm Editorial", ratio: "16:9", caption: "Paper grain + clean editorial type" },
        { id: "dir_obsidian", title: "Obsidian Spotlight", ratio: "16:9", caption: "Dark UI card + subtle radial glow" },
        { id: "dir_blueprint", title: "Precision Blueprint", ratio: "16:9", caption: "Drafting grid + centered capsule" },
      ],
      tweaks: ["Higher contrast", "Monochrome stage", "Partner badge", "Tighter crop"],
      activeTweaks: ["Higher contrast"],
      note: "",
    },
    html: `<div class="pv-root" id="app"></div>
<style>
  .art-wrap{position:relative;overflow:hidden;border-radius:6px;margin-bottom:9px;background:var(--pv-surface)}
  .art-thumb{width:100%;aspect-ratio:16/9;object-fit:cover;display:block}
  .art-check{position:absolute;top:7px;right:7px;width:20px;height:20px;border-radius:999px;background:var(--pv-interactive);color:var(--pv-card);display:grid;place-items:center;box-shadow:0 2px 6px rgba(0,0,0,0.35)}
</style>
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var state=JSON.parse(JSON.stringify(api.data));
  var saved=api.readOnly&&api.resolvedValue?api.resolvedValue:(api.initialDraft&&api.initialDraft.value);
  if(saved&&typeof saved==="object"){
    if(saved.selected)state.selected=saved.selected;
    if(Array.isArray(saved.tweaks))state.activeTweaks=saved.tweaks;
    if(typeof saved.note==="string")state.note=saved.note;
  }
  var noteOpen=Boolean(state.note&&state.note.trim());
  var app=document.getElementById("app");
  var CHECK_SVG='<svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M2.2 6.3L4.8 8.9L9.8 3.4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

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
      var wrap=document.createElement("div");
      wrap.className="art-wrap";
      var img=document.createElement("img");
      img.className="art-thumb";
      img.alt=d.title;
      img.src=(api.media&&api.media[d.id])||"";
      wrap.appendChild(img);
      if(isSel){
        var ck=document.createElement("span");
        ck.className="art-check";
        ck.innerHTML=CHECK_SVG;
        wrap.appendChild(ck);
      }
      var head=document.createElement("div");
      head.className="pv-between";
      head.innerHTML='<span style="font-weight:600;font-size:12.5px">'+d.title+'</span><span class="pv-mono pv-muted">'+d.ratio+'</span>';
      var cap=document.createElement("div");
      cap.className="pv-muted";
      cap.style.fontSize="11.5px";
      cap.style.marginTop="2px";
      cap.textContent=d.caption;
      card.appendChild(wrap);
      card.appendChild(head);
      card.appendChild(cap);
      card.onclick=function(){state.selected=d.id;emit();render();};
      grid.appendChild(card);
    });
    app.appendChild(grid);

    var footerRow=document.createElement("div");
    footerRow.className="pv-between";
    var tweaksRow=document.createElement("div");
    tweaksRow.className="pv-inline";
    state.tweaks.forEach(function(t){
      var active=state.activeTweaks.indexOf(t)>=0;
      var chip=document.createElement("button");
      chip.type="button";
      chip.className="pv-chip";
      chip.disabled=ro;
      chip.setAttribute("aria-pressed",String(active));
      chip.innerHTML=(active?CHECK_SVG:"")+"<span>"+t+"</span>";
      chip.onclick=function(){
        var i=state.activeTweaks.indexOf(t);
        if(i>=0)state.activeTweaks.splice(i,1); else state.activeTweaks.push(t);
        emit();render();
      };
      tweaksRow.appendChild(chip);
    });
    footerRow.appendChild(tweaksRow);

    if(!noteOpen&&!ro){
      var addNote=document.createElement("button");
      addNote.type="button";
      addNote.className="pv-ghost-btn";
      addNote.style.marginLeft="0";
      addNote.textContent="+ Art note";
      addNote.onclick=function(){noteOpen=true;render();};
      footerRow.appendChild(addNote);
    }
    app.appendChild(footerRow);

    if(noteOpen){
      var note=document.createElement("input");
      note.className="pv-input";
      note.disabled=ro;
      note.placeholder="Art-direction note (e.g. nudge capsule 12px right)…";
      note.value=state.note||"";
      note.oninput=function(){state.note=note.value;emit();};
      app.appendChild(note);
    }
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
    prompt: "Accept or skip each hunk before updating the migration PR.",
    submitLabel: "Apply accepted hunks",
    defaultHeight: 370,
    whatMakesItGood:
      "Single unified diff file surface with +4/-2 diffstat, line-number gutter, human-readable hunk titles, dimmed skipped hunks, and inline override callout only on skipped hunks.",
    data: {
      file: "packages/db/migrations/0094_issues_inbox_idx.sql",
      hunks: [
        {
          id: "h1",
          title: "Partial index for pending inbox queries",
          decision: "accept",
          override: "",
          lines: [
            { ln: "1", t: "ctx", s: "-- Speeds up Mine inbox scan from 410ms to 14ms" },
            { ln: "2", t: "del", s: "- CREATE INDEX issues_company_status_idx ON issues (company_id, status);" },
            { ln: "2", t: "add", s: "+ CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_inbox_pending_idx" },
            { ln: "3", t: "add", s: "+   ON issues (company_id, updated_at DESC) WHERE status IN ('todo', 'in_review');" },
          ],
        },
        {
          id: "h2",
          title: "Drop redundant ORDER BY tie-breaker",
          decision: "accept",
          override: "",
          lines: [
            { ln: "18", t: "del", s: "- ORDER BY updated_at DESC, created_at DESC LIMIT 50;" },
            { ln: "18", t: "add", s: "+ ORDER BY updated_at DESC LIMIT 50;" },
          ],
        },
        {
          id: "h3",
          title: "Cap lock wait during migration",
          decision: "skip",
          override: "Use 5s instead of 2s for staging.",
          lines: [
            { ln: "43", t: "add", s: "+ SET lock_timeout = '2s';" },
          ],
        },
      ],
    },
    html: `<div class="pv-root" id="app"></div>
<style>
  .df-file{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-bottom:10px;border-bottom:1px solid var(--pv-border)}
  .df-hunk{display:flex;flex-direction:column;gap:4px;padding:10px 0;border-bottom:1px solid var(--pv-border);transition:opacity var(--pv-ease)}
  .df-hunk:last-child{border-bottom:0;padding-bottom:0}
  .df-hunk.skipped{opacity:.52}
  .df-lines{display:flex;flex-direction:column;gap:1px;font-family:var(--pv-mono);font-size:12px;line-height:1.55}
</style>
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var state=JSON.parse(JSON.stringify(api.data));
  var saved=api.readOnly&&api.resolvedValue?api.resolvedValue:(api.initialDraft&&api.initialDraft.value);
  if(saved&&Array.isArray(saved.hunks)){state.hunks=saved.hunks;}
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
    var adds=0,dels=0;
    state.hunks.forEach(function(h){h.lines.forEach(function(l){if(l.t==="add")adds++;if(l.t==="del")dels++;});});

    var fileBar=document.createElement("div");
    fileBar.className="df-file";
    fileBar.innerHTML=
      '<span class="pv-mono" style="color:var(--pv-fg);font-weight:500">'+state.file+'</span>'+
      '<span class="pv-inline pv-mono" style="gap:6px"><span style="color:var(--pv-ok)">+'+adds+'</span><span style="color:var(--pv-danger)">−'+dels+'</span></span>';
    app.appendChild(fileBar);

    var list=document.createElement("div");
    list.className="pv-diff";
    state.hunks.forEach(function(h){
      var isSkip=h.decision==="skip";
      var wrap=document.createElement("div");
      wrap.className="df-hunk"+(isSkip?" skipped":"");

      var head=document.createElement("div");
      head.className="pv-diff-hunk";
      head.style.padding="0 0 4px 0";
      var title=document.createElement("span");
      title.style.fontWeight="500";
      title.style.color="var(--pv-fg)";
      title.textContent=h.title;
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
      wrap.appendChild(head);

      var lines=document.createElement("div");
      lines.className="df-lines";
      h.lines.forEach(function(ln){
        var row=document.createElement("div");
        row.className="pv-diff-line"+(ln.t==="add"?" pv-diff-add":ln.t==="del"?" pv-diff-del":"");
        row.innerHTML='<span class="pv-diff-ln">'+ln.ln+'</span><span></span>';
        row.lastChild.textContent=ln.s;
        lines.appendChild(row);
      });
      wrap.appendChild(lines);

      if(isSkip){
        var callout=document.createElement("div");
        callout.className="pv-callout";
        callout.style.marginTop="6px";
        callout.style.fontFamily="var(--font-sans,ui-sans-serif,system-ui,sans-serif)";
        var ta=document.createElement("textarea");
        ta.className="pv-prose";
        ta.rows=1;
        ta.style.fontSize="12.5px";
        ta.disabled=ro;
        ta.placeholder="Override or reason for skipping…";
        ta.value=h.override||"";
        ta.oninput=function(){h.override=ta.value;ta.style.height="auto";ta.style.height=(ta.scrollHeight+2)+"px";emit();};
        callout.appendChild(ta);
        wrap.appendChild(callout);
        requestAnimationFrame(function(){ta.style.height="auto";ta.style.height=(ta.scrollHeight+2)+"px";});
      }
      list.appendChild(wrap);
    });
    app.appendChild(list);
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
    prompt: "Toggle PRs to include, pick the initial canary milestone, and edit release notes.",
    submitLabel: "Approve release plan",
    defaultHeight: 380,
    whatMakesItGood:
      "Recognizable PR icons with tactile Ship/Hold switches (dimming held PRs), an interactive stepped canary milestone rail (10/25/50/100%) with illuminated fill, and borderless release notes.",
    data: {
      rolloutPct: 25,
      prs: [
        { id: "8142", title: "Decision View CSS micro-kit & theme sync", kind: "feat", ship: true },
        { id: "8139", title: "Fullscreen Escape guard for sandboxed iframes", kind: "fix", ship: true },
        { id: "8144", title: "Slack interactive review link fallback", kind: "feat", ship: true },
        { id: "8121", title: "Multi-region runner pooling", kind: "exp", ship: false },
      ],
      changelog:
        "- Added pre-injected .pv-* micro-kit and live dark/light theme sync for Interactive Decision Views.\n- Improved fullscreen keyboard Escape handling inside sandboxed review frames.",
    },
    html: `<div class="pv-root" id="app"></div>
<style>
  .pr-ic{color:var(--pv-ok);flex-shrink:0}
  .pr-ic--held{color:var(--pv-muted)}
  .rail-wrap{position:relative;display:grid;grid-template-columns:repeat(4,1fr);align-items:center;padding:8px 0 2px}
  .rail-track{position:absolute;left:12.5%;right:12.5%;top:15px;height:3px;border-radius:999px;background:var(--pv-border)}
  .rail-fill{height:100%;border-radius:999px;background:var(--pv-fg);transition:width var(--pv-ease)}
  .rail-step{position:relative;z-index:1;display:flex;flex-direction:column;align-items:center;gap:6px;background:transparent;border:0;cursor:pointer;padding:0}
  .rail-dot{width:14px;height:14px;border-radius:999px;background:var(--pv-card);border:2px solid var(--pv-border-strong);transition:border-color var(--pv-ease),background var(--pv-ease),transform var(--pv-ease)}
  .rail-step[data-passed="true"] .rail-dot{border-color:var(--pv-fg);background:var(--pv-fg)}
  .rail-step[aria-pressed="true"] .rail-dot{transform:scale(1.18);box-shadow:0 0 0 3px color-mix(in srgb,var(--pv-fg) 18%,transparent)}
  .rail-step:disabled{opacity:.55;cursor:default}
</style>
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var state=JSON.parse(JSON.stringify(api.data));
  var saved=api.readOnly&&api.resolvedValue?api.resolvedValue:(api.initialDraft&&api.initialDraft.value);
  if(saved&&typeof saved==="object"){
    if(Array.isArray(saved.prs))state.prs=saved.prs;
    if(typeof saved.rolloutPct==="number")state.rolloutPct=saved.rolloutPct;
    if(typeof saved.changelog==="string")state.changelog=saved.changelog;
  }
  var app=document.getElementById("app");
  var PR_SVG='<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><circle cx="4.5" cy="4" r="1.8" stroke="currentColor" stroke-width="1.5"/><circle cx="4.5" cy="12" r="1.8" stroke="currentColor" stroke-width="1.5"/><circle cx="11.5" cy="12" r="1.8" stroke="currentColor" stroke-width="1.5"/><path d="M4.5 5.8V10.2M11.5 10.2V7.2C11.5 5.6 10.3 4.5 8.8 4.5H7.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
  var STEPS=[10,25,50,100];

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
      row.className="pv-row"+(p.ship?"":" pv-row--dimmed");
      var left=document.createElement("div");
      left.className="pv-inline";
      left.style.gap="9px";
      left.style.minWidth="0";
      left.innerHTML=
        '<span class="pr-ic '+(p.ship?"":"pr-ic--held")+'">'+PR_SVG+'</span>'+
        '<span style="font-weight:500">'+p.title+'</span>'+
        '<span class="pv-mono pv-muted">#'+p.id+'</span>'+
        '<span class="pv-badge pv-mono">'+p.kind+'</span>';
      var right=document.createElement("div");
      right.className="pv-inline";
      right.style.gap="8px";
      right.innerHTML='<span class="pv-muted" style="font-size:11.5px">'+(p.ship?"Ship":"Hold")+'</span>';
      var sw=document.createElement("button");
      sw.type="button";
      sw.role="switch";
      sw.className="pv-switch";
      sw.disabled=ro;
      sw.setAttribute("aria-checked",String(p.ship));
      sw.setAttribute("aria-label","Ship PR #"+p.id);
      sw.onclick=function(){p.ship=!p.ship;emit();render();};
      right.appendChild(sw);
      row.appendChild(left);
      row.appendChild(right);
      list.appendChild(row);
    });
    app.appendChild(list);

    var stepIdx=Math.max(0,STEPS.indexOf(state.rolloutPct));
    var fillPct=(stepIdx/(STEPS.length-1))*100;
    var canary=document.createElement("div");
    canary.className="pv-stack";
    canary.style.gap="4px";
    canary.innerHTML='<div class="pv-between"><span class="pv-label">Initial canary stage</span><span class="pv-mono" style="font-weight:600">'+state.rolloutPct+'% traffic</span></div>';
    var rail=document.createElement("div");
    rail.className="rail-wrap";
    rail.innerHTML='<div class="rail-track"><div class="rail-fill" style="width:'+fillPct+'%"></div></div>';
    STEPS.forEach(function(v,idx){
      var b=document.createElement("button");
      b.type="button";
      b.className="rail-step";
      b.disabled=ro;
      b.dataset.passed=String(idx<=stepIdx);
      b.setAttribute("aria-pressed",String(state.rolloutPct===v));
      b.innerHTML='<span class="rail-dot"></span><span class="pv-mono '+(state.rolloutPct===v?"":"pv-muted")+'" style="font-size:11.5px;font-weight:'+(state.rolloutPct===v?"600":"400")+'">'+v+'%</span>';
      b.onclick=function(){state.rolloutPct=v;emit();render();};
      rail.appendChild(b);
    });
    canary.appendChild(rail);
    app.appendChild(canary);

    var hr=document.createElement("hr");
    hr.className="pv-divider";
    app.appendChild(hr);

    var clLabel=document.createElement("div");
    clLabel.className="pv-label";
    clLabel.textContent="Release notes";
    var ta=document.createElement("textarea");
    ta.className="pv-prose";
    ta.rows=2;
    ta.disabled=ro;
    ta.value=state.changelog||"";
    ta.oninput=function(){state.changelog=ta.value;ta.style.height="auto";ta.style.height=(ta.scrollHeight+2)+"px";emit();};
    app.appendChild(clLabel);
    app.appendChild(ta);
    requestAnimationFrame(function(){ta.style.height="auto";ta.style.height=(ta.scrollHeight+2)+"px";});
  }

  emit();
  render();
})();
</script>`,
  },
];
