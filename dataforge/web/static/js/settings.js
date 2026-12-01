// Settings page: one section at a time, edits saved to .env (save bar, validation), connection test,
// maintenance tools.
import { $, ApiError, api, confirmAction, flashAfterReload, fmt, formatBytes, make, setBusy, stored, toast } from "./common.js";

const page = $("settings-page");
const editable = page.dataset.editable === "true";
const form = $("settings-form");
const rows = [...form.querySelectorAll(".setting")];
const byKey = new Map(rows.map((r) => [r.dataset.key, r]));
const panes = [...form.querySelectorAll(".spane")];
const navItems = [...document.querySelectorAll(".snav__item")];
const groupOf = (row) => row.closest("[data-group]")?.dataset.group;
const inputOf = (row) => row.querySelector("input, select");
const secretsToClear = new Set();

const el = {
  savebar: $("savebar"), saveCount: $("savebar-count"), saveNote: $("savebar-note"), save: $("save"), discard: $("discard"),
  connTest: $("conn-test"), connStatus: $("conn-status"), connDot: $("conn-dot"), connInfo: $("conn-info"),
  showKeys: $("show-keys"),
};

// ── Sections ───────────────────────────────────────────

let maintenanceLoaded = false;

function showSection(id, { remember = true, focus = false } = {}) {
  const pane = panes.find((p) => p.id === id) || panes[0];
  panes.forEach((p) => { p.hidden = p !== pane; });
  navItems.forEach((a) => {
    const on = a.dataset.section === pane.id;
    a.classList.toggle("is-current", on);
    if (on) a.setAttribute("aria-current", "true");
    else a.removeAttribute("aria-current");
  });
  if (remember) history.replaceState(null, "", `#${pane.id}`);
  if (pane.id === "maintenance" && !maintenanceLoaded) {
    maintenanceLoaded = true;
    loadMaintenance();
    loadLog();
  }
  const top = document.querySelector(".settings").getBoundingClientRect().top + window.scrollY - 12;
  if (window.scrollY > top) window.scrollTo({ top });
  if (focus) pane.querySelector(".spane__title")?.focus({ preventScroll: true });
}

function sectionFromHash() {
  const id = (location.hash || "").replace(/^#(group-)?/, "");
  return { connection: "database" }[id] || id;
}

// ── Values and changes ─────────────────────────────────

function readValue(row) {
  if (row.dataset.kind === "toggle") return inputOf(row).checked ? "true" : "false";
  if (row.dataset.kind === "choice") return row.querySelector("input:checked")?.value ?? "";
  return inputOf(row).value;
}

function writeValue(row, value) {
  if (row.dataset.kind === "toggle") inputOf(row).checked = value === "true";
  else if (row.dataset.kind === "choice") row.querySelectorAll("input").forEach((r) => { r.checked = r.value === value; });
  else inputOf(row).value = value;
}

const initial = new Map(rows.map((r) => [r.dataset.key, readValue(r)]));

// Only what changed is sent. A secret is sent when typed (or null to remove it); empty keeps the saved one.
function changes(keys = null) {
  const values = {};
  for (const row of rows) {
    const key = row.dataset.key;
    if ((keys && !keys.has(key)) || row.classList.contains("is-locked") || !editable) continue;
    if (row.dataset.kind === "secret") {
      if (secretsToClear.has(key)) values[key] = null;
      else if (inputOf(row).value !== "") values[key] = inputOf(row).value;
    } else if (readValue(row) !== initial.get(key)) {
      values[key] = readValue(row);
    }
  }
  return values;
}

function decorate() {
  for (const row of rows) {
    if (row.dataset.kind === "range") row.querySelector("output").textContent = `${Math.round(Number(inputOf(row).value) * 100)}%`;
    if (row.dataset.showIfKey) {
      const control = byKey.get(row.dataset.showIfKey);
      row.hidden = !!control && readValue(control) !== row.dataset.showIfValue;
    }
  }
}

function refresh() {
  decorate();
  const changed = Object.keys(changes());
  const dirty = new Set(changed);
  for (const row of rows) row.classList.toggle("is-dirty", dirty.has(row.dataset.key));
  navItems.forEach((a) => {
    a.classList.toggle("is-dirty", rows.some((r) => dirty.has(r.dataset.key) && groupOf(r) === a.dataset.group));
  });
  el.savebar.hidden = !changed.length;
  el.saveCount.textContent = `${changed.length} unsaved ${changed.length === 1 ? "change" : "changes"}`;
  el.saveNote.textContent = changed.some((k) => byKey.get(k)?.dataset.restart)
    ? "Folder and URL changes apply after a restart; the rest right away."
    : "Applied as soon as you save.";
}

function clearErrors() {
  for (const row of rows) {
    row.classList.remove("is-invalid");
    const p = row.querySelector(".setting__error");
    p.hidden = true;
    p.textContent = "";
  }
}

function showError(err) {
  const field = err instanceof ApiError ? err.data.field : "";
  const row = field && byKey.get(field);
  if (row) {
    showSection(groupOf(row));
    row.closest("details")?.setAttribute("open", "");
    row.hidden = false;
    row.classList.add("is-invalid");
    const p = row.querySelector(".setting__error");
    p.textContent = err.message;
    p.hidden = false;
    row.scrollIntoView({ block: "center", behavior: "smooth" });
    inputOf(row).focus({ preventScroll: true });
  }
  toast(err.message, "error", 7000);
}

// ── Save / discard ─────────────────────────────────────

let leaving = false;

async function save(e) {
  e.preventDefault();
  const values = changes();
  if (!editable || !Object.keys(values).length) return;
  clearErrors();
  setBusy(el.save, true, "Saving…");
  el.discard.disabled = true;
  try {
    const res = await api("PUT", "/api/settings", { values });
    const restart = res.restart_required || [];
    flashAfterReload(
      restart.length ? `Saved. Restart DataForge to apply ${restart.join(", ")}.` : "Settings saved and applied.",
      restart.length ? "warning" : "success",
    );
    leaving = true;
    location.reload();
  } catch (err) {
    showError(err);
    setBusy(el.save, false);
    el.discard.disabled = false;
  }
}

function discard() {
  for (const row of rows) {
    writeValue(row, initial.get(row.dataset.key));
    if (row.dataset.kind === "secret") setSecretCleared(row, false);
  }
  secretsToClear.clear();
  clearErrors();
  refresh();
}

function setSecretCleared(row, cleared) {
  const input = inputOf(row);
  const button = row.querySelector("[data-clear-secret]");
  input.disabled = cleared;
  input.value = "";
  input.placeholder = cleared ? "Will be removed when you save" : input.dataset.placeholder;
  if (button) button.textContent = cleared ? "Undo" : "Remove";
}

// ── Connection test ────────────────────────────────────

const databaseKeys = new Set(rows.filter((r) => groupOf(r) === "database").map((r) => r.dataset.key));

async function testConnection() {
  const values = changes(databaseKeys);
  const unsaved = Object.keys(values).length > 0;
  setBusy(el.connTest, true, "Testing…");
  el.connDot.className = "conn__dot is-pending";
  el.connStatus.textContent = unsaved ? "Connecting with the values in the form…" : "Connecting…";
  el.connInfo.hidden = true;
  clearErrors();
  try {
    const res = await api("POST", "/api/settings/test-connection", unsaved ? { values } : {});
    if (res.ok) {
      el.connDot.className = "conn__dot is-ok";
      el.connStatus.textContent = `Connected in ${fmt(res.elapsed_ms)} ms${unsaved ? " using the unsaved values — save to keep them." : "."}`;
      const items = [
        ["Server", res.info.server], ["Database", res.info.database], ["Signed in as", res.info.login],
        ["Version", `SQL Server ${res.info.version}`], ["Edition", res.info.edition],
      ];
      el.connInfo.replaceChildren(...items.map(([k, v]) => {
        const wrap = make("div");
        wrap.append(make("dt", null, k), make("dd", "mono", v ?? "—"));
        return wrap;
      }));
      el.connInfo.hidden = false;
    } else {
      el.connDot.className = "conn__dot is-error";
      el.connStatus.textContent = res.error;
    }
  } catch (err) {
    el.connDot.className = "conn__dot is-error";
    el.connStatus.textContent = err.message;
    if (err instanceof ApiError && err.data.field) showError(err);
  } finally {
    setBusy(el.connTest, false);
  }
}

// ── Maintenance ────────────────────────────────────────

const LINE_CLASS = [[/\[(ERROR|CRITICAL)\]/, "is-error"], [/\[WARNING\]/, "is-warn"], [/\[DEBUG\]/, "is-debug"]];

async function loadMaintenance() {
  try {
    const m = await api("GET", "/api/maintenance");
    $("mt-uploads").textContent = fmt(m.uploads.count);
    $("mt-uploads-label").textContent =
      `stored uploads · ${formatBytes(m.uploads.bytes)} · removed after ${m.uploads.retention_hours} h${m.uploads.in_use ? ` · ${m.uploads.in_use} in use` : ""}`;
    $("mt-purge").disabled = m.uploads.count - m.uploads.in_use <= 0;
    $("mt-history").textContent = fmt(m.history.count);
    $("mt-clear").disabled = !m.history.count;
    $("mt-log").textContent = formatBytes(m.log.bytes);
    $("log-path").textContent = m.log.path;
  } catch (err) {
    toast(`Couldn't load maintenance details: ${err.message}`, "error");
  }
}

async function loadLog() {
  const view = $("logview");
  const level = $("log-level").value;
  view.classList.add("is-loading");
  setBusy($("log-refresh"), true);
  try {
    const res = await api("GET", `/api/maintenance/logs?lines=400${level ? `&level=${level}` : ""}`);
    view.replaceChildren(...res.lines.map((line) => {
      const match = LINE_CLASS.find(([pattern]) => pattern.test(line));
      return make("span", match ? match[1] : null, `${line}\n`);
    }));
    view.scrollTop = view.scrollHeight;
  } catch (err) {
    view.replaceChildren(make("span", "is-error", err.message));
  } finally {
    view.classList.remove("is-loading");
    setBusy($("log-refresh"), false);
  }
}

async function purgeUploads() {
  const ok = await confirmAction({
    title: "Delete stored uploads?",
    body: "Files uploaded but not imported yet are deleted. Anyone part-way through an import will need to choose their file again. Imports that are running now are not affected.",
    confirm: "Delete uploads",
  });
  if (!ok) return;
  setBusy($("mt-purge"), true, "Deleting…");
  try {
    const { removed } = await api("DELETE", "/api/maintenance/uploads");
    toast(`Deleted ${fmt(removed)} stored ${removed === 1 ? "upload" : "uploads"}.`);
  } catch (err) {
    toast(err.message, "error");
  } finally {
    setBusy($("mt-purge"), false);
    loadMaintenance();
  }
}

async function clearHistory() {
  const ok = await confirmAction({
    title: "Clear the import history?",
    body: "Every entry on the History page is permanently deleted. Export it as CSV from the History page first if you need a record.",
    confirm: "Clear history",
  });
  if (!ok) return;
  setBusy($("mt-clear"), true, "Clearing…");
  try {
    const { removed } = await api("DELETE", "/api/maintenance/history");
    toast(`Cleared ${fmt(removed)} history ${removed === 1 ? "entry" : "entries"}.`);
  } catch (err) {
    toast(err.message, "error");
  } finally {
    setBusy($("mt-clear"), false);
    loadMaintenance();
  }
}

// ── Events ─────────────────────────────────────────────

form.addEventListener("input", (e) => {
  const row = e.target.closest(".setting");
  if (row?.classList.contains("is-invalid")) {
    row.classList.remove("is-invalid");
    row.querySelector(".setting__error").hidden = true;
  }
  refresh();
});
form.addEventListener("change", refresh);
form.addEventListener("submit", save);
el.discard.addEventListener("click", discard);
el.connTest?.addEventListener("click", testConnection);
form.querySelectorAll("[data-clear-secret]").forEach((button) => {
  button.addEventListener("click", () => {
    const row = button.closest(".setting");
    const key = row.dataset.key;
    const cleared = !secretsToClear.has(key);
    if (cleared) secretsToClear.add(key);
    else secretsToClear.delete(key);
    setSecretCleared(row, cleared);
    refresh();
  });
});
navItems.forEach((a) => a.addEventListener("click", (e) => {
  e.preventDefault();
  showSection(a.dataset.section, { focus: true });
}));
window.addEventListener("hashchange", () => showSection(sectionFromHash(), { remember: false }));
window.addEventListener("beforeunload", (e) => {
  if (!leaving && Object.keys(changes()).length) e.preventDefault();
});

// "Show .env names": the variable behind each setting, for people who also edit the file.
el.showKeys.checked = stored("dataforge.showKeys") === "true";
document.documentElement.classList.toggle("show-keys", el.showKeys.checked);
el.showKeys.addEventListener("change", () => {
  document.documentElement.classList.toggle("show-keys", el.showKeys.checked);
  stored("dataforge.showKeys", el.showKeys.checked ? "true" : null);
});

if ($("maintenance")) {
  $("mt-purge").addEventListener("click", purgeUploads);
  $("mt-clear").addEventListener("click", clearHistory);
  $("log-refresh").addEventListener("click", loadLog);
  $("log-level").addEventListener("change", loadLog);
}

showSection(sectionFromHash(), { remember: false });
refresh();
