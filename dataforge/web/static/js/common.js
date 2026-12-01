// Shared helpers. User and file data is only ever written with textContent, never innerHTML.

export const $ = (id) => document.getElementById(id);

// The app may live under a prefix (e.g. /dataforge on IIS); the server tells us via <body data-root>.
export const ROOT = (document.body.dataset.root || "").replace(/\/$/, "");

export function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

export class ApiError extends Error {
  constructor(message, status, data) {
    super(message);
    this.status = status;
    this.data = data || {};
  }
}

export async function api(method, path, body) {
  const options = { method, headers: { "X-Requested-With": "fetch" } };
  if (body instanceof FormData) {
    options.body = body;
  } else if (body !== undefined) {
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  const res = await fetch(ROOT + path, options);
  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) {
    // IIS answers an over-size upload itself, with an HTML 404.13 page.
    const fallback = res.status === 404 && body instanceof FormData
      ? "The server refused the upload — the file is probably larger than its limit."
      : `${res.status} ${res.statusText}`;
    throw new ApiError((data && data.error) || fallback, res.status, data);
  }
  return data;
}

// POST a FormData with upload progress (fetch can't report it). onProgress gets
// {phase: "upload", loaded, total} while sending, then {phase: "processing"} once the server has it all.
export function sendFile(path, form, { onProgress, signal } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", ROOT + path);
    xhr.setRequestHeader("X-Requested-With", "fetch");
    xhr.upload.addEventListener("progress", (e) => {
      onProgress?.({ phase: "upload", loaded: e.loaded, total: e.lengthComputable ? e.total : null });
    });
    xhr.upload.addEventListener("load", () => onProgress?.({ phase: "processing" }));
    xhr.addEventListener("load", () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      if (xhr.status >= 200 && xhr.status < 300) return resolve(data);
      const fallback = xhr.status === 404
        ? "The server refused the upload — the file is probably larger than its limit."
        : `${xhr.status} ${xhr.statusText}`;
      reject(new ApiError((data && data.error) || fallback, xhr.status, data));
    });
    xhr.addEventListener("error", () => reject(new ApiError("The upload failed — check the connection and try again.", 0)));
    xhr.addEventListener("abort", () => reject(new ApiError("Upload cancelled.", 0, { cancelled: true })));
    signal?.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(form);
  });
}

// Show that a button's action is running: spinner, optional label, no second click.
export function setBusy(button, busy, label) {
  if (!button) return;
  if (busy) {
    if (button.dataset.idleLabel === undefined) button.dataset.idleLabel = button.textContent;
    if (label) button.textContent = label;
  } else if (button.dataset.idleLabel !== undefined) {
    button.textContent = button.dataset.idleLabel;
    delete button.dataset.idleLabel;
  }
  button.classList.toggle("is-loading", busy);
  button.disabled = busy;
  if (busy) button.setAttribute("aria-busy", "true");
  else button.removeAttribute("aria-busy");
}

// A small "loading" line: spinner + text, for notes under fields.
export function loadingNote(node, text) {
  node.className = "field__note";
  node.replaceChildren(make("span", "spinner"), text);
}

export const fmt = (n) => (n === null || n === undefined ? "—" : Number(n).toLocaleString());

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDuration(seconds) {
  if (seconds === null || seconds === undefined) return "—";
  if (seconds < 1) return "<1 s";
  if (seconds < 60) return `${Math.round(seconds)} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} m ${Math.round(seconds % 60)} s`;
  return `${Math.floor(seconds / 3600)} h ${Math.round((seconds % 3600) / 60)} m`;
}

export function relativeTime(iso) {
  const then = new Date(iso);
  const minutes = Math.round((Date.now() - then.getTime()) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return then.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

// ── Storage that never throws (private windows, blocked site data) ──

export function stored(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch { /* storage unavailable */ }
  return null;
}

// ── Toasts ─────────────────────────────────────────────

export function toast(message, kind = "success", ms = 4200) {
  const host = $("toasts");
  if (!host) return;
  const node = make("div", `toast${kind === "success" ? "" : ` is-${kind}`}`, message);
  host.append(node);
  setTimeout(() => {
    node.classList.add("is-leaving");
    setTimeout(() => node.remove(), 220);
  }, ms);
}

// A toast that survives one page reload (e.g. "Settings saved" after the page refreshes).
export function flashAfterReload(message, kind = "success") {
  try { sessionStorage.setItem("dataforge.flash", JSON.stringify({ message, kind })); } catch { /* ignore */ }
}

function showFlash() {
  let flash = null;
  try {
    flash = JSON.parse(sessionStorage.getItem("dataforge.flash") || "null");
    sessionStorage.removeItem("dataforge.flash");
  } catch { /* ignore */ }
  if (flash && flash.message) toast(flash.message, flash.kind);
}

// ── Confirmation dialog ────────────────────────────────

// Resolves true when the person confirms. Builds a <dialog> on first use.
export function confirmAction({ title, body, confirm = "Confirm", danger = true }) {
  let dialog = $("confirm-action");
  if (!dialog) {
    dialog = make("dialog", "confirm");
    dialog.id = "confirm-action";
    dialog.setAttribute("aria-labelledby", "confirm-action-title");
    document.body.append(dialog);
  }
  const form = make("form");
  form.method = "dialog";
  const heading = make("h2", "confirm__title", title);
  heading.id = "confirm-action-title";
  if (!danger) heading.style.color = "var(--iron)";
  const cancelBtn = make("button", "btn btn--secondary", "Cancel");
  cancelBtn.value = "cancel";
  cancelBtn.autofocus = true;
  const okBtn = make("button", danger ? "btn btn--danger" : "btn btn--primary", confirm);
  okBtn.value = "confirm";
  const actions = make("div", "confirm__actions");
  actions.append(cancelBtn, okBtn);
  form.append(heading, make("p", "confirm__body", body), actions);
  dialog.replaceChildren(form);

  if (typeof dialog.showModal !== "function") return Promise.resolve(window.confirm(`${title}\n\n${body}`));
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "confirm"), { once: true });
  });
}

// ── Theme switch (top bar) ─────────────────────────────

const THEME_KEY = "dataforge.theme";

const THEMES = ["system", "light", "dark"];

function currentThemeChoice() {
  const saved = stored(THEME_KEY);
  if (THEMES.includes(saved)) return saved;
  return document.documentElement.dataset.defaultTheme || "system";
}

export function applyTheme(choice, remember = true) {
  const root = document.documentElement;
  if (choice !== "system" && THEMES.includes(choice)) root.dataset.theme = choice;
  else delete root.dataset.theme;
  if (remember) stored(THEME_KEY, choice);
  document.querySelectorAll("#theme-switch [data-theme-value]").forEach((b) => {
    b.setAttribute("aria-checked", String(b.dataset.themeValue === choice));
    b.tabIndex = b.dataset.themeValue === choice ? 0 : -1;
  });
}

function initThemeSwitch() {
  const group = $("theme-switch");
  if (!group) return;
  const buttons = [...group.querySelectorAll("[data-theme-value]")];
  applyTheme(currentThemeChoice(), false);
  buttons.forEach((b, i) => {
    b.addEventListener("click", () => applyTheme(b.dataset.themeValue));
    b.addEventListener("keydown", (e) => {
      const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
      if (!step) return;
      e.preventDefault();
      const next = buttons[(i + step + buttons.length) % buttons.length];
      applyTheme(next.dataset.themeValue);
      next.focus();
    });
  });
}

// ── Sidebar: how many imports are running right now ────

let badgeTimer = null;

async function watchRunningImports() {
  const badge = $("running-badge");
  if (!badge) return;
  clearTimeout(badgeTimer);
  try {
    const { jobs } = await api("GET", "/api/imports");
    badge.hidden = !jobs.length;
    badge.textContent = jobs.length;
    badge.title = `${jobs.length} ${jobs.length === 1 ? "import" : "imports"} running now`;
    // Poll only while something runs; a page that starts an import calls this again.
    if (jobs.length) badgeTimer = setTimeout(watchRunningImports, 4000);
  } catch { /* not important enough to report */ }
}
export const refreshRunningBadge = watchRunningImports;

// ── Sidebar: labels, or icons only ─────────────────────

const SIDEBAR_KEY = "dataforge.sidebar";
const LAPTOP = window.matchMedia("(max-width: 1280px)");

// Icons only when the person chose that, or by default on laptop-width windows.
function applySidebar() {
  const saved = stored(SIDEBAR_KEY);
  const compact = saved === "collapsed" || (saved !== "expanded" && LAPTOP.matches);
  document.documentElement.classList.toggle("sidebar-compact", compact);
  const toggle = $("sidebar-toggle");
  if (!toggle) return;
  const label = compact ? "Expand the sidebar" : "Collapse the sidebar";
  toggle.setAttribute("aria-label", label);
  toggle.title = label;
  toggle.setAttribute("aria-expanded", String(!compact));
}

function initSidebar() {
  const toggle = $("sidebar-toggle");
  if (!toggle) return;
  toggle.addEventListener("click", () => {
    const compact = document.documentElement.classList.contains("sidebar-compact");
    stored(SIDEBAR_KEY, compact ? "expanded" : "collapsed");
    applySidebar();
  });
  LAPTOP.addEventListener("change", applySidebar);
  applySidebar();
}

initThemeSwitch();
initSidebar();
showFlash();
watchRunningImports();
