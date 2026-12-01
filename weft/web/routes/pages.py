"""HTML pages."""

from flask import Blueprint, jsonify, render_template

from ... import __version__
from ...config import PREVIEW_ROW_CHOICES
from ..context import services
from .settings import settings_overview

bp = Blueprint("pages", __name__)


@bp.get("/")
def import_page():
    s = services().settings
    return render_template(
        "import.html",
        active="import",
        preview_choices=PREVIEW_ROW_CHOICES,
        defaults=s.imports,
        max_upload_mb=s.max_upload_mb,
    )


@bp.get("/history")
def history_page():
    return render_template("history.html", active="history")


@bp.get("/settings")
def settings_page():
    return render_template("settings.html", active="settings", overview=settings_overview(services().settings))


@bp.get("/healthz")
def healthz():
    return jsonify(status="ok", version=__version__)
