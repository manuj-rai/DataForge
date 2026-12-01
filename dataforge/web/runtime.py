"""Apply changed settings to the running app."""

import dataclasses
import logging

from flask import Flask

from ..config import Settings
from .context import EXTENSION_KEY, services

MB = 1024 * 1024

# Settings that only take effect after a restart, with the Settings attribute that holds each.
RESTART_REQUIRED = {"INSTANCE_DIR": "instance_dir", "LOG_DIR": "log_dir", "URL_PREFIX": "url_prefix"}

logger = logging.getLogger(__name__)


def pending_restart(running: Settings, configured: Settings) -> list[str]:
    """Keys whose configured value differs from the one the running process uses."""
    return [key for key, attr in RESTART_REQUIRED.items() if getattr(configured, attr) != getattr(running, attr)]


def apply_settings(app: Flask, configured: Settings) -> list[str]:
    """Switch the running app to ``configured``. Returns the keys that still need a restart.

    Everything applies immediately except the folders and the URL prefix, which keep their
    startup values until the process restarts. Imports already running finish with the old settings.
    """
    current = services(app)
    restart = pending_restart(current.settings, configured)
    running = dataclasses.replace(
        configured, **{attr: getattr(current.settings, attr) for attr in RESTART_REQUIRED.values()}
    )

    app.config["MAX_CONTENT_LENGTH"] = running.max_upload_mb * MB
    current.uploads.retention_seconds = running.upload_retention_hours * 3600
    logging.getLogger().setLevel(running.log_level)
    app.extensions[EXTENSION_KEY] = dataclasses.replace(
        current, settings=running, importer=current.make_importer(running)
    )
    logger.info("Settings applied%s", f"; restart needed for {', '.join(restart)}" if restart else "")
    return restart
