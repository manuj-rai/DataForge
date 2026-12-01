// History page: recent imports from /api/history.
import { $, api, fmt, formatDuration, make, relativeTime } from "./common.js";

const STATES = {
  succeeded: ["Imported", "exact"],
  partial: ["Some rows rejected", "fuzzy"],
  failed: ["Failed", "dupe"],
};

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
  if (entry.table_created) table.append(" ", make("span", "badge badge--new", "new"));

  const modeCell = make("td", entry.mode === "replace" ? "is-danger" : null, entry.mode);

  const rows = make("td", "num is-num", fmt(entry.rows_imported));
  if (entry.rows_failed) rows.append(make("span", "is-sub", ` +${fmt(entry.rows_failed)} rejected`));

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

async function load() {
  const empty = $("history-empty");
  try {
    const { entries } = await api("GET", "/api/history?limit=200");
    $("history-wrap").hidden = !entries.length;
    $("history-stats").hidden = !entries.length;
    empty.hidden = !!entries.length;
    if (!entries.length) {
      $("history-empty-title").textContent = "No imports yet";
      $("history-empty-body").textContent = "Imports you run appear here with their result, so there's a record of what went where.";
      return;
    }
    const ok = entries.filter((e) => e.state !== "failed");
    $("history-stats").replaceChildren(
      stat("imports", fmt(entries.length)),
      stat("rows imported", fmt(ok.reduce((sum, e) => sum + (e.rows_imported || 0), 0))),
      stat("failed", fmt(entries.length - ok.length), entries.length - ok.length ? "error" : null),
    );
    $("history-body").replaceChildren(...entries.map(row));
  } catch (e) {
    empty.hidden = false;
    $("history-empty-title").textContent = "Couldn't load history";
    $("history-empty-body").textContent = e.message;
  }
}

$("history-refresh").addEventListener("click", load);
load();
