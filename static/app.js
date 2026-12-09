/* Collaborative Checklists — frontend.
 *
 * Vanilla ES2020, no framework and no build step. Everything user-supplied is
 * written with textContent; the page never assigns a string to innerHTML,
 * which is what lets the Content-Security-Policy stay strict.
 *
 * State lives in one object and render() redraws from it. That is more than
 * fast enough for a household list, and it means there is exactly one place
 * that decides what the screen looks like.
 */

"use strict";

const THEME_KEY = "checklist-theme";

const state = {
  user: null,
  csrf: "",
  providers: [],
  providersLoaded: false,
  accounts: [],
  offline: !navigator.onLine,
  lists: [],
  activeId: null,
  tasks: [],
  version: 0,
  activity: [],
  presence: [],
  members: [],
  inviteLinks: [],
  blocks: [],
  newInviteUrl: "",
  activityOpen: false,
  editing: false,
  selecting: false,
  selected: new Set(),
  categoryTargets: [],
  filter: "",
  dragId: null,
  // Preserved across re-renders so toggling a task cannot eat a half-typed
  // item in the add field.
  draft: "",
  clientId: "",
  inflight: 0,
  queue: [],
  flushing: false,
  deleted: [],
  undoTimer: null,
  pollTimer: null,
  pollCount: 0,
  lastInteraction: Date.now(),
};

const dom = {
  main: document.getElementById("main"),
  authSlot: document.getElementById("auth-slot"),
  themeToggle: document.getElementById("theme-toggle"),
  brand: document.getElementById("brand"),
  installButton: document.getElementById("install-button"),
  installHint: document.getElementById("install-hint"),
  installHintClose: document.getElementById("install-hint-close"),
  bottomNav: document.getElementById("bottom-nav"),
  offlineBanner: document.getElementById("offline-banner"),
  toasts: document.getElementById("toasts"),
  newListDialog: document.getElementById("dlg-new-list"),
  newListForm: document.getElementById("form-new-list"),
  confirmDialog: document.getElementById("dlg-confirm"),
  shareDialog: document.getElementById("dlg-share"),
  accountDialog: document.getElementById("dlg-account"),
  settingsDialog: document.getElementById("dlg-settings"),
  inviteForm: document.getElementById("form-invite"),
  settingsForm: document.getElementById("form-settings"),
  categoryDialog: document.getElementById("dlg-category"),
  categoryForm: document.getElementById("form-category"),
  categoryOptions: document.getElementById("category-options"),
  importFile: document.getElementById("import-file"),
};

const templates = {
  signedIn: document.getElementById("tpl-signed-in"),
  bottomNav: document.getElementById("tpl-bottom-nav"),
  welcome: document.getElementById("tpl-welcome"),
  overview: document.getElementById("tpl-overview"),
  listCard: document.getElementById("tpl-list-card"),
  workspace: document.getElementById("tpl-workspace"),
  task: document.getElementById("tpl-task"),
};

// --------------------------------------------------------------------- theme

function prefersDark() {
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

function currentTheme() {
  const explicit = document.documentElement.dataset.theme;
  if (explicit === "light" || explicit === "dark") return explicit;
  return prefersDark() ? "dark" : "light";
}

function applyStoredTheme() {
  let stored = null;
  try {
    stored = localStorage.getItem(THEME_KEY);
  } catch (error) {
    // Private mode or a blocked storage partition: the system preference is
    // still a perfectly good answer.
  }
  if (stored === "light" || stored === "dark") {
    document.documentElement.dataset.theme = stored;
  }
}

function toggleTheme() {
  const next = currentTheme() === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch (error) {
    /* not fatal */
  }
}

// ----------------------------------------------------------------------- api

function makeClientId() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function loadClientId() {
  try {
    let id = sessionStorage.getItem("checklist-client-id");
    if (!id) {
      id = makeClientId();
      sessionStorage.setItem("checklist-client-id", id);
    }
    return id;
  } catch (error) {
    // Storage blocked: presence still works, it just cannot be stable across
    // reloads within this tab.
    return makeClientId();
  }
}

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

// A dropped connection surfaces as a thrown fetch; a dead origin behind a
// proxy surfaces as a well-formed 5xx. Both mean "keep this change and retry".
function isOffline(error) {
  return !error || error.status === 0 || error.status >= 500;
}

function setOffline(value) {
  state.offline = value;
  updateOfflineBanner();
}

function updateOfflineBanner() {
  // Queued changes belong to a signed-in account. Showing them on the welcome
  // screen would promise to send work that has no session to send it with.
  const pending = state.user ? state.queue.length : 0;
  if (state.offline) {
    dom.offlineBanner.hidden = false;
    dom.offlineBanner.textContent = pending
      ? `Offline — ${pending} change${pending === 1 ? "" : "s"} will be sent when you reconnect.`
      : "Offline — checklists cannot be loaded or changed until the connection is back.";
  } else if (pending) {
    dom.offlineBanner.hidden = false;
    dom.offlineBanner.textContent = `Sending ${pending} change${pending === 1 ? "" : "s"}…`;
  } else {
    dom.offlineBanner.hidden = true;
  }
}

async function apiFetch(path, options = {}) {
  const { method = "GET", body, headers: extraHeaders } = options;
  const headers = { Accept: "application/json", ...(extraHeaders || {}) };
  if (state.clientId) headers["X-Client-Id"] = state.clientId;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (method !== "GET" && state.csrf) headers["X-CSRF-Token"] = state.csrf;

  const mutating = method !== "GET";
  if (mutating) state.inflight += 1;
  try {
    const response = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
    });
    // A 5xx behind a proxy usually means the origin is down, which is more
    // useful to the user as "offline" than as a raw error.
    setOffline(response.status >= 500);
    return response;
  } catch (error) {
    setOffline(true);
    return null;
  } finally {
    if (mutating) state.inflight -= 1;
  }
}

async function apiJson(path, options = {}) {
  const response = await apiFetch(path, options);
  if (!response) {
    throw new ApiError("You are offline. Reconnect and try again.", 0);
  }
  if (response.status === 304) return null;

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch (error) {
      /* a non-JSON error page */
    }
  }

  if (!response.ok) {
    if (response.status === 401) {
      stopPolling();
      state.user = null;
      state.lists = [];
      render();
    }
    throw new ApiError(
      (data && data.detail) || `Request failed (${response.status})`,
      response.status
    );
  }
  return data;
}

// --------------------------------------------------------------- offline queue

const QUEUE_KEY = "checklist-queue";

function loadQueue() {
  try {
    const parsed = JSON.parse(localStorage.getItem(QUEUE_KEY) || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    return [];
  }
}

function saveQueue() {
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(state.queue));
  } catch (error) {
    // Storage blocked: the queue still works for this page's lifetime.
  }
}

function enqueue(method, path, body, options = {}) {
  state.queue.push({
    id: makeClientId(),
    userId: state.user ? state.user.id : null,
    listId: state.activeId,
    method,
    path,
    body: body === undefined ? null : body,
    tempId: options.tempId || null,
  });
  saveQueue();
  updateOfflineBanner();
  window.setTimeout(flushQueue, 1500);
}

function remapTempId(tempId, realId) {
  for (const op of state.queue) {
    op.path = op.path.replace(`/api/tasks/${tempId}`, `/api/tasks/${realId}`);
    if (op.body && Array.isArray(op.body.task_ids)) {
      op.body.task_ids = op.body.task_ids.map((id) =>
        id === tempId ? realId : id
      );
    }
  }
  const task = state.tasks.find((entry) => entry.id === tempId);
  if (task) task.id = realId;
  saveQueue();
}

async function flushQueue() {
  if (state.flushing || state.queue.length === 0 || !state.user) return;

  state.flushing = true;
  updateOfflineBanner();

  let touchedList = null;
  let sent = 0;
  let conflicted = false;

  while (state.queue.length > 0) {
    const op = state.queue[0];
    // A different account's queue is left alone rather than sent under this
    // session.
    if (op.userId !== state.user.id) break;

    const response = await apiFetch(op.path, {
      method: op.method,
      body: op.body === null ? undefined : op.body,
      headers: { "Idempotency-Key": op.id },
    });

    if (!response) break; // still offline
    if (response.status === 401) break;
    if (response.status >= 500) break;

    if (response.status === 409) {
      // The list moved on. Applying a stale order would undo someone's work.
      state.queue.shift();
      saveQueue();
      conflicted = true;
      touchedList = op.listId || touchedList;
      continue;
    }

    if (response.status >= 400 && response.status !== 404) {
      // Validation or permission failure: retrying cannot succeed.
      state.queue.shift();
      saveQueue();
      toast("A saved change could not be applied.");
      continue;
    }

    if (op.tempId && response.status < 300) {
      try {
        const data = await response.json();
        if (data && data.task) remapTempId(op.tempId, data.task.id);
      } catch (error) {
        // The full state fetch below reconciles anyway.
      }
    }

    state.queue.shift();
    saveQueue();
    sent += 1;
    touchedList = op.listId || touchedList;
  }

  state.flushing = false;
  updateOfflineBanner();

  if (
    state.queue.length === 0 &&
    (sent > 0 || conflicted) &&
    touchedList !== null
  ) {
    try {
      await refreshLists();
      if (state.activeId !== null) await loadState();
      render();
      toast(
        conflicted
          ? "A saved change conflicted with a newer version — refreshed."
          : "All saved changes are in."
      );
    } catch (error) {
      // The banner still reflects anything left in the queue.
    }
  }
}

// -------------------------------------------------------------------- render

function clone(template) {
  return template.content.cloneNode(true);
}

function fill(root, field, value) {
  const node = root.querySelector(`[data-field="${field}"]`);
  if (!node) return;
  // textContent does not populate an <input>; its value is what gets submitted.
  if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) {
    node.value = value;
  } else {
    node.textContent = value;
  }
}

function currentList() {
  return state.lists.find((list) => list.id === state.activeId) || null;
}

function render() {
  renderAuth();
  if (!state.user) {
    renderWelcome();
    return;
  }
  if (state.activeId !== null) {
    renderWorkspace();
    return;
  }
  renderOverview();
}

function renderAuth() {
  dom.authSlot.replaceChildren();
  dom.bottomNav.replaceChildren();
  if (state.user) {
    const fragment = clone(templates.signedIn);
    fill(fragment, "name", state.user.name || state.user.email);
    const account = fragment.querySelector('[data-action="account"]');
    if (account) account.addEventListener("click", openAccountDialog);
    dom.authSlot.append(fragment);

    // The bottom bar mirrors the header name button for thumb reach on
    // phones; CSS only shows it at small widths.
    const nav = clone(templates.bottomNav);
    fill(nav, "name", state.user.name || state.user.email);
    nav
      .querySelector('[data-action="home"]')
      ?.addEventListener("click", () => showOverview());
    nav
      .querySelector('[data-action="account"]')
      ?.addEventListener("click", openAccountDialog);
    dom.bottomNav.append(nav);
    dom.bottomNav.hidden = false;
  } else {
    dom.bottomNav.hidden = true;
    const providers = orderedProviders();
    const link = document.createElement("a");
    link.className = "button button-primary";
    link.href = providers.length
      ? `/auth/${providers[0]}/login`
      : "/auth/login";
    link.textContent = "Sign in";
    dom.authSlot.append(link);
  }
}

const PROVIDER_ORDER = ["google", "github", "facebook", "azure"];

function orderedProviders() {
  const known = PROVIDER_ORDER.filter((name) => state.providers.includes(name));
  const other = state.providers.filter((name) => !PROVIDER_ORDER.includes(name));
  return [...known, ...other];
}

const PROVIDER_LABELS = {
  google: "Google",
  github: "GitHub",
  facebook: "Facebook",
  azure: "Microsoft",
};

function providerButtons() {
  const providers = orderedProviders();
  if (!providers.length) {
    const note = document.createElement("p");
    note.className = "muted";
    // Until the providers request settles, an empty list means "still
    // loading", not "nothing configured" — avoid flashing the latter.
    note.textContent = state.providersLoaded
      ? "Sign-in is not configured yet."
      : "Loading sign-in options…";
    return [note];
  }
  return providers.map((name) => {
    const link = document.createElement("a");
    link.className = "button button-primary";
    link.href = `/auth/${name}/login`;
    link.textContent = `Sign in with ${PROVIDER_LABELS[name] || name}`;
    return link;
  });
}

function renderWelcome() {
  const fragment = clone(templates.welcome);
  const slot = fragment.querySelector('[data-slot="providers"]');
  if (slot) slot.replaceChildren(...providerButtons());
  dom.main.replaceChildren(fragment);
}

function openAccountDialog() {
  renderAccount();
  dom.accountDialog.showModal();
}

function renderAccount() {
  const dialog = dom.accountDialog;
  fill(dialog, "email", state.user.email || state.user.name || "");
  for (const input of dialog.querySelectorAll('[data-field="csrf"]')) {
    input.value = state.csrf;
  }
  const slot = dialog.querySelector('[data-slot="accounts"]');
  if (slot) slot.replaceChildren(...accountRows());
}

function accountRows() {
  const linked = new Map(state.accounts.map((account) => [account.provider, account]));
  const names = [
    ...new Set([
      ...orderedProviders(),
      ...state.accounts.map((account) => account.provider),
    ]),
  ];
  if (!names.length) {
    const empty = document.createElement("li");
    empty.className = "muted";
    empty.textContent = "No sign-in methods are configured.";
    return [empty];
  }

  return names.map((name) => {
    const item = document.createElement("li");
    item.className = "account-row";

    const info = document.createElement("div");
    info.className = "account-info";
    const title = document.createElement("span");
    title.className = "account-provider";
    title.textContent = PROVIDER_LABELS[name] || name;
    info.append(title);

    const account = linked.get(name);
    if (account) {
      const detail = document.createElement("span");
      detail.className = "muted";
      detail.textContent = account.email || "Connected";
      info.append(detail);
    }
    item.append(info);

    if (account) {
      if (state.accounts.length <= 1) {
        const note = document.createElement("span");
        note.className = "muted";
        note.textContent = "Last sign-in method";
        item.append(note);
      } else {
        item.append(unlinkForm(name));
      }
    } else {
      const link = document.createElement("a");
      link.className = "button button-ghost";
      link.href = `/auth/${name}/login?link=1`;
      link.textContent = "Connect";
      item.append(link);
    }
    return item;
  });
}

function unlinkForm(provider) {
  const form = document.createElement("form");
  form.method = "post";
  form.action = `/auth/unlink/${provider}`;
  form.className = "logout-form";

  const csrf = document.createElement("input");
  csrf.type = "hidden";
  csrf.name = "csrf";
  csrf.value = state.csrf;

  const button = document.createElement("button");
  button.type = "submit";
  button.className = "button button-danger";
  button.textContent = "Disconnect";

  form.append(csrf, button);
  return form;
}

function renderOverview() {
  const section = clone(templates.overview);
  const grid = section.querySelector('[data-slot="lists"]');

  for (const list of state.lists) {
    const card = clone(templates.listCard);
    fill(card, "title", list.title);
    fill(
      card,
      "meta",
      list.role === "owner" ? "Yours" : `Shared by ${list.owner_name}`
    );

    const done = list.task_count - list.pending_count;
    fill(
      card,
      "count",
      list.task_count === 0 ? "No items yet" : `${done} of ${list.task_count} done`
    );

    const bar = card.querySelector(".progress");
    const progressFill = card.querySelector('[data-field="progress"]');
    if (bar) bar.hidden = list.task_count === 0;
    if (progressFill) {
      const percent = list.task_count ? Math.round((done / list.task_count) * 100) : 0;
      progressFill.style.width = `${percent}%`;
    }

    const badge = card.querySelector('[data-field="badge"]');
    badge.hidden = !list.is_resettable;

    card.querySelector('[data-action="open-list"]').dataset.listId = String(list.id);
    grid.append(card);
  }

  section.querySelector('[data-slot="empty"]').hidden = state.lists.length > 0;
  dom.main.replaceChildren(section);
}

function subtitleFor(list) {
  const parts = [
    list.role === "owner" ? "Your list" : `Shared by ${list.owner_name}`,
  ];
  if (list.is_resettable) parts.push("daily reset");
  return parts.join(" · ");
}

function renderWorkspace() {
  const list = currentList();
  if (!list) {
    state.activeId = null;
    renderOverview();
    return;
  }

  if (list.role === "viewer" || !state.editing) {
    state.selecting = false;
    state.selected.clear();
  }

  const fragment = clone(templates.workspace);
  const section = fragment.querySelector(".workspace");
  fill(section, "title", list.title);
  fill(section, "sub", subtitleFor(list));
  section.classList.toggle("editing", state.editing);
  section.classList.toggle("selecting", state.selecting);

  const editButton = section.querySelector('[data-action="toggle-edit"]');
  editButton.textContent = state.editing ? "Done" : "Edit";
  editButton.setAttribute("aria-pressed", String(state.editing));
  editButton.hidden = list.role === "viewer";

  // Management actions step aside while selecting, so the only destructive
  // button on screen belongs to the selection.
  const manage = state.editing && !state.selecting;
  const selectButton = section.querySelector('[data-action="select-items"]');
  selectButton.hidden =
    list.role === "viewer" || !state.editing || state.selecting;

  const hint = section.querySelector('[data-slot="edit-hint"]');
  hint.hidden = !state.editing;
  hint.textContent = state.selecting
    ? "Select items to change them together."
    : "Reordering and settings are available while editing; export and delete are in the ··· menu.";

  const resetButton = section.querySelector('[data-action="reset"]');
  resetButton.hidden =
    !(list.role === "owner" && list.is_resettable) || state.selecting;

  const deleteButton = section.querySelector('[data-action="delete-list"]');
  deleteButton.hidden = list.role !== "owner" || !manage;

  section.querySelector('[data-action="share"]').hidden = list.role !== "owner";
  section.querySelector('[data-action="settings"]').hidden =
    list.role !== "owner" || !manage;

  const exportLink = section.querySelector('[data-action="export"]');
  exportLink.hidden = !manage;
  exportLink.href = `/api/lists/${list.id}/export`;

  const moreWrap = section.querySelector('[data-slot="more-wrap"]');
  if (moreWrap) moreWrap.hidden = !manage;

  const form = section.querySelector('[data-action="add-task"]');
  if (list.role === "viewer" || state.selecting) {
    form.hidden = true;
  } else {
    form.elements.title.value = state.draft;
  }

  const filterForm = section.querySelector('[data-action="filter"]');
  filterForm.hidden = state.tasks.length < 6;
  section.querySelector("#task-filter").value = state.filter;

  renderTasks(section);
  renderBulkBar(section);
  renderUndoBar(section);
  renderPresence(section);
  renderActivity(section, list);
  dom.main.replaceChildren(fragment);
}

function fillBulkBar(bar) {
  const count = state.selected.size;
  bar.querySelector('[data-field="bulk-count"]').textContent =
    count === 1 ? "1 selected" : `${count} selected`;

  const selectedTasks = state.tasks.filter((task) => state.selected.has(task.id));
  const hasPending = selectedTasks.some((task) => task.status === "pending");
  const hasCompleted = selectedTasks.some((task) => task.status === "completed");

  bar.querySelector('[data-action="bulk-category"]').disabled = count === 0;
  bar.querySelector('[data-action="bulk-complete"]').disabled = !hasPending;
  bar.querySelector('[data-action="bulk-reopen"]').disabled = !hasCompleted;
  bar.querySelector('[data-action="bulk-delete"]').disabled = count === 0;
}

function renderBulkBar(section) {
  const bar = section.querySelector('[data-slot="bulk-bar"]');
  bar.hidden = !state.selecting;
  if (state.selecting) fillBulkBar(bar);
}

function enterSelection() {
  const list = currentList();
  if (!state.editing || !list || list.role === "viewer") return;
  state.selecting = true;
  state.selected.clear();
  render();
}

function exitSelection({ render: shouldRender = true } = {}) {
  state.selecting = false;
  state.selected.clear();
  if (shouldRender) render();
}

function clearSelection() {
  state.selected.clear();
  updateSelectionUI();
}

function selectAllVisible() {
  state.selected = new Set(visibleTasks().map((task) => task.id));
  updateSelectionUI();
}

function updateSelectionUI() {
  for (const row of document.querySelectorAll(".task")) {
    const id = Number(row.dataset.taskId);
    const on = state.selected.has(id);
    row.classList.toggle("selected", on);
    const check = row.querySelector(".task-check");
    if (check) check.checked = on;
  }
  const bar = document.querySelector('[data-slot="bulk-bar"]');
  if (bar && !bar.hidden) fillBulkBar(bar);
}

function renderUndoBar(section) {
  const bar = section.querySelector('[data-slot="undo-bar"]');
  const count = state.deleted.length;
  bar.hidden = count === 0;
  if (count === 0) return;
  bar.querySelector('[data-field="undo-text"]').textContent =
    count === 1 ? "1 item deleted" : `${count} items deleted`;
}

function matchesFilter(task, needle) {
  if (!needle) return true;
  return (
    task.title.toLowerCase().includes(needle) ||
    (task.category || "").toLowerCase().includes(needle)
  );
}

function visibleTasks() {
  const needle = state.filter.trim().toLowerCase();
  return state.tasks.filter((task) => matchesFilter(task, needle));
}

function groupPendingTasks(pending) {
  const groups = new Map();
  for (const task of pending) {
    // Case-insensitive so "Produce" and "produce" do not become two sections.
    const key = (task.category || "").toLocaleLowerCase();
    if (!groups.has(key)) {
      groups.set(key, { label: task.category || "", items: [] });
    }
    groups.get(key).items.push(task);
  }
  return [...groups.values()].sort((a, b) => {
    if (!a.label && b.label) return 1;
    if (a.label && !b.label) return -1;
    return a.label.localeCompare(b.label, undefined, { sensitivity: "base" });
  });
}

function renderTasks(section) {
  const needle = state.filter.trim().toLowerCase();
  const pending = state.tasks.filter(
    (task) => task.status === "pending" && matchesFilter(task, needle)
  );
  const completed = state.tasks.filter(
    (task) => task.status === "completed" && matchesFilter(task, needle)
  );

  const groupsContainer = section.querySelector('[data-slot="pending-groups"]');
  groupsContainer.replaceChildren();
  const showHeaders = pending.some((task) => task.category);
  for (const group of groupPendingTasks(pending)) {
    const groupSection = document.createElement("section");
    groupSection.className = "task-group";
    if (showHeaders) {
      const title = document.createElement("h2");
      title.className = "task-group-title";
      title.textContent = `${group.label || "Uncategorised"} (${group.items.length})`;
      groupSection.append(title);
    }
    const list = document.createElement("ul");
    list.className = "tasks";
    for (const task of group.items) list.append(buildTask(task, true));
    groupSection.append(list);
    groupsContainer.append(groupSection);
  }

  const empty = section.querySelector('[data-slot="no-pending"]');
  if (needle && pending.length === 0 && completed.length === 0) {
    empty.hidden = false;
    empty.textContent = `No items match “${state.filter.trim()}”.`;
  } else {
    empty.hidden = pending.length > 0;
    empty.textContent = "Nothing left. Add an item above.";
  }

  const completedSection = section.querySelector('[data-slot="completed"]');
  completedSection.hidden = completed.length === 0;
  const completedList = section.querySelector('[data-slot="completed-list"]');
  completedList.replaceChildren();
  for (const task of completed) completedList.append(buildTask(task, false));

  // With nothing to show, hide the empty card and let the message below it
  // carry the space instead of leaving a bordered blank box.
  section.querySelector('[data-slot="task-card"]').hidden =
    pending.length === 0 && completed.length === 0;
}

function buildTask(task, isPending) {
  const fragment = clone(templates.task);
  const row = fragment.querySelector(".task");
  row.dataset.taskId = String(task.id);

  const list = currentList();
  const selecting = state.selecting;
  const canReorder =
    isPending && state.editing && !selecting && !state.filter.trim();

  if (canReorder) {
    row.draggable = true;
    row.classList.add("draggable");
  }

  const check = row.querySelector(".task-check");
  if (selecting) {
    check.checked = state.selected.has(task.id);
    check.setAttribute("aria-label", `Select ${task.title}`);
    row.classList.toggle("selected", check.checked);
  } else {
    check.checked = !isPending;
    check.removeAttribute("aria-label");
  }

  fill(fragment, "title", task.title);

  const chip = row.querySelector('[data-action="set-category"]');
  const editable = Boolean(list && list.role !== "viewer" && state.editing && !selecting);
  chip.hidden = !editable;
  if (editable) {
    chip.textContent = task.category || "Category";
    chip.classList.toggle("has-category", Boolean(task.category));
    chip.setAttribute(
      "aria-label",
      task.category
        ? `Category: ${task.category}. Change category`
        : "Set a category"
    );
  }

  if (!isPending) {
    const who = task.completed_by_name;
    const when = relativeTime(task.completed_at);
    fill(fragment, "meta", [who, when].filter(Boolean).join(" · "));
  }

  row.querySelector(".task-actions").hidden = selecting;

  if (!isPending) {
    row.querySelector('[data-action="move-up"]').hidden = true;
    row.querySelector('[data-action="move-down"]').hidden = true;
  } else if (state.filter.trim()) {
    // Reordering a filtered subset would move items the user cannot see.
    row.querySelector('[data-action="move-up"]').hidden = true;
    row.querySelector('[data-action="move-down"]').hidden = true;
  }

  return fragment;
}

function relativeTime(iso) {
  if (!iso) return "";
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return "";
  const seconds = Math.round((Date.now() - then) / 1000);
  if (seconds < 45) return "just now";
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
  if (seconds < 604800) return `${Math.round(seconds / 86400)}d ago`;
  return new Date(then).toLocaleDateString();
}

function renderPresence(section) {
  const node = section.querySelector('[data-slot="presence"]');
  if (!state.user) {
    node.hidden = true;
    return;
  }
  const names = [
    ...new Set(
      (state.presence || [])
        .filter((entry) => entry.user_id !== state.user.id)
        .map((entry) => entry.name)
        .filter(Boolean)
    ),
  ];
  node.hidden = names.length === 0;
  node.textContent = names.length ? `Also here: ${names.join(", ")}` : "";
}

function activityText(entry) {
  const who = entry.user_name || "Someone";
  const subject = entry.detail ? `“${entry.detail}”` : "an item";
  const items = (count) => {
    const n = Number(count);
    return Number.isFinite(n) ? `${n} item${n === 1 ? "" : "s"}` : "items";
  };
  switch (entry.action) {
    case "list.created":
      return `${who} created the list`;
    case "list.renamed":
      return `${who} renamed the list to “${entry.detail}”`;
    case "list.settings":
      return `${who} changed the reset setting`;
    case "list.reset":
      return `${who} reset the list`;
    case "list.imported":
      return `${who} imported “${entry.detail}”`;
    case "list.auto_reset":
      return "The list reset automatically";
    case "invite.created":
      return `${who} created an invite link`;
    case "invite.revoked":
      return `${who} revoked an invite link`;
    case "member.joined":
      return `${who} joined the list`;
    case "member.removed":
      return `${who} removed ${entry.detail || "someone"}`;
    case "member.role":
      return `${who} changed a role to ${entry.detail}`;
    case "member.unblocked":
      return `${who} allowed ${entry.detail || "someone"} back`;
    case "task.added":
      return `${who} added ${subject}`;
    case "task.completed":
      return `${who} completed ${subject}`;
    case "task.reopened":
      return `${who} reopened ${subject}`;
    case "task.deleted":
      return `${who} deleted ${subject}`;
    case "task.restored":
      return `${who} restored ${subject}`;
    case "task.renamed":
      return `${who} renamed ${subject}`;
    case "task.categorized":
      return `${who} categorised ${subject}`;
    case "bulk.categorized":
      return `${who} categorised items as ${entry.detail}`;
    case "bulk.completed":
      return `${who} completed ${items(entry.detail)}`;
    case "bulk.reopened":
      return `${who} reopened ${items(entry.detail)}`;
    case "bulk.deleted":
      return `${who} deleted ${items(entry.detail)}`;
    default:
      return `${who} made a change`;
  }
}

function renderActivity(section, list) {
  const details = section.querySelector('[data-slot="activity"]');
  const entries = state.activity || [];
  // Solo lists have no one else to report on, and no polling to keep the feed
  // current, so the panel is shown only where it means something.
  if (list.member_count <= 1 || entries.length === 0) {
    details.hidden = true;
    return;
  }

  details.hidden = false;
  details.open = state.activityOpen;
  details.addEventListener("toggle", () => {
    state.activityOpen = details.open;
  });

  const target = details.querySelector('[data-slot="activity-list"]');
  for (const entry of entries) {
    const item = document.createElement("li");
    item.className = "activity-item";

    const text = document.createElement("span");
    text.textContent = activityText(entry);

    const time = document.createElement("time");
    time.dateTime = entry.created_at || "";
    time.textContent = relativeTime(entry.created_at);

    item.append(text, time);
    target.append(item);
  }
}

// -------------------------------------------------------------------- toasts

function toast(message, options = {}) {
  const { actionLabel, onAction, duration = 6000 } = options;
  const element = document.createElement("div");
  element.className = "toast";

  const text = document.createElement("p");
  text.textContent = message;
  element.append(text);

  if (actionLabel && onAction) {
    const action = document.createElement("button");
    action.type = "button";
    action.textContent = actionLabel;
    action.addEventListener("click", () => {
      element.remove();
      onAction();
    });
    element.append(action);
  }

  dom.toasts.append(element);
  if (duration > 0) {
    window.setTimeout(() => element.remove(), duration);
  }

  // A tall pile of toasts covers the list underneath, so keep the stack short.
  while (dom.toasts.children.length > 3) {
    dom.toasts.firstElementChild.remove();
  }
}

// ------------------------------------------------------------------- actions

async function refreshLists() {
  const data = await apiJson("/api/lists");
  state.lists = data.lists;
}

const POLL_ACTIVE_MS = 4000;
const POLL_IDLE_MS = 20000;
const POLL_FULL_EVERY = 5;
const IDLE_AFTER_MS = 120000;

function applyState(data, { render: shouldRender = true } = {}) {
  state.version = data.version;
  state.tasks = data.tasks;
  state.activity = data.activity || [];
  state.presence = data.presence || [];
  state.members = data.members || [];
  state.inviteLinks = data.invite_links || [];
  state.blocks = data.blocks || [];

  if (state.selecting) {
    const ids = new Set(state.tasks.map((task) => task.id));
    for (const id of [...state.selected]) {
      if (!ids.has(id)) state.selected.delete(id);
    }
  }

  const index = state.lists.findIndex((entry) => entry.id === data.list.id);
  if (index === -1) state.lists.push(data.list);
  else state.lists[index] = data.list;

  if (!shouldRender) return;

  // Re-rendering must not steal focus from a checkbox or the add field.
  const active = document.activeElement;
  const taskId =
    active && active.closest && active.closest(".task")
      ? Number(active.closest(".task").dataset.taskId)
      : null;
  const addFocused = Boolean(active && active.id === "new-task");

  render();
  if (taskId !== null) focusTask(taskId);
  if (addFocused) focusAdd();

  // Someone joining or changing roles should show up without closing and
  // reopening the share dialog.
  if (dom.shareDialog.open) renderShare();
}

async function loadState() {
  const data = await apiJson(`/api/lists/${state.activeId}/state`);
  if (data) applyState(data, { render: false });
  return data;
}

function stopPolling() {
  if (state.pollTimer !== null) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
}

function shouldPoll() {
  const list = currentList();
  return Boolean(
    state.user &&
      state.activeId !== null &&
      list &&
      list.member_count > 1 &&
      document.visibilityState === "visible"
  );
}

function schedulePoll() {
  stopPolling();
  if (!shouldPoll()) return;
  const idle = Date.now() - state.lastInteraction > IDLE_AFTER_MS;
  state.pollTimer = window.setTimeout(poll, idle ? POLL_IDLE_MS : POLL_ACTIVE_MS);
}

function nudgePoll() {
  if (!shouldPoll()) return;
  stopPolling();
  state.pollTimer = window.setTimeout(poll, 800);
}

async function poll() {
  state.pollTimer = null;
  if (!shouldPoll()) return;
  if (state.inflight > 0) {
    schedulePoll();
    return;
  }

  // A conditional request costs one integer comparison and no body. Every
  // fifth poll drops the condition so presence and activity refresh even when
  // the list itself has not changed.
  const full = state.pollCount % POLL_FULL_EVERY === 0 || !state.version;
  state.pollCount += 1;
  const suffix = full ? "" : `?since=${state.version}`;

  try {
    const data = await apiJson(`/api/lists/${state.activeId}/state${suffix}`);
    if (data) applyState(data);
  } catch (error) {
    if (error.status === 404) {
      toast("That list is no longer available.");
      state.activeId = null;
      await showOverview({ push: false });
      return;
    }
    // Anything else is transient; the offline banner already explains it.
  }
  schedulePoll();
}

function afterMutation(data) {
  if (data && Number.isInteger(data.version)) state.version = data.version;
  // Force the next poll to fetch everything, so activity and counts catch up
  // even though this client already knows the new version.
  state.pollCount = 0;
  nudgePoll();
  if (state.queue.length > 0) window.setTimeout(flushQueue, 500);
}

function sortTasks() {
  state.tasks.sort((a, b) => a.position - b.position || a.id - b.id);
}

function syncCounts() {
  const list = currentList();
  if (!list) return;
  list.task_count = state.tasks.length;
  list.pending_count = state.tasks.filter((task) => task.status === "pending").length;
}

function routeFromHash() {
  const match = location.hash.match(/^#\/list\/(\d+)$/);
  return match ? Number(match[1]) : null;
}

async function openList(id, { push = true } = {}) {
  if (push) history.pushState(null, "", `#/list/${id}`);
  state.activeId = id;
  state.editing = false;
  state.selecting = false;
  state.selected.clear();
  state.draft = "";
  state.filter = "";
  state.activity = [];
  state.presence = [];
  state.activityOpen = false;
  state.pollCount = 0;
  state.lastInteraction = Date.now();
  clearDeleted();

  try {
    await loadState();
  } catch (error) {
    state.activeId = null;
    toast(error.message);
    if (error.status === 404) {
      await showOverview({ push: false });
      return;
    }
  }
  render();
  schedulePoll();
}

async function showOverview({ push = true } = {}) {
  stopPolling();
  if (push) history.pushState(null, "", location.pathname);
  state.activeId = null;
  state.editing = false;
  state.selecting = false;
  state.selected.clear();
  state.tasks = [];
  state.filter = "";
  state.activity = [];
  state.presence = [];
  state.draft = "";
  clearDeleted();

  if (state.user) {
    try {
      await refreshLists();
    } catch (error) {
      toast(error.message);
    }
  }
  render();
}

async function addTask(form) {
  const input = form.elements.title;
  const title = input.value.trim();
  if (!title || state.activeId === null) return;

  try {
    const data = await apiJson(`/api/lists/${state.activeId}/tasks`, {
      method: "POST",
      body: { title },
    });
    state.tasks.push(data.task);
    sortTasks();
    state.draft = "";
    syncCounts();
    afterMutation(data);
    render();
    focusAdd();
  } catch (error) {
    if (isOffline(error) && state.activeId !== null) {
      // Offline: keep the optimistic item with a negative id, and let the
      // queue replace it with the server's row when the connection returns.
      const tempId = -Date.now();
      const position =
        state.tasks.reduce((max, task) => Math.max(max, task.position || 0), 0) +
        1024;
      state.tasks.push({
        id: tempId,
        title,
        status: "pending",
        position,
        created_by: state.user ? state.user.id : null,
        created_by_name: state.user ? state.user.name : null,
        completed_at: null,
        completed_by: null,
        completed_by_name: null,
        temp: true,
      });
      state.draft = "";
      syncCounts();
      enqueue("POST", `/api/lists/${state.activeId}/tasks`, { title }, { tempId });
      render();
      focusAdd();
      toast("Saved on this device. It will be sent when you reconnect.");
    } else {
      toast(error.message);
    }
  }
}

async function toggleTask(taskId) {
  const task = state.tasks.find((item) => item.id === taskId);
  if (!task) return;

  const previous = { ...task };
  const next = task.status === "pending" ? "completed" : "pending";

  task.status = next;
  if (next === "completed") {
    task.completed_at = new Date().toISOString();
    task.completed_by_name = state.user ? state.user.name : null;
  } else {
    task.completed_at = null;
    task.completed_by_name = null;
  }
  syncCounts();
  render();
  focusTask(taskId);

  try {
    const data = await apiJson(`/api/tasks/${taskId}`, {
      method: "PATCH",
      body: { status: next },
    });
    Object.assign(task, data.task);
    afterMutation(data);
  } catch (error) {
    if (isOffline(error)) {
      enqueue("PATCH", `/api/tasks/${taskId}`, { status: next });
    } else {
      Object.assign(task, previous);
      toast(error.message);
    }
  }
  syncCounts();
  render();
  focusTask(taskId);
}

const UNDO_WINDOW_MS = 15000;

function clearDeleted() {
  state.deleted = [];
  if (state.undoTimer !== null) {
    window.clearTimeout(state.undoTimer);
    state.undoTimer = null;
  }
}

function hideUndoBar() {
  const bar = document.querySelector('[data-slot="undo-bar"]');
  if (bar) bar.hidden = true;
}

function rememberDeletedMany(tasks) {
  if (tasks.length === 0) return;
  state.deleted.push(...tasks);
  if (state.undoTimer !== null) window.clearTimeout(state.undoTimer);
  // Restart the clock for every delete, so a quick series stays undoable as
  // one batch instead of stacking a toast per item.
  state.undoTimer = window.setTimeout(() => {
    state.undoTimer = null;
    state.deleted = [];
    // Hide in place rather than re-rendering: a re-render would take focus
    // away from the add field if someone started typing in the meantime.
    hideUndoBar();
  }, UNDO_WINDOW_MS);
  render();
}

function rememberDeleted(task) {
  rememberDeletedMany([task]);
}

async function deleteTask(taskId) {
  const index = state.tasks.findIndex((item) => item.id === taskId);
  if (index === -1) return;

  const listId = state.activeId;
  const [task] = state.tasks.splice(index, 1);
  state.selected.delete(taskId);
  syncCounts();
  render();

  try {
    const data = await apiJson(`/api/tasks/${taskId}`, { method: "DELETE" });
    afterMutation(data);
    // Navigating away while the request was in flight: the undo bar belongs to
    // the list that owned the item, not whichever list is open now.
    if (state.activeId === listId) rememberDeleted(task);
  } catch (error) {
    if (isOffline(error)) {
      enqueue("DELETE", `/api/tasks/${taskId}`);
      if (state.activeId === listId) rememberDeleted(task);
    } else {
      state.tasks.splice(index, 0, task);
      syncCounts();
      render();
      toast(error.message);
    }
  }
}

async function undoDeletes() {
  const tasks = state.deleted.slice().reverse();
  clearDeleted();
  hideUndoBar();

  let restored = 0;
  for (const task of tasks) {
    if (await restoreTask(task, { silent: true })) restored += 1;
  }

  if (restored > 0) {
    toast(restored === 1 ? "Item restored" : `${restored} items restored`);
  } else {
    toast("Those items could not be restored.");
  }
}

async function restoreTask(task, { silent = false } = {}) {
  const taskId = typeof task === "number" ? task : task.id;
  try {
    const data = await apiJson(`/api/tasks/${taskId}/restore`, { method: "POST" });
    state.tasks.push(data.task);
    sortTasks();
    syncCounts();
    afterMutation(data);
    render();
    if (!silent) toast("Item restored");
    return true;
  } catch (error) {
    if (isOffline(error)) {
      if (typeof task !== "number") {
        state.tasks.push(task);
        sortTasks();
        syncCounts();
        render();
      }
      enqueue("POST", `/api/tasks/${taskId}/restore`);
      if (!silent) {
        toast("Restored on this device. It will be sent when you reconnect.");
      }
      return true;
    }
    if (!silent) toast(error.message);
    return false;
  }
}

// ------------------------------------------------------- categories and bulk

function categoryNames() {
  const seen = new Map();
  for (const task of state.tasks) {
    if (!task.category) continue;
    const key = task.category.toLocaleLowerCase();
    if (!seen.has(key)) seen.set(key, task.category);
  }
  return [...seen.values()].sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: "base" })
  );
}

function openCategoryDialog(taskIds) {
  const ids = [...new Set(taskIds)].filter((id) => Number.isInteger(id));
  const tasks = state.tasks.filter((task) => ids.includes(task.id));
  if (tasks.length === 0) return;

  state.categoryTargets = tasks.map((task) => task.id);
  const form = dom.categoryForm;
  form.reset();

  const values = new Set(tasks.map((task) => task.category || ""));
  form.elements.category.value = values.size === 1 ? [...values][0] : "";

  dom.categoryDialog.querySelector('[data-field="category-title"]').textContent =
    tasks.length === 1
      ? `Set category for “${tasks[0].title}”`
      : `Set category for ${tasks.length} items`;

  dom.categoryOptions.replaceChildren();
  for (const name of categoryNames()) {
    const option = document.createElement("option");
    option.value = name;
    dom.categoryOptions.append(option);
  }

  dom.categoryDialog.showModal();
  form.elements.category.focus();
  form.elements.category.select();
}

function closeCategoryDialog() {
  state.categoryTargets = [];
  if (dom.categoryDialog.open) dom.categoryDialog.close();
}

async function applyCategory(value) {
  const ids = state.categoryTargets.slice();
  const category = value.trim().replace(/\s+/g, " ") || null;
  closeCategoryDialog();
  if (ids.length === 0) return;

  if (ids.length === 1) await setTaskCategory(ids[0], category);
  else await bulkCategory(ids, category);
}

async function setTaskCategory(taskId, category) {
  const task = state.tasks.find((entry) => entry.id === taskId);
  if (!task) return;

  const listId = state.activeId;
  const previous = task.category;
  task.category = category;
  render();

  try {
    const data = await apiJson(`/api/tasks/${taskId}`, {
      method: "PATCH",
      body: { category },
    });
    if (state.activeId !== listId) return;
    const current = state.tasks.find((entry) => entry.id === taskId);
    if (current) Object.assign(current, data.task);
    afterMutation(data);
    render();
    toast(category ? `Moved to ${category}` : "Category removed");
  } catch (error) {
    if (isOffline(error)) {
      enqueue("PATCH", `/api/tasks/${taskId}`, { category });
      toast("Saved on this device. It will be sent when you reconnect.");
    } else {
      const current = state.tasks.find((entry) => entry.id === taskId);
      if (current) current.category = previous;
      render();
      toast(error.message);
    }
  }
}

async function bulkCategory(ids, category) {
  const listId = state.activeId;
  const previous = new Map();
  for (const task of state.tasks) {
    if (!ids.includes(task.id)) continue;
    previous.set(task.id, task.category);
    task.category = category;
  }

  exitSelection({ render: false });
  render();

  try {
    const data = await apiJson(`/api/lists/${listId}/bulk`, {
      method: "POST",
      body: { action: "category", task_ids: ids, category },
    });
    if (state.activeId !== listId) return;
    state.tasks = data.tasks;
    state.version = data.version;
    state.activity = data.activity || state.activity;
    syncCounts();
    afterMutation(data);
    render();
    toast(
      category
        ? `${ids.length} item${ids.length === 1 ? "" : "s"} moved to ${category}`
        : `${ids.length} item${ids.length === 1 ? "" : "s"} uncategorised`
    );
  } catch (error) {
    if (isOffline(error)) {
      enqueue("POST", `/api/lists/${listId}/bulk`, {
        action: "category",
        task_ids: ids,
        category,
      });
      toast("Saved on this device. It will be sent when you reconnect.");
    } else {
      for (const [id, value] of previous) {
        const task = state.tasks.find((entry) => entry.id === id);
        if (task) task.category = value;
      }
      render();
      toast(error.message);
      try {
        await loadState();
        render();
      } catch (reloadError) {
        /* the toast already explains the problem */
      }
    }
  }
}

async function bulkStatus(status) {
  const listId = state.activeId;
  const ids = [...state.selected].filter((id) => {
    const task = state.tasks.find((entry) => entry.id === id);
    return task && task.status !== status;
  });
  if (ids.length === 0) {
    toast(
      status === "completed"
        ? "No pending items selected."
        : "No completed items selected."
    );
    return;
  }

  const previous = new Map();
  const now = new Date().toISOString();
  for (const task of state.tasks) {
    if (!ids.includes(task.id)) continue;
    previous.set(task.id, {
      status: task.status,
      completed_at: task.completed_at,
      completed_by: task.completed_by,
      completed_by_name: task.completed_by_name,
    });
    task.status = status;
    if (status === "completed") {
      task.completed_at = now;
      task.completed_by = state.user ? state.user.id : null;
      task.completed_by_name = state.user ? state.user.name : null;
    } else {
      task.completed_at = null;
      task.completed_by = null;
      task.completed_by_name = null;
    }
  }

  exitSelection({ render: false });
  sortTasks();
  syncCounts();
  render();

  try {
    const data = await apiJson(`/api/lists/${listId}/bulk`, {
      method: "POST",
      body: { action: "status", task_ids: ids, status },
    });
    if (state.activeId !== listId) return;
    state.tasks = data.tasks;
    state.version = data.version;
    state.activity = data.activity || state.activity;
    syncCounts();
    afterMutation(data);
    render();
    toast(
      status === "completed"
        ? `${ids.length} item${ids.length === 1 ? "" : "s"} completed`
        : `${ids.length} item${ids.length === 1 ? "" : "s"} reopened`
    );
  } catch (error) {
    if (isOffline(error)) {
      enqueue("POST", `/api/lists/${listId}/bulk`, {
        action: "status",
        task_ids: ids,
        status,
      });
      toast("Saved on this device. It will be sent when you reconnect.");
    } else {
      for (const task of state.tasks) {
        const value = previous.get(task.id);
        if (value) Object.assign(task, value);
      }
      syncCounts();
      render();
      toast(error.message);
      try {
        await loadState();
        render();
      } catch (reloadError) {
        /* the toast already explains the problem */
      }
    }
  }
}

async function bulkDelete() {
  const listId = state.activeId;
  const ids = [...state.selected];
  if (ids.length === 0) return;

  const confirmed = await confirmAction({
    title: `Delete ${ids.length} item${ids.length === 1 ? "" : "s"}?`,
    message: "You can undo this for 15 seconds.",
    confirmLabel: "Delete",
  });
  if (!confirmed) return;

  const tasks = state.tasks.filter((task) => ids.includes(task.id));
  state.tasks = state.tasks.filter((task) => !ids.includes(task.id));
  exitSelection({ render: false });
  syncCounts();
  rememberDeletedMany(tasks);

  try {
    const data = await apiJson(`/api/lists/${listId}/bulk`, {
      method: "POST",
      body: { action: "delete", task_ids: ids },
    });
    if (state.activeId !== listId) return;
    state.tasks = data.tasks;
    state.version = data.version;
    state.activity = data.activity || state.activity;
    syncCounts();
    afterMutation(data);
    render();
    toast(`${ids.length} item${ids.length === 1 ? "" : "s"} deleted`);
  } catch (error) {
    if (isOffline(error)) {
      enqueue("POST", `/api/lists/${listId}/bulk`, {
        action: "delete",
        task_ids: ids,
      });
      toast("Saved on this device. It will be sent when you reconnect.");
    } else {
      state.tasks = [...state.tasks, ...tasks];
      sortTasks();
      state.deleted = state.deleted.filter((task) => !ids.includes(task.id));
      if (state.deleted.length === 0) hideUndoBar();
      syncCounts();
      render();
      toast(error.message);
      try {
        await loadState();
        render();
      } catch (reloadError) {
        /* the toast already explains the problem */
      }
    }
  }
}

async function saveOrder() {
  if (state.activeId === null) return;

  if (state.tasks.some((task) => task.id < 0)) {
    toast("The new order will be saved once the item syncs.");
    return;
  }

  try {
    const data = await apiJson(`/api/lists/${state.activeId}/reorder`, {
      method: "POST",
      body: { task_ids: state.tasks.map((task) => task.id) },
      headers: { "If-Match": String(state.version) },
    });
    afterMutation(data);
  } catch (error) {
    if (isOffline(error)) {
      enqueue("POST", `/api/lists/${state.activeId}/reorder`, {
        task_ids: state.tasks.map((task) => task.id),
      });
    } else {
      if (error.status === 409) {
        toast("Someone changed this list — refreshed.");
      } else {
        toast(error.message);
      }
      try {
        await loadState();
      } catch (reloadError) {
        /* the toast already explains the problem */
      }
      render();
    }
  }
}

function applyOrder(pending) {
  const completed = state.tasks.filter((task) => task.status === "completed");
  state.tasks = [...pending, ...completed];
  state.tasks.forEach((task, position) => {
    task.position = (position + 1) * 1024;
  });
  render();
}

function orderedPending() {
  return groupPendingTasks(
    state.tasks.filter((task) => task.status === "pending")
  ).flatMap((group) => group.items);
}

async function moveTask(taskId, direction) {
  if (state.filter.trim()) return;
  const pending = orderedPending();
  const index = pending.findIndex((task) => task.id === taskId);
  if (index < 0) return;

  // Moves stay inside a category, so the section a row lives in never changes
  // because of a reorder.
  const key = (pending[index].category || "").toLocaleLowerCase();
  let start = index;
  let end = index;
  while (start > 0 && (pending[start - 1].category || "").toLocaleLowerCase() === key) {
    start -= 1;
  }
  while (
    end < pending.length - 1 &&
    (pending[end + 1].category || "").toLocaleLowerCase() === key
  ) {
    end += 1;
  }

  const target = direction === "up" ? index - 1 : index + 1;
  if (target < start || target > end) return;

  [pending[index], pending[target]] = [pending[target], pending[index]];
  applyOrder(pending);
  await saveOrder();
}

function dropTask(dragId, targetId) {
  if (dragId === targetId || state.filter.trim()) return;
  const pending = orderedPending();
  const from = pending.findIndex((task) => task.id === dragId);
  const to = pending.findIndex((task) => task.id === targetId);
  if (from < 0 || to < 0) return;

  const fromKey = (pending[from].category || "").toLocaleLowerCase();
  const toKey = (pending[to].category || "").toLocaleLowerCase();
  // Dragging across a section boundary would silently recategorise the item.
  // Keep drag as a pure reorder; categories are changed explicitly.
  if (fromKey !== toKey) return;

  const [moved] = pending.splice(from, 1);
  pending.splice(to, 0, moved);
  applyOrder(pending);
  saveOrder();
}

async function resetList() {
  const list = currentList();
  if (!list) return;

  const confirmed = await confirmAction({
    title: "Reset this list?",
    message: "Every item will be marked as not done. Nothing is deleted.",
    confirmLabel: "Reset",
  });
  if (!confirmed) return;

  try {
    const data = await apiJson(`/api/lists/${list.id}/reset`, { method: "POST" });
    state.tasks = data.tasks;
    syncCounts();
    afterMutation(data);
    render();
    toast("List reset");
  } catch (error) {
    if (isOffline(error)) {
      state.tasks = state.tasks.map((task) => ({
        ...task,
        status: "pending",
        completed_at: null,
        completed_by: null,
        completed_by_name: null,
      }));
      syncCounts();
      render();
      enqueue("POST", `/api/lists/${list.id}/reset`);
      toast("Reset saved on this device. It will be sent when you reconnect.");
    } else {
      toast(error.message);
    }
  }
}

async function createList(form) {
  const title = form.elements.title.value.trim();
  if (!title) return;

  try {
    const list = await apiJson("/api/lists", {
      method: "POST",
      body: { title, is_resettable: form.elements.resettable.checked },
    });
    state.lists.unshift(list);
    dom.newListDialog.close();
    await openList(list.id);
  } catch (error) {
    toast(error.message);
  }
}

async function deleteList() {
  const list = currentList();
  if (!list) return;

  const confirmed = await confirmAction({
    title: `Delete “${list.title}”?`,
    message: "The list and every item on it will be removed. This cannot be undone.",
    confirmLabel: "Delete",
  });
  if (!confirmed) return;

  try {
    await apiJson(`/api/lists/${list.id}`, { method: "DELETE" });
    state.lists = state.lists.filter((entry) => entry.id !== list.id);
    await showOverview();
    toast("List deleted");
  } catch (error) {
    toast(error.message);
  }
}

function toggleEdit() {
  state.editing = !state.editing;
  if (!state.editing) {
    state.selecting = false;
    state.selected.clear();
  }
  render();
  const button = document.querySelector('[data-action="toggle-edit"]');
  if (button) button.focus();
}

// ------------------------------------------------------------------ sharing

function formatDate(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  return date.toLocaleDateString();
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (error) {
    return false;
  }
}

function buildMember(member) {
  const row = document.createElement("li");
  row.className = "member";

  const name = document.createElement("span");
  name.className = "member-name";
  name.textContent = member.name || member.email || "Someone";
  if (member.email) {
    const email = document.createElement("span");
    email.className = "muted";
    email.textContent = member.email;
    name.append(email);
  }
  row.append(name);

  if (member.role === "owner") {
    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = "Owner";
    row.append(badge);
    return row;
  }

  const select = document.createElement("select");
  select.dataset.action = "member-role";
  select.dataset.userId = String(member.user_id);
  select.setAttribute("aria-label", `Role for ${member.name || member.email}`);
  for (const [value, label] of [
    ["editor", "Can edit"],
    ["viewer", "Can view"],
  ]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    option.selected = member.role === value;
    select.append(option);
  }
  row.append(select);

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "link-button danger";
  remove.dataset.action = "remove-member";
  remove.dataset.userId = String(member.user_id);
  remove.textContent = "Remove";
  row.append(remove);

  return row;
}

function buildBlocked(person) {
  const row = document.createElement("li");
  row.className = "member";

  const name = document.createElement("span");
  name.className = "member-name";
  name.textContent = person.name || person.email || "Someone";
  if (person.email) {
    const email = document.createElement("span");
    email.className = "muted";
    email.textContent = person.email;
    name.append(email);
  }
  row.append(name);

  const allow = document.createElement("button");
  allow.type = "button";
  allow.className = "link-button";
  allow.dataset.action = "unblock-member";
  allow.dataset.userId = String(person.user_id);
  allow.textContent = "Allow back";
  row.append(allow);

  return row;
}

function buildLink(link) {
  const row = document.createElement("li");
  row.className = "link-row";

  const label = document.createElement("span");
  const role = link.role === "viewer" ? "Can view" : "Can edit";
  let stateText;
  if (link.active) {
    stateText = `${link.uses}/${link.max_uses} used · expires ${formatDate(link.expires_at)}`;
  } else if (link.revoked_at) {
    stateText = "Revoked";
  } else if (link.uses >= link.max_uses) {
    stateText = "Used up";
  } else {
    stateText = "Expired";
  }
  label.textContent = `${role} · ${stateText}`;
  row.append(label);

  if (link.active) {
    const revoke = document.createElement("button");
    revoke.type = "button";
    revoke.className = "link-button danger";
    revoke.dataset.action = "revoke-link";
    revoke.dataset.linkId = String(link.id);
    revoke.textContent = "Revoke";
    row.append(revoke);
  }

  return row;
}

function renderShare() {
  const list = currentList();
  if (!list) return;

  dom.shareDialog.querySelector('[data-field="title"]').textContent = list.title;

  const members = dom.shareDialog.querySelector('[data-slot="members"]');
  members.replaceChildren();
  for (const member of state.members) members.append(buildMember(member));

  const blockedSection = dom.shareDialog.querySelector('[data-slot="blocked-section"]');
  const blockedList = dom.shareDialog.querySelector('[data-slot="blocked"]');
  blockedList.replaceChildren();
  blockedSection.hidden = state.blocks.length === 0;
  for (const person of state.blocks) blockedList.append(buildBlocked(person));

  const newLink = dom.shareDialog.querySelector('[data-slot="new-link"]');
  newLink.hidden = !state.newInviteUrl;
  if (state.newInviteUrl) {
    newLink.querySelector('[data-field="url"]').value = state.newInviteUrl;
  }

  const links = dom.shareDialog.querySelector('[data-slot="links"]');
  links.replaceChildren();
  for (const link of state.inviteLinks) links.append(buildLink(link));
}

async function refreshShareState() {
  if (state.activeId === null) return;
  try {
    const data = await apiJson(`/api/lists/${state.activeId}/state`);
    if (!data) return;
    applyState(data, { render: false });
    render();
    renderShare();
  } catch (error) {
    toast(error.message);
  }
}

async function openShareDialog() {
  const list = currentList();
  if (!list || list.role !== "owner") return;
  state.newInviteUrl = "";
  renderShare();
  dom.shareDialog.showModal();
  await refreshShareState();
}

async function createInviteLink(form) {
  const list = currentList();
  if (!list) return;
  try {
    const link = await apiJson(`/api/lists/${list.id}/invite-links`, {
      method: "POST",
      body: {
        role: form.elements.role.value,
        expires_in_days: Number(form.elements.expires_in_days.value),
        max_uses: Number(form.elements.max_uses.value),
      },
    });
    state.newInviteUrl = link.url;
    state.inviteLinks.unshift(link);
    renderShare();
    const copied = await copyText(link.url);
    toast(copied ? "Invite link created and copied" : "Invite link created");
  } catch (error) {
    toast(error.message);
  }
}

async function copyInviteLink() {
  const input = dom.shareDialog.querySelector('[data-field="url"]');
  if (!input) return;
  const copied = await copyText(input.value);
  if (copied) {
    toast("Link copied");
  } else {
    input.select();
    toast("Press Ctrl+C to copy the link");
  }
}

// ----------------------------------------------------------------- settings

function updateResetTimeVisibility() {
  const enabled = dom.settingsForm.elements.auto_reset.checked;
  dom.settingsForm.querySelector('[data-slot="reset-time"]').hidden = !enabled;
}

function openSettings() {
  const list = currentList();
  if (!list || list.role !== "owner") return;

  const form = dom.settingsForm;
  form.reset();
  form.elements.title.value = list.title;
  form.elements.is_resettable.checked = list.is_resettable;

  const scheduled = list.reset_hour !== null && list.reset_hour !== undefined;
  form.elements.auto_reset.checked = scheduled;
  form.elements.reset_time.value = scheduled
    ? `${String(list.reset_hour).padStart(2, "0")}:00`
    : "04:00";
  updateResetTimeVisibility();

  dom.settingsDialog.showModal();
}

async function saveSettings(form) {
  const list = currentList();
  if (!list) return;

  const auto = form.elements.auto_reset.checked;
  const time = form.elements.reset_time.value || "04:00";
  const hour = Number(time.split(":")[0]);

  try {
    const updated = await apiJson(`/api/lists/${list.id}`, {
      method: "PATCH",
      body: {
        title: form.elements.title.value.trim(),
        is_resettable: form.elements.is_resettable.checked,
        reset_hour: auto ? hour : null,
        reset_tz: auto
          ? Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
          : "UTC",
      },
    });
    const index = state.lists.findIndex((entry) => entry.id === updated.id);
    if (index === -1) state.lists.push(updated);
    else state.lists[index] = updated;
    dom.settingsDialog.close();
    render();
    toast("Settings saved");
  } catch (error) {
    toast(error.message);
  }
}

// ------------------------------------------------------------------- import

function openImportPicker() {
  dom.importFile.value = "";
  dom.importFile.click();
}

async function importList(file) {
  if (!file) return;

  let payload;
  try {
    payload = JSON.parse(await file.text());
  } catch (error) {
    toast("That file is not valid JSON.");
    return;
  }

  try {
    const result = await apiJson("/api/import", { method: "POST", body: payload });
    await refreshLists();
    await openList(result.list.id);
    toast(`Imported ${result.imported} items`);
  } catch (error) {
    toast(error.message);
  }
}

// ------------------------------------------------------------------- dialogs

let confirmResolve = null;

function confirmAction({ title, message, confirmLabel = "Delete" }) {
  if (dom.confirmDialog.open) return Promise.resolve(false);
  return new Promise((resolve) => {
    const dialog = dom.confirmDialog;
    dialog.querySelector('[data-field="title"]').textContent = title;
    dialog.querySelector('[data-field="message"]').textContent = message;
    dialog.querySelector('[data-action="confirm"]').textContent = confirmLabel;
    dialog.returnValue = "";
    confirmResolve = resolve;
    dialog.showModal();
  });
}

function openNewListDialog() {
  if (dom.newListDialog.open) return;
  dom.newListForm.reset();
  dom.newListDialog.showModal();
  dom.newListForm.elements.title.focus();
}

// -------------------------------------------------------------------- events

function taskIdOf(element) {
  const row = element.closest(".task");
  return row ? Number(row.dataset.taskId) : null;
}

function focusTask(taskId) {
  const row = document.querySelector(`.task[data-task-id="${taskId}"] .task-check`);
  if (row) row.focus({ preventScroll: true });
}

function focusAdd() {
  const input = document.getElementById("new-task");
  if (input) input.focus();
}

function closeMoreMenus() {
  for (const wrap of document.querySelectorAll(".more-wrap.open")) {
    wrap.classList.remove("open");
    wrap
      .querySelector('[data-action="more"]')
      ?.setAttribute("aria-expanded", "false");
  }
}

function toggleMoreMenu(button) {
  const wrap = button.closest(".more-wrap");
  if (!wrap) return;
  const willOpen = !wrap.classList.contains("open");
  closeMoreMenus();
  wrap.classList.toggle("open", willOpen);
  button.setAttribute("aria-expanded", String(willOpen));
}

function maybeShowInstallHint() {
  const hint = dom.installHint;
  if (!hint) return;
  const standalone =
    window.matchMedia("(display-mode: standalone)").matches ||
    window.navigator.standalone === true;
  if (standalone) return;
  const ua = navigator.userAgent;
  const isIOS =
    /iPhone|iPad|iPod/.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (!isIOS) return;
  let dismissed = false;
  try {
    dismissed = localStorage.getItem("checklist-install-hint-dismissed") === "1";
  } catch (error) {
    dismissed = false;
  }
  if (!dismissed) hint.hidden = false;
}

function wireEvents() {
  dom.themeToggle.addEventListener("click", toggleTheme);
  dom.brand.addEventListener("click", () => showOverview());
  dom.installButton.addEventListener("click", async () => {
    const event = window.beforeInstallPrompt;
    if (!event) return;
    window.beforeInstallPrompt = null;
    dom.installButton.hidden = true;
    try {
      // prompt() resolves to { outcome, platform }; userChoice is a separate
      // promise on the event, not a property of this result.
      const choice = await event.prompt();
      if (!choice || choice.outcome !== "accepted") {
        toast("You can install later from the browser menu.");
      }
    } catch (error) {
      toast("Install isn’t available right now.");
    }
  });

  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    window.beforeInstallPrompt = event;
    dom.installButton.hidden = false;
  });

  window.addEventListener("appinstalled", () => {
    window.beforeInstallPrompt = null;
    dom.installButton.hidden = true;
    toast("App installed!");
  });

  dom.newListForm.addEventListener("submit", (event) => {
    event.preventDefault();
    createList(dom.newListForm);
  });

  dom.confirmDialog
    .querySelector('[data-action="confirm"]')
    .addEventListener("click", () => dom.confirmDialog.close("confirm"));

  dom.confirmDialog.addEventListener("close", () => {
    if (!confirmResolve) return;
    const resolve = confirmResolve;
    confirmResolve = null;
    resolve(dom.confirmDialog.returnValue === "confirm");
  });

  document.addEventListener("click", (event) => {
    const button = event.target.closest('[data-action="close-dialog"]');
    if (!button) return;
    const dialog = button.closest("dialog");
    if (dialog) dialog.close("cancel");
  });

  // Overflow menus: an inside click (the toggle, or an item) is handled by
  // the main delegation above; anything else closes them.
  document.addEventListener("click", (event) => {
    if (event.target.closest(".more-wrap")) {
      if (event.target.closest(".more-item")) closeMoreMenus();
      return;
    }
    closeMoreMenus();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeMoreMenus();
  });

  dom.installHintClose?.addEventListener("click", () => {
    if (dom.installHint) dom.installHint.hidden = true;
    try {
      localStorage.setItem("checklist-install-hint-dismissed", "1");
    } catch (error) {
      // Private mode: the hint simply reappears next launch.
    }
  });

  dom.main.addEventListener("click", async (event) => {
    const target = event.target.closest("[data-action]");
    if (!target) return;

    switch (target.dataset.action) {
      case "new-list":
        openNewListDialog();
        break;
      case "open-list":
        await openList(Number(target.dataset.listId));
        break;
      case "toggle-edit":
        toggleEdit();
        break;
      case "select-items":
        enterSelection();
        break;
      case "cancel-selection":
        exitSelection();
        break;
      case "select-all":
        selectAllVisible();
        break;
      case "clear-selection":
        clearSelection();
        break;
      case "bulk-category":
        openCategoryDialog([...state.selected]);
        break;
      case "bulk-complete":
        await bulkStatus("completed");
        break;
      case "bulk-reopen":
        await bulkStatus("pending");
        break;
      case "bulk-delete":
        await bulkDelete();
        break;
      case "set-category":
        openCategoryDialog([taskIdOf(target)]);
        break;
      case "share":
        await openShareDialog();
        break;
      case "settings":
        openSettings();
        break;
      case "import":
        openImportPicker();
        break;
      case "reset":
        await resetList();
        break;
      case "more":
        toggleMoreMenu(target);
        break;
      case "delete-list":
        closeMoreMenus();
        await deleteList();
        break;
      case "move-up":
        await moveTask(taskIdOf(target), "up");
        break;
      case "move-down":
        await moveTask(taskIdOf(target), "down");
        break;
      case "delete-task":
        await deleteTask(taskIdOf(target));
        break;
      case "undo-delete":
        await undoDeletes();
        break;
      case "dismiss-undo":
        clearDeleted();
        hideUndoBar();
        break;
      default:
        break;
    }
  });

  dom.main.addEventListener("change", (event) => {
    if (!event.target.classList.contains("task-check")) return;
    const taskId = taskIdOf(event.target);
    if (taskId === null) return;

    if (state.selecting) {
      if (event.target.checked) state.selected.add(taskId);
      else state.selected.delete(taskId);
      updateSelectionUI();
      return;
    }
    toggleTask(taskId);
  });

  dom.main.addEventListener("submit", (event) => {
    if (!event.target.matches('[data-action="add-task"]')) return;
    event.preventDefault();
    addTask(event.target);
  });

  dom.main.addEventListener("input", (event) => {
    if (event.target.id === "new-task") {
      state.draft = event.target.value;
      return;
    }
    if (event.target.id === "task-filter") {
      state.filter = event.target.value;
      // A selection made before filtering should not silently include rows
      // that are now hidden.
      if (state.selecting) state.selected.clear();
      render();
      const input = document.getElementById("task-filter");
      if (input) {
        input.focus();
        const length = input.value.length;
        input.setSelectionRange(length, length);
      }
    }
  });

  // -- drag to reorder (mouse; the arrow buttons remain for touch and keys) --

  dom.main.addEventListener("dragstart", (event) => {
    const row = event.target.closest(".task");
    if (!row || !row.draggable) return;
    state.dragId = Number(row.dataset.taskId);
    row.classList.add("dragging");
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", row.dataset.taskId);
    }
  });

  dom.main.addEventListener("dragover", (event) => {
    if (state.dragId === null) return;
    const row = event.target.closest(".task");
    if (!row || !row.draggable) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    document
      .querySelectorAll(".task.drop-target")
      .forEach((element) => element.classList.remove("drop-target"));
    row.classList.add("drop-target");
  });

  dom.main.addEventListener("dragleave", (event) => {
    const row = event.target.closest(".task");
    if (row) row.classList.remove("drop-target");
  });

  dom.main.addEventListener("drop", (event) => {
    if (state.dragId === null) return;
    const row = event.target.closest(".task");
    if (!row || !row.draggable) return;
    event.preventDefault();
    const dragId = state.dragId;
    state.dragId = null;
    row.classList.remove("drop-target");
    dropTask(dragId, Number(row.dataset.taskId));
  });

  dom.main.addEventListener("dragend", () => {
    state.dragId = null;
    document
      .querySelectorAll(".task.dragging, .task.drop-target")
      .forEach((element) => {
        element.classList.remove("dragging", "drop-target");
      });
  });

  // -- sharing dialog --------------------------------------------------

  dom.shareDialog.addEventListener("click", async (event) => {
    const target = event.target.closest("[data-action]");
    if (!target) return;

    switch (target.dataset.action) {
      case "copy-link":
        await copyInviteLink();
        break;
      case "remove-member": {
        const userId = Number(target.dataset.userId);
        const member = state.members.find((entry) => entry.user_id === userId);
        const confirmed = await confirmAction({
          title: `Remove ${member ? member.name || member.email : "this person"}?`,
          message:
            "They lose access immediately and cannot rejoin with a link until you allow them back.",
          confirmLabel: "Remove",
        });
        if (!confirmed) return;
        try {
          await apiJson(`/api/lists/${state.activeId}/members/${userId}`, {
            method: "DELETE",
          });
          await refreshShareState();
          toast("Access removed");
        } catch (error) {
          toast(error.message);
        }
        break;
      }
      case "unblock-member": {
        const userId = Number(target.dataset.userId);
        try {
          await apiJson(`/api/lists/${state.activeId}/blocks/${userId}`, {
            method: "DELETE",
          });
          await refreshShareState();
          toast("They can rejoin with a valid link");
        } catch (error) {
          toast(error.message);
        }
        break;
      }
      case "revoke-link": {
        const linkId = Number(target.dataset.linkId);
        const confirmed = await confirmAction({
          title: "Revoke this link?",
          message: "Anyone who has not joined yet will not be able to use it.",
          confirmLabel: "Revoke",
        });
        if (!confirmed) return;
        try {
          await apiJson(
            `/api/lists/${state.activeId}/invite-links/${linkId}`,
            { method: "DELETE" }
          );
          state.newInviteUrl = "";
          await refreshShareState();
          toast("Link revoked");
        } catch (error) {
          toast(error.message);
        }
        break;
      }
      default:
        break;
    }
  });

  dom.shareDialog.addEventListener("change", async (event) => {
    const select = event.target.closest('[data-action="member-role"]');
    if (!select) return;
    try {
      await apiJson(
        `/api/lists/${state.activeId}/members/${select.dataset.userId}`,
        { method: "PATCH", body: { role: select.value } }
      );
      await refreshShareState();
      toast("Role updated");
    } catch (error) {
      toast(error.message);
      renderShare();
    }
  });

  dom.shareDialog.addEventListener("close", () => {
    state.newInviteUrl = "";
  });

  dom.inviteForm.addEventListener("submit", (event) => {
    event.preventDefault();
    createInviteLink(dom.inviteForm);
  });

  // -- settings dialog -------------------------------------------------

  dom.settingsForm.addEventListener("submit", (event) => {
    event.preventDefault();
    saveSettings(dom.settingsForm);
  });

  dom.settingsForm.elements.auto_reset.addEventListener(
    "change",
    updateResetTimeVisibility
  );

  dom.importFile.addEventListener("change", () => {
    importList(dom.importFile.files[0]);
  });

  // -- category dialog -------------------------------------------------

  dom.categoryForm.addEventListener("submit", (event) => {
    event.preventDefault();
    applyCategory(dom.categoryForm.elements.category.value);
  });

  dom.categoryDialog.addEventListener("click", (event) => {
    const target = event.target.closest('[data-action="clear-category"]');
    if (!target) return;
    applyCategory("");
  });

  dom.categoryDialog.addEventListener("close", () => {
    state.categoryTargets = [];
  });

  window.addEventListener("online", async () => {
    setOffline(false);
    if (!state.user) return;
    await flushQueue();
    try {
      if (state.activeId !== null) await loadState();
      else await refreshLists();
      render();
      schedulePoll();
    } catch (error) {
      toast(error.message);
    }
  });
  window.addEventListener("offline", () => setOffline(true));

  // A quiet retry: the browser can still think it is online while the origin
  // is down, and the `online` event never fires in that case.
  window.setInterval(() => {
    if (state.queue.length > 0 && !state.flushing) flushQueue();
  }, 15000);

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      state.lastInteraction = Date.now();
      schedulePoll();
    } else {
      stopPolling();
    }
  });

  // Any interaction resets the idle backoff, so an actively used list polls
  // quickly while one left open in the background slows down.
  dom.main.addEventListener("pointerdown", () => {
    state.lastInteraction = Date.now();
  });
  dom.main.addEventListener("keydown", () => {
    state.lastInteraction = Date.now();
  });

  window.addEventListener("popstate", () => {
    const wanted = routeFromHash();
    if (wanted !== null) openList(wanted, { push: false });
    else showOverview({ push: false });
  });
}

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;

  const register = () => {
    // require-trusted-types-for treats serviceWorker.register as a script-URL
    // sink. The policy is deliberately a pass-through: the URL is a constant
    // in this file, and keeping the directive means any future dynamic script
    // URL has to make the same decision explicitly.
    let url = "/sw.js";
    if (window.trustedTypes) {
      const policy = window.trustedTypes.createPolicy("checklist", {
        createScriptURL: (value) => value,
      });
      url = policy.createScriptURL(url);
    }
    navigator.serviceWorker.register(url).catch((error) => {
      console.warn("Service worker registration failed:", error);
    });
  };

  // boot() awaits /api/me, which can easily outlast the load event. Waiting
  // for an event that has already fired would silently never register.
  if (document.readyState === "complete") register();
  else window.addEventListener("load", register, { once: true });
}

// ---------------------------------------------------------------------- boot

async function loadMe() {
  const data = await apiJson("/api/me");
  state.user = data.user || null;
  state.csrf = data.csrf || "";
  state.accounts = Array.isArray(data.accounts) ? data.accounts : [];
}

async function loadProviders() {
  try {
    const data = await apiJson("/auth/providers");
    state.providers = Array.isArray(data.providers) ? data.providers : [];
  } catch (error) {
    // Offline or the endpoint is unavailable; renderAuth falls back to a
    // single compatible link.
    state.providers = [];
  }
  state.providersLoaded = true;
}

async function boot() {
  state.clientId = loadClientId();
  state.queue = loadQueue();
  applyStoredTheme();
  // Enable the colour transition only once the stored theme is in place.
  requestAnimationFrame(() => document.body.classList.add("theme-ready"));
  wireEvents();
  maybeShowInstallHint();
  setOffline(!navigator.onLine);
  render();

  try {
    await loadMe();
  } catch (error) {
    // Offline on first load: show the welcome screen and the banner.
  }
  await loadProviders();
  render();

  if (state.user) {
    try {
      await refreshLists();
    } catch (error) {
      toast(error.message);
    }
    const wanted = routeFromHash();
    if (wanted !== null) await openList(wanted, { push: false });
    else render();

    if (state.queue.length > 0) flushQueue();
  }

  registerServiceWorker();
}

boot();
