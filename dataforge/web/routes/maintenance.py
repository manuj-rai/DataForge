"""Maintenance tools for the Settings page: the server log, stored uploads and the import history.

Available only while SETTINGS_EDITABLE is on, like editing settings.
"""

import logging
import time
from pathlib import Path

from flask import Blueprint, abort, jsonify, request

from ..context import services
from .settings import READ_ONLY_MESSAGE

logger = logging.getLogger(__name__)

bp = Blueprint("maintenance", __name__, url_prefix="/api/maintenance")

TAIL_BYTES = 512 * 1024
LEVELS = ("DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL")


@bp.before_request
def _admin_only():
    if not services().settings.settings_editable:
        abort(403, READ_ONLY_MESSAGE)


def tail_lines(path: Path, limit: int) -> list[str]:
    """The last ``limit`` lines of a text file, reading at most TAIL_BYTES from its end."""
    if not path.exists():
        return []
    with path.open("rb") as f:
        f.seek(0, 2)
        size = f.tell()
        start = max(0, size - TAIL_BYTES)
        f.seek(start)
        lines = f.read().decode("utf-8", errors="replace").splitlines()
    if start:
        lines = lines[1:]  # the first line is probably cut off
    return lines[-limit:]


@bp.get("")
def overview():
    s = services()
    uploads = s.uploads.list()
    running = s.jobs.running_upload_ids()
    log_file = s.settings.log_file
    return jsonify(
        uploads={
            "count": len(uploads),
            "bytes": sum(u.size for u in uploads),
            "in_use": sum(1 for u in uploads if u.id in running),
            "retention_hours": s.settings.upload_retention_hours,
            "items": [
                {"id": u.id, "name": u.original_name, "size": u.size,
                 "age_s": round(time.time() - s.uploads.modified_at(u)), "in_use": u.id in running}
                for u in uploads[:50]
            ],
        },
        history={"count": s.history.count()},
        log={"path": str(log_file), "bytes": log_file.stat().st_size if log_file.exists() else 0},
    )


@bp.get("/logs")
def logs():
    limit = min(max(request.args.get("lines", 300, type=int), 1), 2000)
    level = (request.args.get("level") or "").upper()
    lines = tail_lines(services().settings.log_file, 5000 if level else limit)
    if level in LEVELS:
        wanted = LEVELS[LEVELS.index(level):]
        lines = [ln for ln in lines if any(f"[{lv}]" in ln for lv in wanted)]
    return jsonify(path=str(services().settings.log_file), lines=lines[-limit:])


@bp.delete("/uploads")
def purge_uploads():
    s = services()
    removed = s.uploads.purge(keep=s.jobs.running_upload_ids())
    logger.info("Purged %d stored uploads from the web", removed)
    return jsonify(removed=removed)


@bp.delete("/history")
def clear_history():
    removed = services().history.clear()
    logger.warning("Import history cleared from the web (%d entries)", removed)
    return jsonify(removed=removed)
