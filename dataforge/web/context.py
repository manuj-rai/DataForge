"""Per-app services, stored on the Flask app and reached through ``services()``."""

from dataclasses import dataclass

from flask import current_app

from ..config import Settings
from ..services import ImportHistory, ImportService
from .jobs import JobRegistry
from .uploads import UploadStore

EXTENSION_KEY = "dataforge"


@dataclass(frozen=True)
class AppServices:
    settings: Settings
    importer: ImportService
    uploads: UploadStore
    jobs: JobRegistry
    history: ImportHistory


def services() -> AppServices:
    return current_app.extensions[EXTENSION_KEY]
