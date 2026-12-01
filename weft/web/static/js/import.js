// Import page: upload -> check table -> review mapping -> import (background job, polled).
import { $, api, fmt, formatBytes, make } from "./common.js";

const POLL_MS = 600;
const dbConfigured = $("workbench").dataset.dbConfigured === "true";
const defaultMode = document.querySelector('input[name="mode"]:checked')?.value || "append";

const el = {
  dropzone: $("dropzone"), dropzoneTitle: $("dropzone-title"), fileInput: $("file-input"),
  fileCard: $("file-card"), fileName: $("file-name"), fileRows: $("file-rows"), fileCols: $("file-cols"),
  fileSize: $("file-size"), fileChange: $("file-change"),
  tableInput: $("table-input"), tableList: $("table-list"), tableCheck: $("table-check"), tableNote: $("table-note"),
  modeNote: $("mode-note"),
  importBtn: $("import-btn"), importReason: $("import-reason"),
  progress: $("progress"), progressFill: $("progress-fill"), progressStatus: $("progress-status"), progressCount: $("progress-count"),
  result: $("result"), resultTitle: $("result-title"), resultBody: $("result-body"), resultActions: $("result-actions"),
  startOver: $("start-over"),
  mappingPanel: $("mapping-panel"), mappingTitle: $("mapping-title"), mappingSub: $("mapping-sub"),
  mappingTools: $("mapping-tools"), mappingLegend: $("mapping-legend"),
  mappingReset: $("mapping-reset"), mappingClear: $("mapping-clear"), loom: $("loom"), mappingWarning: $("mapping-warning"),
  previewRows: $("preview-rows"), previewTools: $("preview-tools"), previewSub: $("preview-sub"),
  previewEmpty: $("preview-empty"), previewWrap: $("preview-wrap"), previewTable: $("preview-table"),
  logPanel: $("log-panel"), log: $("log"), logCount: $("log-count"),
  confirm: $("confirm-replace"), confirmTable: $("confirm-table"), confirmRows: $("confirm-rows"),
};

const state = {
  upload: null,        // POST /api/uploads response
  analysis: null,      // POST /api/analyze response
  checkedInput: null,  // the table-name text the analysis belongs to
  mapping: {},         // file column -> SQL column | null
  phase: "idle",       // idle | uploading | checking | importing | done
  jobId: null,
  logCursor: 0,
  logEntries: 0,
};

const tableName = () => el.tableInput.value.trim();
const mode = () => document.querySelector('input[name="mode"]:checked').value;
const analysisIsCurrent = () => !!(state.analysis && state.upload && state.checkedInput === tableName());

function setNote(node, text, kind) {
  node.textContent = text;
  node.className = "field__note" + (kind ? ` is-${kind}` : "");
}

function log(message, level = "INFO", time = new Date().toLocaleTimeString([], { hour12: false })) {
  const li = make("li", level === "ERROR" ? "is-error" : level === "WARN" ? "is-warn" : "");
  li.append(make("span", "log__time", time), make("span", "log__level", level), make("span", "log__msg", message));
  el.log.append(li);
  el.log.scrollTop = el.log.scrollHeight;
  state.logEntries += 1;
  el.logCount.textContent = `${state.logEntries} ${state.logEntries === 1 ? "entry" : "entries"}`;
  if (level === "ERROR") el.logPanel.open = true;
}

// ── Tables ─────────────────────────────────────────────

async function loadTables() {
  try {
    const { tables } = await api("GET", "/api/tables");
    el.tableList.replaceChildren(...tables.map((t) => { const o = make("option"); o.value = t; return o; }));
    setNote(el.tableNote, `${tables.length.toLocaleString()} tables found. Type a new name to create a table.`);
  } catch (e) {
    setNote(el.tableNote, "Couldn't load the table list — you can still type a name.", "error");
    log(`Could not load tables: ${e.message}`, "WARN");
  }
}

// ── Step 1: file ───────────────────────────────────────

async function uploadFile(file) {
  if (!file || state.phase === "importing" || state.phase === "uploading") return;
  state.upload = null;
  state.analysis = null;
  state.mapping = {};
  hideResult();
  el.progress.hidden = true;
  state.phase = "uploading";
  el.dropzoneTitle.textContent = `Reading ${file.name}…`;
  render();

  const form = new FormData();
  form.append("file", file);
  try {
    state.upload = await api("POST", "/api/uploads", form);
    log(`Read ${state.upload.filename}: ${fmt(state.upload.total_rows)} rows × ${state.upload.columns.length} columns.`);
  } catch (e) {
    log(e.message, "ERROR");
    showResult("error", "Couldn't read the file", e.message);
  } finally {
    state.phase = "idle";
    el.dropzoneTitle.replaceChildren("Drop a file or ", make("u", null, "browse"));
    el.fileInput.value = "";
    render();
  }
  if (state.upload && tableName()) checkTable();
}

// ── Step 2: table ──────────────────────────────────────

async function checkTable() {
  if (!dbConfigured || !state.upload || !tableName() || state.phase !== "idle") return;
  const requested = tableName();
  state.phase = "checking";
  setNote(el.tableNote, "Checking table…");
  render();
  try {
    state.analysis = await api("POST", "/api/analyze", { upload_id: state.upload.upload_id, table_name: requested });
    state.checkedInput = requested;
    state.mapping = suggestedMapping();
    const a = state.analysis;
    log(a.table_exists
      ? `${a.table_name} exists with ${a.table_columns.length} columns.`
      : `${a.table_name} doesn't exist — it will be created.`);
  } catch (e) {
    state.analysis = null;
    setNote(el.tableNote, e.message, "error");
    log(e.message, "ERROR");
  } finally {
    state.phase = "idle";
    render();
  }
}

// ── Step 3: mapping ────────────────────────────────────

function suggestedMapping() {
  const mapping = {};
  for (const col of state.upload.columns) {
    const s = state.analysis.suggestions[col];
    mapping[col] = s ? s.column : null;
  }
  return mapping;
}

function duplicateTargets() {
  const counts = {};
  for (const target of Object.values(state.mapping)) if (target) counts[target] = (counts[target] || 0) + 1;
  return new Set(Object.keys(counts).filter((k) => counts[k] > 1));
}

function rowKind(col, dupes) {
  const target = state.mapping[col];
  if (!target) return "skip";
  if (dupes.has(target)) return "dupe";
  const s = state.analysis.suggestions[col];
  if (s && s.column === target) return s.exact ? "exact" : "fuzzy";
  return "manual";
}

const BADGES = { exact: () => "Exact", manual: () => "Manual", dupe: () => "Duplicate", skip: () => "Skipped" };
const badgeText = (kind, col) =>
  kind === "fuzzy" ? `${Math.round(state.analysis.suggestions[col].score * 100)}% match` : BADGES[kind]();

function sampleValue(col) {
  const { columns, rows } = state.upload.preview;
  const i = columns.indexOf(col);
  const row = i < 0 ? null : rows.find((r) => r[i] !== null && r[i] !== "");
  return row ? row[i] : "";
}

function fileCell(col) {
  const cell = make("div", "loom__file");
  const sample = sampleValue(col);
  cell.append(make("span", "loom__name", col), make("span", "loom__sample", sample ? `e.g. ${sample}` : "empty in preview"));
  cell.title = sample ? `${col} — e.g. ${sample}` : col;
  return cell;
}

function loomRow(className, ...cells) {
  const row = make("div", `loom__row ${className}`);
  row.setAttribute("role", "row");
  row.append(...cells);
  return row;
}

function renderMapping() {
  const a = analysisIsCurrent() ? state.analysis : null;
  el.mappingPanel.hidden = !a;
  if (!a) return;

  const columns = state.upload.columns;
  const rows = [loomRow("loom__row--head", make("span", null, "File column"), make("span"),
    make("span", null, a.table_exists ? "SQL column" : "New column"), make("span", null, "Match"))];

  if (!a.table_exists) {
    el.mappingTitle.textContent = "New table";
    el.mappingSub.textContent = `${a.table_name} will be created with these ${columns.length} columns (NVARCHAR(MAX)).`;
    el.mappingTools.hidden = el.mappingLegend.hidden = el.mappingWarning.hidden = true;
    for (const col of columns) {
      rows.push(loomRow("", fileCell(col), make("div", "thread thread--manual"),
        make("div", "loom__target loom__name", col), make("span", "badge badge--new", "New")));
    }
    el.loom.replaceChildren(...rows);
    return;
  }

  el.mappingTitle.textContent = "Column mapping";
  el.mappingTools.hidden = el.mappingLegend.hidden = false;
  const dupes = duplicateTargets();
  const counts = { exact: 0, fuzzy: 0, manual: 0, skip: 0, dupe: 0 };

  for (const col of columns) {
    const kind = rowKind(col, dupes);
    counts[kind] += 1;

    const select = make("select", "input input--select");
    select.setAttribute("aria-label", `SQL column for ${col}`);
    select.append(new Option("— skip this column —", ""));
    for (const c of a.table_columns) select.append(new Option(`${c.name}  ·  ${c.type}`, c.name));
    select.value = state.mapping[col] || "";
    select.disabled = state.phase === "importing" || state.phase === "done";
    select.addEventListener("change", () => { state.mapping[col] = select.value || null; render(); });

    const target = make("div", "loom__target");
    target.append(select);
    rows.push(loomRow(`is-${kind}`, fileCell(col), make("div", `thread thread--${kind}`), target,
      make("span", `badge badge--${kind}`, badgeText(kind, col))));
  }
  el.loom.replaceChildren(...rows);

  const mapped = columns.length - counts.skip;
  el.mappingSub.textContent = `${a.table_name} · ${mapped} of ${columns.length} columns mapped — ` +
    `${counts.exact} exact, ${counts.fuzzy} suggested, ${counts.manual} manual, ${counts.skip} skipped`;
  el.mappingWarning.hidden = dupes.size === 0;
  if (dupes.size) el.mappingWarning.textContent = `More than one file column goes to ${[...dupes].join(", ")}. Each SQL column can only be filled once.`;
}

// ── Preview ────────────────────────────────────────────

function renderPreview() {
  const preview = state.upload?.preview;
  el.previewEmpty.hidden = !!preview;
  el.previewWrap.hidden = el.previewTools.hidden = !preview;
  if (!preview) {
    el.previewSub.textContent = "Cleaned values, exactly as they will be sent to SQL Server.";
    return;
  }
  const rows = preview.rows.slice(0, Number(el.previewRows.value));
  const head = make("tr");
  head.append(make("th", "row-no", "#"), ...preview.columns.map((c) => make("th", null, c)));
  const body = make("tbody");
  rows.forEach((r, idx) => {
    const tr = make("tr");
    tr.append(make("td", "row-no", idx + 1));
    for (const v of r) {
      const td = make("td", v === null ? "is-null" : null, v === null ? "null" : v);
      if (v && v.length > 30) td.title = v;
      tr.append(td);
    }
    body.append(tr);
  });
  const thead = make("thead");
  thead.append(head);
  el.previewTable.replaceChildren(thead, body);
  el.previewSub.textContent = `First ${rows.length} of ${fmt(state.upload.total_rows)} rows, cleaned exactly as they will be sent to SQL Server.`;
}

// ── Readiness + render ─────────────────────────────────

function readiness() {
  if (state.phase === "importing") return { ok: false, reason: "" };
  if (state.phase === "done") return { ok: false, reason: "" };
  if (state.phase === "uploading") return { ok: false, reason: "Reading file…" };
  if (!state.upload) return { ok: false, reason: "Choose a file to begin." };
  if (!dbConfigured) return { ok: false, reason: "Connect a database in .env to import." };
  if (!tableName()) return { ok: false, reason: "Enter the target table." };
  if (state.phase === "checking") return { ok: false, reason: "Checking table…" };
  if (!analysisIsCurrent()) return { ok: false, reason: "Check the table to continue." };

  const a = state.analysis;
  const rows = fmt(state.upload.total_rows);
  if (!a.table_exists) return { ok: true, reason: `Creates ${a.table_name}, then inserts ${rows} rows.` };
  if (Object.values(state.mapping).every((v) => !v)) return { ok: false, reason: "Map at least one column." };
  if (duplicateTargets().size) return { ok: false, reason: "Fix the duplicate mappings first.", danger: true };
  if (mode() === "replace") return { ok: true, reason: `Replaces every row in ${a.table_name} with ${rows} rows.`, danger: true };
  return { ok: true, reason: `Adds ${rows} rows to ${a.table_name}.` };
}

function render() {
  const up = state.upload;
  const locked = state.phase === "importing" || state.phase === "uploading";
  // After a successful import the server has deleted the upload: only "new import" makes sense.
  const frozen = locked || state.phase === "done";

  el.dropzone.hidden = !!up;
  el.dropzone.classList.toggle("is-busy", state.phase === "uploading");
  el.fileCard.hidden = !up;
  if (up) {
    el.fileName.textContent = up.filename;
    el.fileRows.textContent = fmt(up.total_rows);
    el.fileCols.textContent = fmt(up.columns.length);
    el.fileSize.textContent = formatBytes(up.size);
  }
  el.fileChange.disabled = locked;
  $("step-file").classList.toggle("is-done", !!up);

  el.tableInput.disabled = !dbConfigured || frozen;
  el.tableCheck.disabled = !dbConfigured || !up || !tableName() || frozen || state.phase === "checking";
  if (analysisIsCurrent()) {
    const a = state.analysis;
    setNote(el.tableNote, a.table_exists ? `Existing table · ${a.table_columns.length} columns` : `New table — ${a.table_name} will be created.`,
      a.table_exists ? "existing" : "new");
  }
  $("step-table").classList.toggle("is-done", analysisIsCurrent());

  const replacing = mode() === "replace";
  document.querySelectorAll('input[name="mode"]').forEach((r) => { r.disabled = frozen; });
  setNote(el.modeNote, replacing
    ? "Existing rows are deleted first. If the insert fails, they are kept."
    : "New rows are added after the existing ones.", replacing ? "danger" : null);
  $("step-mode").classList.toggle("is-done", analysisIsCurrent());

  const r = readiness();
  el.importBtn.disabled = !r.ok;
  el.importBtn.textContent = state.phase === "importing" ? "Importing…" : up?.total_rows ? `Import ${fmt(up.total_rows)} rows` : "Import";
  el.importReason.textContent = r.reason;
  el.importReason.className = "commit__reason" + (r.danger ? " is-danger" : "");
  el.importReason.hidden = !r.reason;

  renderMapping();
  renderPreview();
}

// ── Import ─────────────────────────────────────────────

async function confirmReplace() {
  if (!(state.analysis.table_exists && mode() === "replace")) return true;
  el.confirmTable.textContent = state.analysis.table_name;
  el.confirmRows.textContent = fmt(state.upload.total_rows);
  if (typeof el.confirm.showModal !== "function") {
    return window.confirm(`Replace every row in ${state.analysis.table_name}?`);
  }
  el.confirm.returnValue = "";
  el.confirm.showModal();
  return new Promise((resolve) => {
    el.confirm.addEventListener("close", () => resolve(el.confirm.returnValue === "confirm"), { once: true });
  });
}

async function startImport() {
  if (!readiness().ok || !(await confirmReplace())) return;

  hideResult();
  state.phase = "importing";
  state.logCursor = 0;
  setProgress(null, "Starting…");
  el.progress.hidden = false;
  render();

  try {
    const { job_id } = await api("POST", "/api/imports", {
      upload_id: state.upload.upload_id,
      table_name: state.analysis.table_name,
      mode: mode(),
      mapping: state.analysis.table_exists ? state.mapping : null,
    });
    state.jobId = job_id;
    poll();
  } catch (e) {
    finishImport({ state: "failed", error: e.message });
  }
}

async function poll(failures = 0) {
  try {
    const job = await api("GET", `/api/imports/${state.jobId}?since=${state.logCursor}`);
    for (const entry of job.logs) log(entry.message, entry.level, entry.time);
    state.logCursor = job.log_cursor;

    const inserting = job.rows_done > 0 && job.rows_total;
    setProgress(inserting ? job.rows_done / job.rows_total : null, job.message,
      inserting ? `${fmt(job.rows_done)} / ${fmt(job.rows_total)}` : "");

    if (job.finished) return finishImport(job);
    setTimeout(() => poll(0), POLL_MS);
  } catch (e) {
    if (failures < 5) return setTimeout(() => poll(failures + 1), POLL_MS * 2);
    finishImport({ state: "failed", error: `Lost contact with the server: ${e.message}` });
  }
}

function setProgress(fraction, status, count = "") {
  el.progress.classList.toggle("is-indeterminate", fraction === null);
  el.progressFill.style.transform = fraction === null ? "" : `scaleX(${Math.min(1, fraction)})`;
  el.progressStatus.textContent = status;
  el.progressCount.textContent = count;
}

function finishImport(job) {
  const table = state.analysis?.table_name || tableName();
  if (job.state === "succeeded" || job.state === "partial") {
    state.phase = "done";
    setProgress(1, job.state === "partial" ? "Finished with errors" : "Done", `${fmt(job.rows_imported)} rows`);
    if (job.state === "partial") {
      showResult("warning", `${fmt(job.rows_imported)} rows imported · ${fmt(job.rows_failed)} rejected`,
        `SQL Server rejected some rows (wrong type or too long for the column). They were skipped — details are in the server log.`, true);
    } else {
      showResult("success", `${fmt(job.rows_imported)} rows imported`,
        job.table_created ? `Created ${table}.` : `${mode() === "replace" ? "Replaced the rows in" : "Added to"} ${table}.`, true);
    }
  } else {
    state.phase = "idle";
    el.progress.hidden = true;
    if (job.error && !job.logs) log(job.error, "ERROR");
    showResult("error", "Import failed", job.error || "Unknown error — see Activity below.", false);
  }
  render();
}

function showResult(kind, title, body, offerRestart = false) {
  el.result.hidden = false;
  el.result.className = `result is-${kind}`;
  el.resultTitle.textContent = title;
  el.resultBody.textContent = body || "";
  el.resultActions.hidden = !offerRestart;
}

function hideResult() { el.result.hidden = true; }

function startOver() {
  Object.assign(state, { upload: null, analysis: null, checkedInput: null, mapping: {}, jobId: null, phase: "idle" });
  el.progress.hidden = true;
  hideResult();
  document.querySelector(`input[name="mode"][value="${defaultMode}"]`).checked = true;
  render();
  el.fileInput.click();
}

// ── Events ─────────────────────────────────────────────

el.fileInput.addEventListener("change", () => uploadFile(el.fileInput.files[0]));
el.fileChange.addEventListener("click", () => el.fileInput.click());

for (const type of ["dragenter", "dragover"]) {
  el.dropzone.addEventListener(type, (e) => { e.preventDefault(); el.dropzone.classList.add("is-over"); });
}
for (const type of ["dragleave", "drop"]) {
  el.dropzone.addEventListener(type, () => el.dropzone.classList.remove("is-over"));
}
// Dropping a file anywhere on the page works too (and stops the browser from opening it).
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  e.preventDefault();
  if (e.dataTransfer?.files[0] && state.phase !== "importing") uploadFile(e.dataTransfer.files[0]);
});

el.tableInput.addEventListener("input", () => {
  if (state.analysis && !analysisIsCurrent()) setNote(el.tableNote, "Press Check (or Enter) to inspect this table.");
  render();
});
el.tableInput.addEventListener("change", () => { if (!analysisIsCurrent()) checkTable(); });
el.tableInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); checkTable(); } });
el.tableCheck.addEventListener("click", checkTable);

document.querySelectorAll('input[name="mode"]').forEach((r) => r.addEventListener("change", render));
el.previewRows.addEventListener("change", renderPreview);
el.mappingReset.addEventListener("click", () => { state.mapping = suggestedMapping(); render(); });
el.mappingClear.addEventListener("click", () => {
  for (const col of Object.keys(state.mapping)) state.mapping[col] = null;
  render();
});
el.importBtn.addEventListener("click", startImport);
el.startOver.addEventListener("click", startOver);

render();
if (dbConfigured) loadTables();
