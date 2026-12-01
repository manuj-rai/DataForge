// Import page: upload -> check table -> review mapping and types -> import (background job, polled).
import { $, api, fmt, formatBytes, loadingNote, make, refreshRunningBadge, relativeTime, sendFile, toast } from "./common.js";
import { ProgressView, clock, genericLabels, insertStats } from "./progress.js";

const POLL_MS = 600;
const workbench = $("workbench");
const dbConfigured = workbench.dataset.dbConfigured === "true";
const maxBytes = Number(workbench.dataset.maxMb || 0) * 1024 * 1024;
const TYPE_CHOICES = JSON.parse(workbench.dataset.typeChoices || "[]");
const defaultMode = document.querySelector('input[name="mode"]:checked')?.value || "append";

const el = {
  fileInput: $("file-input"),
  fileCard: $("file-card"), fileExt: $("file-ext"), fileName: $("file-name"), fileMeta: $("file-meta"), fileChange: $("file-change"),
  sheetField: $("sheet-field"), sheetSelect: $("sheet-select"),
  hero: $("hero"), heroTitle: $("hero-title"), dropveil: $("dropveil"),
  tableInput: $("table-input"), tableNew: $("table-new"),
  tablePopup: $("table-popup"), tableListbox: $("table-listbox"), tableCount: $("table-count"), tablePicker: $("table-picker"), tableNote: $("table-note"),
  stepper: $("stepper"), recent: $("recent"), recentBody: $("recent-body"),
  mapSearch: $("map-search"), mapSearchWrap: $("map-search-wrap"),
  modeNote: $("mode-note"),
  summary: $("summary"), sumRows: $("sum-rows"), sumCols: $("sum-cols"), sumTable: $("sum-table"), plan: $("plan"),
  importBtn: $("import-btn"), importReason: $("import-reason"),
  progress: $("progress"), announcer: $("announcer"),
  heroProgress: $("hero-progress"), uploadBar: $("upload-progress"), uploadFill: $("upload-fill"), uploadStatus: $("upload-status"), uploadCancel: $("upload-cancel"),
  jobbar: $("jobbar"), jobbarTitle: $("jobbar-title"), jobbarSub: $("jobbar-sub"), jobbarClose: $("jobbar-close"), jobbarProgress: $("jobbar-progress"),
  result: $("result"), resultTitle: $("result-title"), resultBody: $("result-body"), resultActions: $("result-actions"),
  startOver: $("start-over"),
  mappingPanel: $("mapping-panel"), mappingTitle: $("mapping-title"), mappingSub: $("mapping-sub"), mappingTools: $("mapping-tools"),
  mappingFilters: $("mapping-filters"), mappingLegend: $("mapping-legend"), map: $("map"), mapEmpty: $("map-empty"), mapFoot: $("map-foot"),
  previewPanel: $("preview-panel"), previewRows: $("preview-rows"), previewSub: $("preview-sub"), previewTable: $("preview-table"),
  logPanel: $("log-panel"), log: $("log"), logCount: $("log-count"),
  confirm: $("confirm-replace"), confirmTable: $("confirm-table"), confirmRows: $("confirm-rows"),
};

const state = {
  upload: null,        // POST /api/uploads response (summary of the current sheet)
  analysis: null,      // POST /api/analyze response
  checkedInput: null,  // the table-name text the analysis belongs to
  mapping: {},         // file column -> SQL column | null. For a new table: column -> itself (included) | null
  types: {},           // new table: file column -> SQL type
  filter: "all",
  mapQuery: "",        // "Find a column" text
  phase: "idle",       // idle | uploading | checking | importing | done
  jobId: null,
  logCursor: 0,
  logEntries: 0,
  lastStage: null,     // the import stage last announced
  lastJob: null,       // the last job state polled, so a lost connection still shows where it was
  refreshing: false,   // switching sheets: panels show their old content dimmed
  uploadAbort: null,   // AbortController of the upload in flight
  importFailed: false, // the last import attempt failed (shown on the step bar)
  recent: [],          // the last few history entries, for the landing view
  tables: [],          // every table in the database ("schema.table")
  tablesLoaded: false,
};

const progressView = new ProgressView(el.progress);
const PAGE_TITLE = document.title;
const JOB_KEY = "dataforge.job";  // sessionStorage: the running import, so a reload can pick it up again

function setTitle(prefix) { document.title = prefix ? `${prefix} · ${PAGE_TITLE}` : PAGE_TITLE; }

// Tell screen-reader users about milestones (not every progress tick).
function announce(text) {
  el.announcer.textContent = "";
  requestAnimationFrame(() => { el.announcer.textContent = text; });
}

function rememberJob(id) { try { sessionStorage.setItem(JOB_KEY, id); } catch { /* storage unavailable */ } }
function forgetJob() { try { sessionStorage.removeItem(JOB_KEY); } catch { /* storage unavailable */ } }
function savedJob() { try { return sessionStorage.getItem(JOB_KEY); } catch { return null; } }

const tableName = () => el.tableInput.value.trim();
const mode = () => document.querySelector('input[name="mode"]:checked').value;
const current = () => (state.analysis && state.upload && state.checkedInput === tableName() ? state.analysis : null);
const plural = (n, word, many = `${word}s`) => `${fmt(n)} ${n === 1 ? word : many}`;

function setNote(node, text, kind) {
  node.textContent = text;
  node.className = "field__note" + (kind ? ` is-${kind}` : "");
}

function log(message, level = "INFO", time = new Date().toLocaleTimeString([], { hour12: false })) {
  el.logPanel.hidden = false;  // the Activity panel appears with its first entry
  const li = make("li", level === "ERROR" ? "is-error" : level === "WARN" ? "is-warn" : "");
  li.append(make("span", "log__time", time), make("span", "log__level", level), make("span", "log__msg", message));
  el.log.append(li);
  el.log.scrollTop = el.log.scrollHeight;
  state.logEntries += 1;
  el.logCount.textContent = plural(state.logEntries, "entry", "entries");
  if (level === "ERROR") el.logPanel.open = true;
}

// ── SQL types ──────────────────────────────────────────

const FAMILIES = {
  nvarchar: "text", varchar: "text", nchar: "text", char: "text", text: "text", ntext: "text", sysname: "text",
  int: "int", bigint: "int", smallint: "int", tinyint: "int",
  decimal: "decimal", numeric: "decimal", money: "decimal", smallmoney: "decimal",
  float: "float", real: "float", bit: "bit", date: "date",
  datetime: "datetime", datetime2: "datetime", smalldatetime: "datetime", time: "time",
};
const GLYPH = { text: "Aa", int: "12", decimal: "1.5", float: "1.5", bit: "✓", date: "31", datetime: "31", time: "hh" };
const LOOKS_LIKE = {
  text: "text", int: "whole numbers", decimal: "decimals", float: "decimals", bit: "yes/no values",
  date: "dates", datetime: "dates with times", time: "times",
};
// What each kind of SQL column accepts, by the kind of values detected in the file.
const FITS = {
  int: ["int", "bit"], decimal: ["int", "decimal", "bit"], float: ["int", "decimal", "float", "bit"],
  bit: ["bit", "int"], date: ["date", "datetime"], datetime: ["date", "datetime"], time: ["time"],
};

function family(type) {
  const m = /^\s*([a-z0-9_]+)/i.exec(type || "");
  return (m && FAMILIES[m[1].toLowerCase()]) || "other";
}

function textLimit(type) {
  const m = /^\s*n?(?:var)?char\((\d+)\)/i.exec(type || "");
  return m ? Number(m[1]) : null;
}

// A warning when the file's values won't fit a column of type `sqlType`, or "".
function fitNote(col, sqlType) {
  const p = state.upload?.profiles?.[col];
  if (!p || p.detected === "empty") return "";
  const fam = family(sqlType);
  if (fam === "text") {
    const limit = textLimit(sqlType);
    return limit && p.max_length > limit
      ? `The longest value has ${fmt(p.max_length)} characters but ${sqlType} holds ${fmt(limit)} — those rows will be rejected.`
      : "";
  }
  if (!FITS[fam] || FITS[fam].includes(p.detected)) return "";
  return `This column holds ${LOOKS_LIKE[p.detected] || p.detected}, but ${sqlType} needs ${LOOKS_LIKE[fam]} — rows that don't convert will be rejected.`;
}

const tableColumn = (name) => current()?.table_columns.find((c) => c.name === name);

// ── Tables ─────────────────────────────────────────────

async function loadTables() {
  loadingNote(el.tableNote, "Loading tables…");
  try {
    const { tables } = await api("GET", "/api/tables");
    state.tables = tables;
    state.tablesLoaded = true;
    if (picker.open) refreshPicker();
    if (!current()) setNote(el.tableNote, `${plural(tables.length, "table")} — pick one, or press + to create a new table.`);
  } catch (e) {
    setNote(el.tableNote, "Couldn't load the table list — you can still type a name.", "error");
    log(`Could not load tables: ${e.message}`, "WARN");
  }
}

// ── Step 1: file ───────────────────────────────────────

function resetForUpload(upload) {
  Object.assign(state, { upload, analysis: null, mapping: {}, types: {}, filter: "all", mapQuery: "" });
  el.mapSearch.value = "";
}

async function uploadFile(file) {
  if (!file || state.phase === "importing" || state.phase === "uploading") return;
  if (maxBytes && file.size > maxBytes) {
    showResult("error", "That file is too large",
      `${file.name} is ${formatBytes(file.size)}; the limit is ${formatBytes(maxBytes)}. An administrator can raise it in Settings.`);
    return;
  }
  resetForUpload(null);
  state.phase = "uploading";
  state.importFailed = false;
  hideResult();
  el.progress.hidden = true;
  const abort = new AbortController();
  state.uploadAbort = abort;
  let readingTimer = null;
  showUploadProgress(file, { phase: "upload", loaded: 0, total: file.size });
  render();

  const form = new FormData();
  form.append("file", file);
  try {
    const summary = await sendFile("/api/uploads", form, {
      signal: abort.signal,
      onProgress: (p) => {
        if (p.phase === "upload") return showUploadProgress(file, p);
        if (readingTimer) return;
        // All bytes sent: the server now reads, cleans and profiles every row.
        const since = Date.now();
        const tick = () => showUploadProgress(file, { phase: "reading", seconds: (Date.now() - since) / 1000 });
        tick();
        readingTimer = setInterval(tick, 1000);
      },
    });
    resetForUpload(summary);
    const up = state.upload;
    log(`Read ${up.filename}${up.sheet ? ` (sheet '${up.sheet}')` : ""}: ${plural(up.total_rows, "row")} × ${plural(up.columns.length, "column")}.`);
    announce(`${up.filename} is ready: ${plural(up.total_rows, "row")}, ${plural(up.columns.length, "column")}.`);
  } catch (e) {
    if (e.data?.cancelled) {
      log(`Stopped uploading ${file.name}.`, "WARN");
    } else {
      log(e.message, "ERROR");
      showResult("error", "Couldn't read the file", e.message);
    }
  } finally {
    clearInterval(readingTimer);
    state.uploadAbort = null;
    state.phase = "idle";
    el.heroTitle.textContent = "Drop a spreadsheet to start";
    el.heroProgress.hidden = true;
    el.fileInput.value = "";
    render();
  }
  if (state.upload && tableName()) checkTable();
  else if (state.upload && dbConfigured) el.tableInput.focus();
}

function showUploadProgress(file, p) {
  el.heroProgress.hidden = false;
  if (p.phase === "upload") {
    const total = p.total || file.size;
    const fraction = total ? Math.min(1, p.loaded / total) : 0;
    el.heroTitle.textContent = `Uploading ${file.name}`;
    el.uploadBar.classList.remove("is-indeterminate");
    el.uploadBar.classList.add("is-live");
    el.uploadFill.style.transform = `scaleX(${fraction})`;
    el.uploadBar.firstElementChild.setAttribute("aria-valuenow", String(Math.floor(fraction * 100)));
    el.uploadStatus.textContent = `${formatBytes(p.loaded)} of ${formatBytes(total)} · ${Math.floor(fraction * 100)}%`;
  } else {
    el.heroTitle.textContent = `Reading ${file.name}`;
    el.uploadBar.classList.add("is-indeterminate");
    el.uploadBar.classList.remove("is-live");
    el.uploadFill.style.transform = "";
    el.uploadBar.firstElementChild.removeAttribute("aria-valuenow");
    const slow = p.seconds >= 5 ? " — large files take a little while" : "";
    el.uploadStatus.textContent = `Cleaning values and detecting column types… ${clock(p.seconds)}${slow}`;
  }
}

async function changeSheet() {
  const sheet = el.sheetSelect.value;
  if (!state.upload || sheet === state.upload.sheet || state.phase !== "idle") return;
  state.phase = "uploading";
  state.refreshing = true;
  render();
  try {
    const summary = await api("GET", `/api/uploads/${state.upload.upload_id}?sheet=${encodeURIComponent(sheet)}`);
    resetForUpload(summary);
    log(`Switched to sheet '${sheet}': ${plural(summary.total_rows, "row")} × ${plural(summary.columns.length, "column")}.`);
  } catch (e) {
    log(e.message, "ERROR");
    toast(e.message, "error");
  } finally {
    state.phase = "idle";
    state.refreshing = false;
    render();
  }
  if (state.upload && tableName()) checkTable();
}

// ── Step 2: table ──────────────────────────────────────

async function checkTable() {
  if (!dbConfigured || !state.upload || !tableName() || state.phase !== "idle") return;
  const requested = tableName();
  state.phase = "checking";
  loadingNote(el.tableNote, `Looking at ${requested}…`);
  el.tablePicker.classList.add("is-loading");
  render();
  try {
    state.analysis = await api("POST", "/api/analyze", {
      upload_id: state.upload.upload_id, table_name: requested, sheet: state.upload.sheet,
    });
    state.checkedInput = requested;
    state.mapping = suggestedMapping();
    state.types = suggestedTypes();
    state.filter = "all";
    const a = state.analysis;
    log(a.table_exists ? `${a.table_name} exists with ${plural(a.table_columns.length, "column")}.` : `${a.table_name} doesn't exist yet — it will be created.`);
  } catch (e) {
    state.analysis = null;
    setNote(el.tableNote, e.message, "error");
    log(e.message, "ERROR");
  } finally {
    state.phase = "idle";
    el.tablePicker.classList.remove("is-loading");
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

function suggestedTypes() {
  const types = {};
  for (const col of state.upload.columns) types[col] = state.upload.profiles?.[col]?.type || "NVARCHAR(MAX)";
  return types;
}

function duplicateTargets() {
  if (!state.analysis?.table_exists) return new Set();
  const counts = {};
  for (const target of Object.values(state.mapping)) if (target) counts[target] = (counts[target] || 0) + 1;
  return new Set(Object.keys(counts).filter((k) => counts[k] > 1));
}

function missingRequired() {
  const a = current();
  if (!a?.table_exists) return [];
  const filled = new Set(Object.values(state.mapping).filter(Boolean));
  return a.table_columns.filter((c) => c.required && !filled.has(c.name));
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

const BADGE_HELP = {
  exact: "Same name as the table column.",
  fuzzy: "A similar name — check that it's the right column.",
  manual: "You picked this column.",
  dupe: "Another file column goes to the same table column.",
  skip: "This column won't be imported.",
};

const FILTERS = {
  existing: [
    ["all", "All", () => true],
    ["review", "Needs review", (k, note) => k === "fuzzy" || k === "dupe" || !!note],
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

function fileCell(col, withCheckbox, locked) {
  const cell = make("div", "map__file");
  if (withCheckbox) {
    const label = make("label", "check");
    const box = make("input");
    box.type = "checkbox";
    box.checked = !!state.mapping[col];
    box.disabled = locked;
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

function typePicker(col, disabled) {
  const chosen = state.types[col];
  const detected = state.upload.profiles?.[col]?.type;
  const wrap = make("span", "hallmark" + (detected && chosen !== detected ? " is-changed" : ""));
  const glyph = make("span", "hallmark__glyph", GLYPH[family(chosen)] || "··");
  glyph.setAttribute("aria-hidden", "true");
  const select = make("select");
  select.setAttribute("aria-label", `SQL type for ${col}`);
  for (const t of new Set([detected, ...TYPE_CHOICES, chosen].filter(Boolean))) select.append(new Option(t, t));
  select.value = chosen;
  select.disabled = disabled;
  select.title = detected ? `Detected from the data: ${detected}` : "";
  select.addEventListener("change", () => { state.types[col] = select.value; render(); });
  wrap.append(glyph, select);
  return wrap;
}

function mapRow(className, ...cells) {
  const row = make("div", `map__row ${className}`);
  row.setAttribute("role", "row");
  row.append(...cells.filter(Boolean));
  return row;
}

function setTools(buttons, locked) {
  el.mappingTools.replaceChildren(...buttons.map(([label, onClick]) => {
    const b = make("button", "btn btn--quiet btn--sm", label);
    b.type = "button";
    b.disabled = locked;
    b.addEventListener("click", () => { onClick(); render(); });
    return b;
  }));
}

function chips(columns, className = "") {
  const box = make("div", "map__chips");
  for (const c of columns) {
    const chip = make("span", `chip ${className}`.trim(), c.name);
    chip.append(make("small", null, c.type));
    box.append(chip);
  }
  return box;
}

// While a table is being looked at for the first time: the file's columns, with placeholders for the rest.
function renderMappingSkeleton() {
  el.mappingPanel.hidden = false;
  el.mappingPanel.classList.remove("is-refreshing");
  el.mappingPanel.setAttribute("aria-busy", "true");
  el.mappingTitle.textContent = "Looking at the table…";
  el.mappingSub.textContent = `Reading the columns of ${tableName()} and matching them to the file.`;
  el.mappingTools.replaceChildren();
  el.mappingFilters.replaceChildren(...[0, 1, 2].map(() => make("span", "skeleton skeleton--chip")));
  el.mappingLegend.hidden = true;
  const placeholder = (className) => { const d = make("div"); d.append(make("span", `skeleton ${className}`)); return d; };
  const rows = state.upload.columns.slice(0, 8).map((col) => {
    const file = make("div", "map__file");
    const text = make("span");
    text.append(make("span", "map__name", col), make("span", "skeleton skeleton--sub"));
    file.append(text);
    return mapRow("", file, make("div"), placeholder("skeleton--control"), placeholder("skeleton--chip"));
  });
  el.map.replaceChildren(mapRow("map__row--head", make("span", null, "File column"), make("span"),
    make("span", null, "Table column"), make("span")), ...rows);
  el.mapEmpty.hidden = true;
  el.mapFoot.hidden = true;
}

function renderMapping() {
  const a = current();
  const checking = state.phase === "checking";
  if (!a && checking && state.upload) return renderMappingSkeleton();
  el.mappingPanel.removeAttribute("aria-busy");
  el.mappingPanel.classList.toggle("is-refreshing", !!a && (checking || state.refreshing));
  el.mappingPanel.hidden = !a;
  if (!a) return;

  const columns = state.upload.columns;
  const isNew = !a.table_exists;
  const locked = state.phase === "importing" || state.phase === "done";
  const dupes = duplicateTargets();
  const kinds = Object.fromEntries(columns.map((c) => [c, rowKind(c, dupes)]));
  const notes = Object.fromEntries(columns.map((c) => {
    if (kinds[c] === "skip") return [c, ""];
    return [c, fitNote(c, isNew ? state.types[c] : tableColumn(state.mapping[c])?.type)];
  }));
  const counts = {};
  for (const k of Object.values(kinds)) counts[k] = (counts[k] || 0) + 1;
  const included = columns.length - (counts.skip || 0);
  const warnings = Object.values(notes).filter(Boolean).length;

  // Header + tools
  el.mappingTitle.textContent = isNew ? "New table" : "Column mapping";
  el.mappingSub.textContent = isNew
    ? `${a.table_name} will be created with ${included} of ${plural(columns.length, "column")}. Check each column's type.`
    : `${a.table_name} · ${included} of ${columns.length} file columns mapped`;
  setTools(isNew
    ? [["Include all", () => { for (const c of columns) state.mapping[c] = c; }],
       ["Exclude all", () => { for (const c of columns) state.mapping[c] = null; }],
       ["Reset types", () => { state.types = suggestedTypes(); }]]
    : [["Reset to suggestions", () => { state.mapping = suggestedMapping(); }],
       ["Skip all", () => { for (const c of columns) state.mapping[c] = null; }]], locked);
  el.mappingLegend.hidden = isNew;
  el.mapSearchWrap.hidden = columns.length <= 8;  // only worth it for wide files
  const query = state.mapQuery.trim().toLowerCase();
  const matchesQuery = (c) => !query || c.toLowerCase().includes(query) || (state.mapping[c] || "").toLowerCase().includes(query);

  // Filters
  const filters = FILTERS[isNew ? "new" : "existing"];
  if (!filters.some(([id]) => id === state.filter)) state.filter = "all";
  el.mappingFilters.replaceChildren(...filters.map(([id, label, test]) => {
    const n = columns.filter((c) => test(kinds[c], notes[c])).length;
    const b = make("button", "filter" + (id === "review" && (counts.dupe || warnings) ? " filter--attention" : ""));
    b.type = "button";
    b.setAttribute("aria-pressed", String(state.filter === id));
    b.append(label, make("span", "filter__count", n));
    b.addEventListener("click", () => { state.filter = id; render(); });
    return b;
  }));
  const test = filters.find(([id]) => id === state.filter)[2];

  // Rows
  const rows = [mapRow("map__row--head", make("span", null, "File column"), make("span"),
    make("span", null, isNew ? "New column" : "Table column"), make("span", null, isNew ? "Type" : "Match"))];
  for (const col of columns.filter((c) => test(kinds[c], notes[c]) && matchesQuery(c))) {
    const kind = kinds[col];
    let target, last;
    if (isNew) {
      target = make("div", "map__target map__name", kind === "skip" ? "—" : col);
      last = typePicker(col, locked || kind === "skip");
    } else {
      const select = make("select", "input input--select");
      select.setAttribute("aria-label", `Table column for ${col}`);
      select.append(new Option("— skip this column —", ""));
      for (const c of a.table_columns) {
        const extra = !c.insertable ? "  · filled by SQL Server" : c.required ? "  · required" : "";
        const option = new Option(`${c.name}  ·  ${c.type}${extra}`, c.name);
        option.disabled = !c.insertable;
        select.append(option);
      }
      select.value = state.mapping[col] || "";
      select.disabled = locked;
      select.addEventListener("change", () => { state.mapping[col] = select.value || null; render(); });
      target = make("div", "map__target");
      target.append(select);
      last = make("span", `badge badge--${kind}`, badgeText(kind, col));
      last.title = BADGE_HELP[kind] || "";
    }
    const note = notes[col] ? make("p", "map__note", notes[col]) : null;
    rows.push(mapRow(`is-${kind}`, fileCell(col, isNew, locked), make("div", `link link--${kind}`), target, last, note));
  }
  el.map.replaceChildren(...rows);
  el.mapEmpty.hidden = rows.length > 1;
  el.mapEmpty.textContent = query ? `No columns match “${state.mapQuery.trim()}”.` : "No columns match this filter.";

  // Footer: problems first, then what the table won't get
  el.mapFoot.className = "map__foot";
  const required = missingRequired();
  if (dupes.size) {
    el.mapFoot.classList.add("is-error");
    el.mapFoot.replaceChildren(make("p", null, `More than one file column goes to ${[...dupes].join(", ")} — each table column can only be filled once.`));
  } else if (required.length) {
    el.mapFoot.classList.add("is-error");
    el.mapFoot.replaceChildren(
      make("p", null, `${required.length === 1 ? "This column needs" : "These columns need"} a value in every row — map a file column to ${required.length === 1 ? "it" : "each"}:`),
      chips(required, "chip--required"));
  } else if (isNew) {
    el.mapFoot.replaceChildren(make("p", null,
      "Types were detected from every row of the file. Pick another type from a column's list if you know better — values that don't fit are rejected row by row."));
  } else {
    const filled = new Set(Object.values(state.mapping).filter(Boolean));
    const unfilled = a.table_columns.filter((c) => c.insertable && !filled.has(c.name));
    const auto = a.table_columns.filter((c) => !c.insertable);
    const parts = [];
    if (!unfilled.length) {
      parts.push(make("p", null, "Every table column receives data from this file."));
    } else {
      const one = unfilled.length === 1;
      parts.push(make("p", null, `Not filled by this file — ${one ? "this column gets" : `these ${unfilled.length} columns get`} NULL or ${one ? "its" : "their"} default:`), chips(unfilled));
    }
    if (auto.length) parts.push(make("p", null, `SQL Server fills ${auto.map((c) => c.name).join(", ")} itself.`));
    el.mapFoot.replaceChildren(...parts);
  }
  el.mapFoot.hidden = false;
}

// ── Preview (reflects the mapping) ─────────────────────

const TARGET_LABEL = { skip: (a) => (a.table_exists ? "skipped" : "excluded"), new: () => "→ new column" };

function renderPreview() {
  const preview = state.upload?.preview;
  el.previewPanel.hidden = !preview;
  el.previewPanel.classList.toggle("is-refreshing", !!preview && state.refreshing);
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
      const type = kind === "skip" ? "" : a.table_exists ? tableColumn(state.mapping[c])?.type : state.types[c];
      if (type) th.append(make("span", "th__type", type));
    } else if (state.upload.profiles?.[c]) {
      th.append(make("span", "th__type", state.upload.profiles[c].type));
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
  el.previewSub.textContent = `First ${fmt(rows.length)} of ${plural(state.upload.total_rows, "row")}, cleaned exactly as they will be sent` +
    (a ? " — skipped columns are hatched." : ". Detected types are shown under each name.");
}

// ── Readiness, plan + render ───────────────────────────

function readiness() {
  if (state.phase === "importing" || state.phase === "done") return { ok: false, reason: "" };
  if (state.phase === "uploading") return { ok: false, reason: state.upload ? "Loading the sheet…" : "Loading the file…" };
  if (!state.upload) return { ok: false, reason: "Choose a file to begin." };
  if (!dbConfigured) return { ok: false, reason: "Connect a database in Settings to import." };
  if (!state.upload.total_rows) return { ok: false, reason: "This sheet has no data rows." };
  if (!tableName()) return { ok: false, reason: "Pick the destination table." };
  if (state.phase === "checking") return { ok: false, reason: "Checking table…" };
  const a = current();
  if (!a) return { ok: false, reason: "Pick a table from the list, or type a name and press Enter." };

  if (Object.values(state.mapping).every((v) => !v)) {
    return { ok: false, reason: a.table_exists ? "Map at least one column." : "Include at least one column." };
  }
  if (duplicateTargets().size) return { ok: false, reason: "Fix the duplicate mappings first.", danger: true };
  const required = missingRequired();
  if (required.length) return { ok: false, reason: `Map the required column${required.length > 1 ? "s" : ""}: ${required.map((c) => c.name).join(", ")}.`, danger: true };
  if (a.table_exists && mode() === "replace") return { ok: true, reason: "Check the steps above — this can't be undone.", danger: true };
  return { ok: true, reason: "" };
}

function planSteps() {
  const a = current();
  const up = state.upload;
  if (!up || !a) return [];
  const rows = plural(up.total_rows, "row");
  const included = Object.values(state.mapping).filter(Boolean).length;
  if (!a.table_exists) {
    return [[`Create ${a.table_name} with ${plural(included, "column")}`], [`Insert ${rows}`],
      ["Rows SQL Server rejects are skipped and listed", "muted"]];
  }
  const fillable = a.table_columns.filter((c) => c.insertable).length;
  if (mode() === "replace") {
    return [[`Delete every row now in ${a.table_name}`, "danger"], [`Insert ${rows} into ${included} of ${fillable} columns`],
      ["If anything fails, the old rows stay", "muted"]];
  }
  return [[`Add ${rows} after the existing ones`], [`Fill ${included} of ${plural(fillable, "column")}`],
    ["Rows SQL Server rejects are skipped and listed", "muted"]];
}

function render() {
  const up = state.upload;
  const a = current();
  const locked = state.phase === "importing" || state.phase === "uploading";
  const frozen = locked || state.phase === "done"; // after success the server has deleted the upload

  // file
  el.hero.hidden = !!up;
  el.hero.classList.toggle("is-busy", state.phase === "uploading" && !up);
  el.fileCard.hidden = !up;
  el.fileChange.disabled = locked;
  if (up) {
    const ext = up.filename.split(".").pop().toUpperCase();
    el.fileExt.textContent = ext;
    el.fileExt.className = "file-card__icon" + (ext === "CSV" ? " is-csv" : "");
    el.fileName.textContent = up.filename;
    el.fileName.title = up.filename;
    el.fileMeta.textContent = `${plural(up.total_rows, "row")} · ${plural(up.columns.length, "column")} · ${formatBytes(up.size)}`;
  }
  const sheets = up?.sheets || [];
  el.sheetField.hidden = sheets.length < 2;
  if (sheets.length > 1) {
    if (el.sheetSelect.options.length !== sheets.length || [...el.sheetSelect.options].some((o, i) => o.value !== sheets[i])) {
      el.sheetSelect.replaceChildren(...sheets.map((s) => new Option(s, s)));
    }
    el.sheetSelect.value = up.sheet;
    el.sheetSelect.disabled = frozen || state.phase === "checking";
  }

  // table
  el.tableInput.disabled = !dbConfigured || frozen;
  el.tableNew.disabled = !dbConfigured || frozen;
  if (el.tableInput.disabled) closePicker();
  if (a && state.phase === "done") {
    setNote(el.tableNote, a.table_exists ? `Imported into ${a.table_name}.` : `Created ${a.table_name}.`, "existing");
  } else if (a) {
    setNote(el.tableNote, a.table_exists ? `Existing table · ${plural(a.table_columns.length, "column")}` : `New table — ${a.table_name} will be created.`,
      a.table_exists ? "existing" : "new");
  }
  $("step-table").classList.toggle("is-done", !!a);

  // mode
  const replacing = mode() === "replace" && !(a && !a.table_exists);
  document.querySelectorAll('input[name="mode"]').forEach((r) => { r.disabled = frozen; });
  setNote(el.modeNote,
    a && !a.table_exists ? "A new table starts empty, so both modes do the same thing."
      : replacing ? "Existing rows are deleted first. If the import fails, they are kept."
      : "New rows are added after the existing ones.",
    replacing ? "danger" : null);
  $("step-mode").classList.toggle("is-done", !!a);

  // summary, plan + commit
  el.summary.hidden = !(up && a);
  if (up && a) {
    const included = Object.values(state.mapping).filter(Boolean).length;
    el.sumRows.textContent = fmt(up.total_rows);
    el.sumCols.textContent = `${included} of ${up.columns.length}`;
    el.sumTable.replaceChildren(a.table_name);
    if (!a.table_exists) el.sumTable.append(make("span", "tag tag--new", "new"));
  }
  const steps = state.phase === "done" || state.phase === "importing" || !el.progress.hidden ? [] : planSteps();
  el.plan.hidden = !steps.length;
  el.plan.replaceChildren(...steps.map(([text, kind]) => make("li", kind ? `is-${kind}` : null, text)));

  const r = readiness();
  el.importBtn.disabled = !r.ok;
  el.importBtn.classList.toggle("is-replace", r.ok && replacing);
  el.importBtn.textContent = state.phase === "importing" ? "Importing…"
    : state.phase === "done" ? "Imported"
    : !up?.total_rows ? "Import"
    : replacing && a ? `Replace with ${plural(up.total_rows, "row")}`
    : `Import ${plural(up.total_rows, "row")}`;
  el.importReason.textContent = r.reason;
  el.importReason.className = "commit__reason" + (r.danger ? " is-danger" : "");
  el.importReason.hidden = !r.reason;

  renderMapping();
  renderPreview();
  renderStepper();
  renderRecent();
}

// ── Step bar ───────────────────────────────────────────

const STEP_ICONS = { upload: "import", table: "database", map: "map", import: "run" };

function fitWarnings() {
  const a = current();
  if (!a) return 0;
  return state.upload.columns.filter((c) => state.mapping[c]
    && fitNote(c, a.table_exists ? tableColumn(state.mapping[c])?.type : state.types[c])).length;
}

// [status, caption] for each step. status: upcoming | current | working | done | warning | failed
function stepStates() {
  const up = state.upload;
  const a = current();
  const importing = state.phase === "importing";
  const done = state.phase === "done";
  const included = Object.values(state.mapping).filter(Boolean).length;
  const duplicates = a ? duplicateTargets().size : 0;
  const required = a ? missingRequired().length : 0;
  const warnings = a && included && !duplicates && !required ? fitWarnings() : 0;
  const stats = state.lastJob ? insertStats(state.lastJob) : null;
  const replacing = a?.table_exists && mode() === "replace";
  const how = !a ? "" : !a.table_exists ? "new table" : replacing ? "replace rows" : "append rows";

  // 1. a file, 2. the table it goes into, 3. a sound mapping, 4. the import itself.
  const upload = up ? ["done", up.filename]
    : state.phase === "uploading" ? ["working", "Uploading…"]
    : ["current", "Choose a file"];
  const table = !up ? ["upcoming", "Pick where it goes"]
    : state.phase === "checking" ? ["working", `Looking at ${tableName()}…`]
    : a ? ["done", `${a.table_name} · ${how}`]
    : ["current", "Pick where it goes"];
  const map = !a ? ["upcoming", "Match the file to the table"]
    : !included ? ["current", a.table_exists ? "Map at least one column" : "Include at least one column"]
    : duplicates ? ["warning", "Fix the duplicate columns"]
    : required ? ["warning", "Map the required columns"]
    : warnings && !importing && !done ? ["warning", `${plural(warnings, "column")} to review`]
    : ["done", a.table_exists ? `${included} of ${up.columns.length} columns` : `${plural(included, "column")}, types set`];
  const run = importing ? ["working", stats?.fraction != null ? `Importing · ${Math.floor(stats.fraction * 100)}%` : "Starting…"]
    : done ? ["done", `${plural(state.lastJob?.rows_imported ?? up?.total_rows ?? 0, "row")} imported`]
    : state.importFailed ? ["failed", "Failed — see the result"]
    : readiness().ok ? ["current", replacing ? "Ready — replaces the rows" : "Ready to import"]
    : ["upcoming", "Write to SQL Server"];
  return { upload, table, map, import: run };
}

function renderStepper() {
  const states = stepStates();
  for (const li of el.stepper.children) {
    const [status, caption] = states[li.dataset.step];
    li.className = `stepper__step is-${status}`;
    li.querySelector("[data-step-sub]").textContent = caption;
    li.querySelector("use").setAttribute("href",
      status === "done" ? "#i-tick" : status === "failed" ? "#i-cross" : `#i-${STEP_ICONS[li.dataset.step]}`);
    const button = li.querySelector("button");
    if (status === "current" || status === "working") button.setAttribute("aria-current", "step");
    else button.removeAttribute("aria-current");
  }
}

function goToStep(step) {
  const target = {
    upload: () => (state.upload ? el.fileCard : el.hero),
    table: () => el.tableInput,
    map: () => (current() ? el.mappingPanel : el.tableInput),
    import: () => el.importBtn,
  }[step]();
  target.scrollIntoView({ behavior: "smooth", block: "center" });
  if (target === el.tableInput && !el.tableInput.disabled) el.tableInput.focus({ preventScroll: true });
}

// ── Recent imports (landing view) ──────────────────────

const RESULT_BADGE = { succeeded: ["Completed", "exact"], partial: ["Some rows rejected", "fuzzy"], failed: ["Failed", "dupe"] };

function recentRow(entry) {
  const tr = make("tr");
  const ext = (entry.file_name.split(".").pop() || "").toUpperCase();
  const file = make("td", "is-file");
  file.append(make("span", `filetag${ext === "CSV" ? " is-csv" : ""}`, ext), entry.file_name);
  file.title = entry.file_name;
  const modeCell = make("td");
  modeCell.append(make("span", `pill${entry.mode === "replace" ? " pill--danger" : ""}`, entry.mode === "replace" ? "Replace" : "Append"));
  const [label, kind] = RESULT_BADGE[entry.state] || [entry.state, "skip"];
  const result = make("td");
  result.append(make("span", `badge badge--${kind}`, label));
  const when = make("td", "num", relativeTime(entry.started_at));
  when.title = new Date(entry.started_at).toLocaleString();
  tr.append(file, make("td", "mono", entry.table_name), modeCell, make("td", "num is-num", fmt(entry.rows_imported)), result, when);
  return tr;
}

function renderRecent() {
  el.recent.hidden = !!state.upload || state.phase === "uploading" || !state.recent.length;
  if (!el.recent.hidden && el.recentBody.childElementCount !== state.recent.length) {
    el.recentBody.replaceChildren(...state.recent.map(recentRow));
  }
}

async function loadRecent() {
  try {
    ({ entries: state.recent } = await api("GET", "/api/history?limit=5"));
    el.recentBody.replaceChildren(...state.recent.map(recentRow));
  } catch {
    state.recent = [];
  }
  renderRecent();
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

function stageLabels() {
  const a = current();
  const table = a?.table_name || tableName();
  return {
    read: "Read the file",
    connect: "Connect to SQL Server",
    prepare: a && !a.table_exists ? `Create ${table}` : mode() === "replace" ? `Empty ${table} (undone if anything fails)` : "Check the table",
    insert: "Insert rows",
  };
}

async function startImport() {
  if (!readiness().ok || !(await confirmReplace())) return;
  const a = current();

  hideResult();
  state.phase = "importing";
  state.logCursor = 0;
  state.lastStage = null;
  state.lastJob = null;
  state.jobId = null;
  state.importFailed = false;
  el.progress.hidden = false;
  progressView.start(stageLabels());
  setTitle("Importing…");
  announce("Import started.");
  render();

  const body = {
    upload_id: state.upload.upload_id,
    table_name: a.table_name,
    mode: mode(),
    mapping: state.mapping,
    sheet: state.upload.sheet,
  };
  if (!a.table_exists) {
    body.column_types = Object.fromEntries(Object.entries(state.types).filter(([col]) => state.mapping[col]));
  }
  try {
    const { job_id } = await api("POST", "/api/imports", body);
    state.jobId = job_id;
    rememberJob(job_id);
    refreshRunningBadge();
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

    const labels = stageLabels();
    const stats = progressView.update(job, labels);
    if (job.stage !== state.lastStage && labels[job.stage]) announce(`${labels[job.stage]}…`);
    state.lastStage = job.stage;
    state.lastJob = job;
    renderStepper();
    setTitle(stats.fraction !== null ? `${Math.floor(stats.fraction * 100)}% imported` : "Importing…");

    if (job.finished) return finishImport(job);
    setTimeout(() => poll(0), POLL_MS);
  } catch (e) {
    if (failures < 5) return setTimeout(() => poll(failures + 1), POLL_MS * 2);
    finishImport({ state: "failed", error: `Lost contact with the server: ${e.message}` });
  }
}

function finishImport(job) {
  const table = current()?.table_name || tableName();
  forgetJob();
  setTitle("");
  if (state.jobId) progressView.update({ ...state.lastJob, ...job, finished: true }, stageLabels());
  if (job.state === "succeeded" || job.state === "partial") {
    state.phase = "done";
    announce(`Import finished: ${plural(job.rows_imported, "row")} imported${job.rows_failed ? `, ${fmt(job.rows_failed)} rejected` : ""}.`);
    if (job.state === "partial") {
      showResult("warning", `${plural(job.rows_imported, "row")} imported · ${fmt(job.rows_failed)} rejected`,
        "SQL Server rejected some rows (wrong type or too long for the column). The first ones are listed under Activity.", true);
      el.logPanel.open = true;
      toast(`${fmt(job.rows_imported)} rows imported, ${fmt(job.rows_failed)} rejected`, "warning");
    } else {
      showResult("success", `${plural(job.rows_imported, "row")} imported`,
        job.table_created ? `Created ${table}.` : `${mode() === "replace" ? "Replaced the rows in" : "Added to"} ${table}.`, true);
      toast(`${plural(job.rows_imported, "row")} imported into ${table}`);
    }
  } else {
    state.phase = "idle";
    state.importFailed = true;
    el.progress.hidden = !state.jobId;  // keep the steps visible to show where it stopped
    announce(`Import failed. ${job.error || ""}`);
    if (job.error && !job.logs) log(job.error, "ERROR");
    showResult("error", "Import failed", job.error || "Unknown error — see Activity.");
    el.logPanel.open = true;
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

// ── An import that kept running while the page reloaded ──

async function resumeJob() {
  const id = savedJob();
  if (!id) return;
  const view = new ProgressView(el.jobbarProgress);
  el.jobbar.hidden = false;
  let failures = 0;

  const finish = (job) => {
    forgetJob();
    const ok = job.state !== "failed";
    el.jobbar.classList.add(job.state === "succeeded" ? "is-success" : ok ? "is-warning" : "is-error");
    el.jobbarTitle.textContent = ok
      ? `${plural(job.rows_imported, "row")} imported into ${job.table_name}${job.rows_failed ? ` · ${fmt(job.rows_failed)} rejected` : ""}`
      : `Import into ${job.table_name} failed`;
    if (!ok && job.error) el.jobbarSub.textContent = job.error;
    el.jobbarClose.hidden = false;
    toast(el.jobbarTitle.textContent, job.state === "succeeded" ? "success" : ok ? "warning" : "error");
  };

  const tick = async () => {
    try {
      const job = await api("GET", `/api/imports/${id}?since=1000000000`);  // no logs needed here
      el.jobbarTitle.textContent = `Importing into ${job.table_name}`;
      el.jobbarSub.textContent = `${job.file_name} · ${job.mode === "replace" ? "Replace" : "Append"} · still running on the server after this page reloaded`;
      view.update(job, genericLabels(job));
      if (job.finished) return finish(job);
      setTimeout(tick, POLL_MS);
    } catch (e) {
      if (e.status === 404) { forgetJob(); el.jobbar.hidden = true; return; }
      if (++failures < 5) return setTimeout(tick, POLL_MS * 2);
      el.jobbarSub.textContent = `Lost contact with the server: ${e.message}`;
    }
  };
  tick();
}

function startOver() {
  Object.assign(state, { upload: null, analysis: null, checkedInput: null, mapping: {}, types: {}, filter: "all", jobId: null, phase: "idle",
    importFailed: false, lastJob: null });
  loadRecent();
  el.progress.hidden = true;
  hideResult();
  document.querySelector(`input[name="mode"][value="${defaultMode}"]`).checked = true;
  render();
  el.fileInput.click();
}

// ── Table picker (combobox) ───────────────────────────
// The field filters the list as you type; arrows move, Enter chooses, Esc closes. Tables are grouped by
// schema (recently imported ones first) and, when the name is new, the last option creates it.

const PICKER_LIMIT = 200;
const NEW_TABLE_NAME = /^(?:[A-Za-z0-9_]+\.)?[A-Za-z0-9_]+$/;
const picker = { open: false, active: -1, items: [], matches: 0, creating: false };

const defaultSchema = () => workbench.dataset.schema || "dbo";
const qualifyName = (name) => (name.includes(".") ? name : `${defaultSchema()}.${name}`);
const schemaOf = (name) => name.slice(0, name.indexOf("."));
const tablePart = (name) => name.slice(name.indexOf(".") + 1);

function svgIcon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

function highlighted(text, query) {
  const fragment = document.createDocumentFragment();
  const at = query ? text.toLowerCase().indexOf(query) : -1;
  if (at < 0) {
    fragment.append(text);
  } else {
    fragment.append(text.slice(0, at), make("mark", null, text.slice(at, at + query.length)), text.slice(at + query.length));
  }
  return fragment;
}

function pickerItems() {
  const raw = tableName();
  const query = raw.toLowerCase();
  const items = [];
  if (!query) {
    const recent = [...new Set(state.recent.map((e) => e.table_name))].filter((t) => state.tables.includes(t)).slice(0, 4);
    for (const t of recent) items.push({ kind: "table", value: t, group: "Recently imported", label: t });
  }
  const matches = state.tables.filter((t) => !query || t.toLowerCase().includes(query));
  picker.matches = matches.length;
  for (const t of matches.slice(0, PICKER_LIMIT)) items.push({ kind: "table", value: t, group: schemaOf(t), label: tablePart(t) });
  const exists = state.tables.some((t) => t.toLowerCase() === qualifyName(raw).toLowerCase());
  if (raw && !raw.endsWith(".") && !exists && NEW_TABLE_NAME.test(raw)) {
    items.push({ kind: "new", value: qualifyName(raw), group: "New table" });
  }
  return items;
}

// The option Enter would choose: an exact match, else "create" when making a new table, else the first match.
function defaultActive() {
  const raw = tableName().toLowerCase();
  if (!raw) return -1;
  const exact = picker.items.findIndex((i) => i.kind === "table" && i.value.toLowerCase() === qualifyName(raw).toLowerCase());
  if (exact >= 0) return exact;
  const create = picker.items.findIndex((i) => i.kind === "new");
  if (picker.creating && create >= 0) return create;
  return picker.items.length ? 0 : -1;
}

function renderPicker() {
  const query = tableName().toLowerCase();
  const mark = query.includes(".") ? query.slice(query.indexOf(".") + 1) : query;
  const analysed = current()?.table_name;
  const nodes = [];
  let group = null;
  picker.items.forEach((item, i) => {
    if (item.group !== group) {
      group = item.group;
      const head = make("div", "picker__group", group);
      head.setAttribute("role", "presentation");
      nodes.push(head);
    }
    const option = make("div", "picker__option" + (item.kind === "new" ? " picker__option--new" : "") + (item.value === analysed ? " is-current" : ""));
    option.id = `table-option-${i}`;
    option.setAttribute("role", "option");
    option.setAttribute("aria-selected", String(i === picker.active));
    if (item.kind === "new") {
      option.append(svgIcon("plus"), make("span", null, "Create "), make("b", "mono", item.value));
    } else {
      const name = make("span", "picker__name");
      name.append(highlighted(item.label, item.group === "Recently imported" ? query : mark));
      option.append(svgIcon("database"), name);
    }
    option.addEventListener("mousedown", (e) => { e.preventDefault(); choose(i); });
    option.addEventListener("mousemove", () => { if (picker.active !== i) setActive(i, false); });
    nodes.push(option);
  });
  if (!picker.items.length) {
    nodes.push(make("div", "picker__empty",
      !state.tablesLoaded ? "Loading tables…"
        : !state.tables.length ? "No tables yet — type a name to create one."
        : `No table matches “${tableName()}”.`));
  }
  el.tableListbox.replaceChildren(...nodes);
  const total = state.tables.length;
  el.tableCount.textContent = !state.tablesLoaded ? ""
    : query ? `${fmt(picker.matches)} of ${plural(total, "table")}${picker.matches > PICKER_LIMIT ? ` · first ${PICKER_LIMIT}` : ""}`
    : plural(total, "table");
  if (picker.active >= 0) el.tableInput.setAttribute("aria-activedescendant", `table-option-${picker.active}`);
  else el.tableInput.removeAttribute("aria-activedescendant");
}

function setActive(index, scroll = true) {
  picker.active = index;
  el.tableListbox.querySelectorAll("[role=option]").forEach((o) => o.setAttribute("aria-selected", String(o.id === `table-option-${index}`)));
  if (index >= 0) el.tableInput.setAttribute("aria-activedescendant", `table-option-${index}`);
  if (scroll && index >= 0) $(`table-option-${index}`)?.scrollIntoView({ block: "nearest" });
}

function refreshPicker() {
  picker.items = pickerItems();
  picker.active = defaultActive();
  renderPicker();
  positionPicker();
}

function openPicker() {
  if (el.tableInput.disabled || picker.open) return;
  picker.open = true;
  el.tablePopup.hidden = false;
  el.tablePicker.classList.add("is-open");
  el.tableInput.setAttribute("aria-expanded", "true");
  refreshPicker();
}

function closePicker() {
  if (!picker.open) return;
  picker.open = false;
  picker.active = -1;
  picker.creating = false;
  el.tablePopup.hidden = true;
  el.tablePicker.classList.remove("is-open");
  el.tableInput.setAttribute("aria-expanded", "false");
  el.tableInput.removeAttribute("aria-activedescendant");
}

// Fixed position, so the scrolling options panel can't clip it; opens upwards when there's no room below.
function positionPicker() {
  if (!picker.open) return;
  const box = el.tablePicker.getBoundingClientRect();
  const width = Math.min(Math.max(box.width, 340), window.innerWidth - 16);
  const left = Math.max(8, Math.min(box.left, window.innerWidth - width - 8));
  const below = window.innerHeight - box.bottom - 12;
  const above = box.top - 12;
  const up = below < 240 && above > below;
  Object.assign(el.tablePopup.style, {
    left: `${left}px`, width: `${width}px`,
    top: up ? "auto" : `${box.bottom + 4}px`,
    bottom: up ? `${window.innerHeight - box.top + 4}px` : "auto",
  });
  el.tableListbox.style.maxHeight = `${Math.max(140, Math.min(320, (up ? above : below) - 44))}px`;
  el.tablePopup.classList.toggle("is-up", up);
}

function choose(index) {
  const item = picker.items[index];
  if (!item) return;
  el.tableInput.value = item.value;
  closePicker();
  if (item.kind === "new") setNote(el.tableNote, `${item.value} will be created.`, "new");
  render();
  checkTable();
}

function pickerKeydown(e) {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    if (!picker.open) return openPicker();
    const n = picker.items.length;
    if (!n) return;
    const down = e.key === "ArrowDown";
    setActive(picker.active < 0 ? (down ? 0 : n - 1) : (picker.active + (down ? 1 : n - 1)) % n);
  } else if (e.key === "Enter") {
    e.preventDefault();
    if (picker.open && picker.active >= 0) return choose(picker.active);
    closePicker();
    checkTable();
  } else if (e.key === "Escape" && picker.open) {
    e.preventDefault();
    closePicker();
  } else if (e.key === "Tab") {
    closePicker();
  }
}

// ── Events ─────────────────────────────────────────────

el.fileInput.addEventListener("change", () => uploadFile(el.fileInput.files[0]));
el.fileChange.addEventListener("click", () => el.fileInput.click());
el.sheetSelect.addEventListener("change", changeSheet);
el.mapSearch.addEventListener("input", () => { state.mapQuery = el.mapSearch.value; renderMapping(); });
el.uploadCancel.addEventListener("click", (e) => {
  e.preventDefault();
  e.stopPropagation();
  state.uploadAbort?.abort();
});
el.jobbarClose.addEventListener("click", () => { el.jobbar.hidden = true; });
window.addEventListener("beforeunload", (e) => {
  if (state.uploadAbort) e.preventDefault();  // leaving would cancel the upload (a running import carries on)
});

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
  if (state.analysis && !current()) setNote(el.tableNote, "Pick a table from the list, or press Enter.");
  if (picker.open) refreshPicker();
  else openPicker();
  render();
});
el.tableInput.addEventListener("focus", () => openPicker());
el.tableInput.addEventListener("click", () => { if (!picker.open) openPicker(); });
el.tableInput.addEventListener("blur", closePicker);
el.tableInput.addEventListener("keydown", pickerKeydown);
el.tablePopup.addEventListener("mousedown", (e) => e.preventDefault());  // keep focus in the field
window.addEventListener("scroll", positionPicker, { passive: true, capture: true });
window.addEventListener("resize", positionPicker);
el.tableNew.addEventListener("click", () => {
  const schema = workbench.dataset.schema || "dbo";
  picker.creating = true;
  el.tableInput.value = `${schema}.`;
  setNote(el.tableNote, `Type the new table's name after “${schema}.”, then press Enter.`, "new");
  el.tableInput.focus();
  el.tableInput.setSelectionRange(el.tableInput.value.length, el.tableInput.value.length);
  refreshPicker();
  render();
});
el.stepper.addEventListener("click", (e) => {
  const button = e.target.closest("[data-step-target]");
  if (button) goToStep(button.dataset.stepTarget);
});
document.querySelectorAll('input[name="mode"]').forEach((r) => r.addEventListener("change", render));
el.previewRows.addEventListener("change", renderPreview);
el.importBtn.addEventListener("click", startImport);
el.startOver.addEventListener("click", startOver);

// Keep the options panel within the window wherever it starts (it sits below the step bar until the
// page scrolls), so the commit area pinned to its bottom — button, progress — is always on screen.
const rail = document.querySelector(".rail");
const singleColumn = window.matchMedia("(max-width: 1000px)");
let railFrame = 0;
function fitRail() {
  railFrame = 0;
  if (singleColumn.matches) { rail.style.maxHeight = ""; return; }
  const top = Math.max(rail.getBoundingClientRect().top, 12);
  rail.style.maxHeight = `${Math.max(360, window.innerHeight - top - 12)}px`;
}
window.addEventListener("scroll", () => { railFrame ||= requestAnimationFrame(fitRail); }, { passive: true });
window.addEventListener("resize", fitRail);
singleColumn.addEventListener("change", fitRail);

render();
fitRail();
if (dbConfigured) loadTables();
loadRecent();
resumeJob();
