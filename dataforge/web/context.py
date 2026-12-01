"""Per-app services, stored on the Flask app and reached through ``services()``."""

from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from flask import Flask, current_app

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
    env_file: Path
    make_importer: Callable[[Settings], ImportService]  # builds an importer for (possibly unsaved) settings


def services(app: Flask | None = None) -> AppServices:
    return (app or current_app).extensions[EXTENSION_KEY]
