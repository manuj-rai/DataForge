"""Background import jobs.

Imports can outlast an HTTP request, so each runs on a thread and the browser polls its state.
Jobs live in memory: run the site as a single process (IIS: processesPerApplication="1").
"""

import logging
import threading
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime, timezone

from ..services import ImportListener, ImportResult, StatusKind

logger = logging.getLogger(__name__)

FINISHED_JOB_TTL_SECONDS = 60 * 60


class JobConflict(RuntimeError):
    pass


@dataclass
class ImportJob:
    id: str
    table_name: str
    file_name: str
    mode: str
    upload_id: str = ""
    state: str = "running"  # running | succeeded | partial | failed
    stage: str = "queued"   # queued | read | connect | prepare | insert | done (on failure: the stage reached)
    message: str = "Starting…"
    status_kind: str = StatusKind.WORKING.value
    rows_done: int = 0
    rows_total: int | None = None
    rows_imported: int | None = None
    rows_failed: int = 0
    table_created: bool = False
    error: str | None = None
    logs: list[dict] = field(default_factory=list)
    started_at: float = field(default_factory=time.time)
    insert_started_at: float | None = None
    finished_at: float | None = None

    @property
    def finished(self) -> bool:
        """True once the outcome is final *and* its cleanup and history entry are done."""
        return self.finished_at is not None

    def add_log(self, message: str, level: str = "INFO") -> None:
        self.logs.append({"time": time.strftime("%H:%M:%S"), "level": level, "message": message})

    def to_dict(self, since: int = 0, include_logs: bool = True) -> dict:
        logs = self.logs[since:] if include_logs else []
        now = self.finished_at or time.time()
        return {
            "id": self.id,
            "table_name": self.table_name,
            "file_name": self.file_name,
            "mode": self.mode,
            "state": self.state,
            "stage": self.stage,
            "finished": self.finished,
            "elapsed_s": round(now - self.started_at, 1),
            # Seconds spent inserting so far: the browser derives rows/second and time left from it.
            "insert_elapsed_s": round(now - self.insert_started_at, 2) if self.insert_started_at else None,
            "message": self.message,
            "status_kind": self.status_kind,
            "rows_done": self.rows_done,
            "rows_total": self.rows_total,
            "rows_imported": self.rows_imported,
            "rows_failed": self.rows_failed,
            "table_created": self.table_created,
            "error": self.error,
            "logs": logs,
            "log_cursor": since + len(logs),
        }

    def history_entry(self, ended: float | None = None) -> dict:
        return {
            "id": self.id,
            "started_at": datetime.fromtimestamp(self.started_at, timezone.utc).isoformat(),
            "duration_s": round((ended or self.finished_at or time.time()) - self.started_at, 1),
            "file_name": self.file_name,
            "table_name": self.table_name,
            "mode": self.mode,
            "state": self.state,
            "rows_imported": self.rows_imported,
            "rows_failed": self.rows_failed,
            "table_created": self.table_created,
            "error": self.error,
        }


class JobListener(ImportListener):
    """Records service progress onto an ImportJob."""

    def __init__(self, job: ImportJob):
        self.job = job

    def on_status(self, message: str, kind: StatusKind) -> None:
        self.job.message = message
        self.job.status_kind = kind.value

    def on_log(self, message: str, level: str) -> None:
        self.job.add_log(message, level)

    def on_progress(self, done: int, total: int) -> None:
        self.job.rows_done = done
        self.job.rows_total = total

    def on_stage(self, stage: str) -> None:
        if stage == "insert" and self.job.insert_started_at is None:
            self.job.insert_started_at = time.time()
        self.job.stage = stage

    def on_rejected(self, count: int) -> None:
        self.job.rows_failed = count


class JobRegistry:
    def __init__(self, on_finished: Callable[[dict], None] | None = None):
        self._jobs: dict[str, ImportJob] = {}
        self._lock = threading.Lock()
        self._on_finished = on_finished

    def get(self, job_id: str) -> ImportJob | None:
        with self._lock:
            return self._jobs.get(job_id)

    def running(self) -> list[ImportJob]:
        """Imports still in progress, oldest first."""
        with self._lock:
            return sorted((j for j in self._jobs.values() if not j.finished), key=lambda j: j.started_at)

    def running_upload_ids(self) -> set[str]:
        with self._lock:
            return {j.upload_id for j in self._jobs.values() if not j.finished and j.upload_id}

    def start(
        self,
        job: ImportJob,
        work: Callable[[ImportJob], ImportResult],
        cleanup: Callable[[ImportJob], None] | None = None,
    ) -> ImportJob:
        with self._lock:
            self._prune()
            busy = any(not j.finished and j.table_name.lower() == job.table_name.lower() for j in self._jobs.values())
            if busy:
                raise JobConflict(f"An import into '{job.table_name}' is already running.")
            self._jobs[job.id] = job

        threading.Thread(target=self._run, args=(job, work, cleanup), daemon=True, name=f"import-{job.id[:8]}").start()
        return job

    def _run(self, job: ImportJob, work, cleanup) -> None:
        try:
            result = work(job)
            job.rows_imported = result.rows_imported
            job.rows_failed = result.rows_failed
            job.table_created = result.table_created
            if result.rows_failed and not result.rows_imported:
                # Nothing went in: report a failure (and keep the upload) so the mapping can be fixed and retried.
                job.state = "failed"
                job.error = f"SQL Server rejected all {result.rows_failed:,} rows — see the activity log for why."
            else:
                job.state = "partial" if result.rows_failed else "succeeded"
                job.stage = "done"
        except Exception as e:
            logger.exception("Import job %s failed", job.id)
            job.state = "failed"
            job.error = str(e)
            job.message = f"Import failed: {e}"
            job.status_kind = StatusKind.ERROR.value
            job.add_log(str(e), "ERROR")
        finally:
            ended = time.time()
            if job.state == "running":  # work() raised something that isn't an Exception
                job.state = "failed"
            if cleanup:
                self._safely(cleanup, job)
            if self._on_finished:
                self._safely(self._on_finished, job.history_entry(ended))
            # Last: pollers see "finished" only after the upload is cleaned up and the history is written.
            job.finished_at = ended

    @staticmethod
    def _safely(hook, arg) -> None:
        try:
            hook(arg)
        except Exception:
            logger.exception("Post-import hook failed")

    def _prune(self) -> None:
        cutoff = time.time() - FINISHED_JOB_TTL_SECONDS
        for job_id in [j.id for j in self._jobs.values() if j.finished_at and j.finished_at < cutoff]:
            del self._jobs[job_id]


def new_job(table_name: str, file_name: str, mode: str, upload_id: str = "") -> ImportJob:
    return ImportJob(id=uuid.uuid4().hex, table_name=table_name, file_name=file_name, mode=mode, upload_id=upload_id)
