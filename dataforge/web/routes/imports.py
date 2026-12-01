"""Import API: tables, uploads, analysis, jobs, history."""

import logging

from flask import Blueprint, abort, jsonify, request

from ...config import PREVIEW_ROW_CHOICES
from ...services import ImportMode, ImportRequest, qualify_table_name
from ..context import services
from ..jobs import JobConflict, JobListener, new_job
from ..uploads import UploadNotFound
from .common import frame_to_json, json_body

logger = logging.getLogger(__name__)

bp = Blueprint("imports", __name__, url_prefix="/api")

PREVIEW_FETCH_ROWS = max(PREVIEW_ROW_CHOICES)
MAX_TABLE_NAME_LENGTH = 256


def _require_database():
    if not services().settings.database.is_configured:
        abort(503, "No database is configured. Set DB_SERVER, DB_NAME and DB_USER/DB_PASSWORD in .env — see Settings.")


def _table_name(value) -> str:
    name = value.strip() if isinstance(value, str) else ""
    if not name:
        abort(400, "Enter a table name.")
    if len(name) > MAX_TABLE_NAME_LENGTH or name.count(".") > 1:
        abort(400, "Use a table name like 'Contacts' or 'schema.Contacts'.")
    return qualify_table_name(name, services().settings.imports.schema)


def _upload(upload_id):
    try:
        return services().uploads.get(upload_id)
    except UploadNotFound:
        abort(404, "The uploaded file has expired or was already imported. Choose the file again.")


def _mapping(value):
    if value is None:
        return None
    if not isinstance(value, dict) or not all(
        isinstance(k, str) and (v is None or isinstance(v, str)) for k, v in value.items()
    ):
        abort(400, "Mapping must be an object of file column → SQL column (or null to skip).")
    return value


@bp.get("/tables")
def list_tables():
    _require_database()
    try:
        return jsonify(tables=services().importer.list_tables())
    except Exception as e:
        logger.exception("Could not list tables")
        return jsonify(error=f"Could not load tables: {e}"), 502


@bp.post("/uploads")
def upload_file():
    file = request.files.get("file")
    if file is None or not file.filename:
        abort(400, "Choose a file to upload.")

    uploads = services().uploads
    try:
        stored = uploads.save(file)
    except ValueError as e:
        abort(400, str(e))

    try:
        summary = services().importer.summarize_file(str(stored.path), PREVIEW_FETCH_ROWS)
    except Exception as e:
        logger.exception("Could not read upload %s", stored.original_name)
        uploads.delete(stored.id)
        abort(400, f"Could not read '{stored.original_name}': {e}")

    logger.info("Uploaded %s (%d bytes) as %s", stored.original_name, stored.size, stored.id)
    return jsonify(
        upload_id=stored.id,
        filename=stored.original_name,
        size=stored.size,
        total_rows=summary.total_rows,
        columns=summary.columns,
        preview=frame_to_json(summary.preview),
    )


@bp.post("/analyze")
def analyze():
    _require_database()
    body = json_body()
    stored = _upload(body.get("upload_id"))
    table_name = _table_name(body.get("table_name"))
    settings = services().settings

    try:
        analysis = services().importer.analyze(str(stored.path), table_name, settings.imports.fuzzy_threshold)
    except Exception as e:
        logger.exception("Could not analyze %s", table_name)
        return jsonify(error=f"Could not read table '{table_name}': {e}"), 502

    return jsonify(
        table_name=analysis.table_name,
        table_exists=analysis.exists,
        table_columns=[{"name": n, "type": t} for n, t in analysis.columns],
        suggestions={
            col: {"column": m.column, "score": round(m.score, 3), "exact": m.exact}
            for col, m in analysis.suggestions.items()
        },
    )


@bp.post("/imports")
def start_import():
    _require_database()
    body = json_body()
    stored = _upload(body.get("upload_id"))
    table_name = _table_name(body.get("table_name"))
    try:
        mode = ImportMode(body.get("mode", ImportMode.APPEND.value))
    except ValueError:
        abort(400, "Mode must be 'append' or 'replace'.")

    import_request = ImportRequest(str(stored.path), table_name, mode, _mapping(body.get("mapping")))
    app_services = services()

    def work(job):
        job.add_log(f"Importing '{stored.original_name}' into '{table_name}' ({mode.value}).")
        return app_services.importer.run(import_request, JobListener(job))

    def cleanup(job):
        # Keep the file after a failure so the user can fix the mapping and retry.
        if job.state in ("succeeded", "partial"):
            app_services.uploads.delete(stored.id)

    try:
        job = app_services.jobs.start(new_job(table_name, stored.original_name, mode.value), work, cleanup)
    except JobConflict as e:
        abort(409, str(e))

    logger.info("Started job %s: %s -> %s (%s)", job.id, stored.original_name, table_name, mode.value)
    return jsonify(job_id=job.id), 202


@bp.get("/imports/<job_id>")
def import_status(job_id: str):
    job = services().jobs.get(job_id)
    if job is None:
        abort(404, "Import job not found — the server may have restarted.")
    return jsonify(job.to_dict(since=max(request.args.get("since", 0, type=int), 0)))


@bp.get("/history")
def history():
    limit = min(max(request.args.get("limit", 100, type=int), 1), 500)
    return jsonify(entries=services().history.recent(limit))
