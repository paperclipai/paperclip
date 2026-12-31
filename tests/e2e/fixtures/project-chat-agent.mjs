const base = process.env.PAPERCLIP_API_URL;
const headers = { Authorization: `Bearer ${process.env.PAPERCLIP_API_KEY}`, "Content-Type": "application/json" };
async function api(path, method = "GET", body) {
  const response = await fetch(`${base}/api${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
  return JSON.parse(text);
}
const run = await api(`/heartbeat-runs/${process.env.PAPERCLIP_RUN_ID}`);
const task = await api(`/issues/${run.contextSnapshot.issueId}`);
if (!task.conversationAgentId) process.exit(0);
const me = await api("/agents/me");
const comments = await api(`/issues/${task.id}/comments?order=asc&limit=500`);
const answered = comments.filter((comment) => comment.authorAgentId).map((comment) => comment.body).join("\n");
const waiting = comments.filter((comment) => comment.authorUserId && !answered.includes(comment.id));
for (const comment of waiting.filter(({ body }) => body.startsWith("ask me"))) {
  await api(`/issues/${task.id}/interactions`, "POST", {
    kind: "ask_user_questions", idempotencyKey: comment.id, continuationPolicy: "wake_assignee",
    payload: { version: 1, questions: [{
      id: "colour", prompt: "Which colour should it be?", selectionMode: "single", required: true,
      options: [{ id: "red", label: "Red" }, { id: "blue", label: "Blue" }],
    }] },
  });
}
if (waiting.length) {
  await api(`/issues/${task.id}/comments`, "POST", {
    body: waiting.map((comment) => `${me.name} answers ${comment.body} [${comment.id}]`).join("\n\n"),
  });
}
if (run.contextSnapshot.interactionKind === "ask_user_questions") {
  await api(`/issues/${task.id}/comments`, "POST", { body: `${me.name} got the answer` });
}
