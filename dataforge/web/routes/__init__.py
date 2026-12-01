"""HTTP routes: pages, the import API and the settings API."""

import logging

from flask import Flask, abort, jsonify, request
from werkzeug.exceptions import HTTPException

from . import imports, maintenance, pages, settings

logger = logging.getLogger(__name__)


def register_routes(app: Flask) -> None:
    app.register_blueprint(pages.bp)
    app.register_blueprint(imports.bp)
    app.register_blueprint(settings.bp)
    app.register_blueprint(maintenance.bp)

    # CSRF guard: browsers can't attach a custom header to a cross-site request without a CORS
    # preflight (which this app never grants), so requiring one blocks cross-site form posts.
    @app.before_request
    def _require_fetch_header():
        if request.method not in ("GET", "HEAD", "OPTIONS") and request.headers.get("X-Requested-With") != "fetch":
            abort(403, "Missing X-Requested-With header.")

    @app.after_request
    def _security_headers(response):
        # Nothing here is meant to be framed (that would let another page trick a click on "Replace").
        response.headers.setdefault("X-Frame-Options", "DENY")
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("Referrer-Policy", "same-origin")
        return response

    @app.errorhandler(413)
    def _too_large(e):
        limit = app.config["MAX_CONTENT_LENGTH"] // (1024 * 1024)
        return jsonify(error=f"The file is larger than the {limit} MB upload limit."), 413

    @app.errorhandler(HTTPException)
    def _http_error(e: HTTPException):
        if request.path.startswith("/api/"):
            return jsonify(error=e.description), e.code
        return e

    @app.errorhandler(Exception)
    def _unhandled(e):
        if isinstance(e, HTTPException):
            return _http_error(e)
        logger.exception("Unhandled error on %s", request.path)
        if request.path.startswith("/api/"):
            return jsonify(error=f"Unexpected error: {e}"), 500
        return "Internal server error — see logs/dataforge.log", 500
