// Settings page: edit .env-backed settings (save bar, validation), connection test, maintenance tools.
import { $, ApiError, api, confirmAction, flashAfterReload, fmt, formatBytes, make, toast } from "./common.js";

const page = $("settings-page");
const editable = page.dataset.editable === "true";
const form = $("settings-form");
const rows = [...form.querySelectorAll(".setting")];
const byKey = new Map(rows.map((r) => [r.dataset.key, r]));
const groupOf = (row) => row.closest("[data-group]")?.dataset.group;
const inputOf = (row) => row.querySelector("input, select");
const secretsToClear = new Set();

const el = {
  savebar: $("savebar"), saveCount: $("savebar-count"), saveNote: $("savebar-note"), save: $("save"), discard: $("discard"),
  connTest: $("conn-test"), connStatus: $("conn-status"), connDot: $("conn-dot"), connInfo: $("conn-info"),
};

// ── Values and changes ─────────────────────────────────

function readValue(row) {
  const input = inputOf(row);
  return row.dataset.kind === "toggle" ? (input.checked ? "true" : "false") : input.value;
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
    const input = inputOf(row);
    if (row.dataset.kind === "range") row.querySelector("output").textContent = `${Math.round(Number(input.value) * 100)}%`;
    if (row.dataset.kind === "toggle") row.querySelector(".switch__text").textContent = input.checked ? "On" : "Off";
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
  document.querySelectorAll(".toc__link[data-group]").forEach((link) => {
    link.classList.toggle("is-dirty", rows.some((r) => dirty.has(r.dataset.key) && groupOf(r) === link.dataset.group));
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
  el.save.disabled = true;
  el.save.textContent = "Saving…";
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
    el.save.disabled = false;
    el.save.textContent = "Save changes";
  }
}

function discard() {
  for (const row of rows) {
    const input = inputOf(row);
    if (row.dataset.kind === "toggle") input.checked = initial.get(row.dataset.key) === "true";
    else input.value = initial.get(row.dataset.key);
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
  el.connTest.disabled = true;
  el.connTest.textContent = "Testing…";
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
    el.connTest.disabled = false;
    el.connTest.textContent = "Test connection";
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
  try {
    const res = await api("GET", `/api/maintenance/logs?lines=400${level ? `&level=${level}` : ""}`);
    view.replaceChildren(...res.lines.map((line) => {
      const match = LINE_CLASS.find(([pattern]) => pattern.test(line));
      return make("span", match ? match[1] : null, `${line}\n`);
    }));
    view.scrollTop = view.scrollHeight;
  } catch (err) {
    view.replaceChildren(make("span", "is-error", err.message));
  }
}

async function purgeUploads() {
  const ok = await confirmAction({
    title: "Delete stored uploads?",
    body: "Files uploaded but not imported yet are deleted. Anyone part-way through an import will need to choose their file again. Imports that are running now are not affected.",
    confirm: "Delete uploads",
  });
  if (!ok) return;
  try {
    const { removed } = await api("DELETE", "/api/maintenance/uploads");
    toast(`Deleted ${fmt(removed)} stored ${removed === 1 ? "upload" : "uploads"}.`);
    loadMaintenance();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function clearHistory() {
  const ok = await confirmAction({
    title: "Clear the import history?",
    body: "Every entry on the History page is permanently deleted. Export it as CSV from the History page first if you need a record.",
    confirm: "Clear history",
  });
  if (!ok) return;
  try {
    const { removed } = await api("DELETE", "/api/maintenance/history");
    toast(`Cleared ${fmt(removed)} history ${removed === 1 ? "entry" : "entries"}.`);
    loadMaintenance();
  } catch (err) {
    toast(err.message, "error");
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
el.connTest.addEventListener("click", testConnection);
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
window.addEventListener("beforeunload", (e) => {
  if (!leaving && Object.keys(changes()).length) e.preventDefault();
});

if ($("maintenance")) {
  $("mt-purge").addEventListener("click", purgeUploads);
  $("mt-clear").addEventListener("click", clearHistory);
  $("log-refresh").addEventListener("click", loadLog);
  $("log-level").addEventListener("change", loadLog);
  loadMaintenance();
  loadLog();
}

refresh();
