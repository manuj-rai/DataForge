// History page: recent imports from /api/history, with a client-side filter.
import { $, api, fmt, formatDuration, make, relativeTime } from "./common.js";

const STATES = {
  succeeded: ["Imported", "exact"],
  partial: ["Some rows rejected", "fuzzy"],
  failed: ["Failed", "dupe"],
};

let entries = [];

function stat(label, value, kind) {
  const box = make("div", "stat");
  box.append(make("span", `stat__value num${kind ? ` is-${kind}` : ""}`, value), make("span", "stat__label", label));
  return box;
}

function row(entry) {
  const tr = make("tr");
  const when = make("td", "num", relativeTime(entry.started_at));
  when.title = new Date(entry.started_at).toLocaleString();

  const file = make("td", "is-file", entry.file_name);
  file.title = entry.file_name;

  const table = make("td", "mono", entry.table_name);
  if (entry.table_created) table.append(" ", make("span", "tag tag--new", "new"));

  const modeCell = make("td", entry.mode === "replace" ? "is-danger" : null, entry.mode);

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

  tr.append(when, file, table, modeCell, rows, make("td", "num is-num", formatDuration(entry.duration_s)), result);
  return tr;
}

function showEmpty(title, body) {
  $("history-empty").hidden = false;
  $("history-empty-title").textContent = title;
  $("history-empty-body").textContent = body;
}

function render() {
  const query = $("history-search").value.trim().toLowerCase();
  const visible = query
    ? entries.filter((e) => `${e.file_name} ${e.table_name}`.toLowerCase().includes(query))
    : entries;

  $("history-stats").hidden = !entries.length;
  $("history-wrap").hidden = !visible.length;
  $("history-empty").hidden = !!visible.length;

  if (!entries.length) return showEmpty("No imports yet", "Imports you run appear here with their result, so there's a record of what went where.");
  if (!visible.length) return showEmpty("No matches", `Nothing in the history matches “${query}”.`);

  const ok = visible.filter((e) => e.state !== "failed");
  const failed = visible.length - ok.length;
  $("history-stats").replaceChildren(
    stat(query ? "matching imports" : "imports", fmt(visible.length)),
    stat("rows imported", fmt(ok.reduce((sum, e) => sum + (e.rows_imported || 0), 0))),
    stat("failed", fmt(failed), failed ? "error" : null),
  );
  $("history-body").replaceChildren(...visible.map(row));
}

async function load() {
  try {
    ({ entries } = await api("GET", "/api/history?limit=200"));
    render();
  } catch (e) {
    $("history-wrap").hidden = true;
    showEmpty("Couldn't load history", e.message);
  }
}

$("history-search").addEventListener("input", render);
$("history-refresh").addEventListener("click", load);
load();
