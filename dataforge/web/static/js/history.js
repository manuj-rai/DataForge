// History page: recent imports from /api/history (filtered by result and text), plus imports
// still running on the server, which update live and move into the history when they finish.
import { $, api, fmt, formatDuration, make, relativeTime, setBusy } from "./common.js";
import { clock, insertStats } from "./progress.js";

const RUNNING_POLL_MS = 1500;
const STATES = {
  succeeded: ["Imported", "exact"],
  partial: ["Some rows rejected", "fuzzy"],
  failed: ["Failed", "dupe"],
};
const STAGE_TEXT = { queued: "Starting", read: "Reading the file", connect: "Connecting", prepare: "Preparing the table", insert: "Inserting" };
const FILTERS = [
  ["all", "All", () => true],
  ["succeeded", "Imported", (e) => e.state === "succeeded"],
  ["partial", "Some rows rejected", (e) => e.state === "partial"],
  ["failed", "Failed", (e) => e.state === "failed"],
];

let entries = [];
let running = [];
let stateFilter = "all";
let runningTimer = null;
const refreshButton = $("history-refresh");

function stat(label, value, kind) {
  const box = make("div", "stat");
  box.append(make("span", `stat__value num${kind ? ` is-${kind}` : ""}`, value), make("span", "stat__label", label));
  return box;
}

function modeCell(mode) {
  return make("td", mode === "replace" ? "is-danger" : null, mode === "replace" ? "Replace" : "Append");
}

function row(entry) {
  const tr = make("tr");
  const when = make("td", "num", relativeTime(entry.started_at));
  when.title = new Date(entry.started_at).toLocaleString();

  const file = make("td", "is-file", entry.file_name);
  file.title = entry.file_name;

  const table = make("td", "mono", entry.table_name);
  if (entry.table_created) table.append(" ", make("span", "tag tag--new", "new"));

  const rows = make("td", "num is-num", fmt(entry.rows_imported));
  if (entry.rows_failed) rows.append(make("span", "is-sub", `${fmt(entry.rows_failed)} rejected`));

  const [label, kind] = STATES[entry.state] || [entry.state, "skip"];
  const result = make("td");
  result.append(make("span", `badge badge--${kind}`, label));
  if (entry.error) {
    const err = make("span", "is-sub is-error", entry.error);
    err.title = entry.error;
    result.append(err);
  }

  tr.append(when, file, table, modeCell(entry.mode), rows, make("td", "num is-num", formatDuration(entry.duration_s)), result);
  return tr;
}

function runningRow(job) {
  const s = insertStats(job);
  const tr = make("tr", "is-running");
  const file = make("td", "is-file", job.file_name);
  file.title = job.file_name;

  const rows = make("td", "num is-num", s.total ? `${fmt(s.done)} / ${fmt(s.total)}` : "—");
  const bar = make("span", "mini-progress");
  const fill = make("i");
  fill.style.transform = `scaleX(${s.fraction ?? 0})`;
  bar.append(fill);
  rows.append(bar);

  const result = make("td");
  const badge = make("span", "badge badge--running");
  badge.append(make("span", "spinner"), s.fraction !== null ? `Importing · ${Math.floor(s.fraction * 100)}%` : STAGE_TEXT[job.stage] || "Working");
  result.append(badge);
  if (job.rows_failed) result.append(make("span", "is-sub", `${fmt(job.rows_failed)} rejected so far`));

  tr.append(make("td", "num", "now"), file, make("td", "mono", job.table_name), modeCell(job.mode), rows,
    make("td", "num is-num", clock(job.elapsed_s)), result);
  return tr;
}

function showEmpty(title, body) {
  $("history-empty").hidden = false;
  $("history-empty-title").textContent = title;
  $("history-empty-body").textContent = body;
}

function renderFilters(matchingText) {
  $("history-states").replaceChildren(...FILTERS.map(([id, label, test]) => {
    const b = make("button", "filter" + (id === "failed" && matchingText.some((e) => e.state === "failed") ? " filter--attention" : ""));
    b.type = "button";
    b.setAttribute("aria-pressed", String(stateFilter === id));
    b.append(label, make("span", "filter__count", matchingText.filter(test).length));
    b.addEventListener("click", () => { stateFilter = id; render(); });
    return b;
  }));
}

function render() {
  const query = $("history-search").value.trim().toLowerCase();
  const matches = (e) => !query || `${e.file_name} ${e.table_name}`.toLowerCase().includes(query);
  const matchingText = entries.filter(matches);
  const test = FILTERS.find(([id]) => id === stateFilter)[2];
  const visible = matchingText.filter(test);
  const live = stateFilter === "all" ? running.filter(matches) : [];

  $("history-wrap").removeAttribute("aria-busy");
  $("history-stats").hidden = !entries.length && !running.length;
  $("history-filters").hidden = !entries.length;
  $("history-wrap").hidden = !visible.length && !live.length;
  $("history-empty").hidden = !!(visible.length || live.length);

  if (entries.length) renderFilters(matchingText);
  if (entries.length || running.length) {
    const ok = visible.filter((e) => e.state !== "failed");
    const failed = visible.length - ok.length;
    const stats = [
      stat(query || stateFilter !== "all" ? "matching imports" : "imports", fmt(visible.length)),
      stat("rows imported", fmt(ok.reduce((sum, e) => sum + (e.rows_imported || 0), 0))),
      stat("failed", fmt(failed), failed ? "error" : null),
    ];
    if (running.length) stats.unshift(stat("running now", fmt(running.length)));
    $("history-stats").replaceChildren(...stats);
  }

  if (!entries.length && !running.length) {
    return showEmpty("No imports yet", "Imports you run appear here with their result, so there's a record of what went where.");
  }
  if (!visible.length && !live.length) {
    return showEmpty("No matches", query ? `Nothing here matches “${query}”.` : "No imports with this result.");
  }
  $("history-body").replaceChildren(...live.map(runningRow), ...visible.map(row));
}

// While imports run, poll them; when one disappears it has finished, so reload the history too.
function scheduleRunning() {
  clearTimeout(runningTimer);
  if (running.length) runningTimer = setTimeout(refreshRunning, RUNNING_POLL_MS);
}

async function refreshRunning() {
  try {
    const before = running.map((j) => j.id);
    ({ jobs: running } = await api("GET", "/api/imports"));
    if (before.some((id) => !running.some((j) => j.id === id))) {
      ({ entries } = await api("GET", "/api/history?limit=500"));
    }
    render();
  } catch { /* keep showing the last state; try again */ }
  scheduleRunning();
}

async function load() {
  setBusy(refreshButton, true);
  try {
    const [history, live] = await Promise.all([api("GET", "/api/history?limit=500"), api("GET", "/api/imports")]);
    entries = history.entries;
    running = live.jobs;
    render();
    scheduleRunning();
  } catch (e) {
    $("history-wrap").hidden = true;
    showEmpty("Couldn't load history", e.message);
  } finally {
    setBusy(refreshButton, false);
  }
}

$("history-search").addEventListener("input", render);
refreshButton.addEventListener("click", load);
load();
