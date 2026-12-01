# Connector Brief & Alignment Interview

Fill this out after Phase 1 (primary-source research) and present it to the requester before writing any code. Keep it concise — one screen of reading.

```markdown
## Connector Brief: <Provider Name>

### 1. Product & Repo Check
- **Exact product:** <Name + official docs URL> (disambiguated if needed)
- **Existing Paperclip coverage:** <None / standalone sub-app / Composio or Arcade aggregator / prior research entry>

### 2. Feasibility & Vendor Constraints (Verified from Official Docs)
- **Sources reviewed:** <Exact official docs URLs + date verified>
- **Allowlisting / app review / partner gates:** <None (self-serve) / OAuth app verification required / closed partner allowlist / tenant-admin consent required>
- **Official remote MCP:** <None / Streamable HTTP URL / Local-only stdio> — <read-only or read+write? preview-gated? notable capability gaps?>
- **REST API alternative:** <Official API URL + what it covers that MCP does not>
- **Auth & registration:** <DCR / CIMD / Customer OAuth / Needs Paperclip-owned OAuth app (`paperclip-cloud` broker) / API key / Generated URL>
- **Redirect, plan & quota walls:** <redirect-URI rules, paid/Enterprise plan requirements, beta flags, rate limits, token refresh caveats>
- **Privacy & content profile:** <Personal data (`user` grant)? Shared (`organization`)? Untrusted external content needing prompt-injection guard?>

### 3. Proposed Top User Jobs (v1)
1. <Job 1 — e.g., "Search and read recent meeting notes automatically when asked about past discussions">
2. <Job 2 — e.g., "Read design frames, tokens, and comments from a pasted URL">
3. <Job 3 — e.g., "Create/reply to comments or draft emails with Ask-first/Allowed governance">

### 4. Proactive Recommendation & Alternatives Considered
- **Recommended path (Track(s)):** <Track A / B / C / D / E / F — state one clear default recommendation>
- **Why this is the best path given vendor constraints:** <2–3 sentences explaining why it beats the alternatives, including any staged rollout around allowlisting/app review>
- **Alternatives considered & why not chosen:** <e.g., "Official MCP is read-only/local-only", "Managed OAuth requires 4-week review so ship behind experimental flag / customer-OAuth first", "Defer native and route via Composio/Arcade">
- **Grant & rollout defaults:** <`user` vs `organization` | `agentInstructions` on/off | public vs `experimentalFeatureKey`>
- **Human-gated prerequisites:** <None / Vendor allowlist or OAuth app review + `paperclip-cloud` broker / Real test account for live proof>

### 5. Questions to Confirm Before Building
1. <Scope / sub-service confirmation — e.g., which services are in v1?>
2. <Confirm top user jobs and read/write expectations — anything missing or out of scope?>
3. <Confirm track trade-off — e.g., build native REST adapter now vs. ship read-only MCP?>
4. <Confirm grant identity, `agentInstructions`, and experimental gate defaults>
5. <Confirm test account / vendor console access for live proof>
```
