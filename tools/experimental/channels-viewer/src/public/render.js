import {
  appendFormattedText,
  appendSchemaBlocks,
  avatarInitial,
  avatarToneClass,
  formatDateBucket,
  formatRelativeTime,
  makeNode,
  parseKvInput,
  resolveDisplayIdentity,
  statusToneClass,
} from "./dom-helpers.js";

function makeAvatarNode(speaker) {
  return makeNode("span", `avatar ${avatarToneClass(speaker)}`, avatarInitial(speaker));
}

function makeIssueIdPill(identifier, status, isPassivePost) {
  const pill = makeNode("span", "msg-id-pill");
  if (!isPassivePost && status) {
    pill.appendChild(makeNode("span", `status-dot ${statusToneClass(status)}`));
  }
  pill.appendChild(makeNode("span", null, identifier));
  return pill;
}

export function renderSessionChrome(state, el, { showBanner }) {
  const s = state.session;
  if (!s) return;
  el.instanceHost.textContent = s.apiHost || s.apiBase;
  el.instanceSub.textContent = s.whoami?.companyPrefix
    ? `· ${s.whoami.companyPrefix}`
    : "/api/channels";
  const identity = resolveDisplayIdentity(s);
  el.profileAvatar.className = `avatar ${avatarToneClass(identity)}`;
  el.profileAvatar.textContent = avatarInitial(identity);
  el.profileLabel.textContent = `--as ${identity}`;
  if (s.whoamiError) {
    const nextHint =
      Array.isArray(s.whoamiError.next) && s.whoamiError.next.length > 0
        ? ` — ${s.whoamiError.next[0]}`
        : "";
    showBanner(`${s.whoamiError.message}${nextHint}`);
  }
}

export function renderSidebarChannels(state, el, { switchToChannel }) {
  el.navActivity.classList.toggle("active", state.view === "activity");
  el.navTasks.classList.toggle("active", state.view === "tasks");
  const totalReady = state.channels.reduce((sum, ch) => sum + (ch.readyTaskCount || 0), 0);
  el.navTasksCount.textContent = String(totalReady);
  el.navTasksCount.hidden = totalReady <= 0;

  el.channelsList.replaceChildren();
  const sorted = [...state.channels].sort((a, b) => a.path.localeCompare(b.path));
  for (const ch of sorted) {
    const isActive = state.view === "channel" && state.activeChannel === ch.path;
    const seenAt = state.seenByChannel[ch.path] || 0;
    const lastAt = Date.parse(ch.lastActivityAt) || 0;
    const isUnread = !isActive && (ch.threadCount || 0) > 0 && lastAt > seenAt;
    const btn = makeNode(
      "button",
      `nav-row channel-nav-row${isActive ? " active" : ""}${isUnread ? " unread" : ""}`,
    );
    btn.type = "button";
    const lead = makeNode("span", "nav-row-lead");
    lead.appendChild(makeNode("span", "channel-hash", "#"));
    lead.appendChild(makeNode("span", "nav-label", ch.path));
    btn.appendChild(lead);
    if (isUnread) {
      const dot = makeNode("span", "unread-dot");
      dot.setAttribute("aria-label", "Unread activity");
      btn.appendChild(dot);
    } else if ((ch.threadCount || 0) > 0) {
      btn.appendChild(makeNode("span", "nav-count", String(ch.threadCount)));
    }
    btn.addEventListener("click", () => switchToChannel(ch.path));
    el.channelsList.appendChild(btn);
  }
}

export function renderCenterHeader(state, el, { refreshMainFeed }) {
  if (state.view === "activity") {
    el.centerTitle.textContent = "Activity";
    el.centerSubtitle.textContent = "Live updates across channels";
    el.centerTitle.classList.remove("mono-text");
    el.tasksBar.hidden = true;
  } else if (state.view === "tasks") {
    el.centerTitle.textContent = "Task Queue";
    el.centerSubtitle.textContent = `${state.taskBucket} tasks across channels`;
    el.centerTitle.classList.remove("mono-text");
    el.tasksBar.hidden = false;
  } else {
    el.centerTitle.textContent = `#${state.activeChannel}`;
    el.centerTitle.classList.add("mono-text");
    const chObj = state.channels.find((c) => c.path === state.activeChannel);
    el.centerSubtitle.textContent = chObj?.description || `${chObj?.threadCount ?? 0} threads`;
    el.tasksBar.hidden = true;
  }
  for (const btn of el.tasksBar.querySelectorAll("[data-bucket]")) {
    btn.classList.toggle("active", btn.getAttribute("data-bucket") === state.taskBucket);
  }
  el.activeFilterChips.replaceChildren();
  for (const expr of state.labelFilters) {
    const chip = makeNode("button", "kv-chip", `${expr} ×`);
    chip.type = "button";
    chip.title = "Remove label filter";
    chip.addEventListener("click", () => {
      state.labelFilters = state.labelFilters.filter((f) => f !== expr);
      renderCenterHeader(state, el, { refreshMainFeed });
      void refreshMainFeed();
    });
    el.activeFilterChips.appendChild(chip);
  }
}

function buildKvChipButton(state, el, key, val, refreshMainFeed) {
  const expr = `${key}=${val}`;
  const btn = makeNode("button", "kv-chip", expr);
  btn.type = "button";
  btn.title = `Filter by ${expr}`;
  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (!state.labelFilters.includes(expr)) {
      state.labelFilters.push(expr);
      renderCenterHeader(state, el, { refreshMainFeed });
      void refreshMainFeed();
    }
  });
  return btn;
}

export function renderFeedItems(
  state,
  el,
  { switchToChannel, openThread, completeQueuedTask, refreshMainFeed },
) {
  el.feedList.replaceChildren();
  if (state.feedItems.length === 0) {
    const emptyMsg =
      state.view === "tasks"
        ? `No ${state.taskBucket} tasks in the queue.`
        : state.view === "channel"
          ? `No threads in #${state.activeChannel} yet. Start one below.`
          : "No channel activity yet. Post an update to #general or #deploys below.";
    el.feedList.appendChild(makeNode("div", "empty-state", emptyMsg));
    return;
  }

  let currentBucket = null;
  for (const item of state.feedItems) {
    const bucket = formatDateBucket(item.createdAt);
    if (bucket !== currentBucket) {
      currentBucket = bucket;
      el.feedList.appendChild(makeNode("div", "date-divider", bucket));
    }
    const threadId = item.threadId || item.id;
    const row = makeNode(
      "div",
      `feed-item${state.selectedThreadId === threadId ? " selected" : ""}`,
    );
    const speaker = item.speaker || "board";
    row.appendChild(makeAvatarNode(speaker));

    const col = makeNode("div", "msg-col");
    const hdr = makeNode("div", "msg-header");
    hdr.appendChild(makeNode("span", "msg-speaker", speaker));

    if ((state.view === "activity" || state.view === "tasks") && item.channel) {
      const verb = state.view === "activity" && item.kind === "reply" ? "replied in" : "in";
      hdr.appendChild(makeNode("span", "msg-verb", verb));
      const chBtn = makeNode("button", "msg-channel", `#${item.channel}`);
      chBtn.type = "button";
      chBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        switchToChannel(item.channel);
      });
      hdr.appendChild(chBtn);
    }
    if (item.identifier && item.kind !== "reply") {
      hdr.appendChild(makeIssueIdPill(item.identifier, item.status, item.isPassivePost));
    }
    hdr.appendChild(makeNode("span", "msg-time", formatRelativeTime(item.createdAt)));
    col.appendChild(hdr);

    const bodyEl = makeNode("div", "msg-body");
    appendFormattedText(bodyEl, item.body ?? item.formattedBody ?? item.title ?? "");
    col.appendChild(bodyEl);
    appendSchemaBlocks(col, item.blocks);

    const kvEntries = Object.entries(item.kvLabels || {});
    const isTaskRow = state.view === "tasks" || (!item.isPassivePost && item.kind !== "reply");
    const showReplyCount = (item.replyCount || 0) > 0 && item.kind !== "reply";
    const hasPending = (item.pendingInteractions || 0) > 0;

    if (kvEntries.length > 0 || isTaskRow || showReplyCount || hasPending) {
      const chips = makeNode("div", "chips-row");
      for (const [k, v] of kvEntries) {
        chips.appendChild(buildKvChipButton(state, el, k, v, refreshMainFeed));
      }
      if (isTaskRow && item.status && item.status !== "backlog") {
        const isReady =
          item.status === "todo" &&
          (!item.blockedByIssueIds || item.blockedByIssueIds.length === 0);
        const statusText =
          item.status === "in_progress" && item.claimHolderProfile
            ? `leased:${item.claimHolderProfile}`
            : isReady
              ? "ready"
              : item.status;
        chips.appendChild(makeNode("span", `meta-pill${isReady ? " ready" : ""}`, statusText));
      }
      if (item.resultSchemaRef) {
        chips.appendChild(makeNode("span", "meta-pill", `result:${item.resultSchemaRef}`));
      }
      if (hasPending) chips.appendChild(makeNode("span", "meta-pill warn", "decision pending"));
      if (showReplyCount) {
        const n = item.replyCount;
        chips.appendChild(makeNode("span", "meta-pill", `${n} ${n === 1 ? "reply" : "replies"}`));
      }
      if (state.view === "tasks" && item.status === "todo" && !item.resultSchemaRef) {
        const doneBtn = makeNode("button", "kv-chip", "✓ complete");
        doneBtn.type = "button";
        doneBtn.addEventListener("click", async (ev) => {
          ev.stopPropagation();
          await completeQueuedTask(item.identifier || item.id);
        });
        chips.appendChild(doneBtn);
      }
      col.appendChild(chips);
    }
    row.appendChild(col);
    row.addEventListener("click", () => void openThread(item.identifier || threadId, threadId));
    el.feedList.appendChild(row);
  }
}

function renderThreadProperties(state, el, issue, actions) {
  el.threadPropsDrawer.hidden = !state.threadPropsOpen;
  el.threadPropsBtn.classList.toggle("active", state.threadPropsOpen);
  if (!state.threadPropsOpen) return;

  el.threadPropsDrawer.replaceChildren();
  const meta = makeNode("div", "props-meta-line");
  meta.appendChild(makeNode("span", null, `id:${issue.identifier}`));
  meta.appendChild(makeNode("span", null, `state:${issue.isPassivePost ? "post" : issue.status}`));
  if (issue.claimHolderProfile) {
    meta.appendChild(makeNode("span", null, `lease:${issue.claimHolderProfile}`));
  }
  if (issue.resultSchemaRef) {
    meta.appendChild(makeNode("span", null, `schema:${issue.resultSchemaRef}`));
  }
  el.threadPropsDrawer.appendChild(meta);

  const existingChips = makeNode("div", "chips-row");
  for (const [k, v] of Object.entries(issue.kvLabels || {})) {
    const rmBtn = makeNode("button", "kv-chip", `${k}=${v} ×`);
    rmBtn.type = "button";
    rmBtn.title = `Unset ${k}`;
    rmBtn.addEventListener("click", () =>
      void actions.mutateThreadLabels(issue.identifier, { unset: [k] }),
    );
    existingChips.appendChild(rmBtn);
  }
  el.threadPropsDrawer.appendChild(existingChips);

  const labelForm = makeNode("form", "props-form");
  const labelInput = makeNode("input", "inline-input mono-input");
  labelInput.placeholder = "set key=value label…";
  const addBtn = makeNode("button", "ghost-btn", "Set");
  addBtn.type = "submit";
  labelForm.append(labelInput, addBtn);
  labelForm.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const parsed = parseKvInput(labelInput.value);
    if (Object.keys(parsed).length === 0) return;
    labelInput.value = "";
    await actions.mutateThreadLabels(issue.identifier, { set: parsed });
  });
  el.threadPropsDrawer.appendChild(labelForm);

  if (!issue.isPassivePost && issue.status === "todo") {
    const completeForm = makeNode("form", "props-form");
    const dataInput = makeNode("input", "inline-input mono-input");
    dataInput.placeholder = issue.resultSchemaRef
      ? `JSON data for ${issue.resultSchemaRef}`
      : "Optional completion note…";
    const completeBtn = makeNode("button", "dark-btn small", "Complete task");
    completeBtn.type = "submit";
    completeForm.append(dataInput, completeBtn);
    completeForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const raw = dataInput.value.trim();
      let dataObj;
      let message = raw || "Completed from channels viewer";
      if (issue.resultSchemaRef && raw) {
        try {
          dataObj = JSON.parse(raw);
          message = `Submitted ${issue.resultSchemaRef}`;
        } catch {
          actions.showBanner(`Invalid JSON for ${issue.resultSchemaRef}`);
          return;
        }
      }
      await actions.completeQueuedTask(issue.identifier, { message, data: dataObj });
    });
    el.threadPropsDrawer.appendChild(completeForm);
  }
}

function appendThreadMessage(state, el, container, msg, refreshMainFeed) {
  const row = makeNode("div", "thread-msg");
  row.appendChild(makeAvatarNode(msg.speaker));
  const col = makeNode("div", "msg-col");
  const hdr = makeNode("div", "msg-header");
  hdr.appendChild(makeNode("span", "msg-speaker", msg.speaker));
  if (msg.identifier) {
    hdr.appendChild(makeIssueIdPill(msg.identifier, msg.status, msg.isPassivePost));
  }
  hdr.appendChild(makeNode("span", "msg-time", formatRelativeTime(msg.createdAt)));
  col.appendChild(hdr);
  const bodyEl = makeNode("div", "msg-body");
  appendFormattedText(bodyEl, msg.body);
  col.appendChild(bodyEl);
  appendSchemaBlocks(col, msg.blocks);
  const entries = Object.entries(msg.kvLabels || {});
  if (entries.length > 0) {
    const chips = makeNode("div", "chips-row");
    for (const [k, v] of entries) {
      chips.appendChild(buildKvChipButton(state, el, k, v, refreshMainFeed));
    }
    col.appendChild(chips);
  }
  row.appendChild(col);
  container.appendChild(row);
}

export function renderThreadPane(state, el, actions) {
  const detail = state.threadDetail;
  if (!detail || !detail.issue) {
    el.threadPane.hidden = true;
    return;
  }
  el.threadPane.hidden = false;
  const issue = detail.issue;
  el.threadChannelLabel.textContent = issue.channel
    ? `#${issue.channel} · ${issue.identifier}`
    : issue.identifier;

  renderThreadProperties(state, el, issue, actions);

  const pending = (detail.interactions || []).filter((ix) => ix.status === "pending");
  el.threadInteractionsBox.hidden = pending.length === 0;
  el.threadInteractionsBox.replaceChildren();
  for (const ix of pending) {
    el.threadInteractionsBox.appendChild(
      makeNode("div", "interaction-prompt", ix.prompt || "Pending confirmation"),
    );
    const actBar = makeNode("div", "interaction-actions");
    const noteInput = makeNode("input", "inline-input");
    noteInput.placeholder = "Optional note / reason…";
    actBar.appendChild(noteInput);
    if (Array.isArray(ix.choices) && ix.choices.length > 0) {
      for (const choice of ix.choices) {
        const choiceBtn = makeNode("button", "dark-btn small", choice);
        choiceBtn.type = "button";
        choiceBtn.addEventListener("click", () =>
          void actions.resolveInteraction(issue.identifier, "approve", {
            interactionId: ix.id,
            answer: choice,
            note: noteInput.value.trim() || undefined,
          }),
        );
        actBar.appendChild(choiceBtn);
      }
    } else {
      const approveBtn = makeNode("button", "dark-btn small", "Approve");
      approveBtn.type = "button";
      approveBtn.addEventListener("click", () =>
        void actions.resolveInteraction(issue.identifier, "approve", {
          interactionId: ix.id,
          note: noteInput.value.trim() || undefined,
        }),
      );
      actBar.appendChild(approveBtn);
    }
    const rejectBtn = makeNode("button", "ghost-btn", "Reject");
    rejectBtn.type = "button";
    rejectBtn.addEventListener("click", () =>
      void actions.resolveInteraction(issue.identifier, "reject", {
        interactionId: ix.id,
        reason: noteInput.value.trim() || "Rejected in channels viewer",
      }),
    );
    actBar.appendChild(rejectBtn);
    el.threadInteractionsBox.appendChild(actBar);
  }

  el.threadContent.replaceChildren();
  el.threadContent.appendChild(makeNode("div", "date-divider", formatDateBucket(issue.createdAt)));
  appendThreadMessage(
    state,
    el,
    el.threadContent,
    {
      speaker: issue.speaker || "board",
      identifier: issue.identifier,
      status: issue.status,
      isPassivePost: issue.isPassivePost,
      createdAt: issue.createdAt,
      body: issue.formattedBody ?? issue.title ?? "",
      blocks: issue.blocks,
      kvLabels: issue.kvLabels,
    },
    actions.refreshMainFeed,
  );

  const comments = detail.comments || [];
  if (comments.length > 0) {
    const replyLabel = `${comments.length} ${comments.length === 1 ? "reply" : "replies"}`;
    el.threadContent.appendChild(makeNode("div", "date-divider", replyLabel));
    for (const c of comments) {
      appendThreadMessage(
        state,
        el,
        el.threadContent,
        {
          speaker: c.speaker || "board",
          createdAt: c.createdAt,
          body: c.formattedBody ?? c.body ?? "",
          blocks: c.blocks,
          kvLabels: c.kvLabels,
        },
        actions.refreshMainFeed,
      );
    }
  }
  el.threadScroll.scrollTop = el.threadScroll.scrollHeight;
}
