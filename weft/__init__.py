"""Weft — weave spreadsheets into SQL Server.

A small self-hosted web tool for importing Excel / CSV files into SQL Server tables.

Package layout:
    config.py   settings from environment variables / .env
    core/       file reading, data cleaning, column matching (pure logic)
    db/         SQL Server access
    services/   the import workflow and import history
    web/        Flask app: pages, JSON API, background jobs
"""

__version__ = "2.0.0"
APP_NAME = "Weft"
APP_TAGLINE = "Excel & CSV → SQL Server"
