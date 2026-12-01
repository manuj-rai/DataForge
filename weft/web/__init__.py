"""Flask web app (hosted on IIS via HttpPlatformHandler + waitress)."""

import mimetypes

from flask import Flask

from .. import __version__
from ..config import Settings, load_settings
from ..db import create_client
from ..services import ImportHistory, ImportService
from .context import EXTENSION_KEY, AppServices
from .jobs import JobRegistry
from .routes import register_routes
from .uploads import UploadStore

# On Windows, Python reads MIME types from the registry, which often maps .js to text/plain.
# Browsers refuse to run module scripts served that way, so pin the types we serve.
for _type, _ext in (("text/javascript", ".js"), ("text/css", ".css"), ("image/svg+xml", ".svg")):
    mimetypes.add_type(_type, _ext)


def create_app(settings: Settings | None = None, importer: ImportService | None = None) -> Flask:
    settings = settings or load_settings()

    app = Flask(__name__)
    app.config["MAX_CONTENT_LENGTH"] = settings.max_upload_mb * 1024 * 1024
    app.json.sort_keys = False

    history = ImportHistory(settings.history_file)
    app.extensions[EXTENSION_KEY] = AppServices(
        settings=settings,
        importer=importer or ImportService(lambda: create_client(settings.database)),
        uploads=UploadStore(settings.upload_dir, retention_hours=settings.upload_retention_hours),
        jobs=JobRegistry(on_finished=history.record),
        history=history,
    )

    @app.context_processor
    def _template_globals():
        db = settings.database
        return {
            "version": __version__,
            "db_configured": db.is_configured,
            "db_target": {"server": db.server or "custom connection string", "database": db.name or "—"},
        }

    register_routes(app)
    return app
