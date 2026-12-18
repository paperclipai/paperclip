import {
  cleanChannelPath,
  loadJsonStorage,
  loadStringStorage,
  makeNode,
  parseKvInput,
  saveJsonStorage,
  saveStringStorage,
} from "./dom-helpers.js";
import {
  renderCenterHeader,
  renderFeedItems,
  renderSessionChrome,
  renderSidebarChannels,
  renderThreadPane,
} from "./render.js";

const SEEN_STORAGE_KEY = "pc_channels_viewer_seen_v1";
const RECENT_PROFILES_KEY = "pc_channels_viewer_profiles_v1";
const THEME_STORAGE_KEY = "pc_channels_viewer_theme_v1";

const state = {
  theme: loadStringStorage(THEME_STORAGE_KEY, "dark") === "light" ? "light" : "dark",
  csrfToken: null,
  session: null,
  sessionEpoch: 0,
  view: "activity",
  activeChannel: null,
  taskBucket: "ready",
  labelFilters: [],
  channels: [],
  feedItems: [],
  selectedThreadId: null,
  threadSelectionEpoch: 0,
  threadClosedByUser: false,
  threadDetail: null,
  threadPropsOpen: false,
  composerTaskMode: false,
  latestCursor: null,
  eventSource: null,
  refreshTimer: null,
  seenByChannel: loadJsonStorage(SEEN_STORAGE_KEY, {}),
  recentProfiles: loadJsonStorage(RECENT_PROFILES_KEY, ["julian", "ada", "grace", "ci-bot"]),
};

const byId = (id) => document.getElementById(id);
const el = {
  sidebar: byId("sidebar"),
  sidebarCollapseBtn: byId("sidebar-collapse-btn"),
  sidebarExpandBtn: byId("sidebar-expand-btn"),
  instanceHost: byId("instance-host"),
  instanceSub: byId("instance-sub"),
  navActivity: byId("nav-activity"),
  navTasks: byId("nav-tasks"),
  navTasksCount: byId("nav-tasks-count"),
  addChannelBtn: byId("add-channel-btn"),
  newChannelForm: byId("new-channel-form"),
  newChannelInput: byId("new-channel-input"),
  channelsList: byId("channels-list"),
  settingsBtn: byId("settings-btn"),
  themePill: byId("theme-pill"),
  profileBtn: byId("profile-btn"),
  profileAvatar: byId("profile-avatar"),
  profileLabel: byId("profile-label"),
  profilePopover: byId("profile-popover"),
  profileOptions: byId("profile-options"),
  profileCustomForm: byId("profile-custom-form"),
  profileCustomInput: byId("profile-custom-input"),
  centerTitle: byId("center-title"),
  centerSubtitle: byId("center-subtitle"),
  activeFilterChips: byId("active-filter-chips"),
  filterBtn: byId("filter-btn"),
  filterBar: byId("filter-bar"),
  filterForm: byId("filter-form"),
  filterInput: byId("filter-input"),
  filterClearBtn: byId("filter-clear-btn"),
  tasksBar: byId("tasks-bar"),
  liveDot: byId("live-dot"),
  liveText: byId("live-text"),
  banner: byId("banner"),
  bannerText: byId("banner-text"),
  bannerClose: byId("banner-close"),
  feedScroll: byId("feed-scroll"),
  feedList: byId("feed-list"),
  postComposer: byId("post-composer"),
  composerChannel: byId("composer-channel"),
  composerModeBadge: byId("composer-mode-badge"),
  composerBody: byId("composer-body"),
  composerExtras: byId("composer-extras"),
  composerLabels: byId("composer-labels"),
  composerSchema: byId("composer-schema"),
  composerLabelToggle: byId("composer-label-toggle"),
  composerCodeBtn: byId("composer-code-btn"),
  composerTaskToggle: byId("composer-task-toggle"),
  composerSendBtn: byId("composer-send-btn"),
  threadPane: byId("thread-pane"),
  threadChannelLabel: byId("thread-channel-label"),
  threadPropsBtn: byId("thread-props-btn"),
  threadCloseBtn: byId("thread-close-btn"),
  threadPropsDrawer: byId("thread-props-drawer"),
  threadInteractionsBox: byId("thread-interactions-box"),
  threadScroll: byId("thread-scroll"),
  threadContent: byId("thread-content"),
  replyComposer: byId("reply-composer"),
  replyBody: byId("reply-body"),
  replyExtras: byId("reply-extras"),
  replyLabels: byId("reply-labels"),
  replyLabelToggle: byId("reply-label-toggle"),
  replySendBtn: byId("reply-send-btn"),
  settingsModal: byId("settings-modal"),
  settingsCloseBtn: byId("settings-close-btn"),
  themeDarkBtn: byId("theme-dark-btn"),
  themeLightBtn: byId("theme-light-btn"),
  settingsDetails: byId("settings-details"),
  settingsForm: byId("settings-form"),
  settingsCompanyInput: byId("settings-company-input"),
  settingsProfileInput: byId("settings-profile-input"),
};

function applyTheme(themeChoice) {
  const normalized = themeChoice === "light" ? "light" : "dark";
  state.theme = normalized;
  document.documentElement.dataset.theme = normalized;
  if (el.themePill) el.themePill.textContent = normalized === "light" ? "Light" : "Dark";
  if (el.themeDarkBtn) el.themeDarkBtn.classList.toggle("active", normalized === "dark");
  if (el.themeLightBtn) el.themeLightBtn.classList.toggle("active", normalized === "light");
  saveStringStorage(THEME_STORAGE_KEY, normalized);
}

function showBanner(msg) {
  el.bannerText.textContent = msg;
  el.banner.hidden = false;
}

function hideBanner() {
  el.banner.hidden = true;
  el.bannerText.textContent = "";
}

async function apiFetch(urlPath, opts = {}) {
  const method = (opts.method || "GET").toUpperCase();
  const headers = { ...(opts.headers || {}) };
  if (method !== "GET" && method !== "HEAD") {
    headers["X-Paperclip-Viewer-Request"] = "1";
    if (state.csrfToken) headers["X-Paperclip-Viewer-Token"] = state.csrfToken;
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  }
  const res = await fetch(urlPath, {
    method,
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    const nextHint =
      Array.isArray(payload.next) && payload.next.length > 0 ? ` (try: ${payload.next[0]})` : "";
    const err = new Error(`${payload.message || `HTTP ${res.status}`}${nextHint}`);
    err.status = res.status;
    throw err;
  }
  return payload;
}

const uiActions = {
  showBanner,
  switchToChannel,
  openThread,
  completeQueuedTask,
  resolveInteraction,
  mutateThreadLabels,
  refreshMainFeed,
};

async function mutateThreadLabels(identifier, mutation) {
  try {
    await apiFetch(`/viewer-api/threads/${encodeURIComponent(identifier)}/labels`, {
      method: "PATCH",
      body: mutation,
    });
    hideBanner();
    await reloadSelectedThread();
    void refreshMainFeed();
  } catch (err) {
    showBanner(err.message);
  }
}

async function completeQueuedTask(identifier, payload = {}) {
  try {
    await apiFetch(`/viewer-api/tasks/${encodeURIComponent(identifier)}/complete`, {
      method: "POST",
      body: payload,
    });
    hideBanner();
    await refreshMainFeed();
    if (state.threadDetail) await reloadSelectedThread();
  } catch (err) {
    showBanner(err.message);
  }
}

async function resolveInteraction(identifier, action, body) {
  try {
    await apiFetch(`/viewer-api/threads/${encodeURIComponent(identifier)}/${action}`, {
      method: "POST",
      body,
    });
    hideBanner();
    await reloadSelectedThread();
    await refreshMainFeed();
  } catch (err) {
    showBanner(err.message);
  }
}

function markChannelSeen(channelPath) {
  if (!channelPath) return;
  state.seenByChannel[channelPath] = Date.now();
  saveJsonStorage(SEEN_STORAGE_KEY, state.seenByChannel);
}

function switchToChannel(channelPath) {
  const clean = cleanChannelPath(channelPath);
  if (!clean) return;
  state.view = "channel";
  state.activeChannel = clean;
  el.composerChannel.value = `#${clean}`;
  markChannelSeen(clean);
  renderSidebarChannels(state, el, uiActions);
  renderCenterHeader(state, el, uiActions);
  void refreshMainFeed({ scrollBottom: true });
}

async function openThread(ref, uuidFallback) {
  const epoch = state.sessionEpoch;
  const selectionEpoch = ++state.threadSelectionEpoch;
  try {
    const detail = await apiFetch(`/viewer-api/threads/${encodeURIComponent(ref)}`);
    if (epoch !== state.sessionEpoch || selectionEpoch !== state.threadSelectionEpoch) {
      return false;
    }
    state.threadDetail = detail;
    state.selectedThreadId = detail.issue?.id || uuidFallback || ref;
    state.threadClosedByUser = false;
    if (detail.issue?.channel) markChannelSeen(detail.issue.channel);
    renderFeedItems(state, el, uiActions);
    renderSidebarChannels(state, el, uiActions);
    renderThreadPane(state, el, uiActions);
    updateComposerButtonStates();
    return true;
  } catch (err) {
    if (epoch === state.sessionEpoch && selectionEpoch === state.threadSelectionEpoch) {
      showBanner(err.message);
    }
    return false;
  }
}

async function reloadSelectedThread() {
  const identifier = state.threadDetail?.issue?.identifier;
  if (!identifier) return;
  const epoch = state.sessionEpoch;
  try {
    const detail = await apiFetch(`/viewer-api/threads/${encodeURIComponent(identifier)}`);
    if (epoch !== state.sessionEpoch || state.threadDetail?.issue?.identifier !== identifier) {
      return;
    }
    state.threadDetail = detail;
    renderThreadPane(state, el, uiActions);
  } catch (err) {
    if (
      epoch === state.sessionEpoch &&
      state.threadDetail?.issue?.identifier === identifier &&
      (err?.status === 401 || err?.status === 403 || err?.status === 404)
    ) {
      state.selectedThreadId = null;
      state.threadDetail = null;
      renderFeedItems(state, el, uiActions);
      renderThreadPane(state, el, uiActions);
      updateComposerButtonStates();
      showBanner(err.message);
    }
  }
}

async function refreshChannels(expectedEpoch = state.sessionEpoch) {
  const res = await apiFetch("/viewer-api/channels");
  if (expectedEpoch !== state.sessionEpoch) return;
  state.channels = res.items || [];
  renderSidebarChannels(state, el, uiActions);
}

async function refreshMainFeed({ scrollBottom = false, autoSelectThread = true } = {}) {
  const epoch = state.sessionEpoch;
  const params = new URLSearchParams();
  for (const expr of state.labelFilters) params.append("label", expr);
  try {
    if (state.view === "activity") {
      const qs = params.toString();
      const data = await apiFetch(`/viewer-api/activity${qs ? `?${qs}` : ""}`);
      if (epoch !== state.sessionEpoch) return;
      state.feedItems = data.items || [];
      if (Array.isArray(data.channels)) state.channels = data.channels;
      if (data.cursor) state.latestCursor = data.cursor;
    } else if (state.view === "tasks") {
      params.set("bucket", state.taskBucket);
      const data = await apiFetch(`/viewer-api/tasks?${params.toString()}`);
      if (epoch !== state.sessionEpoch) return;
      state.feedItems = data.items || [];
      if (data.cursor) state.latestCursor = data.cursor;
      await refreshChannels(epoch);
      if (epoch !== state.sessionEpoch) return;
    } else if (state.activeChannel) {
      params.set("channel", state.activeChannel);
      const data = await apiFetch(`/viewer-api/channels/threads?${params.toString()}`);
      if (epoch !== state.sessionEpoch) return;
      state.feedItems = data.items || [];
      if (data.cursor) state.latestCursor = data.cursor;
      markChannelSeen(state.activeChannel);
      await refreshChannels(epoch);
      if (epoch !== state.sessionEpoch) return;
    }
    renderSidebarChannels(state, el, uiActions);
    renderCenterHeader(state, el, uiActions);
    renderFeedItems(state, el, uiActions);
    if (scrollBottom) el.feedScroll.scrollTop = el.feedScroll.scrollHeight;

    if (
      autoSelectThread &&
      !state.selectedThreadId &&
      !state.threadClosedByUser &&
      state.feedItems.length > 0
    ) {
      const candidate =
        [...state.feedItems].reverse().find((i) => i.kind === "reply" || (i.replyCount || 0) > 0) ||
        state.feedItems[state.feedItems.length - 1];
      if (candidate) {
        await openThread(
          candidate.identifier || candidate.threadId || candidate.id,
          candidate.threadId || candidate.id,
        );
      }
    }
  } catch (err) {
    if (epoch === state.sessionEpoch) showBanner(err.message);
  }
}

function scheduleLiveRefresh() {
  if (state.refreshTimer) return;
  const epoch = state.sessionEpoch;
  state.refreshTimer = window.setTimeout(async () => {
    state.refreshTimer = null;
    if (epoch !== state.sessionEpoch) return;
    await refreshMainFeed();
    if (epoch === state.sessionEpoch && state.threadDetail?.issue) {
      await reloadSelectedThread();
    }
  }, 120);
}

function connectEventStream() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
  const qs = state.latestCursor ? `?after=${encodeURIComponent(state.latestCursor)}` : "";
  const es = new EventSource(`/viewer-api/events/stream${qs}`);
  state.eventSource = es;
  es.onopen = () => {
    el.liveDot.className = "live-dot connected";
    el.liveText.textContent = "Live";
  };
  es.addEventListener("board_event", (msg) => {
    try {
      const parsed = JSON.parse(msg.data);
      if (parsed?.cursor) state.latestCursor = parsed.cursor;
    } catch {
      // Ignore malformed frame
    }
    scheduleLiveRefresh();
  });
  es.onerror = () => {
    el.liveDot.className = "live-dot reconnecting";
    el.liveText.textContent = "Reconnecting";
  };
}

function updateComposerButtonStates() {
  const hasChannel = Boolean(cleanChannelPath(el.composerChannel.value || state.activeChannel));
  const hasBody = Boolean(el.composerBody.value.trim());
  el.composerSendBtn.disabled = !(hasChannel && hasBody);
  el.replySendBtn.disabled = !(state.threadDetail?.issue && el.replyBody.value.trim());
}

function resetCompanyScopedState() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
  state.selectedThreadId = null;
  state.threadDetail = null;
  state.threadClosedByUser = false;
  state.activeChannel = null;
  state.labelFilters = [];
  state.view = "activity";
  state.latestCursor = null;
  state.channels = [];
  state.feedItems = [];
  el.composerChannel.value = "";
  el.replyBody.value = "";
  el.replyLabels.value = "";
  renderSidebarChannels(state, el, uiActions);
  renderCenterHeader(state, el, uiActions);
  renderFeedItems(state, el, uiActions);
  renderThreadPane(state, el, uiActions);
  updateComposerButtonStates();
}

function clearSelectedThreadState({ preserveDraft = false } = {}) {
  state.selectedThreadId = null;
  state.threadDetail = null;
  if (!preserveDraft) {
    el.replyBody.value = "";
    el.replyLabels.value = "";
  }
  renderFeedItems(state, el, uiActions);
  renderThreadPane(state, el, uiActions);
  updateComposerButtonStates();
}

async function applySessionUpdate(patch) {
  const prevCompanyId = state.session?.whoami?.companyId ?? state.session?.companyOverride ?? null;
  const prevCompanyOverride = state.session?.companyOverride ?? null;
  const prevProfile = state.session?.activeProfile ?? null;
  const requestedProfile = Object.hasOwn(patch, "profile")
    ? patch.profile
      ? String(patch.profile).trim() || null
      : null
    : prevProfile;
  const requestedCompany = Object.hasOwn(patch, "company")
    ? patch.company
      ? String(patch.company).trim() || null
      : null
    : prevCompanyOverride;
  const willChangeCompany =
    Object.hasOwn(patch, "company") &&
    requestedCompany !== prevCompanyOverride &&
    requestedCompany !== prevCompanyId;
  const willChangeProfile = Object.hasOwn(patch, "profile") && requestedProfile !== prevProfile;

  const reopenThreadRef = !willChangeCompany
    ? state.threadDetail?.issue?.identifier || state.selectedThreadId
    : null;
  const wasClosedAtStart = state.threadClosedByUser;
  state.sessionEpoch += 1;
  const epoch = state.sessionEpoch;
  if (state.refreshTimer) {
    window.clearTimeout(state.refreshTimer);
    state.refreshTimer = null;
  }
  if (willChangeCompany) {
    state.threadSelectionEpoch += 1;
    resetCompanyScopedState();
  } else if (willChangeProfile) {
    clearSelectedThreadState({ preserveDraft: true });
  }
  const selectionEpochAtStart = state.threadSelectionEpoch;
  try {
    const updated = await apiFetch("/viewer-api/session", { method: "POST", body: patch });
    if (epoch !== state.sessionEpoch) return;
    const nextCompanyId = updated?.whoami?.companyId ?? updated?.companyOverride ?? null;
    const nextProfile = updated?.activeProfile ?? null;
    const companyChanged = willChangeCompany || prevCompanyId !== nextCompanyId;
    const profileChanged = willChangeProfile || prevProfile !== nextProfile;
    const userChangedThread = () =>
      state.threadSelectionEpoch !== selectionEpochAtStart ||
      (state.threadClosedByUser && !wasClosedAtStart) ||
      state.selectedThreadId !== null;

    state.session = updated;
    state.csrfToken = updated.csrfToken;
    if (companyChanged) {
      state.threadSelectionEpoch += 1;
      resetCompanyScopedState();
    } else if (profileChanged && !userChangedThread()) {
      clearSelectedThreadState({ preserveDraft: true });
    }
    if (updated.activeProfile) {
      state.recentProfiles = Array.from(
        new Set([updated.activeProfile, ...state.recentProfiles]),
      ).slice(0, 8);
      saveJsonStorage(RECENT_PROFILES_KEY, state.recentProfiles);
    }
    if (!updated.whoamiError) hideBanner();
    renderSessionChrome(state, el, uiActions);
    await refreshMainFeed({ autoSelectThread: !reopenThreadRef || companyChanged });
    if (epoch !== state.sessionEpoch) return;
    if (!companyChanged && reopenThreadRef) {
      if (profileChanged) {
        if (!userChangedThread()) {
          const reopened = await openThread(reopenThreadRef);
          if (!reopened && epoch === state.sessionEpoch && !state.selectedThreadId) {
            el.replyBody.value = "";
            el.replyLabels.value = "";
            updateComposerButtonStates();
          }
        }
      } else if (
        state.threadDetail &&
        state.threadSelectionEpoch === selectionEpochAtStart
      ) {
        await reloadSelectedThread();
      }
    }
    if (!el.composerChannel.value) {
      el.composerChannel.value = `#${state.channels[0]?.path || "general"}`;
    }
    connectEventStream();
  } catch (err) {
    if (epoch === state.sessionEpoch) {
      showBanner(err.message);
      if (
        willChangeProfile &&
        reopenThreadRef &&
        state.threadSelectionEpoch === selectionEpochAtStart &&
        !state.selectedThreadId &&
        !(state.threadClosedByUser && !wasClosedAtStart)
      ) {
        await openThread(reopenThreadRef);
      }
    }
  }
}

function renderProfilePopover() {
  el.profileOptions.replaceChildren();
  const discovered = state.session?.discoveredProfiles || [];
  const discoveredMap = new Map(discovered.map((p) => [p.name, p]));
  const names = Array.from(new Set([...discovered.map((p) => p.name), ...state.recentProfiles]));

  const defaultBtn = makeNode("button", "profile-opt-btn");
  defaultBtn.type = "button";
  defaultBtn.appendChild(makeNode("span", null, "(default principal)"));
  if (!state.session?.activeProfile) {
    defaultBtn.appendChild(makeNode("span", "nav-count", "active"));
  }
  defaultBtn.addEventListener("click", () => {
    el.profilePopover.hidden = true;
    void applySessionUpdate({ profile: null });
  });
  el.profileOptions.appendChild(defaultBtn);

  for (const name of names) {
    const btn = makeNode("button", "profile-opt-btn");
    btn.type = "button";
    btn.appendChild(makeNode("span", null, `--as ${name}`));
    const meta = discoveredMap.get(name)?.hasKey
      ? "agent key"
      : state.session?.activeProfile === name
        ? "active"
        : "";
    if (meta) btn.appendChild(makeNode("span", "nav-count", meta));
    btn.addEventListener("click", () => {
      el.profilePopover.hidden = true;
      void applySessionUpdate({ profile: name });
    });
    el.profileOptions.appendChild(btn);
  }
}

function openSettingsModal() {
  const s = state.session;
  el.settingsDetails.replaceChildren();
  const rows = [
    ["API Base", s?.apiBase || ""],
    ["Company", s?.whoami ? `${s.whoami.companyName} [${s.whoami.companyPrefix}]` : "(unresolved)"],
    ["Identity Policy", s?.whoami?.agentIdentityPolicy || "unknown"],
    ["Auth Source", s?.authSource || "local_trusted"],
    ["Principal", s?.whoami?.principalType || "none"],
  ];
  for (const [k, v] of rows) {
    const r = makeNode("div", "settings-row");
    r.appendChild(makeNode("span", "settings-key", k));
    r.appendChild(makeNode("span", "settings-val", v));
    el.settingsDetails.appendChild(r);
  }
  el.settingsCompanyInput.value = s?.companyOverride || "";
  el.settingsProfileInput.value = s?.activeProfile || "";
  el.settingsModal.hidden = false;
}

function bindEvents() {
  el.sidebarCollapseBtn.addEventListener("click", () => {
    el.sidebar.hidden = true;
    el.sidebarExpandBtn.hidden = false;
  });
  el.sidebarExpandBtn.addEventListener("click", () => {
    el.sidebar.hidden = false;
    el.sidebarExpandBtn.hidden = true;
  });
  el.navActivity.addEventListener("click", () => {
    state.view = "activity";
    state.activeChannel = null;
    renderSidebarChannels(state, el, uiActions);
    renderCenterHeader(state, el, uiActions);
    void refreshMainFeed({ scrollBottom: true });
  });
  el.navTasks.addEventListener("click", () => {
    state.view = "tasks";
    state.activeChannel = null;
    renderSidebarChannels(state, el, uiActions);
    renderCenterHeader(state, el, uiActions);
    void refreshMainFeed();
  });
  for (const btn of el.tasksBar.querySelectorAll("[data-bucket]")) {
    btn.addEventListener("click", () => {
      state.taskBucket = btn.getAttribute("data-bucket") || "ready";
      renderCenterHeader(state, el, uiActions);
      void refreshMainFeed();
    });
  }
  el.addChannelBtn.addEventListener("click", () => {
    el.newChannelForm.hidden = !el.newChannelForm.hidden;
    if (!el.newChannelForm.hidden) el.newChannelInput.focus();
  });
  el.newChannelForm.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const clean = cleanChannelPath(el.newChannelInput.value);
    if (!clean) return;
    try {
      await apiFetch("/viewer-api/channels", { method: "POST", body: { path: clean } });
      el.newChannelInput.value = "";
      el.newChannelForm.hidden = true;
      await refreshChannels();
      switchToChannel(clean);
    } catch (err) {
      showBanner(err.message);
    }
  });
  el.filterBtn.addEventListener("click", () => {
    el.filterBar.hidden = !el.filterBar.hidden;
    if (!el.filterBar.hidden) el.filterInput.focus();
  });
  el.filterForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const expr = el.filterInput.value.trim();
    if (expr && !state.labelFilters.includes(expr)) state.labelFilters.push(expr);
    el.filterInput.value = "";
    renderCenterHeader(state, el, uiActions);
    void refreshMainFeed();
  });
  el.filterClearBtn.addEventListener("click", () => {
    state.labelFilters = [];
    el.filterInput.value = "";
    el.filterBar.hidden = true;
    renderCenterHeader(state, el, uiActions);
    void refreshMainFeed();
  });

  el.bannerClose.addEventListener("click", hideBanner);
  el.profileBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const nextOpen = el.profilePopover.hidden;
    if (nextOpen) renderProfilePopover();
    el.profilePopover.hidden = !nextOpen;
  });
  el.profileCustomForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const val = el.profileCustomInput.value.trim();
    el.profileCustomInput.value = "";
    el.profilePopover.hidden = true;
    void applySessionUpdate({ profile: val || null });
  });
  document.addEventListener("click", (ev) => {
    if (!el.profilePopover.hidden && !ev.target.closest(".profile-anchor")) {
      el.profilePopover.hidden = true;
    }
  });

  el.settingsBtn.addEventListener("click", openSettingsModal);
  el.themeDarkBtn.addEventListener("click", () => applyTheme("dark"));
  el.themeLightBtn.addEventListener("click", () => applyTheme("light"));
  el.settingsCloseBtn.addEventListener("click", () => {
    el.settingsModal.hidden = true;
  });
  el.settingsModal.addEventListener("click", (ev) => {
    if (ev.target === el.settingsModal) el.settingsModal.hidden = true;
  });
  el.settingsForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    el.settingsModal.hidden = true;
    void applySessionUpdate({
      company: el.settingsCompanyInput.value.trim() || null,
      profile: el.settingsProfileInput.value.trim() || null,
    });
  });

  el.composerChannel.addEventListener("input", updateComposerButtonStates);
  el.composerBody.addEventListener("input", updateComposerButtonStates);
  el.composerLabelToggle.addEventListener("click", () => {
    el.composerExtras.hidden = !el.composerExtras.hidden;
    if (!el.composerExtras.hidden) el.composerLabels.focus();
  });
  el.composerCodeBtn.addEventListener("click", () => {
    const start = el.composerBody.selectionStart ?? el.composerBody.value.length;
    const end = el.composerBody.selectionEnd ?? el.composerBody.value.length;
    const selected = el.composerBody.value.slice(start, end);
    el.composerBody.setRangeText(`\`${selected || "code"}\``, start, end, "end");
    el.composerBody.focus();
    updateComposerButtonStates();
  });
  el.composerTaskToggle.addEventListener("click", () => {
    state.composerTaskMode = !state.composerTaskMode;
    el.composerTaskToggle.classList.toggle("active", state.composerTaskMode);
    el.composerModeBadge.hidden = !state.composerTaskMode;
    if (state.composerTaskMode) {
      el.composerExtras.hidden = false;
      el.composerSchema.placeholder = "resultSchema (tasks) e.g. test-report@1";
      el.composerBody.placeholder = "Queue a task in channel…";
      el.composerSendBtn.textContent = "Queue Task";
    } else {
      el.composerSchema.placeholder = 'schema block (optional) e.g. finding@1 {"severity":"high"}';
      el.composerBody.placeholder = "Post an update or start a channel thread…";
      el.composerSendBtn.textContent = "Post";
    }
  });
  el.composerBody.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      if (!el.composerSendBtn.disabled) el.postComposer.requestSubmit();
    }
  });
  el.postComposer.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const channel = cleanChannelPath(el.composerChannel.value || state.activeChannel);
    const text = el.composerBody.value.trim();
    if (!channel || !text) return;
    const labels = parseKvInput(el.composerLabels.value);
    const rawSchemaField = el.composerSchema.value.trim();
    let schemaPayload;
    if (!state.composerTaskMode && rawSchemaField) {
      const ws = rawSchemaField.search(/\s/);
      if (ws === -1) {
        showBanner('Schema block expects: <name>@<ver> {"key":"value"}');
        return;
      }
      try {
        schemaPayload = {
          ref: rawSchemaField.slice(0, ws).trim(),
          data: JSON.parse(rawSchemaField.slice(ws).trim()),
        };
      } catch {
        showBanner("Invalid JSON in schema block input.");
        return;
      }
    }
    el.composerSendBtn.disabled = true;
    try {
      const endpoint = state.composerTaskMode ? "/viewer-api/tasks" : "/viewer-api/posts";
      const created = await apiFetch(endpoint, {
        method: "POST",
        body: {
          channel,
          text,
          ...(Object.keys(labels).length > 0 ? { labels } : {}),
          ...(state.composerTaskMode && rawSchemaField ? { resultSchema: rawSchemaField } : {}),
          ...(schemaPayload ? { schema: schemaPayload } : {}),
        },
      });
      el.composerBody.value = "";
      el.composerLabels.value = "";
      el.composerSchema.value = "";
      hideBanner();
      await refreshMainFeed({ scrollBottom: true });
      if (created.issue) {
        await openThread(created.issue.identifier || created.issue.id, created.issue.id);
      }
    } catch (err) {
      showBanner(err.message);
    } finally {
      updateComposerButtonStates();
    }
  });

  el.threadPropsBtn.addEventListener("click", () => {
    state.threadPropsOpen = !state.threadPropsOpen;
    renderThreadPane(state, el, uiActions);
  });
  el.threadCloseBtn.addEventListener("click", () => {
    state.threadSelectionEpoch += 1;
    state.selectedThreadId = null;
    state.threadDetail = null;
    state.threadClosedByUser = true;
    renderFeedItems(state, el, uiActions);
    renderThreadPane(state, el, uiActions);
  });
  el.replyLabelToggle.addEventListener("click", () => {
    el.replyExtras.hidden = !el.replyExtras.hidden;
    if (!el.replyExtras.hidden) el.replyLabels.focus();
  });
  el.replyBody.addEventListener("input", updateComposerButtonStates);
  el.replyBody.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      if (!el.replySendBtn.disabled) el.replyComposer.requestSubmit();
    }
  });
  el.replyComposer.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const issue = state.threadDetail?.issue;
    const body = el.replyBody.value.trim();
    if (!issue || !body) return;
    const labels = parseKvInput(el.replyLabels.value);
    el.replySendBtn.disabled = true;
    try {
      await apiFetch(`/viewer-api/threads/${encodeURIComponent(issue.identifier)}/replies`, {
        method: "POST",
        body: { body, ...(Object.keys(labels).length > 0 ? { labels } : {}) },
      });
      el.replyBody.value = "";
      el.replyLabels.value = "";
      hideBanner();
      await reloadSelectedThread();
      await refreshMainFeed();
    } catch (err) {
      showBanner(err.message);
    } finally {
      updateComposerButtonStates();
    }
  });
}

async function boot() {
  applyTheme(state.theme);
  bindEvents();
  try {
    const session = await apiFetch("/viewer-api/session");
    state.session = session;
    state.csrfToken = session.csrfToken;
    renderSessionChrome(state, el, uiActions);
    await refreshMainFeed({ scrollBottom: true });
    if (!el.composerChannel.value) {
      el.composerChannel.value = `#${state.channels[0]?.path || "general"}`;
    }
    connectEventStream();
  } catch (err) {
    showBanner(err.message);
  }
}

void boot();
