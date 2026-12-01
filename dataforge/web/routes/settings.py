"""Settings: view and edit the configuration (.env) and test the database connection.

Changes are validated, written to .env and applied straight away (folders and the URL prefix
need a restart). Values set in the real environment — e.g. IIS web.config — win over .env and
are shown read-only. Secrets are write-only: the browser is only told whether they are set.
"""

import logging
import os
import time

import pyodbc
from flask import Blueprint, abort, current_app, jsonify, make_response, request

from ...config import ConfigError, DatabaseConfig, Settings, read_env_file
from ...env_file import update_env_file
from ..context import AppServices, services
from ..runtime import apply_settings, pending_restart
from ..settings_catalog import CONNECTION_TARGET_KEYS, FIELDS, GROUPS
from .common import json_body

logger = logging.getLogger(__name__)

bp = Blueprint("settings", __name__, url_prefix="/api/settings")

READ_ONLY_MESSAGE = "Settings are read-only here (SETTINGS_EDITABLE=false). Edit the .env file on the server instead."


def _field_error(message: str, field: str = ""):
    abort(make_response(jsonify(error=message, field=field), 400))


def installed_drivers() -> list[str]:
    try:
        return [d for d in pyodbc.drivers() if "SQL Server" in d]
    except Exception:  # pragma: no cover - the ODBC driver manager is missing
        return []


def settings_form(s: AppServices) -> dict:
    """Every setting with its current value and where that value comes from. Secrets are reduced to is_set."""
    file_values = read_env_file(s.env_file)
    try:
        configured = Settings.from_env({**file_values, **os.environ})
        config_error = None
    except ConfigError as e:
        configured, config_error = None, {"message": str(e), "field": e.key}
    restart = pending_restart(s.settings, configured) if configured else []
    drivers = installed_drivers()

    groups = []
    for group in GROUPS:
        fields = []
        for f in group.fields:
            locked = f.key in os.environ
            raw = os.environ[f.key] if locked else file_values.get(f.key)
            item = {
                "key": f.key, "label": f.label, "kind": f.kind, "help": f.help, "placeholder": f.placeholder,
                "restart": f.restart, "pending_restart": f.key in restart, "show_if": f.show_if,
                "min": f.min, "max": f.max, "step": f.step, "unit": f.unit, "wide": f.wide, "advanced": f.advanced,
                "source": "environment" if locked else "file" if f.key in file_values else "default",
                "locked": locked,
            }
            if f.kind == "secret":
                item.update(value="", is_set=bool(raw))
            else:
                item["value"] = raw.strip() if raw not in (None, "") else f.default
            if f.kind in ("select", "choice"):
                item["value"] = item["value"].lower()  # config values are case-insensitive: 'Replace' = 'replace'
                item["choices"] = []
                for value, label in f.choices:
                    title, _, description = label.partition(" — ")
                    description = description[:1].upper() + description[1:]
                    item["choices"].append({"value": value, "label": label, "title": title, "description": description})
                if item["value"] not in {v for v, _ in f.choices}:
                    bad = f"{item['value']} (not valid)"
                    item["choices"].append({"value": item["value"], "label": bad, "title": bad, "description": ""})
            elif f.kind == "driver":
                options = drivers + ([item["value"]] if item["value"] and item["value"] not in drivers else [])
                item["choices"] = [
                    {"value": d, "label": d if d in drivers else f"{d} (not installed)"} for d in options
                ]
            fields.append(item)
        groups.append({"id": group.id, "title": group.title, "description": group.description,
                       "icon": group.icon, "summary": group.summary, "fields": fields})

    return {
        "editable": s.settings.settings_editable,
        "env_file": str(s.env_file),
        "env_file_exists": s.env_file.exists(),
        "configured": s.settings.database.is_configured,
        "config_error": config_error,
        "restart_required": restart,
        "groups": groups,
    }


def _updates_from(values) -> dict[str, str | None]:
    """Browser values -> .env updates. A secret left empty is kept; None removes a value (back to default)."""
    if not isinstance(values, dict):
        abort(400, "Expected 'values': an object of setting -> value.")
    updates: dict[str, str | None] = {}
    for key, raw in values.items():
        field = FIELDS.get(key)
        if field is None:
            _field_error(f"Unknown setting: {key}", key)
        if key in os.environ:
            _field_error(f"{key} is set by the server environment (e.g. web.config) and can't be changed here.", key)
        if raw is not None and not isinstance(raw, (str, int, float, bool)):
            _field_error(f"{key} must be text, a number or true/false.", key)
        if isinstance(raw, bool):
            raw = "true" if raw else "false"
        text = None if raw is None else str(raw)
        if text is not None and ("\n" in text or "\r" in text):
            _field_error(f"{field.label} can't contain line breaks.", key)
        if field.kind == "secret":
            if text is None:
                updates[key] = None
            elif text != "":
                updates[key] = text  # not stripped: spaces can be part of a password
        else:
            text = (text or "").strip()
            updates[key] = text or None
    return updates


def _require_password_for_new_target(old: DatabaseConfig, new: DatabaseConfig, updates: dict) -> None:
    """Never send the saved password to a server, database or login it wasn't saved for."""
    if new.connection_string_override or new.auth != "sql" or not new.password or updates.get("DB_PASSWORD"):
        return
    changed = [key for key, attr in zip(CONNECTION_TARGET_KEYS, ("server", "name", "user", "driver", "auth"))
               if getattr(old, attr) != getattr(new, attr)]
    if changed:
        _field_error("Type the password again: it's needed when the server, database, user or driver changes, "
                     "so the saved password is never sent anywhere new.", "DB_PASSWORD")


def _candidate(s: AppServices, values) -> tuple[dict[str, str | None], Settings]:
    """The settings that would result from saving ``values`` — validated, but not written."""
    updates = _updates_from(values)
    merged = {**read_env_file(s.env_file), **updates}
    try:
        candidate = Settings.from_env({**{k: v for k, v in merged.items() if v is not None}, **os.environ})
    except ConfigError as e:
        _field_error(str(e), e.key)
    _require_password_for_new_target(s.settings.database, candidate.database, updates)
    return updates, candidate


@bp.get("")
def get_settings():
    return jsonify(settings_form(services()))


@bp.put("")
def save_settings():
    s = services()
    if not s.settings.settings_editable:
        abort(403, READ_ONLY_MESSAGE)
    updates, candidate = _candidate(s, json_body().get("values"))
    restart = []
    if updates:
        try:
            update_env_file(s.env_file, updates)
        except OSError as e:
            logger.exception("Could not write %s", s.env_file)
            abort(500, f"Could not write {s.env_file.name}: {e.strerror or e}. Check the app's write permission.")
        logger.info("Settings changed from the web: %s", ", ".join(sorted(updates)))  # names only, never values
        restart = apply_settings(current_app._get_current_object(), candidate)
    return jsonify(saved=sorted(updates), restart_required=restart, form=settings_form(services()))


@bp.post("/test-connection")
def test_connection():
    """Test the saved connection, or — with ``values`` — the unsaved values in the form."""
    s = services()
    body = request.get_json(silent=True) or {}
    values = body.get("values") if isinstance(body, dict) else None
    if values:
        if not s.settings.settings_editable:
            abort(403, READ_ONLY_MESSAGE)
        settings = _candidate(s, values)[1]
    else:
        settings = s.settings
    if not settings.database.is_configured:
        return jsonify(ok=False, error="Fill in the server, the database and how to sign in first.")
    started = time.perf_counter()
    try:
        info = s.make_importer(settings).server_info()
    except Exception as e:
        logger.warning("Connection test failed: %s", e)
        return jsonify(ok=False, error=str(e), elapsed_ms=round((time.perf_counter() - started) * 1000))
    return jsonify(ok=True, info=info, elapsed_ms=round((time.perf_counter() - started) * 1000))
