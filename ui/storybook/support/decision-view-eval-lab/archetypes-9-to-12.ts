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
    defaultHeight: 350,
    whatMakesItGood:
      "Clean vertical timeline rows with tabular .pv-mono time slots, quiet dependency badges, and Keep / +1d / Cut segmented toggles.",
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
  .slot-time{width:76px;flex-shrink:0;color:var(--pv-muted)}
  .slot-cut{text-decoration:line-through;opacity:.55}
</style>
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var state=JSON.parse(JSON.stringify((api.initialDraft&&api.initialDraft.value)||api.data));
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
    var list=document.createElement("div");
    list.className="pv-list";
    state.slots.forEach(function(s){
      var row=document.createElement("div");
      row.className="pv-row";
      var left=document.createElement("div");
      left.className="pv-inline";
      left.style.flex="1";
      left.style.minWidth="0";
      left.innerHTML=
        '<span class="pv-mono slot-time">'+s.time+'</span>'+
        '<div style="min-width:0"><div class="'+(s.status==="cut"?"slot-cut":"")+'" style="font-weight:500">'+s.title+'</div>'+
        '<div class="pv-meta" style="margin-top:2px"><span class="pv-badge">'+s.dep+'</span>'+(s.status==="defer"?'<span class="pv-badge pv-badge--warn">Shifted +1d</span>':"")+'</div></div>';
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
      row.appendChild(left);
      row.appendChild(seg);
      list.appendChild(row);
    });
    app.appendChild(list);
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
    defaultHeight: 330,
    whatMakesItGood:
      "3 clickable option columns showing strictly the differentiating metrics in .pv-mono (P95, effort, monthly cost) plus scope modifier chips.",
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
          tradeoff: "No schema split; saturates around 4k RPS.",
        },
        {
          id: "replica",
          name: "Read Replica Split",
          tag: "Recommended",
          p95: "24 ms",
          effort: "3 days",
          cost: "+$380 / mo",
          tradeoff: "Sub-30ms reads; requires 50ms lag-safe writes.",
        },
        {
          id: "edge",
          name: "Edge Cache + Queue",
          tag: "Max scale",
          p95: "11 ms",
          effort: "2 weeks",
          cost: "+$940 / mo",
          tradeoff: "Adds invalidation complexity for live edits.",
        },
      ],
      modifiers: ["Add OTel spans", "Shadow traffic first", "Auto-rollback on P95 > 80ms"],
      activeModifiers: ["Add OTel spans", "Shadow traffic first"],
    },
    html: `<div class="pv-root" id="app"></div>
<style>
  .spec-row{display:flex;justify-content:space-between;padding:4px 0;border-bottom:1px solid var(--pv-border);font-size:12px}
  .spec-row:last-of-type{border-bottom:0}
</style>
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var state=JSON.parse(JSON.stringify((api.initialDraft&&api.initialDraft.value)||api.data));
  var app=document.getElementById("app");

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
        '<div class="pv-between" style="margin-bottom:8px"><span style="font-weight:600">'+o.name+'</span><span class="pv-badge '+(o.id==="replica"?"pv-badge--info":"")+'">'+o.tag+'</span></div>'+
        '<div class="spec-row"><span class="pv-muted">P95 read</span><span class="pv-mono">'+o.p95+'</span></div>'+
        '<div class="spec-row"><span class="pv-muted">Effort</span><span class="pv-mono">'+o.effort+'</span></div>'+
        '<div class="spec-row"><span class="pv-muted">Cost</span><span class="pv-mono">'+o.cost+'</span></div>'+
        '<div class="pv-muted" style="font-size:11.5px;margin-top:8px;line-height:1.45">'+o.tradeoff+'</div>';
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
      c.textContent=m;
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
    title: "Garden 6 stale inbox threads & draft PRs",
    prompt: "Archive reversible stale items or keep anything you still want active.",
    submitLabel: "Archive selected items",
    defaultHeight: 380,
    whatMakesItGood:
      "Bulk Keep-all / Archive-all toolbar with live mono counter, grouped scannable hairline rows, per-row Keep/Archive toggle, and quiet inline reason.",
    data: {
      items: [
        { id: "PAP-9821", group: "Resolved threads", title: "Verify Neon staging connection pool", reason: "Merged 9 days ago · no follow-ups", action: "archive" },
        { id: "PAP-9904", group: "Resolved threads", title: "Slack OAuth scope audit", reason: "Signed off by security", action: "archive" },
        { id: "PR #7910", group: "Stale draft PRs", title: "WIP: legacy webhook adapter fallback", reason: "Superseded by PR #8144", action: "archive" },
        { id: "PR #8022", group: "Stale draft PRs", title: "Experiment: dark scrollbar contrast", reason: "Active design review comment yesterday", action: "keep" },
        { id: "PAP-10012", group: "Alerts", title: "Staging memory spike (>80%) resolved", reason: "Auto-recovered in 4m", action: "archive" },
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
    var arch=state.items.filter(function(i){return i.action==="archive";}).length;
    var keep=state.items.length-arch;
    api.setDraft({
      value:state.items.map(function(i){return {id:i.id,action:i.action};}),
      summary:"Archive "+arch+" · Keep "+keep,
      valid:true
    });
  }

  function render(){
    app.innerHTML="";
    var archCount=state.items.filter(function(i){return i.action==="archive";}).length;
    var bar=document.createElement("div");
    bar.className="pv-between";
    bar.innerHTML='<span class="pv-mono pv-muted">'+archCount+' of '+state.items.length+' marked to archive</span>';
    var bulk=document.createElement("div");
    bulk.className="pv-inline";
    [["archive","Archive all"],["keep","Keep all"]].forEach(function(opt){
      var c=document.createElement("button");
      c.type="button";
      c.className="pv-chip";
      c.disabled=ro;
      c.textContent=opt[1];
      c.onclick=function(){
        state.items.forEach(function(i){i.action=opt[0];});
        emit();render();
      };
      bulk.appendChild(c);
    });
    bar.appendChild(bulk);
    app.appendChild(bar);

    var list=document.createElement("div");
    list.className="pv-list";
    state.items.forEach(function(item){
      var row=document.createElement("div");
      row.className="pv-row";
      var left=document.createElement("div");
      left.style.minWidth="0";
      left.innerHTML=
        '<div class="pv-inline" style="gap:6px"><span class="pv-mono pv-muted">'+item.id+'</span><span style="font-weight:500">'+item.title+'</span></div>'+
        '<div class="pv-meta" style="margin-top:2px"><span>'+item.group+'</span><span>·</span><span>'+item.reason+'</span></div>';
      var seg=document.createElement("div");
      seg.className="pv-seg";
      [["keep","Keep","ok"],["archive","Archive","warn"]].forEach(function(opt){
        var b=document.createElement("button");
        b.type="button";
        b.className="pv-seg-btn";
        b.dataset.tone=opt[2];
        b.disabled=ro;
        b.setAttribute("aria-pressed",String(item.action===opt[0]));
        b.textContent=opt[1];
        b.onclick=function(){item.action=opt[0];emit();render();};
        seg.appendChild(b);
      });
      row.appendChild(left);
      row.appendChild(seg);
      list.appendChild(row);
    });
    app.appendChild(list);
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
    prompt: "Approve each section or switch to Comment to leave targeted inline feedback.",
    submitLabel: "Submit spec review",
    defaultHeight: 390,
    whatMakesItGood:
      "Pure editorial document outline with zero boxes: hairline-separated numbered sections, quiet Approve/Comment toggle, and collapsible inline comment line.",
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
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var state=JSON.parse(JSON.stringify((api.initialDraft&&api.initialDraft.value)||api.data));
  var app=document.getElementById("app");

  function emit(){
    var appv=state.sections.filter(function(s){return s.status==="approve";}).length;
    var comm=state.sections.length-appv;
    var summary="Approve "+appv+"/"+state.sections.length+" sections"+(comm?" · "+comm+" with comments":"");
    api.setDraft({value:state.sections,summary:summary,valid:true});
  }

  function render(){
    app.innerHTML="";
    var list=document.createElement("div");
    list.className="pv-list";
    state.sections.forEach(function(sec){
      var row=document.createElement("div");
      row.className="pv-row";
      row.style.flexDirection="column";
      row.style.alignItems="stretch";
      row.style.gap="6px";

      var top=document.createElement("div");
      top.className="pv-between";
      top.innerHTML='<div class="pv-inline" style="gap:8px"><span class="pv-mono pv-muted">'+sec.num+'</span><span style="font-weight:600">'+sec.title+'</span></div>';
      var seg=document.createElement("div");
      seg.className="pv-seg";
      [["approve","Approve","ok"],["comment","Comment","warn"]].forEach(function(opt){
        var b=document.createElement("button");
        b.type="button";
        b.className="pv-seg-btn";
        b.dataset.tone=opt[2];
        b.disabled=ro;
        b.setAttribute("aria-pressed",String(sec.status===opt[0]));
        b.textContent=opt[1];
        b.onclick=function(){sec.status=opt[0];emit();render();};
        seg.appendChild(b);
      });
      top.appendChild(seg);
      row.appendChild(top);

      var p=document.createElement("div");
      p.className="pv-muted";
      p.style.fontSize="12.5px";
      p.style.lineHeight="1.55";
      p.textContent=sec.body;
      row.appendChild(p);

      if(sec.status==="comment"){
        var inp=document.createElement("input");
        inp.className="pv-input";
        inp.disabled=ro;
        inp.placeholder="Comment on "+sec.title+"…";
        inp.value=sec.comment||"";
        inp.oninput=function(){sec.comment=inp.value;emit();};
        row.appendChild(inp);
      }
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
