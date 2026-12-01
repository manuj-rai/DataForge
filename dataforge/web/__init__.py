"""Flask web app (hosted on IIS via HttpPlatformHandler + waitress)."""

import mimetypes
from collections.abc import Callable
from pathlib import Path

from flask import Flask

from .. import APP_NAME, APP_TAGLINE, __version__
from ..config import ENV_FILE, DatabaseConfig, Settings, load_settings
from ..db import create_client
from ..services import ImportHistory, ImportOptions, ImportService
from .context import EXTENSION_KEY, AppServices, services
from .jobs import JobRegistry
from .prefix import PrefixMiddleware
from .routes import register_routes
from .runtime import MB
from .uploads import UploadStore

# On Windows, Python reads MIME types from the registry, which often maps .js to text/plain.
# Browsers refuse to run module scripts served that way, so pin the types we serve.
for _type, _ext in (("text/javascript", ".js"), ("text/css", ".css"), ("image/svg+xml", ".svg")):
    mimetypes.add_type(_type, _ext)


def create_app(
    settings: Settings | None = None,
    client_factory: Callable[[DatabaseConfig], object] = create_client,
    env_file: Path = ENV_FILE,
) -> Flask:
    """``client_factory`` turns database settings into a SqlServerClient (tests pass a fake);
    ``env_file`` is the .env file the Settings page reads and writes."""
    settings = settings or load_settings(env_file)

    app = Flask(__name__)
    app.json.sort_keys = False
    app.config["MAX_CONTENT_LENGTH"] = settings.max_upload_mb * MB
    if settings.url_prefix:
        app.wsgi_app = PrefixMiddleware(app.wsgi_app, settings.url_prefix)

    def make_importer(s: Settings) -> ImportService:
        return ImportService(lambda: client_factory(s.database), ImportOptions.from_defaults(s.imports))

    history = ImportHistory(settings.history_file)
    app.extensions[EXTENSION_KEY] = AppServices(
        settings=settings,
        importer=make_importer(settings),
        uploads=UploadStore(settings.upload_dir, retention_hours=settings.upload_retention_hours),
        jobs=JobRegistry(on_finished=history.record),
        history=history,
        env_file=Path(env_file),
        make_importer=make_importer,
    )

    @app.context_processor
    def _template_globals():
        s = services().settings
        db = s.database
        return {
            "app_name": APP_NAME,
            "app_tagline": APP_TAGLINE,
            "version": __version__,
            "db_configured": db.is_configured,
            "db_target": {"server": db.server or "custom connection string", "database": db.name or "—"},
            "ui_theme": s.ui_theme,
            "admin_enabled": s.settings_editable,
        }

    register_routes(app)
    return app
