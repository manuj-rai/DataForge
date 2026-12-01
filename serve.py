"""Run DataForge with waitress.

    python serve.py                 # http://127.0.0.1:8000
    python serve.py --port 9000
    python serve.py --check         # validate configuration and test the database connection, then exit

On IIS, HttpPlatformHandler starts this script and sets HTTP_PLATFORM_PORT (see deploy/iis).
"""

import argparse
import logging
import os
import sys

from dataforge import APP_NAME, __version__
from dataforge.config import ConfigError, load_settings
from dataforge.logging_config import setup_logging


def check(settings) -> int:
    from dataforge.db import create_client

    db = settings.database
    print(f"{APP_NAME} {__version__}")
    if not db.is_configured:
        print("[FAIL] Database is not configured — set DB_SERVER, DB_NAME, DB_USER and DB_PASSWORD in .env (or on the Settings page)")
        return 1
    print(f"  Connecting to {db.name or '(connection string)'} on {db.server or '(connection string)'}...")
    try:
        with create_client(db) as client:
            info = client.server_info()
    except Exception as e:
        print(f"[FAIL] Connection failed: {e}")
        return 1
    print(f"[OK] Connected as {info['login']} to {info['database']} on {info['server']} (SQL Server {info['version']})")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=f"{APP_NAME} — Excel/CSV to SQL Server importer")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=int(os.environ.get("HTTP_PLATFORM_PORT", 8000)))
    parser.add_argument("--threads", type=int, default=8)
    parser.add_argument("--check", action="store_true", help="test configuration and database connection, then exit")
    args = parser.parse_args()

    try:
        settings = load_settings()
    except ConfigError as e:
        print(f"Configuration error: {e}", file=sys.stderr)
        return 2

    if args.check:
        return check(settings)

    from waitress import serve

    from dataforge.web import create_app

    setup_logging(settings.log_dir, settings.log_level)
    log = logging.getLogger("dataforge")
    if not settings.database.is_configured:
        log.warning("No database configured — the app will start, but imports are disabled until .env is filled in.")
    app = create_app(settings)
    log.info("%s %s listening on http://%s:%d", APP_NAME, __version__, args.host, args.port)
    serve(app, host=args.host, port=args.port, threads=args.threads, ident=APP_NAME)
    return 0


if __name__ == "__main__":
    sys.exit(main())
