// Import progress: the stage checklist, the bar, rows/second, time left. Shared by the Import page
// (the rail, and the banner for an import that kept running across a reload) and the History page.
import { fmt, make } from "./common.js";

export const STAGES = ["read", "connect", "prepare", "insert"];

const pad = (n) => String(n).padStart(2, "0");

export function clock(seconds) {
  const s = Math.max(0, Math.round(seconds || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

export function remainingText(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "";
  if (seconds < 2) return "almost done";
  if (seconds < 60) return `about ${Math.ceil(seconds)} s left`;
  if (seconds < 3600) return `about ${Math.round(seconds / 60)} min left`;
  return `about ${(seconds / 3600).toFixed(1)} h left`;
}

const rateText = (rate) => (rate ? `${fmt(Math.round(rate))} rows/s` : "");

/** Where an import stands: fraction inserted (null while not inserting yet), speed and time left. */
export function insertStats(job) {
  const total = job.rows_total || 0;
  const done = job.rows_done || 0;
  const succeeded = job.finished && job.state !== "failed";
  const inserting = job.stage === "insert" && total > 0;
  const fraction = succeeded ? 1 : inserting ? Math.min(1, done / total) : null;
  let rate = null;
  let remaining = null;
  if (job.insert_elapsed_s > 0.4 && done > 0) {
    rate = done / job.insert_elapsed_s;
    if (!job.finished) remaining = (total - done) / rate;
  }
  return { total, done, fraction, rate, remaining };
}

function stageStatus(job, index) {
  if (job.finished && job.state !== "failed") return "done";
  const reached = Math.max(0, STAGES.indexOf(job.stage));
  if (index < reached) return "done";
  if (index > reached) return "pending";
  return job.finished ? "failed" : "active";
}

/** Fill an <ol class="stages"> with the four steps of an import. */
export function renderStages(list, job, labels) {
  list.replaceChildren(...STAGES.map((id, i) => {
    const status = stageStatus(job, i);
    const li = make("li", `stage is-${status}`);
    const icon = make("span", "stage__icon");
    icon.setAttribute("aria-hidden", "true");
    const label = make("span", "stage__label", labels[id]);
    if (id === "read" && status === "done" && job.rows_total) label.append(make("span", "stage__detail", `${fmt(job.rows_total)} rows`));
    li.append(icon, label);
    li.title = `${labels[id]} — ${status === "active" ? "in progress" : status}`;
    return li;
  }));
}

/** Generic labels, for an import whose page state is gone (resumed after a reload, or on History). */
export function genericLabels(job) {
  return {
    read: "Read the file",
    connect: "Connect to SQL Server",
    prepare: job.mode === "replace" ? `Empty ${job.table_name}` : `Prepare ${job.table_name}`,
    insert: "Insert rows",
  };
}

/** Drives one progress block: <div class="progress"> with .stages, .progress__track/.progress__fill and data-* slots. */
export class ProgressView {
  constructor(root) {
    this.root = root;
    this.stages = root.querySelector(".stages");
    this.track = root.querySelector(".progress__track");
    this.fill = root.querySelector(".progress__fill");
    this.slot = (name) => root.querySelector(`[data-${name}]`);
  }

  /** Before the first poll: the first step spinning, the bar sliding. */
  start(labels) {
    this.update({ stage: "read", state: "running", finished: false, message: "Starting…", elapsed_s: 0 }, labels);
  }

  update(job, labels) {
    const s = insertStats(job);
    const succeeded = job.finished && job.state !== "failed";
    const failed = job.finished && job.state === "failed";
    const waiting = s.fraction === null && !job.finished;

    if (this.stages) renderStages(this.stages, job, labels);
    this.root.classList.toggle("is-indeterminate", waiting);
    this.root.classList.toggle("is-live", !job.finished && !waiting);
    this.root.classList.toggle("is-done", succeeded);
    this.root.classList.toggle("is-failed", failed);

    const fraction = succeeded ? 1 : s.fraction ?? (failed && s.total ? s.done / s.total : 0);
    this.fill.style.transform = waiting ? "" : `scaleX(${fraction})`;
    if (waiting) this.track.removeAttribute("aria-valuenow");
    else this.track.setAttribute("aria-valuenow", String(Math.round(fraction * 100)));

    // While inserting, the counts are on the right; the server's message would repeat them.
    this.slot("status").textContent = succeeded
      ? (job.state === "partial" ? "Finished with rejected rows" : "Done")
      : failed ? "Stopped" : waiting ? job.message || "Working…" : "Inserting rows…";
    this.slot("count").textContent = s.total && !waiting ? `${fmt(s.done)} / ${fmt(s.total)} rows · ${Math.floor(fraction * 100)}%` : "";
    this.slot("rate").textContent = job.finished
      ? (succeeded && s.rate ? `${rateText(s.rate)} on average` : "")
      : [rateText(s.rate), remainingText(s.remaining)].filter(Boolean).join(" · ");
    this.slot("elapsed").textContent = job.elapsed_s !== undefined ? `${job.finished ? "took" : "elapsed"} ${clock(job.elapsed_s)}` : "";

    const rejected = this.slot("rejected");
    if (rejected) {
      rejected.hidden = !job.rows_failed;
      rejected.textContent = job.rows_failed ? `${fmt(job.rows_failed)} ${job.rows_failed === 1 ? "row" : "rows"} rejected${job.finished ? "" : " so far"}` : "";
    }
    return s;
  }
}

/** The markup of a progress block, for pages that build one in script. */
export function progressBlock(extraClass = "") {
  const root = make("div", `progress ${extraClass}`.trim());
  const stages = make("ol", "stages");
  stages.setAttribute("aria-label", "Import steps");
  const track = make("div", "progress__track");
  track.setAttribute("role", "progressbar");
  track.setAttribute("aria-label", "Rows inserted");
  track.setAttribute("aria-valuemin", "0");
  track.setAttribute("aria-valuemax", "100");
  track.append(make("div", "progress__fill"));
  const meta = make("div", "progress__meta");
  const status = make("span");
  status.dataset.status = "";
  const count = make("span", "num");
  count.dataset.count = "";
  meta.append(status, count);
  const sub = make("div", "progress__meta progress__meta--sub");
  const rate = make("span", "num");
  rate.dataset.rate = "";
  const elapsed = make("span", "num");
  elapsed.dataset.elapsed = "";
  sub.append(rate, elapsed);
  const rejected = make("p", "progress__rejected num");
  rejected.dataset.rejected = "";
  rejected.hidden = true;
  root.append(stages, track, meta, sub, rejected);
  return root;
}
