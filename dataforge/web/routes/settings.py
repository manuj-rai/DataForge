"""Settings: a read-only overview of the effective configuration, and a connection test.

Configuration comes from environment variables / .env and can't be changed from the browser.
"""

import logging
import time

from flask import Blueprint, jsonify

from ...config import ENV_FILE, Settings
from ..context import services

logger = logging.getLogger(__name__)

bp = Blueprint("settings", __name__, url_prefix="/api/settings")


def _item(key: str, label: str, value, *, secret: bool = False, hint: str = "") -> dict:
    if secret:
        display, is_set = ("•••••••• set" if value else "not set"), bool(value)
    elif isinstance(value, bool):
        display, is_set = ("yes" if value else "no"), True
    else:
        display = "" if value is None else str(value)
        is_set = bool(display)
    return {"key": key, "label": label, "value": display, "is_set": is_set, "secret": secret, "hint": hint}


def settings_overview(s: Settings) -> dict:
    """Configuration grouped for display. Secrets are reduced to set / not set."""
    db = s.database
    database = [
        _item("DB_SERVER", "Server", db.server),
        _item("DB_NAME", "Database", db.name),
        _item("DB_DRIVER", "ODBC driver", db.driver),
        _item("DB_AUTH", "Authentication", "Windows — app pool identity" if db.auth == "windows" else "SQL login"),
    ]
    if db.auth == "sql":
        database += [
            _item("DB_USER", "User", db.user),
            _item("DB_PASSWORD", "Password", db.password, secret=True),
        ]
    database += [
        _item("DB_ENCRYPT", "Encrypt connection", db.encrypt),
        _item("DB_TRUST_SERVER_CERTIFICATE", "Trust server certificate", db.trust_server_certificate),
        _item("DB_TIMEOUT", "Login timeout", f"{db.timeout} s"),
    ]
    if db.connection_string_override:
        database.insert(0, _item("DB_CONNECTION_STRING", "Full connection string", True, secret=True,
                                 hint="Set — it replaces every other DB_* value."))

    return {
        "configured": db.is_configured,
        "env_file": str(ENV_FILE),
        "env_file_exists": ENV_FILE.exists(),
        "groups": [
            {"id": "database", "title": "Database", "items": database},
            {"id": "imports", "title": "Import defaults", "items": [
                _item("DEFAULT_SCHEMA", "Default schema", s.imports.schema,
                      hint=f"A table name without a schema, like 'Contacts', becomes '{s.imports.schema}.Contacts'."),
                _item("DEFAULT_IMPORT_MODE", "Default mode", s.imports.mode.capitalize()),
                _item("DEFAULT_PREVIEW_ROWS", "Preview rows", s.imports.preview_rows),
                _item("FUZZY_MATCH_THRESHOLD", "Fuzzy match threshold", f"{s.imports.fuzzy_threshold:.0%}",
                      hint="How similar a column name must be before DataForge suggests it."),
            ]},
            {"id": "hosting", "title": "Hosting", "items": [
                _item("URL_PREFIX", "URL prefix", s.url_prefix or "/",
                      hint="Set by install.ps1 when DataForge runs as an IIS application, e.g. /dataforge."),
            ]},
            {"id": "storage", "title": "Uploads & storage", "items": [
                _item("MAX_UPLOAD_MB", "Max upload size", f"{s.max_upload_mb} MB",
                      hint="On IIS, re-run install.ps1 after changing this so web.config's request limit matches."),
                _item("UPLOAD_RETENTION_HOURS", "Unused uploads kept for", f"{s.upload_retention_hours} h"),
                _item("INSTANCE_DIR", "Data folder", s.instance_dir, hint="Uploads and import history."),
                _item("LOG_DIR", "Log folder", s.log_dir),
                _item("LOG_LEVEL", "Log level", s.log_level.lower()),
            ]},
        ],
    }


@bp.post("/test-connection")
def test_connection():
    if not services().settings.database.is_configured:
        return jsonify(ok=False, error="No database is configured.")
    started = time.perf_counter()
    try:
        info = services().importer.server_info()
    except Exception as e:
        logger.warning("Connection test failed: %s", e)
        return jsonify(ok=False, error=str(e), elapsed_ms=round((time.perf_counter() - started) * 1000))
    return jsonify(ok=True, info=info, elapsed_ms=round((time.perf_counter() - started) * 1000))
