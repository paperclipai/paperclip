import type { DecisionViewArchetype } from "./types";

export const ARCHETYPES_9_TO_12: DecisionViewArchetype[] = [
  {
    id: "09-launch-schedule",
    number: 9,
    slug: "launch-schedule",
    name: "Launch / Meeting Sequence & Timing",
    shortName: "09 · Launch Schedule",
    category: "Scheduling & GTM",
    title: "Confirm Wave 1 launch sequence",
    prompt: "Keep, defer by +1 day, or cut each launch milestone.",
    submitLabel: "Lock launch schedule",
    defaultHeight: 310,
    whatMakesItGood:
      "Real connected vertical timeline with monospace time column, circular milestone nodes, dependency tags, and Keep/+1d/Cut controls that visibly shift or strike through items.",
    data: {
      slots: [
        { id: "s1", time: "Tue 08:30", title: "Deploy PR #8142 to Cloud prod", dep: "Blocking", status: "keep" },
        { id: "s2", time: "Tue 09:00", title: "Publish launch blog + docs", dep: "After deploy", status: "keep" },
        { id: "s3", time: "Tue 09:15", title: "Post @papercliping X thread + 12s clip", dep: "After blog", status: "keep" },
        { id: "s4", time: "Tue 11:00", title: "Discord #announcements + Changelog", dep: "After X", status: "keep" },
        { id: "s5", time: "Wed 09:00", title: "Founder LinkedIn deep-dive + newsletter", dep: "Wave 1.5", status: "defer" },
      ],
    },
    html: `<div class="pv-root" id="app"></div>
<style>
  .tl-time{width:70px;flex-shrink:0;padding-top:2px;font-size:11.5px;color:var(--pv-muted)}
</style>
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var state=JSON.parse(JSON.stringify(api.data));
  var saved=api.readOnly&&api.resolvedValue?api.resolvedValue:(api.initialDraft&&api.initialDraft.value);
  if(Array.isArray(saved)){state.slots=saved;}
  var app=document.getElementById("app");

  function emit(){
    var k=0,d=0,c=0;
    state.slots.forEach(function(s){if(s.status==="keep")k++;else if(s.status==="defer")d++;else c++;});
    var parts=["Keep "+k];
    if(d)parts.push("Defer +1d ("+d+")");
    if(c)parts.push("Cut "+c);
    api.setDraft({value:state.slots,summary:parts.join(" · "),valid:k+d>0});
  }

  function render(){
    app.innerHTML="";
    var tl=document.createElement("div");
    tl.className="pv-timeline";
    state.slots.forEach(function(s,idx){
      var isCut=s.status==="cut";
      var isDefer=s.status==="defer";
      var item=document.createElement("div");
      item.className="pv-tl-item"+(isCut?" pv-row--dimmed":"");

      var time=document.createElement("div");
      time.className="pv-mono tl-time";
      time.textContent=s.time;

      var rail=document.createElement("div");
      rail.className="pv-tl-rail";
      rail.innerHTML=
        '<span class="pv-tl-node '+(isDefer?"pv-tl-node--warn":isCut?"pv-tl-node--muted":"")+'"></span>'+
        (idx<state.slots.length-1?'<span class="pv-tl-line"></span>':"");

      var body=document.createElement("div");
      body.className="pv-tl-body";
      var info=document.createElement("div");
      info.style.minWidth="0";
      info.innerHTML=
        '<div class="'+(isCut?"pv-strike":"")+'" style="font-weight:500">'+s.title+'</div>'+
        '<div class="pv-meta" style="margin-top:3px"><span class="pv-badge">'+s.dep+'</span>'+(isDefer?'<span class="pv-badge pv-badge--warn">Shifted +1d</span>':"")+'</div>';

      var seg=document.createElement("div");
      seg.className="pv-seg";
      [["keep","Keep","ok"],["defer","+1d","warn"],["cut","Cut","danger"]].forEach(function(opt){
        var b=document.createElement("button");
        b.type="button";
        b.className="pv-seg-btn";
        b.dataset.tone=opt[2];
        b.disabled=ro;
        b.setAttribute("aria-pressed",String(s.status===opt[0]));
        b.textContent=opt[1];
        b.onclick=function(){s.status=opt[0];emit();render();};
        seg.appendChild(b);
      });
      body.appendChild(info);
      body.appendChild(seg);
      item.appendChild(time);
      item.appendChild(rail);
      item.appendChild(body);
      tl.appendChild(item);
    });
    app.appendChild(tl);
  }

  emit();
  render();
})();
</script>`,
  },
  {
    id: "10-architecture-comparison",
    number: 10,
    slug: "architecture-comparison",
    name: "Architecture / Pricing Option Matrix",
    shortName: "10 · Architecture Matrix",
    category: "Architecture & Strategy",
    title: "Choose task-feed scaling architecture",
    prompt: "Compare only what differs across the 3 options, pick one, and toggle rollout guards.",
    submitLabel: "Select architecture",
    defaultHeight: 290,
    whatMakesItGood:
      "3 crisp comparison columns with selected checkmark indicator, aligned tabular metrics with best-value highlights, one-line tradeoff verdict, and checkmark rollout guard chips.",
    data: {
      selected: "replica",
      options: [
        {
          id: "single",
          name: "Single-Region Index",
          tag: "Lowest risk",
          p95: "68 ms",
          effort: "1 day",
          cost: "$0 / mo",
          bestCost: true,
          tradeoff: "No schema split; saturates around 4k RPS.",
        },
        {
          id: "replica",
          name: "Read Replica Split",
          tag: "Recommended",
          p95: "24 ms",
          effort: "3 days",
          cost: "+$380 / mo",
          recommended: true,
          tradeoff: "Sub-30ms reads; requires 50ms lag-safe writes.",
        },
        {
          id: "edge",
          name: "Edge Cache + Queue",
          tag: "Max scale",
          p95: "11 ms",
          effort: "2 weeks",
          cost: "+$940 / mo",
          bestLatency: true,
          tradeoff: "Adds invalidation complexity for live edits.",
        },
      ],
      modifiers: ["Add OTel spans", "Shadow traffic first", "Auto-rollback on P95 > 80ms"],
      activeModifiers: ["Add OTel spans", "Shadow traffic first"],
    },
    html: `<div class="pv-root" id="app"></div>
<style>
  .opt-ck{width:18px;height:18px;border-radius:999px;display:inline-grid;place-items:center;border:1.5px solid var(--pv-border-strong);color:transparent;flex-shrink:0;transition:background var(--pv-ease),border-color var(--pv-ease)}
  .pv-card--selected .opt-ck{background:var(--pv-interactive);border-color:var(--pv-interactive);color:var(--pv-card)}
  .opt-metric{border-top:1px solid var(--pv-border);padding:5px 0;display:flex;justify-content:space-between;font-size:12px}
</style>
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var state=JSON.parse(JSON.stringify(api.data));
  var saved=api.readOnly&&api.resolvedValue?api.resolvedValue:(api.initialDraft&&api.initialDraft.value);
  if(saved&&typeof saved==="object"){
    if(saved.selected)state.selected=saved.selected;
    if(Array.isArray(saved.modifiers))state.activeModifiers=saved.modifiers;
  }
  var app=document.getElementById("app");
  var CHECK_SVG='<svg width="10" height="10" viewBox="0 0 12 12" fill="none"><path d="M2.2 6.3L4.8 8.9L9.8 3.4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  function emit(){
    var o=state.options.find(function(x){return x.id===state.selected;});
    var s="Option: "+(o?o.name:"None");
    if(state.activeModifiers.length)s+=" · "+state.activeModifiers.join(", ");
    api.setDraft({value:{selected:state.selected,modifiers:state.activeModifiers},summary:s,valid:Boolean(o)});
  }

  function render(){
    app.innerHTML="";
    var grid=document.createElement("div");
    grid.className="pv-grid-3";
    state.options.forEach(function(o){
      var sel=state.selected===o.id;
      var card=document.createElement("button");
      card.type="button";
      card.disabled=ro;
      card.className="pv-card pv-card--clickable"+(sel?" pv-card--selected":"");
      card.innerHTML=
        '<div class="pv-between" style="align-items:flex-start;margin-bottom:8px">'+
          '<div><div style="font-weight:600;font-size:13px">'+o.name+'</div><span class="pv-badge '+(o.recommended?"pv-badge--info":"")+'" style="margin-top:4px">'+o.tag+'</span></div>'+
          '<span class="opt-ck">'+CHECK_SVG+'</span>'+
        '</div>'+
        '<div class="opt-metric"><span class="pv-muted">P95 read</span><span class="pv-mono" style="'+(o.bestLatency?"color:var(--pv-ok);font-weight:600":"")+'">'+o.p95+'</span></div>'+
        '<div class="opt-metric"><span class="pv-muted">Effort</span><span class="pv-mono">'+o.effort+'</span></div>'+
        '<div class="opt-metric"><span class="pv-muted">Cost</span><span class="pv-mono" style="'+(o.bestCost?"color:var(--pv-ok);font-weight:600":"")+'">'+o.cost+'</span></div>'+
        '<div class="pv-muted" style="font-size:11.5px;margin-top:8px;padding-top:8px;border-top:1px solid var(--pv-border);line-height:1.45">'+o.tradeoff+'</div>';
      card.onclick=function(){state.selected=o.id;emit();render();};
      grid.appendChild(card);
    });
    app.appendChild(grid);

    var mods=document.createElement("div");
    mods.className="pv-inline";
    var lbl=document.createElement("span");
    lbl.className="pv-label";
    lbl.textContent="Rollout guards";
    mods.appendChild(lbl);
    state.modifiers.forEach(function(m){
      var on=state.activeModifiers.indexOf(m)>=0;
      var c=document.createElement("button");
      c.type="button";
      c.className="pv-chip";
      c.disabled=ro;
      c.setAttribute("aria-pressed",String(on));
      c.innerHTML=(on?CHECK_SVG:"")+"<span>"+m+"</span>";
      c.onclick=function(){
        var i=state.activeModifiers.indexOf(m);
        if(i>=0)state.activeModifiers.splice(i,1); else state.activeModifiers.push(m);
        emit();render();
      };
      mods.appendChild(c);
    });
    app.appendChild(mods);
  }

  emit();
  render();
})();
</script>`,
  },
  {
    id: "11-inbox-batch-cleanup",
    number: 11,
    slug: "inbox-batch-cleanup",
    name: "Batch Cleanup / PR & Inbox Gardening",
    shortName: "11 · Inbox Gardening",
    category: "Gardening & Cleanup",
    title: "Garden 5 stale inbox threads & draft PRs",
    prompt: "Check reversible items to archive; uncheck anything you want to keep active.",
    submitLabel: "Archive selected items",
    defaultHeight: 340,
    whatMakesItGood:
      "Grouped sections with crisp custom checkboxes (zero repeated Keep/Archive button pairs!), recognizable thread/PR/alert icons, smooth dimming on rows queued for archive, and quiet bulk toggle.",
    data: {
      groups: [
        {
          name: "Resolved threads",
          kind: "thread",
          items: [
            { id: "PAP-9821", title: "Verify Neon staging connection pool", reason: "Merged 9d ago · no follow-ups", archive: true },
            { id: "PAP-9904", title: "Slack OAuth scope audit", reason: "Signed off by security", archive: true },
          ],
        },
        {
          name: "Stale draft PRs",
          kind: "pr",
          items: [
            { id: "PR #7910", title: "WIP: legacy webhook adapter fallback", reason: "Superseded by PR #8144", archive: true },
            { id: "PR #8022", title: "Experiment: dark scrollbar contrast", reason: "Design comment yesterday", archive: false },
          ],
        },
        {
          name: "Auto-recovered alerts",
          kind: "alert",
          items: [
            { id: "PAP-10012", title: "Staging memory spike (>80%) resolved", reason: "Recovered in 4m", archive: true },
          ],
        },
      ],
    },
    html: `<div class="pv-root" id="app"></div>
<style>
  .g-hdr{font-size:11.5px;font-weight:600;color:var(--pv-muted);padding:4px 0 2px}
  .g-row{display:flex;align-items:center;gap:10px;padding:7px 6px;margin:0;border-radius:6px;cursor:pointer;transition:background var(--pv-ease),opacity var(--pv-ease)}
  .g-row:hover{background:color-mix(in srgb,var(--pv-surface) 55%,transparent)}
</style>
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var state=JSON.parse(JSON.stringify(api.data));
  var saved=api.readOnly&&api.resolvedValue?api.resolvedValue:(api.initialDraft&&api.initialDraft.value);
  if(Array.isArray(saved)){
    var map={};
    saved.forEach(function(x){if(x&&x.id)map[x.id]=Boolean(x.archive);});
    state.groups.forEach(function(g){g.items.forEach(function(i){if(i.id in map)i.archive=map[i.id];});});
  }
  var app=document.getElementById("app");
  var CHECK_SVG='<svg width="10" height="10" viewBox="0 0 12 12" fill="none"><path d="M2.2 6.3L4.8 8.9L9.8 3.4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  var ICONS={
    thread:'<svg width="13" height="13" viewBox="0 0 16 16" fill="none" style="color:var(--pv-muted);flex-shrink:0"><path d="M3 4.5h10M3 8h7M3 11.5h5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
    pr:'<svg width="13" height="13" viewBox="0 0 16 16" fill="none" style="color:var(--pv-muted);flex-shrink:0"><circle cx="4.5" cy="4" r="1.7" stroke="currentColor" stroke-width="1.4"/><circle cx="4.5" cy="12" r="1.7" stroke="currentColor" stroke-width="1.4"/><circle cx="11.5" cy="12" r="1.7" stroke="currentColor" stroke-width="1.4"/><path d="M4.5 5.7v4.6M11.5 10.3V7.2c0-1.5-1.1-2.5-2.6-2.5H7.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
    alert:'<svg width="13" height="13" viewBox="0 0 16 16" fill="none" style="color:var(--pv-ok);flex-shrink:0"><circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.4"/><path d="M5.6 8.2L7.2 9.8L10.6 6.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'
  };

  function allItems(){
    var out=[];
    state.groups.forEach(function(g){g.items.forEach(function(i){out.push(i);});});
    return out;
  }

  function emit(){
    var items=allItems();
    var arch=items.filter(function(i){return i.archive;}).length;
    var keep=items.length-arch;
    api.setDraft({
      value:items.map(function(i){return {id:i.id,archive:i.archive};}),
      summary:"Archive "+arch+" · Keep "+keep,
      valid:true
    });
  }

  function render(){
    app.innerHTML="";
    var items=allItems();
    var archCount=items.filter(function(i){return i.archive;}).length;
    var bar=document.createElement("div");
    bar.className="pv-between";
    bar.innerHTML='<span class="pv-mono pv-muted">'+archCount+' of '+items.length+' selected to archive</span>';
    if(!ro){
      var toggle=document.createElement("button");
      toggle.type="button";
      toggle.className="pv-ghost-btn";
      toggle.style.marginLeft="0";
      toggle.textContent=archCount===items.length?"Clear all":"Select all";
      toggle.onclick=function(){
        var next=archCount!==items.length;
        items.forEach(function(i){i.archive=next;});
        emit();render();
      };
      bar.appendChild(toggle);
    }
    app.appendChild(bar);

    state.groups.forEach(function(g){
      var sec=document.createElement("div");
      sec.className="pv-stack";
      sec.style.gap="2px";
      var hdr=document.createElement("div");
      hdr.className="g-hdr";
      hdr.textContent=g.name;
      sec.appendChild(hdr);

      g.items.forEach(function(item){
        var row=document.createElement("div");
        row.className="g-row"+(item.archive?" pv-row--dimmed":"");
        var ck=document.createElement("button");
        ck.type="button";
        ck.role="checkbox";
        ck.className="pv-check";
        ck.disabled=ro;
        ck.setAttribute("aria-checked",String(item.archive));
        ck.setAttribute("aria-label","Archive "+item.id);
        ck.innerHTML=item.archive?CHECK_SVG:"";
        var toggleItem=function(){if(ro)return;item.archive=!item.archive;emit();render();};
        ck.onclick=function(e){e.stopPropagation();toggleItem();};
        row.onclick=toggleItem;

        var info=document.createElement("div");
        info.style.flex="1";
        info.style.minWidth="0";
        info.innerHTML=
          '<div class="pv-inline" style="gap:7px">'+ICONS[g.kind]+'<span class="'+(item.archive?"pv-strike":"")+'" style="font-weight:500">'+item.title+'</span><span class="pv-mono pv-muted" style="font-size:11.5px">'+item.id+'</span></div>';

        var rsn=document.createElement("span");
        rsn.className="pv-muted";
        rsn.style.fontSize="11.5px";
        rsn.style.whiteSpace="nowrap";
        rsn.textContent=item.reason;

        row.appendChild(ck);
        row.appendChild(info);
        row.appendChild(rsn);
        sec.appendChild(row);
      });
      app.appendChild(sec);
    });
  }

  emit();
  render();
})();
</script>`,
  },
  {
    id: "12-spec-section-signoff",
    number: 12,
    slug: "spec-section-signoff",
    name: "Spec / Plan Section-by-Section Sign-Off",
    shortName: "12 · Spec Sign-Off",
    category: "Product & Specs",
    title: "Sign off on Runner v2 isolation spec",
    prompt: "Approve each section or click the comment icon to attach targeted feedback.",
    submitLabel: "Submit spec review",
    defaultHeight: 350,
    whatMakesItGood:
      "Calm editorial document layout with zero boxes: left mono section gutter, crisp prose, quiet Approve/Comment icon toggles, and a left-accented inline comment callout only where needed.",
    data: {
      sections: [
        {
          id: "sec-1",
          num: "01",
          title: "Problem & Scope",
          body: "Isolate untrusted agent tool execution per workspace without adding more than 120ms cold-start latency to existing heartbeat runs.",
          status: "approve",
          comment: "",
        },
        {
          id: "sec-2",
          num: "02",
          title: "Credential & Network Boundary",
          body: "Strip host credentials before spawn; route outbound HTTP through the per-company egress proxy with explicit allowlists.",
          status: "comment",
          comment: "Clarify how GitHub SSH keys are injected for private repos.",
        },
        {
          id: "sec-3",
          num: "03",
          title: "Sleep & Wake Persistence",
          body: "Checkpoint workspace diff to object storage after 10 minutes idle so sleeping stacks resume with zero lost uncommitted edits.",
          status: "approve",
          comment: "",
        },
        {
          id: "sec-4",
          num: "04",
          title: "Rollout & Kill Switch",
          body: "Gate behind company feature flag; instant fallback to local runner if error rate exceeds 1.5% over any 5-minute window.",
          status: "approve",
          comment: "",
        },
      ],
    },
    html: `<div class="pv-root" id="app"></div>
<style>
  .sp-row{display:grid;grid-template-columns:28px minmax(0,1fr) auto;gap:10px;align-items:start;padding:11px 0;border-bottom:1px solid var(--pv-border)}
  .sp-row:last-child{border-bottom:0}
  .sp-num{padding-top:2px;font-size:11.5px;color:var(--pv-muted)}
</style>
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var state=JSON.parse(JSON.stringify(api.data));
  var saved=api.readOnly&&api.resolvedValue?api.resolvedValue:(api.initialDraft&&api.initialDraft.value);
  if(Array.isArray(saved)){state.sections=saved;}
  var app=document.getElementById("app");
  var OK_SVG='<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M3.2 8.4L6.4 11.6L12.8 4.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  var MSG_SVG='<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><path d="M3 4.2C3 3.5 3.5 3 4.2 3h7.6c.7 0 1.2.5 1.2 1.2v5.6c0 .7-.5 1.2-1.2 1.2H6.6L3.6 13.2V11H4.2C3.5 11 3 10.5 3 9.8V4.2z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>';

  function emit(){
    var appv=state.sections.filter(function(s){return s.status==="approve";}).length;
    var comm=state.sections.length-appv;
    var summary="Approve "+appv+"/"+state.sections.length+" sections"+(comm?" · "+comm+" with comment"+(comm>1?"s":""):"");
    api.setDraft({value:state.sections,summary:summary,valid:true});
  }

  function render(){
    app.innerHTML="";
    var list=document.createElement("div");
    list.className="pv-list";
    state.sections.forEach(function(sec){
      var row=document.createElement("div");
      row.className="sp-row";

      var num=document.createElement("div");
      num.className="pv-mono sp-num";
      num.textContent=sec.num;

      var main=document.createElement("div");
      main.style.minWidth="0";
      main.innerHTML=
        '<div style="font-weight:600;font-size:13.5px;letter-spacing:-0.01em">'+sec.title+'</div>'+
        '<div class="pv-muted" style="font-size:12.5px;line-height:1.58;margin-top:3px">'+sec.body+'</div>';

      if(sec.status==="comment"){
        var callout=document.createElement("div");
        callout.className="pv-callout";
        callout.style.marginTop="8px";
        var inp=document.createElement("input");
        inp.className="pv-input";
        inp.disabled=ro;
        inp.placeholder="Comment on "+sec.title+"…";
        inp.value=sec.comment||"";
        inp.oninput=function(){sec.comment=inp.value;emit();};
        callout.appendChild(inp);
        main.appendChild(callout);
      }

      var acts=document.createElement("div");
      acts.className="pv-inline";
      acts.style.gap="4px";
      var okBtn=document.createElement("button");
      okBtn.type="button";
      okBtn.className="pv-icon-btn";
      okBtn.dataset.tone="ok";
      okBtn.disabled=ro;
      okBtn.setAttribute("aria-pressed",String(sec.status==="approve"));
      okBtn.setAttribute("aria-label","Approve "+sec.title);
      okBtn.title="Approve section";
      okBtn.innerHTML=OK_SVG;
      okBtn.onclick=function(){sec.status="approve";emit();render();};

      var msgBtn=document.createElement("button");
      msgBtn.type="button";
      msgBtn.className="pv-icon-btn";
      msgBtn.dataset.tone="warn";
      msgBtn.disabled=ro;
      msgBtn.setAttribute("aria-pressed",String(sec.status==="comment"));
      msgBtn.setAttribute("aria-label","Comment on "+sec.title);
      msgBtn.title="Add section comment";
      msgBtn.innerHTML=MSG_SVG;
      msgBtn.onclick=function(){sec.status="comment";emit();render();};

      acts.appendChild(okBtn);
      acts.appendChild(msgBtn);

      row.appendChild(num);
      row.appendChild(main);
      row.appendChild(acts);
      list.appendChild(row);
    });
    app.appendChild(list);
  }

  emit();
  render();
})();
</script>`,
  },
];
