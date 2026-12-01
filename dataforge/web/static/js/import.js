// Import page: upload -> check table -> review mapping and types -> import (background job, polled).
import { $, api, fmt, formatBytes, make, toast } from "./common.js";

const POLL_MS = 600;
const workbench = $("workbench");
const dbConfigured = workbench.dataset.dbConfigured === "true";
const maxBytes = Number(workbench.dataset.maxMb || 0) * 1024 * 1024;
const TYPE_CHOICES = JSON.parse(workbench.dataset.typeChoices || "[]");
const defaultMode = document.querySelector('input[name="mode"]:checked')?.value || "append";

const el = {
  fileInput: $("file-input"), fileBrowse: $("file-browse"), fileEmpty: $("file-empty"),
  fileCard: $("file-card"), fileExt: $("file-ext"), fileName: $("file-name"), fileMeta: $("file-meta"), fileChange: $("file-change"),
  sheetField: $("sheet-field"), sheetSelect: $("sheet-select"),
  hero: $("hero"), heroTitle: $("hero-title"), dropveil: $("dropveil"),
  tableInput: $("table-input"), tableList: $("table-list"), tableCheck: $("table-check"), tableNote: $("table-note"),
  modeNote: $("mode-note"),
  summary: $("summary"), sumRows: $("sum-rows"), sumCols: $("sum-cols"), sumTable: $("sum-table"), plan: $("plan"),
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
  upload: null,        // POST /api/uploads response (summary of the current sheet)
  analysis: null,      // POST /api/analyze response
  checkedInput: null,  // the table-name text the analysis belongs to
  mapping: {},         // file column -> SQL column | null. For a new table: column -> itself (included) | null
  types: {},           // new table: file column -> SQL type
  filter: "all",
  phase: "idle",       // idle | uploading | checking | importing | done
  jobId: null,
  logCursor: 0,
  logEntries: 0,
};

const tableName = () => el.tableInput.value.trim();
const mode = () => document.querySelector('input[name="mode"]:checked').value;
const current = () => (state.analysis && state.upload && state.checkedInput === tableName() ? state.analysis : null);
const plural = (n, word, many = `${word}s`) => `${fmt(n)} ${n === 1 ? word : many}`;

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
  try {
    const { tables } = await api("GET", "/api/tables");
    el.tableList.replaceChildren(...tables.map((t) => { const o = make("option"); o.value = t; return o; }));
    if (!current()) setNote(el.tableNote, `${plural(tables.length, "table")} in the database. Type a new name to create one.`);
  } catch (e) {
    setNote(el.tableNote, "Couldn't load the table list — you can still type a name.", "error");
    log(`Could not load tables: ${e.message}`, "WARN");
  }
}

// ── Step 1: file ───────────────────────────────────────

function resetForUpload(upload) {
  Object.assign(state, { upload, analysis: null, mapping: {}, types: {}, filter: "all" });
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
  hideResult();
  el.progress.hidden = true;
  el.heroTitle.textContent = `Reading ${file.name}…`;
  render();

  const form = new FormData();
  form.append("file", file);
  try {
    resetForUpload(await api("POST", "/api/uploads", form));
    const up = state.upload;
    log(`Read ${up.filename}${up.sheet ? ` (sheet '${up.sheet}')` : ""}: ${plural(up.total_rows, "row")} × ${plural(up.columns.length, "column")}.`);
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

async function changeSheet() {
  const sheet = el.sheetSelect.value;
  if (!state.upload || sheet === state.upload.sheet || state.phase !== "idle") return;
  state.phase = "uploading";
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

function renderMapping() {
  const a = current();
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
  for (const col of columns.filter((c) => test(kinds[c], notes[c]))) {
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
  if (state.phase === "uploading") return { ok: false, reason: "Reading file…" };
  if (!state.upload) return { ok: false, reason: "Choose a file to begin." };
  if (!dbConfigured) return { ok: false, reason: "Connect a database in Settings to import." };
  if (!state.upload.total_rows) return { ok: false, reason: "This sheet has no data rows." };
  if (!tableName()) return { ok: false, reason: "Enter the target table." };
  if (state.phase === "checking") return { ok: false, reason: "Checking table…" };
  const a = current();
  if (!a) return { ok: false, reason: "Press Check to look at the table." };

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
  $("step-file").classList.toggle("is-done", !!up);

  // table
  el.tableInput.disabled = !dbConfigured || frozen;
  el.tableCheck.disabled = !dbConfigured || !up || !tableName() || frozen || state.phase === "checking";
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
  const steps = state.phase === "done" ? [] : planSteps();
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
    setProgress(1, job.state === "partial" ? "Finished with rejected rows" : "Done", plural(job.rows_imported, "row"), true);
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
    el.progress.hidden = true;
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

function startOver() {
  Object.assign(state, { upload: null, analysis: null, checkedInput: null, mapping: {}, types: {}, filter: "all", jobId: null, phase: "idle" });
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
el.sheetSelect.addEventListener("change", changeSheet);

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
  if (state.analysis && !current()) setNote(el.tableNote, "Press Check (or Enter) to look at this table.");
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
