import type { DecisionViewArchetype } from "./types";

export const ARCHETYPES_5_TO_8: DecisionViewArchetype[] = [
  {
    id: "05-outbound-email-approval",
    number: 5,
    slug: "outbound-email-approval",
    name: "Outbound Customer Email Approval",
    shortName: "05 · Customer Email",
    category: "Comms & GTM",
    title: "Approve follow-up email to Acme Corp",
    prompt: "Edit the subject or body directly and select any quick tone tweaks before sending.",
    submitLabel: "Send email",
    defaultHeight: 350,
    whatMakesItGood:
      "Superhuman-style email layout with recipient avatar pill, quiet Cc line, crisp editable Subject, natural editorial prose, and checkmark tone chips.",
    data: {
      toName: "Maya Chen",
      toEmail: "maya.chen@acme.dev",
      cc: "founders@paperclip.ing",
      subject: "Paperclip Cloud workspace is ready + 15m onboarding",
      body: "Hi Maya,\n\nYour dedicated Paperclip Cloud workspace is provisioned and connected to your GitHub org. We pre-loaded the PR Review and Release Triage routines we discussed yesterday.\n\nIf you want to walk through your first live run together, reply with two times that work Thursday or Friday.",
      tweaks: ["Shorter", "Add Calendly", "Softer ask", "Include pricing link"],
      activeTweaks: ["Add Calendly"],
    },
    html: `<div class="pv-root" id="app"></div>
<style>
  .em-row{display:grid;grid-template-columns:54px minmax(0,1fr);align-items:center;gap:8px;padding:7px 0;border-bottom:1px solid var(--pv-border)}
  .em-pill{display:inline-flex;align-items:center;gap:6px;padding:2px 9px 2px 3px;border-radius:999px;background:color-mix(in srgb,var(--pv-surface) 90%,transparent);border:1px solid var(--pv-border);width:fit-content}
  .em-av{width:20px;height:20px;border-radius:999px;background:color-mix(in srgb,var(--pv-interactive) 18%,transparent);color:var(--pv-interactive);font-size:10px;font-weight:650;display:inline-grid;place-items:center}
  .em-sub{width:100%;border:0;background:transparent;color:var(--pv-fg);font-weight:600;font-size:13.5px;letter-spacing:-0.01em;padding:2px 0;outline:none}
</style>
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var state=JSON.parse(JSON.stringify(api.data));
  var saved=api.readOnly&&api.resolvedValue?api.resolvedValue:(api.initialDraft&&api.initialDraft.value);
  if(saved&&typeof saved==="object"){
    if(typeof saved.subject==="string")state.subject=saved.subject;
    if(typeof saved.body==="string")state.body=saved.body;
    if(Array.isArray(saved.activeTweaks))state.activeTweaks=saved.activeTweaks;
  }
  var app=document.getElementById("app");
  var CHECK_SVG='<svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M2.2 6.3L4.8 8.9L9.8 3.4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  function emit(){
    var s="Send to "+state.toName;
    if(state.activeTweaks.length)s+=" · "+state.activeTweaks.join(", ");
    api.setDraft({value:state,summary:s,valid:Boolean(state.subject.trim()&&state.body.trim())});
  }

  function render(){
    app.innerHTML="";
    var hdr=document.createElement("div");
    hdr.className="pv-list";
    hdr.innerHTML=
      '<div class="em-row"><span class="pv-label">To</span><span class="em-pill"><span class="em-av">MC</span><span style="font-weight:500;font-size:12.5px">'+state.toName+'</span><span class="pv-mono pv-muted" style="font-size:11.5px">'+state.toEmail+'</span></span></div>'+
      '<div class="em-row"><span class="pv-label">Cc</span><span class="pv-mono pv-muted">'+state.cc+'</span></div>';
    var subRow=document.createElement("div");
    subRow.className="em-row";
    subRow.innerHTML='<span class="pv-label">Subject</span>';
    var subInput=document.createElement("input");
    subInput.className="em-sub";
    subInput.disabled=ro;
    subInput.value=state.subject;
    subInput.oninput=function(){state.subject=subInput.value;emit();};
    subRow.appendChild(subInput);
    hdr.appendChild(subRow);
    app.appendChild(hdr);

    var body=document.createElement("textarea");
    body.className="pv-prose";
    body.rows=6;
    body.disabled=ro;
    body.value=state.body;
    body.oninput=function(){
      state.body=body.value;
      body.style.height="auto";
      body.style.height=(body.scrollHeight+2)+"px";
      emit();
    };
    app.appendChild(body);
    requestAnimationFrame(function(){body.style.height="auto";body.style.height=(body.scrollHeight+2)+"px";});

    var hr=document.createElement("hr");
    hr.className="pv-divider";
    app.appendChild(hr);

    var chips=document.createElement("div");
    chips.className="pv-inline";
    state.tweaks.forEach(function(t){
      var on=state.activeTweaks.indexOf(t)>=0;
      var c=document.createElement("button");
      c.type="button";
      c.className="pv-chip";
      c.disabled=ro;
      c.setAttribute("aria-pressed",String(on));
      c.innerHTML=(on?CHECK_SVG:"")+"<span>"+t+"</span>";
      c.onclick=function(){
        var idx=state.activeTweaks.indexOf(t);
        if(idx>=0)state.activeTweaks.splice(idx,1); else state.activeTweaks.push(t);
        emit();render();
      };
      chips.appendChild(c);
    });
    app.appendChild(chips);
  }

  emit();
  render();
})();
</script>`,
  },
  {
    id: "06-budget-allocation",
    number: 6,
    slug: "budget-allocation",
    name: "Budget / Resource Allocation Tradeoff",
    shortName: "06 · Budget Tradeoff",
    category: "Finance & Planning",
    title: "Allocate Q1 engineering & launch budget",
    prompt: "Tune monthly caps per workstream against the $50,000 ceiling. Lock any fixed line.",
    submitLabel: "Save Q1 allocation",
    defaultHeight: 310,
    whatMakesItGood:
      "Color-coded proportional stacked bar against the $50k ceiling, filled-track .pv-slider bars tinted per stream, right-aligned tabular figures, and icon-only lock buttons.",
    data: {
      cap: 50000,
      streams: [
        { id: "runner", name: "Cloud Runner Compute", color: "var(--pv-interactive)", amount: 20000, locked: true },
        { id: "evals", name: "Eval & Benchmark Harness", color: "var(--pv-violet)", amount: 11000, locked: false },
        { id: "launch", name: "Launch Creative & Video", color: "var(--pv-ok)", amount: 9000, locked: false },
        { id: "security", name: "External Security Audit", color: "var(--pv-warn)", amount: 7500, locked: false },
      ],
    },
    html: `<div class="pv-root" id="app"></div>
<style>
  .b-row{display:grid;grid-template-columns:minmax(0,1fr) 150px 72px 28px;align-items:center;gap:12px;padding:10px 0;border-bottom:1px solid var(--pv-border)}
  .b-row:last-child{border-bottom:0}
  @media(max-width:520px){.b-row{grid-template-columns:minmax(0,1fr) 72px 28px}}
</style>
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var state=JSON.parse(JSON.stringify(api.data));
  var saved=api.readOnly&&api.resolvedValue?api.resolvedValue:(api.initialDraft&&api.initialDraft.value);
  if(saved&&Array.isArray(saved.streams)){state.streams=saved.streams;}
  var app=document.getElementById("app");
  var LOCK_ON='<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5" stroke="currentColor" stroke-width="1.5"/><path d="M5.5 7V5a2.5 2.5 0 015 0v2" stroke="currentColor" stroke-width="1.5"/></svg>';
  var LOCK_OFF='<svg width="13" height="13" viewBox="0 0 16 16" fill="none"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5" stroke="currentColor" stroke-width="1.5"/><path d="M5.5 7V5a2.5 2.5 0 014.8-1" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';

  function fmt(n){return "$"+n.toLocaleString("en-US");}
  function total(){return state.streams.reduce(function(s,x){return s+x.amount;},0);}

  function emit(){
    var t=total();
    var over=t>state.cap;
    var summary="Allocated "+fmt(t)+" / "+fmt(state.cap)+(over?" (over by "+fmt(t-state.cap)+")":" ("+fmt(state.cap-t)+" remaining)");
    api.setDraft({value:{cap:state.cap,total:t,streams:state.streams},summary:summary,valid:!over});
  }

  function updateMeter(){
    var t=total();
    var over=t>state.cap;
    var denom=Math.max(state.cap,t);
    var totalEl=app.querySelector("[data-budget-total]");
    if(totalEl){
      totalEl.style.color=over?"var(--pv-danger)":"var(--pv-fg)";
      totalEl.innerHTML=fmt(t)+' <span class="pv-muted" style="font-weight:400">/ '+fmt(state.cap)+'</span>';
    }
    state.streams.forEach(function(st){
      var seg=app.querySelector('[data-budget-seg="'+st.id+'"]');
      if(seg){
        seg.style.width=((st.amount/denom)*100)+"%";
        seg.style.background=over?"var(--pv-danger)":st.color;
      }
    });
  }

  function render(){
    app.innerHTML="";
    var t=total();
    var over=t>state.cap;
    var denom=Math.max(state.cap,t);

    var meter=document.createElement("div");
    meter.className="pv-stack";
    meter.style.gap="7px";
    var top=document.createElement("div");
    top.className="pv-between";
    top.innerHTML=
      '<span class="pv-label">Monthly allocation</span>'+
      '<span class="pv-mono" data-budget-total style="font-weight:600;color:'+(over?"var(--pv-danger)":"var(--pv-fg)")+'">'+fmt(t)+' <span class="pv-muted" style="font-weight:400">/ '+fmt(state.cap)+'</span></span>';
    var bar=document.createElement("div");
    bar.className="pv-stacked-bar";
    state.streams.forEach(function(st){
      var seg=document.createElement("div");
      seg.className="pv-stacked-seg";
      seg.setAttribute("data-budget-seg",st.id);
      seg.style.width=((st.amount/denom)*100)+"%";
      seg.style.background=over?"var(--pv-danger)":st.color;
      bar.appendChild(seg);
    });
    meter.appendChild(top);
    meter.appendChild(bar);
    app.appendChild(meter);

    var list=document.createElement("div");
    list.className="pv-list";
    state.streams.forEach(function(st){
      var row=document.createElement("div");
      row.className="b-row";
      var name=document.createElement("div");
      name.className="pv-inline";
      name.style.gap="8px";
      name.innerHTML='<span class="pv-dot" style="background:'+st.color+'"></span><span style="font-weight:500">'+st.name+'</span>';

      var amt=document.createElement("span");
      amt.className="pv-mono";
      amt.style.textAlign="right";
      amt.style.fontWeight="500";
      amt.textContent=fmt(st.amount);

      var sl=document.createElement("input");
      sl.type="range";
      sl.className="pv-slider";
      sl.min="0";
      sl.max="30000";
      sl.step="500";
      sl.disabled=ro||st.locked;
      sl.value=String(st.amount);
      sl.style.setProperty("--pv-pct",Math.round((st.amount/30000)*100)+"%");
      sl.style.setProperty("--pv-slider-color",st.color);
      sl.oninput=function(){
        st.amount=Number(sl.value);
        sl.style.setProperty("--pv-pct",Math.round((st.amount/30000)*100)+"%");
        amt.textContent=fmt(st.amount);
        updateMeter();
        emit();
      };

      var lock=document.createElement("button");
      lock.type="button";
      lock.className="pv-icon-btn";
      lock.disabled=ro;
      lock.setAttribute("aria-pressed",String(st.locked));
      lock.setAttribute("aria-label",(st.locked?"Unlock ":"Lock ")+st.name);
      lock.title=st.locked?"Locked — click to unlock":"Lock budget line";
      lock.innerHTML=st.locked?LOCK_ON:LOCK_OFF;
      lock.onclick=function(){st.locked=!st.locked;emit();render();};

      row.appendChild(name);
      row.appendChild(sl);
      row.appendChild(amt);
      row.appendChild(lock);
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
    id: "07-hiring-debrief",
    number: 7,
    slug: "hiring-debrief",
    name: "Hiring / Candidate Debrief",
    shortName: "07 · Hiring Debrief",
    category: "People & Recruiting",
    title: "Hiring debrief: Jordan Park",
    prompt: "Review panel signals, choose Advance / Hold / Pass, and capture next-step guidance.",
    submitLabel: "Record hiring decision",
    defaultHeight: 320,
    whatMakesItGood:
      "Candidate identity header with color-tinted signal chips, two-column Signals (check icons) vs. Watch-outs (amber icons), Advance/Hold/Pass segmented bar, and clean next-step prose.",
    data: {
      candidate: "Jordan Park",
      initials: "JP",
      role: "Staff Systems Engineer · San Francisco",
      signals: [
        { area: "Systems", score: "4/4", tone: "ok" },
        { area: "Coding", score: "4/4", tone: "ok" },
        { area: "Product", score: "3/4", tone: "warn" },
        { area: "Refs", score: "2/2", tone: "ok" },
      ],
      strengths: [
        "Built multi-tenant container isolation from scratch at prior company.",
        "Debugged a live Postgres deadlock in 12 minutes during pair session.",
        "Clear written RFCs; strong bias toward measurable latency wins.",
      ],
      risks: [
        "Limited direct experience with browser/UI sandboxes.",
        "Needs a crisp first-90-days scope to avoid spreading thin.",
      ],
      verdict: "advance",
      nextStep: "Move to founder chat Thursday; share Runner v2 RFC beforehand.",
    },
    html: `<div class="pv-root" id="app"></div>
<style>
  .hd-col{border-top:1px solid var(--pv-border);padding-top:10px}
  .hd-list{list-style:none;margin:8px 0 0;padding:0;display:flex;flex-direction:column;gap:7px;font-size:12.5px;line-height:1.45}
  .hd-li{display:flex;align-items:flex-start;gap:7px}
  .hd-ic{margin-top:2px;flex-shrink:0}
</style>
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var state=JSON.parse(JSON.stringify(api.data));
  var saved=api.readOnly&&api.resolvedValue?api.resolvedValue:(api.initialDraft&&api.initialDraft.value);
  if(saved&&typeof saved==="object"){
    if(saved.verdict)state.verdict=saved.verdict;
    if(typeof saved.nextStep==="string")state.nextStep=saved.nextStep;
  }
  var app=document.getElementById("app");
  var OK_IC='<svg class="hd-ic" width="13" height="13" viewBox="0 0 16 16" fill="none" style="color:var(--pv-ok)"><path d="M3.2 8.4L6.4 11.6L12.8 4.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  var WARN_IC='<svg class="hd-ic" width="13" height="13" viewBox="0 0 16 16" fill="none" style="color:var(--pv-warn)"><circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.5"/><path d="M8 5.2v3.3M8 10.6h.01" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';

  function emit(){
    var label={advance:"Advance",hold:"Hold",pass:"Pass"}[state.verdict]||state.verdict;
    var summary=label+" "+state.candidate+(state.nextStep&&state.nextStep.trim()?" · "+state.nextStep.trim().slice(0,70):"");
    api.setDraft({value:{verdict:state.verdict,nextStep:state.nextStep},summary:summary,valid:true});
  }

  function render(){
    app.innerHTML="";
    var hdr=document.createElement("div");
    hdr.className="pv-between";
    hdr.innerHTML=
      '<div class="pv-inline" style="gap:10px">'+
        '<div class="pv-avatar">'+state.initials+'</div>'+
        '<div><div style="font-weight:600;font-size:13.5px">'+state.candidate+'</div><div class="pv-muted" style="font-size:12px">'+state.role+'</div></div>'+
      '</div>';

    var seg=document.createElement("div");
    seg.className="pv-seg";
    [["advance","Advance","ok"],["hold","Hold","warn"],["pass","Pass","danger"]].forEach(function(opt){
      var btn=document.createElement("button");
      btn.type="button";
      btn.className="pv-seg-btn";
      btn.dataset.tone=opt[2];
      btn.disabled=ro;
      btn.setAttribute("aria-pressed",String(state.verdict===opt[0]));
      btn.textContent=opt[1];
      btn.onclick=function(){state.verdict=opt[0];emit();render();};
      seg.appendChild(btn);
    });
    hdr.appendChild(seg);
    app.appendChild(hdr);

    var sigs=document.createElement("div");
    sigs.className="pv-inline";
    state.signals.forEach(function(s){
      var b=document.createElement("span");
      b.className="pv-badge pv-badge--"+s.tone+" pv-mono";
      b.textContent=s.area+" "+s.score;
      sigs.appendChild(b);
    });
    app.appendChild(sigs);

    var grid=document.createElement("div");
    grid.className="pv-grid-2";
    grid.innerHTML=
      '<div class="hd-col"><div class="pv-label">Signals</div><ul class="hd-list">'+
        state.strengths.map(function(x){return '<li class="hd-li">'+OK_IC+'<span>'+x+'</span></li>';}).join("")+
      '</ul></div>'+
      '<div class="hd-col"><div class="pv-label">Watch-outs</div><ul class="hd-list">'+
        state.risks.map(function(x){return '<li class="hd-li">'+WARN_IC+'<span>'+x+'</span></li>';}).join("")+
      '</ul></div>';
    app.appendChild(grid);

    var hr=document.createElement("hr");
    hr.className="pv-divider";
    app.appendChild(hr);

    var lbl=document.createElement("div");
    lbl.className="pv-label";
    lbl.textContent="Next-step note";
    var ta=document.createElement("textarea");
    ta.className="pv-prose";
    ta.rows=2;
    ta.disabled=ro;
    ta.value=state.nextStep||"";
    ta.oninput=function(){state.nextStep=ta.value;ta.style.height="auto";ta.style.height=(ta.scrollHeight+2)+"px";emit();};
    app.appendChild(lbl);
    app.appendChild(ta);
    requestAnimationFrame(function(){ta.style.height="auto";ta.style.height=(ta.scrollHeight+2)+"px";});
  }

  emit();
  render();
})();
</script>`,
  },
  {
    id: "08-bug-triage-batch",
    number: 8,
    slug: "bug-triage-batch",
    name: "Incident / Bug Triage Batch",
    shortName: "08 · Bug Triage",
    category: "Engineering & Ops",
    title: "Triage 6 Sentry & Discord bugs (last 24h)",
    prompt: "Route each issue to Fix now, Backlog, or Ignore.",
    submitLabel: "Apply triage routing",
    defaultHeight: 350,
    whatMakesItGood:
      "Crisp P0/P1/P2 severity dots, source tag, right-aligned tabular event counts, and smooth dimming + strikethrough on ignored bugs.",
    data: {
      bugs: [
        { id: "SEN-412", sev: "P0", title: "Deadlock 40P01 on concurrent routine wake", events: "1,420", src: "Sentry", action: "fix" },
        { id: "SEN-419", sev: "P1", title: "OAuth refresh race on dual Slack workspaces", events: "318", src: "Sentry", action: "fix" },
        { id: "DSC-088", sev: "P1", title: "Safari 18 zoom jump when focusing composer", events: "42", src: "Discord", action: "fix" },
        { id: "SEN-421", sev: "P2", title: "Stale tooltip after fast keyboard nav", events: "89", src: "Sentry", action: "backlog" },
        { id: "DSC-091", sev: "P2", title: "CSV export omits timezone offset column", events: "14", src: "Discord", action: "backlog" },
        { id: "SEN-403", sev: "P3", title: "Benign AbortError on cancelled search", events: "612", src: "Sentry", action: "ignore" },
      ],
    },
    html: `<div class="pv-root" id="app"></div>
<style>
  .bg-row{display:grid;grid-template-columns:minmax(0,1fr) 74px auto;align-items:center;gap:12px;padding:8px 0;border-bottom:1px solid var(--pv-border);transition:opacity var(--pv-ease)}
  .bg-row:last-child{border-bottom:0}
</style>
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var state=JSON.parse(JSON.stringify(api.data));
  var saved=api.readOnly&&api.resolvedValue?api.resolvedValue:(api.initialDraft&&api.initialDraft.value);
  if(Array.isArray(saved)){
    var map={};
    saved.forEach(function(x){if(x&&x.id)map[x.id]=x.action;});
    state.bugs.forEach(function(b){if(map[b.id])b.action=map[b.id];});
  }
  var app=document.getElementById("app");

  function dotTone(sev){return sev==="P0"?"pv-dot--danger":sev==="P1"?"pv-dot--warn":"pv-dot--muted";}

  function emit(){
    var c={fix:0,backlog:0,ignore:0};
    state.bugs.forEach(function(b){c[b.action]=(c[b.action]||0)+1;});
    api.setDraft({
      value:state.bugs.map(function(b){return {id:b.id,action:b.action};}),
      summary:"Fix now "+c.fix+" · Backlog "+c.backlog+" · Ignore "+c.ignore,
      valid:true
    });
  }

  function render(){
    app.innerHTML="";
    var list=document.createElement("div");
    list.className="pv-list";
    state.bugs.forEach(function(b){
      var ignored=b.action==="ignore";
      var row=document.createElement("div");
      row.className="bg-row"+(ignored?" pv-row--dimmed":"");
      var left=document.createElement("div");
      left.style.minWidth="0";
      left.innerHTML=
        '<div class="pv-inline" style="gap:7px;flex-wrap:nowrap"><span class="pv-dot '+dotTone(b.sev)+'"></span><span class="'+(ignored?"pv-strike":"")+'" style="font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'+b.title+'</span></div>'+
        '<div class="pv-meta" style="margin-top:2px;padding-left:13px"><span class="pv-mono">'+b.id+'</span><span class="pv-badge '+(b.sev==="P0"?"pv-badge--danger":b.sev==="P1"?"pv-badge--warn":"")+' pv-mono">'+b.sev+'</span><span>'+b.src+'</span></div>';

      var cnt=document.createElement("div");
      cnt.className="pv-mono pv-muted";
      cnt.style.textAlign="right";
      cnt.style.fontSize="11.5px";
      cnt.textContent=b.events+"/24h";

      var seg=document.createElement("div");
      seg.className="pv-seg";
      [["fix","Fix","danger"],["backlog","Backlog","warn"],["ignore","Ignore",""]].forEach(function(opt){
        var btn=document.createElement("button");
        btn.type="button";
        btn.className="pv-seg-btn";
        if(opt[2])btn.dataset.tone=opt[2];
        btn.disabled=ro;
        btn.setAttribute("aria-pressed",String(b.action===opt[0]));
        btn.textContent=opt[1];
        btn.onclick=function(){b.action=opt[0];emit();render();};
        seg.appendChild(btn);
      });
      row.appendChild(left);
      row.appendChild(cnt);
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
];
