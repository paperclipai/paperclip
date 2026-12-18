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
    defaultHeight: 370,
    whatMakesItGood:
      "Real email medium: hairline To/Subject rows, borderless inline-editable body, and tone/CTA modifier chips without any stacked form boxes.",
    data: {
      to: "maya.chen@acme.dev",
      cc: "founders@paperclip.ing",
      subject: "Paperclip Cloud workspace is ready + 15m onboarding",
      body: "Hi Maya,\n\nYour dedicated Paperclip Cloud workspace is provisioned and connected to your GitHub org. We pre-loaded the PR Review and Release Triage routines we discussed yesterday.\n\nIf you want to walk through your first live run together, reply with two times that work Thursday or Friday.",
      tweaks: ["Shorter", "Add Calendly", "Softer ask", "Include pricing link"],
      activeTweaks: ["Add Calendly"],
    },
    html: `<div class="pv-root" id="app"></div>
<style>
  .em-row{display:grid;grid-template-columns:56px minmax(0,1fr);align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid var(--pv-border)}
  .em-sub{width:100%;border:0;background:transparent;color:var(--pv-fg);font-weight:550;font-size:13px;padding:2px 0;outline:none}
</style>
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var state=JSON.parse(JSON.stringify((api.initialDraft&&api.initialDraft.value)||api.data));
  var app=document.getElementById("app");

  function emit(){
    var s="Send to "+state.to;
    if(state.activeTweaks.length)s+=" · "+state.activeTweaks.join(", ");
    api.setDraft({value:state,summary:s,valid:Boolean(state.subject.trim()&&state.body.trim())});
  }

  function render(){
    app.innerHTML="";
    var hdr=document.createElement("div");
    hdr.className="pv-list";
    hdr.innerHTML=
      '<div class="em-row"><span class="pv-label">To</span><span class="pv-mono">'+state.to+'</span></div>'+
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
      body.style.height=body.scrollHeight+"px";
      emit();
    };
    app.appendChild(body);
    requestAnimationFrame(function(){body.style.height="auto";body.style.height=body.scrollHeight+"px";});

    var hr=document.createElement("hr");
    hr.className="pv-divider";
    app.appendChild(hr);

    var chips=document.createElement("div");
    chips.className="pv-inline";
    var lbl=document.createElement("span");
    lbl.className="pv-label";
    lbl.textContent="Quick tweaks";
    chips.appendChild(lbl);
    state.tweaks.forEach(function(t){
      var on=state.activeTweaks.indexOf(t)>=0;
      var c=document.createElement("button");
      c.type="button";
      c.className="pv-chip";
      c.disabled=ro;
      c.setAttribute("aria-pressed",String(on));
      c.textContent=t;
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
    defaultHeight: 370,
    whatMakesItGood:
      "Live .pv-mono cap meter with .pv-bar that shifts to warning/danger if over budget, paired with hairline slider rows and Lock .pv-chip toggles.",
    data: {
      cap: 50000,
      streams: [
        { id: "runner", name: "Cloud Runner Compute", amount: 20000, locked: true },
        { id: "evals", name: "Eval & Benchmark Harness", amount: 11000, locked: false },
        { id: "launch", name: "Launch Creative & Video", amount: 9000, locked: false },
        { id: "security", name: "External Security Audit", amount: 7500, locked: false },
      ],
    },
    html: `<div class="pv-root" id="app"></div>
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var state=JSON.parse(JSON.stringify((api.initialDraft&&api.initialDraft.value)||api.data));
  var app=document.getElementById("app");

  function fmt(n){return "$"+n.toLocaleString("en-US");}
  function total(){return state.streams.reduce(function(s,x){return s+x.amount;},0);}

  function emit(){
    var t=total();
    var over=t>state.cap;
    var summary="Allocated "+fmt(t)+" / "+fmt(state.cap)+(over?" (over by "+fmt(t-state.cap)+")":" ("+fmt(state.cap-t)+" remaining)");
    api.setDraft({value:{cap:state.cap,total:t,streams:state.streams},summary:summary,valid:!over});
  }

  function render(){
    app.innerHTML="";
    var t=total();
    var pct=Math.min(100,Math.round((t/state.cap)*100));
    var over=t>state.cap;
    var meter=document.createElement("div");
    meter.className="pv-stack";
    meter.style.gap="6px";
    meter.innerHTML=
      '<div class="pv-between"><span class="pv-label">Monthly allocation</span><span class="pv-mono" style="font-weight:600;color:'+(over?"var(--pv-danger)":"var(--pv-fg)")+'">'+fmt(t)+' / '+fmt(state.cap)+'</span></div>'+
      '<div class="pv-bar"><div class="pv-bar-fill '+(over?"pv-bar-fill--danger":pct>85?"pv-bar-fill--warn":"pv-bar-fill--ok")+'" style="width:'+pct+'%"></div></div>';
    app.appendChild(meter);

    var list=document.createElement("div");
    list.className="pv-list";
    state.streams.forEach(function(st){
      var row=document.createElement("div");
      row.className="pv-row";
      row.style.flexDirection="column";
      row.style.alignItems="stretch";
      row.style.gap="6px";

      var top=document.createElement("div");
      top.className="pv-between";
      top.innerHTML='<span style="font-weight:500">'+st.name+'</span>';
      var right=document.createElement("div");
      right.className="pv-inline";
      var amt=document.createElement("span");
      amt.className="pv-mono";
      amt.textContent=fmt(st.amount);
      var lock=document.createElement("button");
      lock.type="button";
      lock.className="pv-chip";
      lock.disabled=ro;
      lock.setAttribute("aria-pressed",String(st.locked));
      lock.textContent=st.locked?"Locked":"Lock";
      lock.onclick=function(){st.locked=!st.locked;emit();render();};
      right.appendChild(amt);
      right.appendChild(lock);
      top.appendChild(right);

      var sl=document.createElement("input");
      sl.type="range";
      sl.className="pv-slider";
      sl.min="0";
      sl.max="30000";
      sl.step="500";
      sl.disabled=ro||st.locked;
      sl.value=String(st.amount);
      sl.oninput=function(){
        st.amount=Number(sl.value);
        emit();
        render();
      };

      row.appendChild(top);
      row.appendChild(sl);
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
    title: "Hiring debrief: Jordan Park — Staff Systems Engineer",
    prompt: "Review panel signals, choose Advance / Hold / Pass, and capture next-step guidance.",
    submitLabel: "Record hiring decision",
    defaultHeight: 360,
    whatMakesItGood:
      "Quiet scorecard strip in .pv-mono, two-column Strengths/Risks without heavy boxes, Advance/Hold/Pass segmented bar, and borderless next-step note.",
    data: {
      candidate: "Jordan Park",
      role: "Staff Systems Engineer",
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
  .col-rule{border-top:1px solid var(--pv-border);padding-top:8px}
  .bul{margin:6px 0 0;padding-left:16px;display:flex;flex-direction:column;gap:4px;font-size:12.5px}
</style>
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var state=JSON.parse(JSON.stringify((api.initialDraft&&api.initialDraft.value)||api.data));
  var app=document.getElementById("app");

  function emit(){
    var label={advance:"Advance",hold:"Hold",pass:"Pass"}[state.verdict]||state.verdict;
    var summary=label+" "+state.candidate+(state.nextStep&&state.nextStep.trim()?" · "+state.nextStep.trim().slice(0,70):"");
    api.setDraft({value:{verdict:state.verdict,nextStep:state.nextStep},summary:summary,valid:true});
  }

  function render(){
    app.innerHTML="";
    var strip=document.createElement("div");
    strip.className="pv-between";
    var sigs=document.createElement("div");
    sigs.className="pv-inline";
    state.signals.forEach(function(s){
      var b=document.createElement("span");
      b.className="pv-badge pv-badge--"+s.tone+" pv-mono";
      b.textContent=s.area+" "+s.score;
      sigs.appendChild(b);
    });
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
    strip.appendChild(sigs);
    strip.appendChild(seg);
    app.appendChild(strip);

    var grid=document.createElement("div");
    grid.className="pv-grid-2";
    grid.innerHTML=
      '<div class="col-rule"><div class="pv-label">Strengths</div><ul class="bul">'+
        state.strengths.map(function(x){return '<li>'+x+'</li>';}).join("")+
      '</ul></div>'+
      '<div class="col-rule"><div class="pv-label">Risks to probe</div><ul class="bul">'+
        state.risks.map(function(x){return '<li>'+x+'</li>';}).join("")+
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
    ta.oninput=function(){state.nextStep=ta.value;emit();};
    app.appendChild(lbl);
    app.appendChild(ta);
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
    title: "Triage 6 Sentry & Discord bugs from the last 24h",
    prompt: "Mark each issue Fix now, Backlog, or Ignore to route child tasks automatically.",
    submitLabel: "Apply triage routing",
    defaultHeight: 380,
    whatMakesItGood:
      "High-density hairline table of 6 real bugs with severity dots, mono 24h event counts, and per-row Fix/Backlog/Ignore segmented pills.",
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
<script>
(function(){
  var api=window.paperclip;
  var ro=Boolean(api.readOnly);
  var state=JSON.parse(JSON.stringify((api.initialDraft&&api.initialDraft.value)||api.data));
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
      var row=document.createElement("div");
      row.className="pv-row";
      var left=document.createElement("div");
      left.style.minWidth="0";
      left.innerHTML=
        '<div class="pv-inline" style="gap:6px"><span class="pv-dot '+dotTone(b.sev)+'"></span><span style="font-weight:500">'+b.title+'</span></div>'+
        '<div class="pv-meta" style="margin-top:2px"><span class="pv-mono">'+b.id+'</span><span>'+b.sev+'</span><span>'+b.src+'</span><span class="pv-mono">'+b.events+' events/24h</span></div>';
      var seg=document.createElement("div");
      seg.className="pv-seg";
      [["fix","Fix now","danger"],["backlog","Backlog","warn"],["ignore","Ignore",""]].forEach(function(opt){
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
