// Import page: upload -> check table -> review mapping -> import (background job, polled).
import { $, api, fmt, formatBytes, make } from "./common.js";

const POLL_MS = 600;
const workbench = $("workbench");
const dbConfigured = workbench.dataset.dbConfigured === "true";
const defaultMode = document.querySelector('input[name="mode"]:checked')?.value || "append";

const el = {
  fileInput: $("file-input"), fileBrowse: $("file-browse"), fileEmpty: $("file-empty"),
  fileCard: $("file-card"), fileExt: $("file-ext"), fileName: $("file-name"), fileMeta: $("file-meta"), fileChange: $("file-change"),
  hero: $("hero"), heroTitle: $("hero-title"), dropveil: $("dropveil"),
  tableInput: $("table-input"), tableList: $("table-list"), tableCheck: $("table-check"), tableNote: $("table-note"),
  modeNote: $("mode-note"),
  summary: $("summary"), sumRows: $("sum-rows"), sumCols: $("sum-cols"), sumTable: $("sum-table"),
  importBtn: $("import-btn"), importReason: $("import-reason"),
  progress: $("progress"), progressFill: $("progress-fill"), progressStatus: $("progress-status"), progressCount: $("progress-count"),
  result: $("result"), resultTitle: $("result-title"), resultBody: $("result-body"), resultActions: $("result-actions"),
  startOver: $("start-over"),
  mappingPanel: $("mapping-panel"), mappingTitle: $("mapping-title"), mappingSub: $("mapping-sub"), mappingTools: $("mapping-tools"),
  mappingFilters: $("mapping-filters"), mappingLegend: $("mapping-legend"), map: $("map"), mapEmpty: $("map-empty"), mapFoot: $("map-foot"),
  previewPanel: $("preview-panel"), previewRows: $("preview-rows"), previewSub: $("preview-sub"), previewTable: $("preview-table"),
  logPanel: $("log-panel"), log: $("log"), logCount: $("log-count"),
  confirm: $("confirm-replace"), confirmTable: $("confirm-table"), confirmRows: $("confirm-rows"),
};

const state = {
  upload: null,        // POST /api/uploads response
  analysis: null,      // POST /api/analyze response
  checkedInput: null,  // the table-name text the analysis belongs to
  mapping: {},         // file column -> SQL column | null. For a new table: column -> itself (included) | null
  filter: "all",
  phase: "idle",       // idle | uploading | checking | importing | done
  jobId: null,
  logCursor: 0,
  logEntries: 0,
};

const tableName = () => el.tableInput.value.trim();
const mode = () => document.querySelector('input[name="mode"]:checked').value;
const current = () => (state.analysis && state.upload && state.checkedInput === tableName() ? state.analysis : null);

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
    if (!current()) setNote(el.tableNote, `${tables.length.toLocaleString()} tables. Type a new name to create one.`);
  } catch (e) {
    setNote(el.tableNote, "Couldn't load the table list — you can still type a name.", "error");
    log(`Could not load tables: ${e.message}`, "WARN");
  }
}

// ── Step 1: file ───────────────────────────────────────

async function uploadFile(file) {
  if (!file || state.phase === "importing" || state.phase === "uploading") return;
  Object.assign(state, { upload: null, analysis: null, mapping: {}, filter: "all", phase: "uploading" });
  hideResult();
  el.progress.hidden = true;
  el.heroTitle.textContent = `Reading ${file.name}…`;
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
    el.heroTitle.textContent = "Drop a spreadsheet to start";
    el.fileInput.value = "";
    render();
  }
  if (state.upload && tableName()) checkTable();
  else if (state.upload && dbConfigured) el.tableInput.focus();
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
    state.filter = "all";
    const a = state.analysis;
    log(a.table_exists ? `${a.table_name} exists with ${a.table_columns.length} columns.` : `${a.table_name} doesn't exist — it will be created.`);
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
    if (!state.analysis.table_exists) mapping[col] = col;
    else mapping[col] = state.analysis.suggestions[col]?.column ?? null;
  }
  return mapping;
}

function duplicateTargets() {
  if (!state.analysis?.table_exists) return new Set();
  const counts = {};
  for (const target of Object.values(state.mapping)) if (target) counts[target] = (counts[target] || 0) + 1;
  return new Set(Object.keys(counts).filter((k) => counts[k] > 1));
}

function rowKind(col, dupes) {
  const target = state.mapping[col];
  if (!target) return "skip";
  if (!state.analysis.table_exists) return "new";
  if (dupes.has(target)) return "dupe";
  const s = state.analysis.suggestions[col];
  if (s && s.column === target) return s.exact ? "exact" : "fuzzy";
  return "manual";
}

function badgeText(kind, col) {
  switch (kind) {
    case "exact": return "Exact";
    case "fuzzy": return `${Math.round(state.analysis.suggestions[col].score * 100)}% match`;
    case "manual": return "Your choice";
    case "dupe": return "Duplicate";
    case "new": return "New column";
    default: return state.analysis.table_exists ? "Skipped" : "Excluded";
  }
}

const FILTERS = {
  existing: [
    ["all", "All", () => true],
    ["review", "Needs review", (k) => k === "fuzzy" || k === "dupe"],
    ["mapped", "Mapped", (k) => k !== "skip"],
    ["skipped", "Skipped", (k) => k === "skip"],
  ],
  new: [
    ["all", "All", () => true],
    ["included", "Included", (k) => k === "new"],
    ["skipped", "Excluded", (k) => k === "skip"],
  ],
};

function sampleValue(col) {
  const { columns, rows } = state.upload.preview;
  const i = columns.indexOf(col);
  const row = i < 0 ? null : rows.find((r) => r[i] !== null && r[i] !== "");
  return row ? row[i] : "";
}

function fileCell(col, withCheckbox) {
  const cell = make("div", "map__file");
  if (withCheckbox) {
    const label = make("label", "check");
    const box = make("input");
    box.type = "checkbox";
    box.checked = !!state.mapping[col];
    box.disabled = state.phase === "importing" || state.phase === "done";
    box.setAttribute("aria-label", `Include ${col}`);
    box.addEventListener("change", () => { state.mapping[col] = box.checked ? col : null; render(); });
    label.append(box, make("i"));
    cell.append(label);
  }
  const text = make("span");
  const sample = sampleValue(col);
  text.append(make("span", "map__name", col), make("span", "map__sample", sample ? `e.g. ${sample}` : "empty in preview"));
  text.title = sample ? `${col} — e.g. ${sample}` : col;
  cell.append(text);
  return cell;
}

function mapRow(className, ...cells) {
  const row = make("div", `map__row ${className}`);
  row.setAttribute("role", "row");
  row.append(...cells);
  return row;
}

function setTools(buttons) {
  el.mappingTools.replaceChildren(...buttons.map(([label, onClick]) => {
    const b = make("button", "btn btn--quiet btn--sm", label);
    b.type = "button";
    b.disabled = state.phase === "importing" || state.phase === "done";
    b.addEventListener("click", () => { onClick(); render(); });
    return b;
  }));
}

function renderMapping() {
  const a = current();
  el.mappingPanel.hidden = !a;
  if (!a) return;

  const columns = state.upload.columns;
  const isNew = !a.table_exists;
  const locked = state.phase === "importing" || state.phase === "done";
  const dupes = duplicateTargets();
  const kinds = Object.fromEntries(columns.map((c) => [c, rowKind(c, dupes)]));
  const counts = {};
  for (const k of Object.values(kinds)) counts[k] = (counts[k] || 0) + 1;
  const included = columns.length - (counts.skip || 0);

  // Header + tools
  el.mappingTitle.textContent = isNew ? "New table" : "Column mapping";
  el.mappingSub.textContent = isNew
    ? `${a.table_name} will be created with ${included} of ${columns.length} columns.`
    : `${a.table_name} · ${included} of ${columns.length} file columns mapped`;
  setTools(isNew
    ? [["Include all", () => { for (const c of columns) state.mapping[c] = c; }],
       ["Exclude all", () => { for (const c of columns) state.mapping[c] = null; }]]
    : [["Reset to suggestions", () => { state.mapping = suggestedMapping(); }],
       ["Skip all", () => { for (const c of columns) state.mapping[c] = null; }]]);
  el.mappingLegend.hidden = isNew;

  // Filters
  const filters = FILTERS[isNew ? "new" : "existing"];
  if (!filters.some(([id]) => id === state.filter)) state.filter = "all";
  el.mappingFilters.replaceChildren(...filters.map(([id, label, test]) => {
    const n = columns.filter((c) => test(kinds[c])).length;
    const b = make("button", "filter" + (id === "review" && counts.dupe ? " filter--attention" : ""));
    b.type = "button";
    b.setAttribute("aria-pressed", String(state.filter === id));
    b.append(label, make("span", "filter__count", n));
    b.addEventListener("click", () => { state.filter = id; render(); });
    return b;
  }));
  const test = filters.find(([id]) => id === state.filter)[2];

  // Rows
  const rows = [mapRow("map__row--head", make("span", null, "File column"), make("span"),
    make("span", null, isNew ? "New column" : "SQL column"), make("span", null, "Match"))];
  for (const col of columns.filter((c) => test(kinds[c]))) {
    const kind = kinds[col];
    let target;
    if (isNew) {
      target = make("div", "map__target map__name", kind === "skip" ? "—" : col);
    } else {
      const select = make("select", "input input--select");
      select.setAttribute("aria-label", `SQL column for ${col}`);
      select.append(new Option("— skip this column —", ""));
      for (const c of a.table_columns) select.append(new Option(`${c.name}  ·  ${c.type}`, c.name));
      select.value = state.mapping[col] || "";
      select.disabled = locked;
      select.addEventListener("change", () => { state.mapping[col] = select.value || null; render(); });
      target = make("div", "map__target");
      target.append(select);
    }
    rows.push(mapRow(`is-${kind}`, fileCell(col, isNew), make("div", `link link--${kind}`), target,
      make("span", `badge badge--${kind}`, badgeText(kind, col))));
  }
  el.map.replaceChildren(...rows);
  el.mapEmpty.hidden = rows.length > 1;

  // Footer: problems first, then what the table won't get
  el.mapFoot.className = "map__foot";
  if (dupes.size) {
    el.mapFoot.classList.add("is-error");
    el.mapFoot.replaceChildren(make("p", null, `More than one file column goes to ${[...dupes].join(", ")} — each SQL column can only be filled once.`));
  } else if (isNew) {
    el.mapFoot.replaceChildren(make("p", null, "Every included column is created as NVARCHAR(MAX), named exactly as shown."));
  } else {
    const filled = new Set(Object.values(state.mapping).filter(Boolean));
    const unfilled = a.table_columns.filter((c) => !filled.has(c.name));
    if (!unfilled.length) {
      el.mapFoot.replaceChildren(make("p", null, "Every table column receives data from this file."));
    } else {
      const chips = make("div", "map__chips");
      for (const c of unfilled) {
        const chip = make("span", "chip", c.name);
        chip.append(make("small", null, c.type));
        chips.append(chip);
      }
      const one = unfilled.length === 1;
      el.mapFoot.replaceChildren(make("p", null, `Not filled by this file — ${one ? "this table column gets" : `these ${unfilled.length} table columns get`} NULL or ${one ? "its" : "their"} default:`), chips);
    }
  }
  el.mapFoot.hidden = false;
}

// ── Preview (reflects the mapping) ─────────────────────

const TARGET_LABEL = { skip: (a) => (a.table_exists ? "skipped" : "excluded"), new: () => "→ new column" };

function renderPreview() {
  const preview = state.upload?.preview;
  el.previewPanel.hidden = !preview;
  if (!preview) return;

  const a = current();
  const dupes = a ? duplicateTargets() : new Set();
  const kinds = a ? preview.columns.map((c) => rowKind(c, dupes)) : [];

  const head = make("tr");
  head.append(make("th", "row-no", "#"));
  preview.columns.forEach((c, i) => {
    const th = make("th", a && kinds[i] === "skip" ? "is-skipped" : null);
    th.append(make("span", "th__name", c));
    if (a) {
      const kind = kinds[i];
      const label = TARGET_LABEL[kind] ? TARGET_LABEL[kind](a) : `→ ${state.mapping[c]}`;
      th.append(make("span", `th__target is-${kind}`, label));
    }
    head.append(th);
  });

  const rows = preview.rows.slice(0, Number(el.previewRows.value));
  const body = make("tbody");
  rows.forEach((r, idx) => {
    const tr = make("tr");
    tr.append(make("td", "row-no", idx + 1));
    r.forEach((v, i) => {
      const classes = [v === null ? "is-null" : "", a && kinds[i] === "skip" ? "is-skipped" : ""].join(" ").trim();
      const td = make("td", classes || null, v === null ? "null" : v);
      if (v && v.length > 30) td.title = v;
      tr.append(td);
    });
    body.append(tr);
  });
  const thead = make("thead");
  thead.append(head);
  el.previewTable.replaceChildren(thead, body);
  el.previewSub.textContent = `First ${rows.length} of ${fmt(state.upload.total_rows)} rows, cleaned exactly as they will be sent` +
    (a ? " — skipped columns are hatched." : ".");
}

// ── Readiness + render ─────────────────────────────────

function readiness() {
  if (state.phase === "importing" || state.phase === "done") return { ok: false, reason: "" };
  if (state.phase === "uploading") return { ok: false, reason: "Reading file…" };
  if (!state.upload) return { ok: false, reason: "Choose a file to begin." };
  if (!dbConfigured) return { ok: false, reason: "Connect a database in .env to import." };
  if (!tableName()) return { ok: false, reason: "Enter the target table." };
  if (state.phase === "checking") return { ok: false, reason: "Checking table…" };
  const a = current();
  if (!a) return { ok: false, reason: "Check the table to continue." };

  const rows = fmt(state.upload.total_rows);
  if (Object.values(state.mapping).every((v) => !v)) {
    return { ok: false, reason: a.table_exists ? "Map at least one column." : "Include at least one column." };
  }
  if (duplicateTargets().size) return { ok: false, reason: "Fix the duplicate mappings first.", danger: true };
  if (!a.table_exists) return { ok: true, reason: `Creates ${a.table_name}, then inserts ${rows} rows.` };
  if (mode() === "replace") return { ok: true, reason: `Deletes the current rows in ${a.table_name} first.`, danger: true };
  return { ok: true, reason: `Adds ${rows} rows after the existing ones.` };
}

function render() {
  const up = state.upload;
  const a = current();
  const locked = state.phase === "importing" || state.phase === "uploading";
  const frozen = locked || state.phase === "done"; // after success the server has deleted the upload

  // file
  el.hero.hidden = !!up;
  el.hero.classList.toggle("is-busy", state.phase === "uploading");
  el.fileEmpty.hidden = !!up;
  el.fileCard.hidden = !up;
  el.fileBrowse.disabled = locked;
  el.fileChange.disabled = locked;
  if (up) {
    const ext = up.filename.split(".").pop().toUpperCase();
    el.fileExt.textContent = ext;
    el.fileExt.className = "file-card__icon" + (ext === "CSV" ? " is-csv" : "");
    el.fileName.textContent = up.filename;
    el.fileName.title = up.filename;
    el.fileMeta.textContent = `${fmt(up.total_rows)} rows · ${up.columns.length} columns · ${formatBytes(up.size)}`;
  }
  $("step-file").classList.toggle("is-done", !!up);

  // table
  el.tableInput.disabled = !dbConfigured || frozen;
  el.tableCheck.disabled = !dbConfigured || !up || !tableName() || frozen || state.phase === "checking";
  if (a && state.phase === "done") {
    setNote(el.tableNote, a.table_exists ? `Imported into ${a.table_name}.` : `Created ${a.table_name}.`, "existing");
  } else if (a) {
    setNote(el.tableNote, a.table_exists ? `Existing table · ${a.table_columns.length} columns` : `New table — ${a.table_name} will be created.`,
      a.table_exists ? "existing" : "new");
  }
  $("step-table").classList.toggle("is-done", !!a);

  // mode
  const replacing = mode() === "replace" && !(a && !a.table_exists);
  document.querySelectorAll('input[name="mode"]').forEach((r) => { r.disabled = frozen; });
  setNote(el.modeNote,
    a && !a.table_exists ? "A new table starts empty, so both modes do the same thing."
      : replacing ? "Existing rows are deleted first. If the insert fails, they are kept."
      : "New rows are added after the existing ones.",
    replacing ? "danger" : null);
  $("step-mode").classList.toggle("is-done", !!a);

  // summary + commit
  el.summary.hidden = !(up && a);
  if (up && a) {
    const included = Object.values(state.mapping).filter(Boolean).length;
    el.sumRows.textContent = fmt(up.total_rows);
    el.sumCols.textContent = `${included} of ${up.columns.length}`;
    el.sumTable.replaceChildren(a.table_name);
    if (!a.table_exists) el.sumTable.append(make("span", "tag tag--new", "new"));
  }

  const r = readiness();
  el.importBtn.disabled = !r.ok;
  el.importBtn.classList.toggle("is-replace", r.ok && replacing);
  el.importBtn.textContent = state.phase === "importing" ? "Importing…"
    : !up?.total_rows ? "Import"
    : replacing && a ? `Replace with ${fmt(up.total_rows)} rows`
    : `Import ${fmt(up.total_rows)} rows`;
  el.importReason.textContent = r.reason;
  el.importReason.className = "commit__reason" + (r.danger ? " is-danger" : "");
  el.importReason.hidden = !r.reason;

  renderMapping();
  renderPreview();
}

// ── Import ─────────────────────────────────────────────

async function confirmReplace() {
  const a = current();
  if (!(a.table_exists && mode() === "replace")) return true;
  el.confirmTable.textContent = a.table_name;
  el.confirmRows.textContent = fmt(state.upload.total_rows);
  if (typeof el.confirm.showModal !== "function") return window.confirm(`Replace every row in ${a.table_name}?`);
  el.confirm.returnValue = "";
  el.confirm.showModal();
  return new Promise((resolve) => {
    el.confirm.addEventListener("close", () => resolve(el.confirm.returnValue === "confirm"), { once: true });
  });
}

async function startImport() {
  if (!readiness().ok || !(await confirmReplace())) return;
  const a = current();

  hideResult();
  state.phase = "importing";
  state.logCursor = 0;
  setProgress(null, "Starting…");
  el.progress.hidden = false;
  render();

  try {
    const { job_id } = await api("POST", "/api/imports", {
      upload_id: state.upload.upload_id,
      table_name: a.table_name,
      mode: mode(),
      mapping: state.mapping,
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

function setProgress(fraction, status, count = "", done = false) {
  el.progress.classList.toggle("is-indeterminate", fraction === null);
  el.progress.classList.toggle("is-done", done);
  el.progressFill.style.transform = fraction === null ? "" : `scaleX(${Math.min(1, fraction)})`;
  el.progressStatus.textContent = status;
  el.progressCount.textContent = count;
}

function finishImport(job) {
  const table = current()?.table_name || tableName();
  if (job.state === "succeeded" || job.state === "partial") {
    state.phase = "done";
    setProgress(1, job.state === "partial" ? "Finished with errors" : "Done", `${fmt(job.rows_imported)} rows`, true);
    if (job.state === "partial") {
      showResult("warning", `${fmt(job.rows_imported)} rows imported · ${fmt(job.rows_failed)} rejected`,
        "SQL Server rejected some rows (wrong type or too long for the column). They were skipped — details are in the server log.", true);
    } else {
      showResult("success", `${fmt(job.rows_imported)} rows imported`,
        job.table_created ? `Created ${table}.` : `${mode() === "replace" ? "Replaced the rows in" : "Added to"} ${table}.`, true);
    }
  } else {
    state.phase = "idle";
    el.progress.hidden = true;
    if (job.error && !job.logs) log(job.error, "ERROR");
    showResult("error", "Import failed", job.error || "Unknown error — see Activity.");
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
  Object.assign(state, { upload: null, analysis: null, checkedInput: null, mapping: {}, filter: "all", jobId: null, phase: "idle" });
  el.progress.hidden = true;
  hideResult();
  document.querySelector(`input[name="mode"][value="${defaultMode}"]`).checked = true;
  render();
  el.fileInput.click();
}

// ── Events ─────────────────────────────────────────────

el.fileInput.addEventListener("change", () => uploadFile(el.fileInput.files[0]));
el.fileBrowse.addEventListener("click", () => el.fileInput.click());
el.fileChange.addEventListener("click", () => el.fileInput.click());

// Drop a file anywhere on the page.
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
window.addEventListener("dragenter", (e) => {
  if (!hasFiles(e) || state.phase === "importing") return;
  dragDepth += 1;
  el.dropveil.classList.add("is-visible");
});
window.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) el.dropveil.classList.remove("is-visible");
});
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  el.dropveil.classList.remove("is-visible");
  if (e.dataTransfer?.files[0] && state.phase !== "importing") uploadFile(e.dataTransfer.files[0]);
});

el.tableInput.addEventListener("input", () => {
  if (state.analysis && !current()) setNote(el.tableNote, "Press Check (or Enter) to inspect this table.");
  render();
});
el.tableInput.addEventListener("change", () => { if (!current()) checkTable(); });
el.tableInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); checkTable(); } });
el.tableCheck.addEventListener("click", checkTable);
document.querySelectorAll('input[name="mode"]').forEach((r) => r.addEventListener("change", render));
el.previewRows.addEventListener("change", renderPreview);
el.importBtn.addEventListener("click", startImport);
el.startOver.addEventListener("click", startOver);

render();
if (dbConfigured) loadTables();
